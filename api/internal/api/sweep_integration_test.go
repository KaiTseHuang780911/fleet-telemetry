package api_test

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/derive"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// The whole pass against the real table, replaying what was found in 7e: a
// worker nine hours out of coverage is closed, and then the outbox delivers a
// day of driving.
//
// Here rather than beside the Sweeper because this package has its own test
// database: the store tests truncate theirs mid-run. See pipelineDSN.
func TestSweepCorrectsItselfWhenTheOutboxDrains(t *testing.T) {
	ctx := context.Background()
	st := pipelineStore(t)
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))

	v, err := st.VehicleIDForDevice(ctx, "device-offline")
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	start := time.Now().UTC().Add(-24 * time.Hour).Truncate(time.Millisecond)
	speed, acc := float32(13), float32(10)
	drive := func(at time.Time) {
		t.Helper()
		if _, err := st.InsertPositions(ctx, []store.Position{{
			ReadingID: uuid.New(), VehicleID: v, RecordedAt: at, ReceivedAt: time.Now().UTC(),
			Lat: 49.1, Lon: -123.1, SpeedMPS: &speed, AccuracyM: &acc,
		}}); err != nil {
			t.Fatalf("insert position: %v", err)
		}
	}
	status := func() store.WorkerStatusEvent {
		t.Helper()
		snap, err := st.WorkerStatusFor(ctx, v)
		if err != nil || snap.Current == nil {
			t.Fatalf("status: %v (%v)", snap.Current, err)
		}
		return *snap.Current
	}

	gates := store.MovementGates{StillSpeedMps: 1, MaxAccuracyM: 50, Horizon: store.DefaultMovementHorizon}
	sweeper := derive.NewSweeper(st, gates, store.DefaultAbandonAfter, quiet)
	sweep := func(at time.Time) {
		t.Helper()
		if _, err := sweeper.Run(ctx, at); err != nil {
			t.Fatalf("sweep: %v", err)
		}
	}

	if _, err := st.InsertWorkerStatusEvents(ctx, []store.WorkerStatusEvent{{
		ID: uuid.New(), VehicleID: v, Status: store.StatusWorking, RecordedAt: start, ReceivedAt: start,
	}}); err != nil {
		t.Fatalf("declare: %v", err)
	}
	drive(start.Add(time.Hour))

	// Out of coverage since. The server has seen nothing for nine hours.
	sweep(start.Add(10 * time.Hour))
	if got := status(); got.Status != store.StatusOffShift || !got.RecordedAt.Equal(start.Add(time.Hour)) {
		t.Fatalf("after silence: %s at %v, want off_shift at the last movement", got.Status, got.RecordedAt)
	}

	for h := 2; h <= 9; h++ {
		drive(start.Add(time.Duration(h) * time.Hour))
	}

	// Disproved but not withdrawn yet. A reply sent now must not mention it.
	if refuted, err := st.CloseIsRefuted(ctx, v, start.Add(time.Hour), gates, store.DefaultAbandonAfter); err != nil || !refuted {
		t.Errorf("close refuted = %v (%v), want true", refuted, err)
	}

	sweep(start.Add(10*time.Hour + time.Minute))
	if got := status(); got.Status != store.StatusWorking {
		t.Fatalf("after the outbox drained: %s, want working", got.Status)
	}

	// And they did then forget to end the shift, so it closes at the real end.
	sweep(start.Add(18 * time.Hour))
	if got := status(); got.Status != store.StatusOffShift || !got.RecordedAt.Equal(start.Add(9*time.Hour)) {
		t.Errorf("finally: %s at %v, want off_shift at %v", got.Status, got.RecordedAt, start.Add(9*time.Hour))
	}
}

// Monday's forgotten shift, end to end: the sweep closes it, Tuesday's first
// upload says so, and pressing Start work settles it.
func TestAPhoneIsToldItsForgottenShiftWasClosed(t *testing.T) {
	ctx := context.Background()
	st := pipelineStore(t)
	h := newHarness(t, st)
	const device = "device-forgot"

	v, err := st.VehicleIDForDevice(ctx, device)
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	declare := func(status string, at time.Time) {
		t.Helper()
		if _, err := st.InsertWorkerStatusEvents(ctx, []store.WorkerStatusEvent{{
			ID: uuid.New(), VehicleID: v, Status: status, RecordedAt: at, ReceivedAt: at,
		}}); err != nil {
			t.Fatalf("declare %s: %v", status, err)
		}
	}
	now := time.Now().UTC().Truncate(time.Millisecond)
	monday := now.Add(-24 * time.Hour)
	declare(store.StatusWorking, monday)

	if _, resp := h.post(t, device, 1); resp.ServerStatus != nil {
		t.Fatalf("told %+v before anything was closed", *resp.ServerStatus)
	}

	gates := store.MovementGates{StillSpeedMps: 1, MaxAccuracyM: 50, Horizon: store.DefaultMovementHorizon}
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))
	if _, err := derive.NewSweeper(st, gates, store.DefaultAbandonAfter, quiet).Run(ctx, now); err != nil {
		t.Fatalf("sweep: %v", err)
	}

	_, resp := h.post(t, device, 1)
	if resp.ServerStatus == nil || resp.ServerStatus.Status != store.StatusOffShift ||
		!resp.ServerStatus.RecordedAt.Equal(monday) {
		t.Fatalf("told %+v, want off_shift at %v", resp.ServerStatus, monday)
	}

	declare(store.StatusWorking, now)
	if _, resp := h.post(t, device, 1); resp.ServerStatus != nil {
		t.Errorf("told %+v after the worker started again, want nothing", *resp.ServerStatus)
	}
}
