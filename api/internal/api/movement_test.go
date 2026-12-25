package api

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/derive"
	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// Moving status, ADR-014 §5, as the HTTP layer serves it.
//
// The store tests prove the query is right. These prove the handler hands it
// the gates it is supposed to — a zero-valued MovementGates would report every
// stationary fix as movement and look entirely plausible doing it, because the
// shape of the response would be identical.

func TestVehicleStatusServesMovementBesideTheDeclaredStatus(t *testing.T) {
	moved := time.Now().UTC().Add(-90 * time.Minute).Truncate(time.Second)
	st := &fakeStore{lastMovedAt: &moved}
	st.snapshot = store.WorkerStatusSnapshot{
		Current: &store.WorkerStatusEvent{
			Status:     store.StatusWorking,
			RecordedAt: time.Now().UTC().Add(-8 * time.Hour),
			ReceivedAt: time.Now().UTC().Add(-8 * time.Hour),
		},
	}
	h := newTestServer(t, st, &fakeWriter{accept: true})

	rec := getStatus(t, h, uuid.New().String())
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	var body WorkerStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.LastMovedAt == nil {
		t.Fatal("last_moved_at is nil, want the store's value")
	}
	if !body.LastMovedAt.Equal(moved) {
		t.Errorf("last_moved_at = %v, want %v", *body.LastMovedAt, moved)
	}
	// Both axes in one response. "Working and has not moved in 90 minutes" is a
	// statement neither axis makes alone, and ADR-014 §6 acts on exactly that
	// conjunction.
	if body.Current == nil || body.Current.Status != store.StatusWorking {
		t.Errorf("current = %v, want the declared status alongside movement", body.Current)
	}
}

func TestVehicleStatusPublishesTheHorizonSoANullCanBeRead(t *testing.T) {
	st := &fakeStore{} // lastMovedAt nil: has not moved inside the horizon
	h := newTestServer(t, st, &fakeWriter{accept: true})

	rec := getStatus(t, h, uuid.New().String())

	var body WorkerStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.LastMovedAt != nil {
		t.Errorf("last_moved_at = %v, want null", *body.LastMovedAt)
	}
	// Without this a null is uninterpretable: "has not moved" means nothing
	// without "...within this much time", and a client left to guess would
	// hard-code 48 h and be silently wrong the day it changes.
	want := int64(store.DefaultMovementHorizon.Seconds())
	if body.MovementHorizonS != want {
		t.Errorf("movement_horizon_s = %d, want %d", body.MovementHorizonS, want)
	}
}

func TestMovementReadsUseDerivationsGatesNotAZeroValue(t *testing.T) {
	st := &fakeStore{}
	h := newTestServer(t, st, &fakeWriter{accept: true})

	getStatus(t, h, uuid.New().String())

	if len(st.movementGates) != 1 {
		t.Fatalf("MovementFor called %d times, want 1", len(st.movementGates))
	}
	got := st.movementGates[0]

	// The failure this catches is silent. A zero StillSpeedMps passes every
	// sample above 0 m/s as movement, so a parked vehicle whose GPS jitters at
	// 0.3 m/s reads as travelling and the backstop never fires. The response
	// shape is identical either way, so only this assertion sees it.
	cfg := derive.DefaultConfig()
	if got.StillSpeedMps != cfg.StillSpeedMps {
		t.Errorf("StillSpeedMps = %v, want derivation's %v", got.StillSpeedMps, cfg.StillSpeedMps)
	}
	if got.MaxAccuracyM != cfg.MaxAccuracyM {
		t.Errorf("MaxAccuracyM = %v, want derivation's %v", got.MaxAccuracyM, cfg.MaxAccuracyM)
	}
	// A zero horizon is the opposite failure and just as quiet: every vehicle
	// reports nil, so the whole fleet looks permanently parked.
	if got.Horizon <= 0 {
		t.Errorf("Horizon = %v, want a positive default", got.Horizon)
	}
}

func TestWithMovementGatesOverridesTheDefaults(t *testing.T) {
	st := &fakeStore{}
	want := store.MovementGates{StillSpeedMps: 2.5, MaxAccuracyM: 80, Horizon: 3 * time.Hour}
	h := NewServer(st, &fakeWriter{accept: true}, discardLogger(), WithMovementGates(want)).Routes()

	getStatus(t, h, uuid.New().String())

	if len(st.movementGates) != 1 {
		t.Fatalf("MovementFor called %d times, want 1", len(st.movementGates))
	}
	// main.go is the only caller that sets these, from deriveConfig(), so this
	// is the seam where a DERIVE_STILL_SPEED_MPS override reaches the API.
	if st.movementGates[0] != want {
		t.Errorf("gates = %+v, want %+v", st.movementGates[0], want)
	}
}
