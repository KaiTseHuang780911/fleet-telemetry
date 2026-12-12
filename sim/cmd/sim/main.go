// Command sim generates plausible vehicle telemetry and posts it to the ingest
// API.
//
// Each vehicle runs in its own goroutine and maintains its own outbound queue,
// mirroring how real devices behave: independent, concurrent, and holding
// readings locally until the server confirms it has them. That last property is
// what lets the simulator exercise the server's backpressure path honestly —
// on a 503 it backs off and retries rather than dropping data, exactly as the
// mobile client's SQLite queue will.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/KaiTseHuang780911/fleet-telemetry/internal/config"
	"github.com/KaiTseHuang780911/fleet-telemetry/internal/wire"
	"github.com/KaiTseHuang780911/fleet-telemetry/sim/internal/trace"
)

type counters struct {
	posted    atomic.Int64
	accepted  atomic.Int64
	rejected  atomic.Int64
	shed      atomic.Int64 // 503 responses
	failed    atomic.Int64 // transport or 5xx other than 503
	queueHigh atomic.Int64 // deepest a vehicle's local queue ever got
	stopsSent atomic.Int64
}

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	if err := config.LoadDotEnv(".env"); err != nil {
		logger.Warn("could not read .env", "err", err)
	}

	if err := run(logger); err != nil {
		logger.Error("simulator exited with error", "err", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	var (
		// Defaults to the DEMO port, not the real API's 8080. With no .env at
		// all — a fresh clone, a CI job — the compiled-in default must not
		// point at the corpus. See docs/adr/019-demo-data-isolation.md.
		//
		// Trimmed here, once, so the preflight and every POST build their URL
		// from the same base. checkTarget trims its own copy and post() did
		// not, so SIM_API_URL with a trailing slash passed the database guard
		// and then 404'd every batch on //v1/telemetry.
		apiURL    = strings.TrimSuffix(envOr("SIM_API_URL", "http://localhost:8090"), "/")
		vehicles  = envInt("SIM_VEHICLES", 10)
		seed      = int64(envInt("SIM_SEED", 42))
		tick      = time.Duration(envInt("SIM_TICK_MS", 1000)) * time.Millisecond
		batchSize = envInt("SIM_BATCH_SIZE", 10)

		// Simulated time need not run at wall-clock speed.
		//
		// At scale 1 the simulator produces one second of history per second,
		// which makes generating enough data to see a stop — let alone enough
		// to reconcile — a matter of hours. A higher scale advances the
		// simulated clock faster per tick, so a few real minutes yield a full
		// working day of fleet activity.
		//
		// Backfill starts the simulated clock in the past. That is both what
		// makes accelerated time legitimate (timestamps stay behind the
		// server's clock rather than running into the future, which the server
		// rightly rejects) and a faithful reproduction of a device draining an
		// offline backlog.
		timeScale = float64(envInt("SIM_TIME_SCALE", 1))
		backfill  = time.Duration(envInt("SIM_BACKFILL_MS", 0)) * time.Millisecond

		// Which corpus this simulator is permitted to write to. See the
		// preflight below and docs/adr/019-demo-data-isolation.md.
		allowDatabase = envOr("SIM_ALLOW_DATABASE", "fleet_demo")
	)

	logger.Info("starting simulator",
		"api", apiURL, "vehicles", vehicles, "seed", seed,
		"tick_ms", tick.Milliseconds(), "batch_size", batchSize,
		"time_scale", timeScale, "backfill_ms", backfill.Milliseconds(),
		"allow_database", allowDatabase)

	preflightClient := &http.Client{Timeout: 5 * time.Second}
	if err := checkTarget(preflightClient, apiURL, allowDatabase); err != nil {
		return err
	}

	fleet := trace.NewFleet(trace.Config{Seed: seed, Vehicles: vehicles})

	client := &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			// Every vehicle posts concurrently. The default of 2 idle
			// connections per host would serialise them behind a tiny pool and
			// make the simulator, rather than the server, the bottleneck.
			MaxIdleConns:        vehicles * 2,
			MaxIdleConnsPerHost: vehicles * 2,
			IdleConnTimeout:     90 * time.Second,
		},
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var (
		wg    sync.WaitGroup
		stats counters
	)

	for _, v := range fleet.Vehicles() {
		wg.Add(1)
		go func(v *trace.Vehicle) {
			defer wg.Done()
			runVehicle(ctx, v, client, apiURL, tick, batchSize, timeScale, backfill, &stats, logger)
		}(v)
	}

	// Periodic summary so a long run is observable without reading every line.
	go reportPeriodically(ctx, &stats, logger)

	<-ctx.Done()
	logger.Info("shutdown signal received, stopping vehicles")
	wg.Wait()

	logger.Info("simulator stopped",
		"posted", stats.posted.Load(),
		"accepted", stats.accepted.Load(),
		"rejected", stats.rejected.Load(),
		"shed_503", stats.shed.Load(),
		"failed", stats.failed.Load(),
		"stop_events_sent", stats.stopsSent.Load(),
		"max_queue_depth", stats.queueHigh.Load())
	return nil
}

func runVehicle(
	ctx context.Context,
	v *trace.Vehicle,
	client *http.Client,
	apiURL string,
	tick time.Duration,
	batchSize int,
	timeScale float64,
	backfill time.Duration,
	stats *counters,
	logger *slog.Logger,
) {
	// Each vehicle's own generator, so backoff jitter stays deterministic per
	// vehicle and does not depend on scheduling order.
	rng := rand.New(rand.NewSource(int64(len(v.DeviceID)) + int64(v.DeviceID[len(v.DeviceID)-1])))

	// Stagger startup so ten vehicles do not post in lockstep forever after.
	select {
	case <-time.After(time.Duration(rng.Int63n(int64(tick)))):
	case <-ctx.Done():
		return
	}

	ticker := time.NewTicker(tick)
	defer ticker.Stop()

	// The simulated clock, which advances by simDT on every tick regardless of
	// how long the tick actually took in real time.
	simNow := time.Now().UTC().Add(-backfill)
	simDT := time.Duration(float64(tick) * timeScale)

	// The device's local queue. Readings stay here until the server accepts
	// them — this is the simulator's stand-in for the SQLite offline queue.
	queue := make([]wire.Reading, 0, batchSize*4)
	// Stop events queue alongside the readings and ride the same request. They
	// are only cleared when the server takes the batch, so a shed or failed
	// post keeps them exactly like the readings.
	stopQueue := make([]wire.StopEvent, 0, 8)

	for {
		select {
		case <-ctx.Done():
			// Deliberately does not attempt a final flush. A device losing
			// power does not get to drain its queue either, and pretending
			// otherwise would hide exactly the data-loss question the offline
			// queue exists to answer.
			return

		case <-ticker.C:
			// Never let the simulated clock overtake the server's. Readings
			// from the future are refused by design, and silently generating
			// rejected data would look like a working simulator producing
			// nothing.
			if wall := time.Now().UTC(); simNow.After(wall) {
				simNow = wall
			}

			queue = append(queue, v.Tick(simNow, simDT))
			stopQueue = append(stopQueue, v.TakeStopEvents()...)
			simNow = simNow.Add(simDT)

			if depth := int64(len(queue)); depth > stats.queueHigh.Load() {
				stats.queueHigh.Store(depth)
			}
			if len(queue) < batchSize {
				continue
			}

			accepted, rejected, retryAfter, err := post(ctx, client, apiURL, v.DeviceID, queue, stopQueue)
			switch {
			case err != nil:
				stats.failed.Add(1)
				logger.Warn("post failed, will retry", "device", v.DeviceID, "queued", len(queue), "err", err)
				// Readings stay queued.

			case retryAfter > 0:
				// Server shed load. Hold everything and back off — with jitter,
				// so that every vehicle does not return at the same instant and
				// recreate the overload.
				stats.shed.Add(1)
				jitter := time.Duration(rng.Int63n(int64(retryAfter / 2)))
				select {
				case <-time.After(retryAfter + jitter):
				case <-ctx.Done():
					return
				}

			default:
				stats.posted.Add(1)
				stats.stopsSent.Add(int64(len(stopQueue)))
				stats.accepted.Add(int64(accepted))
				stats.rejected.Add(int64(len(rejected)))
				if len(rejected) > 0 {
					// The server named readings it will never accept. Dropping
					// them is the whole point of partial acceptance: keeping
					// them would block this queue forever.
					logger.Warn("server rejected readings, dropping them",
						"device", v.DeviceID, "count", len(rejected), "first_reason", rejected[0].Reason)
				}
				queue = queue[:0]
				stopQueue = stopQueue[:0]
			}
		}
	}
}

// post sends a batch and reports what happened. A non-zero retryAfter means the
// server shed load and the batch must be retried.
func post(
	ctx context.Context,
	client *http.Client,
	apiURL, deviceID string,
	readings []wire.Reading,
	stops []wire.StopEvent,
) (accepted int, rejected []wire.Rejection, retryAfter time.Duration, err error) {
	body, err := json.Marshal(wire.Batch{
		DeviceID:   deviceID,
		SentAt:     time.Now().UTC(),
		Readings:   readings,
		StopEvents: stops,
	})
	if err != nil {
		return 0, nil, 0, fmt.Errorf("encode batch: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiURL+"/v1/telemetry", bytes.NewReader(body))
	if err != nil {
		return 0, nil, 0, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return 0, nil, 0, err
		}
		return 0, nil, 0, fmt.Errorf("post batch: %w", err)
	}
	defer func() {
		_ = resp.Body.Close()
	}()

	if resp.StatusCode == http.StatusServiceUnavailable {
		wait := 2 * time.Second
		if v := resp.Header.Get("Retry-After"); v != "" {
			if secs, convErr := strconv.Atoi(v); convErr == nil && secs > 0 {
				wait = time.Duration(secs) * time.Second
			}
		}
		return 0, nil, wait, nil
	}

	if resp.StatusCode != http.StatusAccepted {
		return 0, nil, 0, fmt.Errorf("unexpected status %d", resp.StatusCode)
	}

	var out wire.IngestResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return 0, nil, 0, fmt.Errorf("decode response: %w", err)
	}
	// Reported together: both kinds are things the server will never accept and
	// the client must drop, and the caller treats them identically.
	return out.Accepted, append(out.Rejected, out.RejectedStops...), 0, nil
}

func reportPeriodically(ctx context.Context, stats *counters, logger *slog.Logger) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			logger.Info("progress",
				"batches", stats.posted.Load(),
				"readings_accepted", stats.accepted.Load(),
				"readings_rejected", stats.rejected.Load(),
				"shed_503", stats.shed.Load(),
				"failed", stats.failed.Load(),
				"stop_events_sent", stats.stopsSent.Load(),
				"max_queue_depth", stats.queueHigh.Load())
		}
	}
}

// checkTarget refuses to run against any corpus but the permitted one.
//
// The simulator has no database connection of its own — it posts to an API and
// writes wherever that API happens to point. Nothing in the request says
// "synthetic", the vehicles table has no column to mark it, and a simulated
// reading carries a plausible accuracy, so it does not even have the accidental
// tell (accuracy_m IS NULL) that made the 1,500 stray debug rows removable on
// 2026-10-31. Contamination here is permanent.
//
// So the check is a precondition, not a warning: a mismatch returns an error
// and nothing is posted. It fails closed on every uncertainty — an API too old
// to report its database, an unreachable one, a malformed reply — because the
// cost of a false stop is retyping one environment variable and the cost of a
// false go is the corpus this project's headline numbers come from.
func checkTarget(client *http.Client, apiURL, allowDatabase string) error {
	req, err := http.NewRequest(http.MethodGet, strings.TrimSuffix(apiURL, "/")+"/healthz", nil)
	if err != nil {
		return fmt.Errorf("building preflight request for %s: %w", apiURL, err)
	}

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("preflight to %s failed (is the demo API running?): %w", apiURL, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("preflight to %s returned %d, refusing to post", apiURL, resp.StatusCode)
	}

	var health struct {
		Database string `json:"database"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		return fmt.Errorf("preflight response from %s is not JSON: %w", apiURL, err)
	}

	if health.Database == "" {
		return fmt.Errorf(
			"%s did not report a database name, so the simulator cannot tell which corpus it would write to; "+
				"this API predates docs/adr/019 — rebuild it", apiURL)
	}

	if health.Database != allowDatabase {
		return fmt.Errorf(
			"refusing to run: %s is serving database %q but SIM_ALLOW_DATABASE is %q. "+
				"Simulated readings cannot be distinguished from real ones once written. "+
				"Start the demo API (npm run demo:api) or set SIM_ALLOW_DATABASE=%s deliberately",
			apiURL, health.Database, allowDatabase, health.Database)
	}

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
