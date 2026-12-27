// Command api is the fleet telemetry ingestion and query service.
//
// Usage:
//
//	api                  serve HTTP
//	api migrate up       apply all pending migrations
//	api migrate down     roll back exactly one migration
//	api migrate status   list applied and pending migrations
//	api derive           recompute trips, stops, and reconciliation
//
// Migrations live in the same binary as the server so that a deploy and its
// schema change ship as one artifact.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/api"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/db"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/derive"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/ingest"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
	"github.com/KaiTseHuang780911/fleet-telemetry/internal/config"
)

func main() {
	// slog is the standard library's structured logger (Go 1.21+). No logging
	// dependency is needed — this is deliberate, see CLAUDE.md.
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: level}))

	// Local convenience only — real environment variables take precedence, and
	// a missing .env is not an error.
	if err := config.LoadDotEnv(".env"); err != nil {
		logger.Warn("could not read .env", "err", err)
	}

	if err := dispatch(logger); err != nil {
		logger.Error("exited with error", "err", err)
		os.Exit(1)
	}
}

// dispatch routes subcommands. Hand-rolled rather than using the flag package
// or a CLI library: there are three subcommands and no flags, so anything more
// would be ceremony.
func dispatch(logger *slog.Logger) error {
	if len(os.Args) < 2 {
		return run(logger)
	}

	switch os.Args[1] {
	case "migrate":
		ctx := context.Background()
		dsn := os.Getenv("DATABASE_URL")
		if dsn == "" {
			return errors.New("DATABASE_URL is not set")
		}

		action := "up"
		if len(os.Args) > 2 {
			action = os.Args[2]
		}
		switch action {
		case "up":
			return db.Migrate(ctx, dsn, logger)
		case "down":
			return db.MigrateDown(ctx, dsn, logger)
		case "status":
			return db.MigrateStatus(ctx, dsn, logger)
		default:
			return fmt.Errorf("unknown migrate action %q: want up, down, or status", action)
		}
	case "derive":
		return runDerive(logger)
	case "sweep":
		return runSweep(logger)

	default:
		return fmt.Errorf(
			"unknown command %q: want migrate, derive or sweep, or no argument to serve",
			os.Args[1],
		)
	}
}

// runDerive recomputes derived data over a window and exits.
//
// A subcommand rather than only a background loop, because derivation is a
// scheduled job in any real deployment: every API replica running its own copy
// would be duplicated work at best and contention at worst. As a subcommand it
// is a cron entry, a Fly.io scheduled machine, or a CI step, and it can be
// pointed at a chosen window to backfill.
func runDerive(logger *slog.Logger) error {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL is not set")
	}

	ctx := context.Background()
	st, err := store.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer st.Close()

	lookback := envDuration("DERIVE_LOOKBACK_MS", 24*time.Hour)
	from, to := derive.WindowFor(time.Now().UTC(), lookback)

	runner := derive.NewRunner(st, deriveConfig(), logger)
	sum, err := runner.Run(ctx, from, to)
	if err != nil {
		return err
	}

	logger.Info("derivation complete",
		"from", from.Format(time.RFC3339),
		"to", to.Format(time.RFC3339),
		"vehicles", sum.Vehicles,
		"trips", sum.Trips,
		"derived_stops", sum.DerivedStops,
		"client_stops", sum.ClientStops,
		"matched", sum.Matched,
		"client_only", sum.ClientOnly,
		"derived_only", sum.DerivedOnly,
		"duration_ms", sum.Duration.Milliseconds())
	return nil
}

// deriveConfig reads the detection thresholds from the environment, falling
// back to the documented defaults. See ADR-004 for why each exists and why the
// defaults are guesses rather than measurements.
func deriveConfig() derive.Config {
	cfg := derive.DefaultConfig()
	cfg.StopRadiusM = envFloat("DERIVE_STOP_RADIUS_M", cfg.StopRadiusM)
	cfg.StopMinDuration = envDuration("DERIVE_STOP_MIN_MS", cfg.StopMinDuration)
	cfg.TripGapDuration = envDuration("DERIVE_TRIP_GAP_MS", cfg.TripGapDuration)
	cfg.MatchMaxTimeDelta = envDuration("DERIVE_MATCH_MAX_DELTA_MS", cfg.MatchMaxTimeDelta)
	cfg.MatchMaxDistance = envFloat("DERIVE_MATCH_MAX_DISTANCE_M", cfg.MatchMaxDistance)
	// These three must stay equal to the device's own gates in detect.ts, or the
	// reconciliation delta measures a filtering mismatch rather than detector
	// disagreement. Overridable all the same, for experiments that change both
	// sides together. See ADR-012, and ADR-013 for the gap rule.
	cfg.StillSpeedMps = envFloat("DERIVE_STILL_SPEED_MPS", cfg.StillSpeedMps)
	cfg.MaxAccuracyM = envFloat("DERIVE_MAX_ACCURACY_M", cfg.MaxAccuracyM)
	cfg.StopMaxGap = envDuration("DERIVE_STOP_MAX_GAP_MS", cfg.StopMaxGap)
	return cfg
}

// movementGates derives the API's movement thresholds from derivation's own
// config, so the two cannot be configured apart.
//
// Reading them from deriveConfig() rather than from their own environment
// variables is the point. ADR-014 §5 forbids a new constant here, and a
// MOVEMENT_STILL_SPEED_MPS would be exactly that — one a deployment could set
// to a different value than DERIVE_STILL_SPEED_MPS, giving the fleet board and
// the stop detector two different opinions about what moving means. The horizon
// is new, because it answers a question derivation does not ask.
func movementGates() store.MovementGates {
	cfg := deriveConfig()
	return store.MovementGates{
		StillSpeedMps: cfg.StillSpeedMps,
		MaxAccuracyM:  cfg.MaxAccuracyM,
		Horizon:       envDuration("MOVEMENT_HORIZON_MS", store.DefaultMovementHorizon),
	}
}

// abandonAfter is the backstop's horizon. One function, because the sweep and
// the server must agree on it: the server uses it to tell whether a close is
// about to be withdrawn.
func abandonAfter() time.Duration {
	return envDuration("ABANDON_AFTER_MS", store.DefaultAbandonAfter)
}

// runSweep closes working periods nobody ended, and exits — ADR-014 §6.
//
// A subcommand only, with no in-process loop beside it, and that is a different
// call from derivation's. Derivation has DERIVE_INTERVAL_MS because a developer
// running `npm run dev` needs live trips and reconciliation to see anything at
// all. Nobody needs a working period auto-closed to develop against, and the
// write is the server overriding a human's claim about their own paid hours —
// the last thing that should start happening because an environment variable
// was left set. It is a cron entry, run deliberately.
//
// It is nonetheless safe to run concurrently with another copy of itself: every
// close carries a deterministic id and the insert is ON CONFLICT DO NOTHING.
func runSweep(logger *slog.Logger) error {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL is not set")
	}

	ctx := context.Background()
	st, err := store.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer st.Close()

	after := abandonAfter()
	sweeper := derive.NewSweeper(st, movementGates(), after, logger)

	sum, err := sweeper.Run(ctx, time.Now().UTC())
	if err != nil {
		return err
	}
	// Always logged, including the all-zero case. RunPeriodically logs a
	// derivation pass only when it touched something, and CLAUDE.md records
	// what that cost: an unreachable window was indistinguishable from an idle
	// system for a whole demo. A sweep that found nothing and a sweep that
	// never looked must not look alike.
	logger.Info("sweep complete",
		"reopened", sum.Reopened,
		"working", sum.Working,
		"abandoned", sum.Abandoned,
		"closed", sum.Closed,
		"after_ms", after.Milliseconds(),
		"duration_ms", sum.Duration.Milliseconds(),
	)
	return nil
}

// run holds the real logic so that every failure path can return an error
// rather than calling os.Exit. Go idiom: main() stays trivial, which keeps the
// body testable and guarantees deferred cleanup actually runs — os.Exit skips
// deferred functions entirely.
func run(logger *slog.Logger) error {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL is not set")
	}

	st, err := store.New(context.Background(), dsn)
	if err != nil {
		return err
	}
	defer st.Close()

	writer := ingest.New(st, ingest.Config{
		BufferSize:    envInt("INGEST_BUFFER_SIZE", 1024),
		BatchSize:     envInt("INGEST_BATCH_SIZE", 500),
		FlushInterval: envDuration("INGEST_FLUSH_MS", 250*time.Millisecond),
		FlushTimeout:  envDuration("INGEST_FLUSH_TIMEOUT_MS", 10*time.Second),
	}, logger)

	// The writer's own context is independent of any request context, so that
	// cancelling in-flight requests never interrupts a flush mid-write.
	writerCtx, stopWriter := context.WithCancel(context.Background())
	defer stopWriter()
	go writer.Run(writerCtx)

	// Opt-in in-process derivation. Off unless DERIVE_INTERVAL_MS is set,
	// because in a multi-replica deployment every replica would run the same
	// pass. It exists so `npm run dev` shows live trips and reconciliation
	// without a second terminal or a scheduler.
	if interval := envDuration("DERIVE_INTERVAL_MS", 0); interval > 0 {
		lookback := envDuration("DERIVE_LOOKBACK_MS", 24*time.Hour)
		logger.Info("in-process derivation enabled",
			"interval_ms", interval.Milliseconds(), "lookback_ms", lookback.Milliseconds())
		go derive.NewRunner(st, deriveConfig(), logger).RunPeriodically(writerCtx, interval, lookback)
	}

	// Which corpus this process is about to serve, logged once at startup.
	//
	// The recurring failure mode in this project is a correct binary pointed at
	// the wrong thing, and until now nothing in the log said which database was
	// in use. See docs/adr/019-demo-data-isolation.md.
	//
	// Asked of the connection, never parsed out of the DSN. pgx lets a dbname
	// parameter override the URL path and takes the last of repeated keywords,
	// so a hand-rolled parser can confidently name a database nobody is writing
	// to — and ADR-019 hangs the simulator's contamination guard on this value.
	// It also means the password never passes through here: a value from
	// SELECT current_database() has never seen the DSN.
	//
	// On failure, "" — which /healthz reports as unknown and the simulator's
	// preflight treats as a refusal. That is the direction this must fail in.
	dbCtx, cancelDBName := context.WithTimeout(context.Background(), 5*time.Second)
	dbName, err := st.CurrentDatabase(dbCtx)
	cancelDBName()
	if err != nil {
		logger.Warn("could not determine which database is being served; "+
			"/healthz will report none and the simulator will refuse to write",
			"err", err)
		dbName = ""
	}
	logger.Info("serving database", "database", dbName)

	addr := ":" + envOr("PORT", "8080")
	srv := &http.Server{
		Addr: addr,
		Handler: api.NewServer(st, writer, logger, api.WithDatabaseName(dbName),
			api.WithMovementGates(movementGates()),
			api.WithAbandonAfter(abandonAfter())).Routes(),
		// Without these, a slow or hostile client can hold a connection open
		// indefinitely. net/http has no default timeouts, which is the single
		// most common way a Go service falls over in production.
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	// Serve in a goroutine so main can block on the shutdown signal instead.
	// The buffered channel matters: if ListenAndServe fails before anyone
	// reads from it, an unbuffered send would block that goroutine forever.
	serveErr := make(chan error, 1)
	go func() {
		logger.Info("listening", "addr", addr)
		serveErr <- srv.ListenAndServe()
	}()

	// signal.NotifyContext gives a context that cancels on SIGINT/SIGTERM —
	// the tidiest way to plumb "we are shutting down" through to everything
	// that already takes a context.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	select {
	case err := <-serveErr:
		// ErrServerClosed is the expected result of a graceful Shutdown, so it
		// is not a failure.
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
		logger.Info("shutdown signal received, draining")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(),
		envDuration("SHUTDOWN_TIMEOUT_MS", 10*time.Second))
	defer cancel()

	// Order matters. Stop accepting HTTP first so nothing new enters the
	// buffer, then drain what is already in it. Draining first would race
	// against requests still arriving.
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logger.Error("http shutdown", "err", err)
	}
	if err := writer.Shutdown(shutdownCtx); err != nil {
		logger.Error("ingest drain did not finish", "err", err)
	}

	logger.Info("shutdown complete", "ingest", writer.Stats())
	return nil
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return fallback
	}
	return n
}

// envDuration reads a value expressed in milliseconds. The _MS suffix on the
// variable names is the contract; storing a bare number keeps the .env readable
// without teaching every consumer Go's duration syntax.
func envDuration(key string, fallback time.Duration) time.Duration {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	ms, err := strconv.Atoi(v)
	// Negative is nonsense, but zero is meaningful: it is how the derivation
	// ticker is switched off explicitly rather than by omission.
	if err != nil || ms < 0 {
		return fallback
	}
	return time.Duration(ms) * time.Millisecond
}

func envFloat(key string, fallback float64) float64 {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || f <= 0 {
		return fallback
	}
	return f
}
