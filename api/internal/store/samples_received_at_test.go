package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// received_at is carried on Sample for the deferred abandon sweep — the one
// that will close stops on vehicles the server has stopped hearing from, cut
// out of ADR-013 with point 4 on 2026-12-11 and to be designed alongside
// ADR-014's 8 h shift backstop. Plumbed ahead of its consumer deliberately:
// the column is free, the query change is three lines, and the sweep needs
// both.
//
// Which is precisely why this test exists. No production code reads
// Sample.ReceivedAt today, so dropping received_at from the SELECT in
// SamplesForDerivation would break nothing visible and no unit test of Detect
// would notice — those fixtures set the field by hand. This is the only thing
// standing between the column and a silent regression, and it pins the
// property the sweep will depend on: the two clocks stay distinct, with
// received_at strictly after recorded_at for a drained backlog.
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
		// except this one, and a sweep reading it would then measure the
		// device's silence on the device's own clock — the exact mistake that
		// got ADR-013's first attempt at the horizon amended away.
		if !sm.ReceivedAt.After(sm.RecordedAt) {
			t.Errorf("sample %d ReceivedAt %v is not after RecordedAt %v; this backlog was stored long after it was recorded",
				i, sm.ReceivedAt.UTC(), sm.RecordedAt.UTC())
		}
	}
}
