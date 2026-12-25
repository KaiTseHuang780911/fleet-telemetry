package derive

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// SweepStore is the slice of persistence the backstop needs, declared in the
// consumer so tests can satisfy it without a database.
type SweepStore interface {
	RefutedCloses(ctx context.Context, g store.MovementGates, after time.Duration) ([]store.RefutedClose, error)
	VehiclesDeclaredWorking(ctx context.Context, g store.MovementGates) ([]store.WorkingVehicle, error)
	InsertWorkerStatusEvents(ctx context.Context, events []store.WorkerStatusEvent) (int, error)
}

// Sweeper closes working periods nobody ended — ADR-014 §6.
//
// Separate from Runner, and deliberately so. Derivation is a REPLACE of a
// window: it recomputes everything in range from the position stream, and
// running it twice over the same window produces the same rows. The backstop is
// not that shape. It reads a state, decides something happened, and appends a
// record of the decision, which is why ADR-013's point 4 was cut from the gap
// rule rather than squeezed in. This is its successor.
type Sweeper struct {
	store  SweepStore
	gates  store.MovementGates
	after  time.Duration
	logger *slog.Logger
}

func NewSweeper(s SweepStore, gates store.MovementGates, after time.Duration, logger *slog.Logger) *Sweeper {
	return &Sweeper{store: s, gates: gates, after: after, logger: logger}
}

// SweepSummary reports what one pass did.
type SweepSummary struct {
	// Reopened is how many earlier closes this pass withdrew because evidence
	// that arrived late contradicts them.
	Reopened int
	// Working is every vehicle whose newest status is 'working'.
	Working int
	// Abandoned is how many of those had stopped producing evidence.
	Abandoned int
	// Closed is how many close events were genuinely new. It is below
	// Abandoned whenever a previous pass already closed the same period at the
	// same instant, which is the deterministic id doing its job rather than a
	// problem.
	Closed   int
	Duration time.Duration
}

// Run withdraws closes that late evidence contradicts, then closes every
// abandoned working period as of `now`.
//
// In that order, so a shift that was closed too early and has since genuinely
// ended is corrected in one pass: reopened at the old instant, then closed at
// the real last movement.
//
// `now` is a parameter rather than time.Now() so a test can place the horizon
// precisely, and so a backfill can be run against a past instant without the
// sweep deciding that every period since then is abandoned.
//
// Safe to run twice, and safe to run twice at once: every close carries a
// UUIDv5 over the vehicle and the closing instant, so a second pass collides on
// the primary key and ON CONFLICT (id) DO NOTHING absorbs it. No lock, no
// advisory lock, no leader election. ADR-014 §6 expected to need one because it
// expected an UPDATE; §3 had already made this an append-only log.
func (s *Sweeper) Run(ctx context.Context, now time.Time) (SweepSummary, error) {
	started := time.Now()
	var sum SweepSummary

	reopened, err := s.reopenRefuted(ctx)
	if err != nil {
		return sum, err
	}
	sum.Reopened = reopened

	working, err := s.store.VehiclesDeclaredWorking(ctx, s.gates)
	if err != nil {
		return sum, fmt.Errorf("list working vehicles: %w", err)
	}
	sum.Working = len(working)

	events := make([]store.WorkerStatusEvent, 0)
	for _, w := range working {
		if err := ctx.Err(); err != nil {
			return sum, err
		}
		if !w.Abandoned(now, s.after) {
			continue
		}
		sum.Abandoned++

		// Logged at Info, not Debug. This is the server overriding what a human
		// said about their own working day; it is the single most consequential
		// write in the system and it must never happen quietly.
		s.logger.Info("closing an abandoned working period",
			"vehicle_id", w.VehicleID,
			"declared_at", w.DeclaredAt,
			"last_moved_at", w.LastMovedAt,
			"last_reported_at", w.LastReportedAt,
			"closing_at", w.LastEvidence(),
			"idle_for", now.Sub(w.LastEvidence()).Round(time.Minute).String(),
			// Which of ADR-014 §6's two situations this is. Both close for the
			// same reason and they are not the same incident: one device went
			// silent, the other reported all day without moving.
			"silent", w.Silent(now, s.after),
		)
		events = append(events, w.AbandonEvent())
	}

	if len(events) > 0 {
		closed, err := s.store.InsertWorkerStatusEvents(ctx, events)
		if err != nil {
			return sum, fmt.Errorf("write %d close events: %w", len(events), err)
		}
		sum.Closed = closed
	}

	sum.Duration = time.Since(started)
	return sum, nil
}

// reopenRefuted withdraws every close that evidence now contradicts, and
// returns how many withdrawals were new.
func (s *Sweeper) reopenRefuted(ctx context.Context) (int, error) {
	refuted, err := s.store.RefutedCloses(ctx, s.gates, s.after)
	if err != nil {
		return 0, fmt.Errorf("list refuted closes: %w", err)
	}
	if len(refuted) == 0 {
		return 0, nil
	}

	events := make([]store.WorkerStatusEvent, 0, len(refuted))
	for _, r := range refuted {
		s.logger.Info("reopening a working period closed too early",
			"vehicle_id", r.VehicleID,
			"closed_at", r.ClosedAt,
			"evidence_at", r.EvidenceAt,
		)
		events = append(events, r.ReopenEvent())
	}

	n, err := s.store.InsertWorkerStatusEvents(ctx, events)
	if err != nil {
		return 0, fmt.Errorf("write %d reopen events: %w", len(events), err)
	}
	return n, nil
}
