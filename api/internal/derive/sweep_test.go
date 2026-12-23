package derive

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// The sweep as a whole — ADR-014 §6. The decision logic is tested in
// store/abandon_test.go and the SQL in store/abandon_query_test.go; what is
// left here is the pass itself: who it closes, who it leaves alone, and that it
// writes nothing at all when it has nothing to say.

type fakeSweepStore struct {
	refuted   []store.RefutedClose
	working   []store.WorkingVehicle
	listErr   error
	insertErr error

	// seen is every id already written, so the fake reproduces the real
	// table's ON CONFLICT DO NOTHING rather than counting blindly.
	seen     map[uuid.UUID]bool
	inserted []store.WorkerStatusEvent
	calls    int
}

func (f *fakeSweepStore) RefutedCloses(context.Context, store.MovementGates, time.Duration) ([]store.RefutedClose, error) {
	return f.refuted, nil
}

func (f *fakeSweepStore) VehiclesDeclaredWorking(context.Context, store.MovementGates) ([]store.WorkingVehicle, error) {
	if f.listErr != nil {
		return nil, f.listErr
	}
	return f.working, nil
}

func (f *fakeSweepStore) InsertWorkerStatusEvents(_ context.Context, events []store.WorkerStatusEvent) (int, error) {
	f.calls++
	if f.insertErr != nil {
		return 0, f.insertErr
	}
	if f.seen == nil {
		f.seen = map[uuid.UUID]bool{}
	}
	n := 0
	for _, e := range events {
		f.inserted = append(f.inserted, e)
		if !f.seen[e.ID] {
			f.seen[e.ID] = true
			n++
		}
	}
	return n, nil
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func workingSince(declared time.Time, lastMoved *time.Time) store.WorkingVehicle {
	return store.WorkingVehicle{
		VehicleID:   uuid.New(),
		DeclaredAt:  declared,
		LastMovedAt: lastMoved,
	}
}

func TestSweepClosesOnlyTheAbandoned(t *testing.T) {
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, time.UTC)
	movedRecently := now.Add(-30 * time.Minute)
	movedThisMorning := now.Add(-11 * time.Hour)

	st := &fakeSweepStore{working: []store.WorkingVehicle{
		workingSince(now.Add(-12*time.Hour), &movedRecently),
		workingSince(now.Add(-12*time.Hour), &movedThisMorning),
		workingSince(now.Add(-12*time.Hour), nil),
	}}

	sum, err := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger()).Run(context.Background(), now)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}

	if sum.Working != 3 {
		t.Errorf("working = %d, want 3", sum.Working)
	}
	// Two of the three: the one still driving half an hour ago keeps its
	// period. A false positive here closes a working day out from under
	// somebody who is working.
	if sum.Abandoned != 2 || sum.Closed != 2 {
		t.Errorf("abandoned = %d, closed = %d, want 2 and 2", sum.Abandoned, sum.Closed)
	}
	for _, ev := range st.inserted {
		if ev.Status != store.StatusOffShift || ev.Source != store.SourceServer {
			t.Errorf("wrote %q from %q, want %q from %q",
				ev.Status, ev.Source, store.StatusOffShift, store.SourceServer)
		}
	}
}

func TestSweepWritesNothingWhenNothingIsAbandoned(t *testing.T) {
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, time.UTC)
	recent := now.Add(-5 * time.Minute)
	st := &fakeSweepStore{working: []store.WorkingVehicle{workingSince(now.Add(-6*time.Hour), &recent)}}

	sum, err := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger()).Run(context.Background(), now)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}
	if sum.Closed != 0 {
		t.Errorf("closed = %d, want 0", sum.Closed)
	}
	// Not merely "inserted nothing" — did not call the write at all. An empty
	// INSERT on every scheduled run is pure WAL for no reason, and the same
	// instinct that made ReplaceDerived's rewrite-every-pass worth a note in
	// CLAUDE.md.
	if st.calls != 0 {
		t.Errorf("called the writer %d times with nothing to write, want 0", st.calls)
	}
}

func TestSweepIsIdempotentAcrossRuns(t *testing.T) {
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, time.UTC)
	moved := now.Add(-11 * time.Hour)
	st := &fakeSweepStore{working: []store.WorkingVehicle{workingSince(now.Add(-12*time.Hour), &moved)}}
	sweeper := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger())

	first, err := sweeper.Run(context.Background(), now)
	if err != nil {
		t.Fatalf("first sweep: %v", err)
	}
	if first.Closed != 1 {
		t.Fatalf("first sweep closed %d, want 1", first.Closed)
	}

	// The real store would have stopped returning this vehicle, but a
	// concurrent second sweeper reads the same snapshot before either writes.
	// That is the case ADR-014 §6 thought needed a lock, and the deterministic
	// id is why it does not.
	second, err := sweeper.Run(context.Background(), now.Add(time.Hour))
	if err != nil {
		t.Fatalf("second sweep: %v", err)
	}
	if second.Abandoned != 1 {
		t.Errorf("second sweep saw %d abandoned, want 1 — the fake still returns it", second.Abandoned)
	}
	if second.Closed != 0 {
		t.Errorf("second sweep closed %d, want 0 — the id should have collided", second.Closed)
	}
	// Both passes computed the same id from the same evidence, an hour apart.
	// If the close were stamped with the sweep's own clock instead of the last
	// evidence, these would differ and the period would be closed twice.
	if len(st.inserted) != 2 || st.inserted[0].ID != st.inserted[1].ID {
		t.Errorf("ids %v, want two identical", st.inserted)
	}
}

func TestSweepReportsAFailedWriteRatherThanClaimingSuccess(t *testing.T) {
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, time.UTC)
	st := &fakeSweepStore{
		working:   []store.WorkingVehicle{workingSince(now.Add(-12*time.Hour), nil)},
		insertErr: errors.New("connection reset"),
	}

	_, err := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger()).Run(context.Background(), now)
	if err == nil {
		t.Fatal("sweep reported success after the write failed")
	}
	// Unlike derivation, which logs a per-vehicle failure and carries on: a
	// derivation pass that skipped a vehicle recomputes it next time, whereas a
	// close that silently did not happen leaves a working period open and
	// nothing ever says so.
	if !errors.Is(err, st.insertErr) {
		t.Errorf("err = %v, want it to wrap %v", err, st.insertErr)
	}
}

func TestSweepStopsOnACancelledContext(t *testing.T) {
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, time.UTC)
	st := &fakeSweepStore{working: []store.WorkingVehicle{
		workingSince(now.Add(-12*time.Hour), nil),
		workingSince(now.Add(-12*time.Hour), nil),
	}}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger()).Run(ctx, now)
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	// Nothing written. A sweep interrupted by SIGTERM must not leave half a
	// fleet closed, and since the whole batch goes in one insert at the end,
	// stopping early means stopping cleanly.
	if len(st.inserted) != 0 {
		t.Errorf("wrote %d events after cancellation, want 0", len(st.inserted))
	}
}

func TestSweepReopensBeforeItCloses(t *testing.T) {
	now := time.Date(2026, 12, 22, 20, 0, 0, 0, time.UTC)
	moved := now.Add(-9 * time.Hour)
	v := workingSince(now.Add(-14*time.Hour), &moved)
	st := &fakeSweepStore{
		refuted: []store.RefutedClose{{VehicleID: v.VehicleID, ClosedAt: v.DeclaredAt, EvidenceAt: moved}},
		working: []store.WorkingVehicle{v},
	}

	sum, err := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger()).Run(context.Background(), now)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}
	if sum.Reopened != 1 || sum.Closed != 1 {
		t.Fatalf("reopened %d and closed %d, want 1 and 1", sum.Reopened, sum.Closed)
	}
	// Order matters: closing first would act on a vehicle list that does not yet
	// know the earlier close was wrong.
	if st.inserted[0].Status != store.StatusWorking || st.inserted[1].Status != store.StatusOffShift {
		t.Errorf("wrote %q then %q, want working then off_shift", st.inserted[0].Status, st.inserted[1].Status)
	}
}

func TestSweepReportsAFailedReopen(t *testing.T) {
	st := &fakeSweepStore{
		refuted:   []store.RefutedClose{{VehicleID: uuid.New(), ClosedAt: time.Now()}},
		insertErr: errors.New("connection reset"),
	}
	_, err := NewSweeper(st, store.MovementGates{}, store.DefaultAbandonAfter, quietLogger()).Run(context.Background(), time.Now())
	if !errors.Is(err, st.insertErr) {
		t.Errorf("err = %v, want it to wrap %v", err, st.insertErr)
	}
}
