package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Movement is ADR-014 §5: the server's own answer to "is this vehicle moving",
// read from the position stream with the stop detector's gates and no new
// constant. The cases that matter are the ones where it would disagree with the
// detector it is supposed to share its input with.

// testGates are the production gates with a horizon wide enough that a test's
// fixtures all fall inside it. Horizon-specific behaviour gets its own gates.
func testGates() MovementGates {
	return MovementGates{StillSpeedMps: 1, MaxAccuracyM: 50, Horizon: DefaultMovementHorizon}
}

// movedAt inserts one position with an explicit speed and accuracy.
func movedAt(
	t *testing.T, s *Store, ctx context.Context,
	vehicleID uuid.UUID, at time.Time, speedMps, accuracyM float32,
) {
	t.Helper()

	id, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid: %v", err)
	}
	speed, acc := speedMps, accuracyM
	p := Position{
		ReadingID:  id,
		VehicleID:  vehicleID,
		RecordedAt: at.UTC().Truncate(time.Millisecond),
		ReceivedAt: at.UTC().Truncate(time.Millisecond),
		Lat:        49.1,
		Lon:        -123.1,
		SpeedMPS:   &speed,
		AccuracyM:  &acc,
	}
	if _, err := s.InsertPositions(ctx, []Position{p}); err != nil {
		t.Fatalf("insert position: %v", err)
	}
}

func TestMovementForReportsTheNewestMovingFix(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	base := time.Now().UTC().Add(-6 * time.Hour).Truncate(time.Millisecond)

	movedAt(t, s, ctx, v, base, 12, 10)                   // driving
	movedAt(t, s, ctx, v, base.Add(time.Hour), 9, 10)     // still driving
	movedAt(t, s, ctx, v, base.Add(2*time.Hour), 0.2, 10) // parked
	movedAt(t, s, ctx, v, base.Add(3*time.Hour), 0.0, 10) // still parked

	got, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	if got.LastMovedAt == nil {
		t.Fatal("last_moved_at is nil for a vehicle that drove two hours ago")
	}
	// The newest *moving* fix, not the newest fix. A board that reported the
	// latter would say every parked vehicle had just moved.
	if !got.LastMovedAt.Equal(base.Add(time.Hour)) {
		t.Errorf("last_moved_at = %v, want %v", *got.LastMovedAt, base.Add(time.Hour))
	}
}

func TestMovementForTreatsTheStillSpeedGateAsTheDetectorDoes(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	at := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)

	// Exactly at the gate. `stationary` in derive/detect.go is `<= StillSpeedMps`,
	// so 1.0 m/s is stationary there and must be stationary here. A `>=` on this
	// side would make the two detectors disagree about a boundary sample, which
	// is the entire subject of ADR-012.
	movedAt(t, s, ctx, v, at, 1.0, 10)

	got, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	if got.LastMovedAt != nil {
		t.Errorf("last_moved_at = %v for a fix at exactly StillSpeedMps, want nil", *got.LastMovedAt)
	}
}

func TestMovementForIgnoresAFixTooInaccurateToAnchorAStop(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	at := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)

	// 373 m is the worst accuracy in the real corpus, and derivation drops such
	// samples outright. Letting one assert movement here would hold a working
	// period open on noise — the exact failure ADR-014 §6's backstop exists to
	// close.
	movedAt(t, s, ctx, v, at, 15, 373)

	got, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	if got.LastMovedAt != nil {
		t.Errorf("last_moved_at = %v for a 373 m fix, want nil", *got.LastMovedAt)
	}
}

func TestMovementForCountsAFixWithNoReportedSpeedAsStationary(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	at := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)

	// reportAt inserts without a speed. `stationary` in detect.go reads a nil
	// speed as stationary on purpose, so that a device which never reports
	// speed can still record a stop. The same reading has to hold here, or such
	// a device would look permanently in motion and never be swept.
	reportAt(t, s, ctx, v, at, 49.1, -123.1)

	got, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	if got.LastMovedAt != nil {
		t.Errorf("last_moved_at = %v for a fix with no speed, want nil", *got.LastMovedAt)
	}
}

func TestMovementForDoesNotLookPastTheHorizon(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")

	// Driving, but a week ago. This is the corpus's real pathological shape: a
	// vehicle that arrived on 2026-09-20 and has not moved since. Without the
	// horizon the query scans every fix it ever reported to find this one.
	movedAt(t, s, ctx, v, time.Now().UTC().Add(-7*24*time.Hour), 14, 10)
	movedAt(t, s, ctx, v, time.Now().UTC().Add(-time.Hour), 0.1, 10)

	got, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	if got.LastMovedAt != nil {
		t.Errorf("last_moved_at = %v, want nil — the horizon is %v", *got.LastMovedAt, DefaultMovementHorizon)
	}

	// Widen the horizon and the same data answers. Proves the nil above is the
	// horizon doing its job rather than the filters rejecting the fix.
	wide := testGates()
	wide.Horizon = 30 * 24 * time.Hour
	got, err = s.MovementFor(ctx, v, wide)
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	if got.LastMovedAt == nil {
		t.Error("last_moved_at is nil at a 30-day horizon for a fix 7 days old")
	}
}

func TestMovementForSeparatesNoSuchVehicleFromHasNotMoved(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")

	// Exists, never reported anything.
	got, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement for a silent vehicle: %v", err)
	}
	if got.LastMovedAt != nil {
		t.Error("last_moved_at is set for a vehicle with no positions")
	}

	// Does not exist. The sweep in ADR-014 §6 acts on this answer, so
	// conflating the two would have it close periods for vehicles that are not
	// there.
	if _, err := s.MovementFor(ctx, uuid.New(), testGates()); err != ErrVehicleNotFound {
		t.Errorf("err = %v, want ErrVehicleNotFound", err)
	}
}

func TestFleetLatestAndMovementForAgreeAboutTheSameVehicle(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	base := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Millisecond)

	movedAt(t, s, ctx, v, base, 11, 10)
	movedAt(t, s, ctx, v, base.Add(time.Hour), 0.3, 10)

	one, err := s.MovementFor(ctx, v, testGates())
	if err != nil {
		t.Fatalf("movement: %v", err)
	}
	fleet, err := s.LatestPerVehicle(ctx, testGates())
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	if len(fleet) != 1 {
		t.Fatalf("got %d vehicles, want 1", len(fleet))
	}

	// The two share movementLateralSQL verbatim, and this is what holds them to
	// it. Two queries that each decide what "moving" means are two detectors,
	// and the cost of that is what ADR-012 records.
	if one.LastMovedAt == nil || fleet[0].LastMovedAt == nil {
		t.Fatalf("one=%v board=%v, want both set", one.LastMovedAt, fleet[0].LastMovedAt)
	}
	if !one.LastMovedAt.Equal(*fleet[0].LastMovedAt) {
		t.Errorf("per-vehicle says %v, board says %v", *one.LastMovedAt, *fleet[0].LastMovedAt)
	}
}
