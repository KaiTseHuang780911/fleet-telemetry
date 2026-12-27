// Package api wires HTTP routes onto the ingest pipeline and the store.
package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"

	// derive, for its default gates only. ADR-014 §5 makes the movement
	// thresholds the detector's own, so the honest import is the package that
	// owns them rather than a second literal copy here. No cycle: derive
	// imports store, and nothing imports api.
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/derive"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/ingest"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// Enqueuer is the part of the ingest writer the HTTP layer depends on.
type Enqueuer interface {
	Enqueue(positions []store.Position) bool
	Stats() ingest.Stats
}

// Store is the read side the handlers need.
type Store interface {
	Ping(ctx context.Context) error
	ListVehicles(ctx context.Context) ([]store.Vehicle, error)
	ListTripsForVehicle(ctx context.Context, vehicleID uuid.UUID, from, to time.Time) ([]store.Trip, error)
	ListStopEvents(ctx context.Context, vehicleID uuid.UUID, from, to time.Time, source string) ([]store.StopEvent, error)
	ListPositions(ctx context.Context, vehicleID uuid.UUID, from, to time.Time, limit int) (store.PositionPage, error)
	ListActiveDays(ctx context.Context, vehicleID uuid.UUID, tz string, limit int) ([]store.ActiveDay, error)
	VehicleIDForDevice(ctx context.Context, externalID string) (uuid.UUID, error)
	InsertClientStopEvents(ctx context.Context, events []store.StopEvent) (int, error)
	InsertWorkerStatusEvents(ctx context.Context, events []store.WorkerStatusEvent) (int, error)
	RecordDeviceSyncState(ctx context.Context, vehicleID uuid.UUID, depth int, at time.Time) error
	WorkerStatusFor(ctx context.Context, vehicleID uuid.UUID) (store.WorkerStatusSnapshot, error)
	CloseIsRefuted(ctx context.Context, vehicleID uuid.UUID, closedAt time.Time, g store.MovementGates, after time.Duration) (bool, error)
	SummariseReconciliation(ctx context.Context, from, to time.Time) (store.ReconciliationSummary, error)
	DetailReconciliation(ctx context.Context, from, to time.Time, limit int) (store.ReconciliationDetail, error)
	LatestPerVehicle(ctx context.Context, g store.MovementGates) ([]store.FleetVehicle, error)
	MovementFor(ctx context.Context, vehicleID uuid.UUID, g store.MovementGates) (store.Movement, error)
}

// Server holds handler dependencies.
type Server struct {
	store  Store
	writer Enqueuer
	logger *slog.Logger

	// databaseName is reported by /healthz so a client can refuse to write to
	// the wrong corpus. Empty when the caller did not supply one, which is the
	// honest answer for the tests that construct a Server over a stub store.
	// See docs/adr/019-demo-data-isolation.md.
	databaseName string

	// movement is the gate set every movement read uses. It must equal the
	// derivation config's StillSpeedMps and MaxAccuracyM — ADR-014 §5 forbids a
	// new constant here, and ADR-012 is the record of what a second set costs.
	// WithMovementGates is how main.go passes derivation's own values in.
	movement store.MovementGates

	// abandonAfter is the backstop's horizon, needed to tell whether a close is
	// already disproved. It must be the sweep's own value.
	abandonAfter time.Duration
}

// Option customises a Server at construction.
//
// Go idiom (functional options): a variadic list of functions that mutate the
// value being built. It exists because Go has no optional or named parameters,
// so the alternatives are a constructor per combination or a config struct that
// every caller must fill in. Adding an option here does not touch a single
// existing NewServer call — which is the whole point, and why this pattern is
// everywhere in Go's own ecosystem (http.Server aside, see grpc.DialOption).
type Option func(*Server)

// WithDatabaseName tells the server which database it is serving, so /healthz
// can report it.
func WithDatabaseName(name string) Option {
	return func(s *Server) { s.databaseName = name }
}

// WithMovementGates sets the thresholds movement reads apply. Omitted, the
// server falls back to the same defaults derivation uses, so a caller that
// forgets gets the correct answer rather than a zero-valued one — a zero
// StillSpeedMps would report every stationary fix as movement, and a zero
// horizon would report none at all.
func WithMovementGates(g store.MovementGates) Option {
	return func(s *Server) { s.movement = g }
}

// WithAbandonAfter sets the backstop horizon. Omitted, it is the sweep's default.
func WithAbandonAfter(d time.Duration) Option {
	return func(s *Server) { s.abandonAfter = d }
}

func NewServer(s Store, w Enqueuer, logger *slog.Logger, opts ...Option) *Server {
	srv := &Server{
		store:  s,
		writer: w,
		logger: logger,
		// Defaults, overridable by WithMovementGates. Read from
		// derive.DefaultConfig rather than written as 1 and 50 here: ADR-014 §5
		// says moving status introduces no new constant, and a literal in this
		// file would be exactly that — a second copy, free to drift, that no
		// test comparing the two configs would ever see.
		movement: store.MovementGates{
			StillSpeedMps: derive.DefaultConfig().StillSpeedMps,
			MaxAccuracyM:  derive.DefaultConfig().MaxAccuracyM,
			Horizon:       store.DefaultMovementHorizon,
		},
		abandonAfter: store.DefaultAbandonAfter,
	}
	for _, opt := range opts {
		opt(srv)
	}
	return srv
}

// Routes builds the router.
//
// chi arrives here rather than in Phase 0 because this is the first route with
// a path parameter — /v1/vehicles/{id}/trips. Until then net/http's ServeMux
// was genuinely sufficient.
func (s *Server) Routes() http.Handler {
	r := chi.NewRouter()

	r.Use(middleware.RequestID)
	// Deliberately NOT middleware.RealIP. It rewrites r.RemoteAddr from
	// X-Forwarded-For / X-Real-IP whether or not the infrastructure in front of
	// us actually sets them, so any client can forge its apparent source
	// address (GHSA-3fxj-6jh8-hvhx). Nothing here uses the client IP, so it was
	// pure attack surface. If rate limiting ever needs it, the header must be
	// parsed against a known trusted-proxy list rather than believed.
	//
	// A panic in one handler must not take the process down and lose every
	// batch currently buffered in the writer. CLAUDE.md forbids panics in
	// request paths; this is the belt to that braces.
	r.Use(middleware.Recoverer)
	r.Use(s.requestLogger)

	r.Get("/healthz", s.handleHealthz)
	r.Get("/readyz", s.handleReadyz)

	r.Route("/v1", func(r chi.Router) {
		r.Post("/telemetry", s.handleTelemetry)
		r.Get("/vehicles", s.handleListVehicles)
		r.Get("/vehicles/{id}/trips", s.handleVehicleTrips)
		r.Get("/vehicles/{id}/stops", s.handleVehicleStops)
		r.Get("/vehicles/{id}/positions", s.handleVehiclePositions)
		r.Get("/vehicles/{id}/days", s.handleVehicleDays)
		r.Get("/vehicles/{id}/status", s.handleVehicleStatus)
		r.Get("/reconciliation", s.handleReconciliation)
		r.Get("/reconciliation/matches", s.handleReconciliationDetail)
		r.Get("/fleet/latest", s.handleFleetLatest)
	})

	return r
}

func (s *Server) requestLogger(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ww := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		next.ServeHTTP(ww, r)

		// Ingest is high-frequency; logging every accepted batch at info level
		// would drown everything else. Successful telemetry posts log at debug,
		// everything else at info.
		level := slog.LevelInfo
		if r.URL.Path == "/v1/telemetry" && ww.Status() < 400 {
			level = slog.LevelDebug
		}
		s.logger.Log(r.Context(), level, "request",
			"method", r.Method,
			"path", r.URL.Path,
			"status", ww.Status(),
			"bytes", ww.BytesWritten(),
			"duration_ms", time.Since(start).Milliseconds(),
			"request_id", middleware.GetReqID(r.Context()),
		)
	})
}

type errorBody struct {
	Error string `json:"error"`
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	// The status and headers are already committed by the time encoding can
	// fail, so there is nothing useful left to say to the client. Swallowing it
	// here rather than pretending otherwise.
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, errorBody{Error: msg})
}
