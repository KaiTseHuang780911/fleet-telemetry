package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Derivation's abandon horizon reads received_at, so SamplesForDerivation has
// to return it. Nothing else in the service reads that column on this path,
// which is exactly why it can be missing from the SELECT while every unit test
// of Detect passes: the fixtures set the field by hand and the query does not.
//
// A zero ReceivedAt is not a harmless default here. ADR-013's amendment closes
// an open stop once the newest received_at is older than StopAbandonAfter, and
// the zero time is older than everything — so an unselected column would stamp
// an invented departure on every open stop in the fleet, which is the defect
// the amendment exists to remove.
//
// Needs a real Postgres; testStore skips without TEST_DATABASE_URL.
func TestSamplesForDerivationReturnsTheServerReceiveTime(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	vehicleID, err := s.VehicleIDForDevice(ctx, "device-received-at")
	if err != nil {
		t.Fatalf("resolve vehicle: %v", err)
	}

	// A drained offline queue, which is the case that matters: recorded two
	// hours ago by the device, stored a minute ago by the server. Truncated to
	// microseconds because that is Postgres' timestamptz resolution — a
	// nanosecond-precision Go time would not compare equal after a round trip.
	now := time.Now().UTC().Truncate(time.Microsecond)
	recorded := now.Add(-2 * time.Hour)
	received := now.Add(-time.Minute)

	positions := []Position{
		{
			ReadingID:  uuid.New(),
			VehicleID:  vehicleID,
			RecordedAt: recorded,
			ReceivedAt: received,
			Lat:        49.2827,
			Lon:        -123.1207,
		},
		{
			ReadingID:  uuid.New(),
			VehicleID:  vehicleID,
			RecordedAt: recorded.Add(30 * time.Second),
			ReceivedAt: received,
			Lat:        49.2827,
			Lon:        -123.1207,
		},
	}
	if _, err := s.InsertPositions(ctx, positions); err != nil {
		t.Fatalf("insert positions: %v", err)
	}

	got, err := s.SamplesForDerivation(ctx, vehicleID, recorded.Add(-time.Hour), now)
	if err != nil {
		t.Fatalf("SamplesForDerivation: %v", err)
	}
	if len(got) != len(positions) {
		t.Fatalf("got %d samples, want %d", len(got), len(positions))
	}

	for i, sm := range got {
		if sm.ReceivedAt.IsZero() {
			t.Errorf("sample %d has a zero ReceivedAt; the query must select received_at (ADR-013)", i)
			continue
		}
		if !sm.ReceivedAt.Equal(received) {
			t.Errorf("sample %d ReceivedAt = %v, want %v", i, sm.ReceivedAt.UTC(), received)
		}
		// The two clocks must stay distinct through the round trip. Returning
		// recorded_at in both fields would satisfy every assertion above
		// except this one, and would reintroduce the defect silently.
		if !sm.ReceivedAt.After(sm.RecordedAt) {
			t.Errorf("sample %d ReceivedAt %v is not after RecordedAt %v; this backlog was stored long after it was recorded",
				i, sm.ReceivedAt.UTC(), sm.RecordedAt.UTC())
		}
	}
}
