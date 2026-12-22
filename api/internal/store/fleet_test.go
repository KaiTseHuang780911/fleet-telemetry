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

	fleet, err := s.LatestPerVehicle(ctx, testGates())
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

	fleet, err := s.LatestPerVehicle(ctx, testGates())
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

	fleet, err := s.LatestPerVehicle(ctx, testGates())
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

	fleet, err := s.LatestPerVehicle(ctx, testGates())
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

	fleet, err := s.LatestPerVehicle(ctx, testGates())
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

// The worker-status half of the board, slice 7c. A dispatcher looking at a
// silent vehicle needs to know whether the worker declared that silence, and
// these are the cases that would make the board answer wrongly.

func TestFleetLatestLeavesWorkerStatusNilWhenNoneWasDeclared(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	reportAt(t, s, ctx, v, time.Now().UTC().Add(-time.Hour), 49.1, -123.1)

	fleet, err := s.LatestPerVehicle(ctx, testGates())
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	if len(fleet) != 1 {
		t.Fatalf("got %d vehicles, want 1", len(fleet))
	}
	// Every vehicle registered before phase 7 is in this state, so it is the
	// common case rather than the edge one. Nil, not the empty string: the
	// dashboard distinguishes "has not declared" from any declared value, and
	// "" would be a fifth status nothing handles.
	if fleet[0].WorkerStatus != nil {
		t.Errorf("worker_status = %q, want nil for a vehicle that never declared one", *fleet[0].WorkerStatus)
	}
	if fleet[0].WorkerStatusAt != nil {
		t.Errorf("worker_status_at = %v, want nil", *fleet[0].WorkerStatusAt)
	}
}

func TestFleetLatestReportsTheNewestDeclaredStatus(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	base := time.Now().UTC().Add(-4 * time.Hour).Truncate(time.Millisecond)

	// A whole shift, declared in order.
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{
		statusEvent(v, StatusWorking, base, base),
		statusEvent(v, StatusOnBreak, base.Add(2*time.Hour), base.Add(2*time.Hour)),
		statusEvent(v, StatusOffShift, base.Add(3*time.Hour), base.Add(3*time.Hour)),
	}); err != nil {
		t.Fatalf("insert status events: %v", err)
	}

	fleet, err := s.LatestPerVehicle(ctx, testGates())
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	if len(fleet) != 1 {
		t.Fatalf("got %d vehicles, want 1", len(fleet))
	}
	got := fleet[0]
	if got.WorkerStatus == nil {
		t.Fatal("worker_status is nil after three declarations")
	}
	if *got.WorkerStatus != StatusOffShift {
		t.Errorf("worker_status = %q, want %q", *got.WorkerStatus, StatusOffShift)
	}
	if got.WorkerStatusAt == nil {
		t.Fatal("worker_status_at is nil alongside a non-nil status")
	}
	if !got.WorkerStatusAt.Equal(base.Add(3 * time.Hour)) {
		t.Errorf("worker_status_at = %v, want %v", *got.WorkerStatusAt, base.Add(3*time.Hour))
	}
	// The vehicle has never sent a position, and the status must not have
	// quietly turned the LEFT join on positions into something that hides it.
	if got.Latest != nil {
		t.Error("latest is set for a vehicle that only ever declared a status")
	}
}

func TestFleetLatestOrdersWorkerStatusByRecordedAtNotReceivedAt(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	v := vehicleNamed(t, s, ctx, "device-a")
	base := time.Now().UTC().Add(-8 * time.Hour).Truncate(time.Millisecond)

	// The outbox drained out of order. The worker went on break at base and off
	// shift an hour later, but the on-break event sat in SQLite and arrived
	// last. Arrival order therefore says on_break is newest; the worker says
	// off_shift is. The worker is right.
	//
	// The two orderings have to disagree here or the test proves nothing — an
	// earlier draft had received_at ranking them the same way as recorded_at,
	// so it would have passed against either column.
	onBreak := statusEvent(v, StatusOnBreak, base, base.Add(7*time.Hour))
	offShift := statusEvent(v, StatusOffShift, base.Add(time.Hour), base.Add(2*time.Hour))
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{onBreak, offShift}); err != nil {
		t.Fatalf("insert status events: %v", err)
	}

	fleet, err := s.LatestPerVehicle(ctx, testGates())
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}
	if len(fleet) != 1 {
		t.Fatalf("got %d vehicles, want 1", len(fleet))
	}
	// This is the same rule WorkerStatusFor holds, and it has to be the same
	// one: the board and the vehicle's own status endpoint disagreeing about a
	// late drain is worse than either being wrong alone.
	got := fleet[0].WorkerStatus
	if got == nil {
		t.Fatalf("worker_status is nil, want %q", StatusOffShift)
	}
	if *got != StatusOffShift {
		t.Errorf("worker_status = %q, want %q — ordered by received_at instead of recorded_at?", *got, StatusOffShift)
	}
}

func TestFleetLatestDoesNotAttributeOneWorkersStatusToAnother(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	a := vehicleNamed(t, s, ctx, "device-a")
	// Registered and silent, which is the row that must stay clean.
	vehicleNamed(t, s, ctx, "device-b")
	at := time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond)

	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{
		statusEvent(a, StatusPrivacy, at, at),
	}); err != nil {
		t.Fatalf("insert status events: %v", err)
	}

	fleet, err := s.LatestPerVehicle(ctx, testGates())
	if err != nil {
		t.Fatalf("latest per vehicle: %v", err)
	}

	byExternal := make(map[string]FleetVehicle, len(fleet))
	for _, fv := range fleet {
		byExternal[fv.ExternalID] = fv
	}

	// The lateral correlates on v.id. If that ever breaks, privacy mode leaks
	// across the fleet — one worker's declaration greying out somebody else's
	// row is the worst possible failure of a screen built to answer "who is
	// actually working".
	declared := byExternal["device-a"].WorkerStatus
	if declared == nil {
		t.Errorf("device-a worker_status is nil, want %q", StatusPrivacy)
	} else if *declared != StatusPrivacy {
		t.Errorf("device-a worker_status = %q, want %q", *declared, StatusPrivacy)
	}
	if got := byExternal["device-b"].WorkerStatus; got != nil {
		t.Errorf("device-b worker_status = %q, want nil — it declared nothing", *got)
	}
}
