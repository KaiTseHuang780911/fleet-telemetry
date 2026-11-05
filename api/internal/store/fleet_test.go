package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// LatestPerVehicle backs the dispatch board, so the cases that matter are the
// ones that would make the board lie: showing a stale fix as current, hiding a
// vehicle that has not reported yet, or attributing one vehicle's position to
// another.

// reportAt inserts one position for a vehicle at a given time and returns it.
func reportAt(t *testing.T, s *Store, ctx context.Context, vehicleID uuid.UUID, at time.Time, lat, lon float64) Position {
	t.Helper()

	id, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid: %v", err)
	}
	p := Position{
		ReadingID:  id,
		VehicleID:  vehicleID,
		RecordedAt: at.UTC().Truncate(time.Millisecond),
		ReceivedAt: at.UTC().Truncate(time.Millisecond),
		Lat:        lat,
		Lon:        lon,
	}
	if _, err := s.InsertPositions(ctx, []Position{p}); err != nil {
		t.Fatalf("insert position: %v", err)
	}
	return p
}

// vehicleNamed registers a device and returns its vehicle id.
func vehicleNamed(t *testing.T, s *Store, ctx context.Context, externalID string) uuid.UUID {
	t.Helper()

	id, err := s.VehicleIDForDevice(ctx, externalID)
	if err != nil {
		t.Fatalf("resolve vehicle %q: %v", externalID, err)
	}
	return id
}

func TestFleetLatestReturnsTheNewestPositionNotAnArbitraryOne(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	base := time.Now().UTC().Add(-time.Hour)

	reportAt(t, s, ctx, v, base, 49.1, -123.1)
	newest := reportAt(t, s, ctx, v, base.Add(30*time.Minute), 49.3, -123.3)
	reportAt(t, s, ctx, v, base.Add(10*time.Minute), 49.2, -123.2)

	fleet, err := s.LatestPerVehicle(ctx)
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	if len(fleet) != 1 {
		t.Fatalf("got %d vehicles, want 1", len(fleet))
	}
	got := fleet[0]
	if got.Latest == nil {
		t.Fatal("latest is nil for a vehicle that has reported three times")
	}
	if got.Latest.ReadingID != newest.ReadingID {
		t.Errorf("latest reading_id = %s, want %s", got.Latest.ReadingID, newest.ReadingID)
	}
	// Inserted out of order on purpose: the newest by recorded_at must win,
	// not the newest by insertion.
	if !got.Latest.RecordedAt.Equal(newest.RecordedAt) {
		t.Errorf("latest recorded_at = %v, want %v", got.Latest.RecordedAt, newest.RecordedAt)
	}
	if got.LastReportedAt == nil || !got.LastReportedAt.Equal(newest.RecordedAt) {
		t.Errorf("last_reported_at = %v, want %v", got.LastReportedAt, newest.RecordedAt)
	}
}

func TestFleetLatestIncludesAVehicleThatHasNeverReported(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	vehicleNamed(t, s, ctx, "device-silent")

	fleet, err := s.LatestPerVehicle(ctx)
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	if len(fleet) != 1 {
		t.Fatalf("got %d vehicles, want 1 — a registered device with no fixes must still appear", len(fleet))
	}
	if fleet[0].Latest != nil {
		t.Errorf("latest = %+v, want nil for a vehicle with no positions", fleet[0].Latest)
	}
	if fleet[0].LastReportedAt != nil {
		t.Errorf("last_reported_at = %v, want nil", fleet[0].LastReportedAt)
	}
}

func TestFleetLatestOrdersMostRecentlyActiveFirstAndSilentLast(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	stale := vehicleNamed(t, s, ctx, "device-stale")
	fresh := vehicleNamed(t, s, ctx, "device-fresh")
	vehicleNamed(t, s, ctx, "device-silent")

	now := time.Now().UTC()
	reportAt(t, s, ctx, stale, now.Add(-6*time.Hour), 49.1, -123.1)
	reportAt(t, s, ctx, fresh, now.Add(-2*time.Minute), 49.2, -123.2)

	fleet, err := s.LatestPerVehicle(ctx)
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}

	want := []string{"device-fresh", "device-stale", "device-silent"}
	if len(fleet) != len(want) {
		t.Fatalf("got %d vehicles, want %d", len(fleet), len(want))
	}
	for i, externalID := range want {
		if fleet[i].ExternalID != externalID {
			t.Errorf("position %d is %q, want %q", i, fleet[i].ExternalID, externalID)
		}
	}
}

func TestFleetLatestDoesNotAttributeOneVehiclesPositionToAnother(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	a := vehicleNamed(t, s, ctx, "device-a")
	b := vehicleNamed(t, s, ctx, "device-b")

	now := time.Now().UTC()
	// b's fix is newer, so a naive query that forgets to correlate by vehicle
	// would hand b's position to both rows.
	wantA := reportAt(t, s, ctx, a, now.Add(-20*time.Minute), 49.1, -123.1)
	wantB := reportAt(t, s, ctx, b, now.Add(-1*time.Minute), 50.5, -120.5)

	fleet, err := s.LatestPerVehicle(ctx)
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}

	byExternal := make(map[string]FleetVehicle, len(fleet))
	for _, fv := range fleet {
		byExternal[fv.ExternalID] = fv
	}

	for _, tc := range []struct {
		externalID string
		want       Position
	}{
		{"device-a", wantA},
		{"device-b", wantB},
	} {
		got, ok := byExternal[tc.externalID]
		if !ok {
			t.Fatalf("%s missing from the fleet", tc.externalID)
		}
		if got.Latest == nil {
			t.Fatalf("%s has no latest position", tc.externalID)
		}
		if got.Latest.ReadingID != tc.want.ReadingID {
			t.Errorf("%s latest reading_id = %s, want %s", tc.externalID, got.Latest.ReadingID, tc.want.ReadingID)
		}
		if got.Latest.VehicleID != got.ID {
			t.Errorf("%s latest carries vehicle_id %s but the row is %s", tc.externalID, got.Latest.VehicleID, got.ID)
		}
	}
}

func TestFleetLatestOnAnEmptyFleetIsAnEmptySliceNotNil(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	fleet, err := s.LatestPerVehicle(ctx)
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	// Non-nil matters: the handler encodes this directly, and a JSON null
	// where the client expects an array is a needless client bug.
	if fleet == nil {
		t.Fatal("got nil, want an empty slice")
	}
	if len(fleet) != 0 {
		t.Fatalf("got %d vehicles, want 0", len(fleet))
	}
}
