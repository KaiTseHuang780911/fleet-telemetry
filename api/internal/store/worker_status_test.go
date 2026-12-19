package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

// base is a fixed instant so the clock-ordering tests read as arithmetic rather
// than as "whenever the suite ran".
var statusBase = time.Date(2026, 12, 19, 8, 0, 0, 0, time.UTC)

func statusEvent(vehicleID uuid.UUID, status string, recorded, received time.Time) WorkerStatusEvent {
	return WorkerStatusEvent{
		ID:         uuid.New(),
		VehicleID:  vehicleID,
		Status:     status,
		RecordedAt: recorded,
		ReceivedAt: received,
	}
}

func TestInsertWorkerStatusEventsIsIdempotent(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	vehicleID, err := s.VehicleIDForDevice(ctx, "device-status")
	if err != nil {
		t.Fatalf("resolve vehicle: %v", err)
	}

	ev := statusEvent(vehicleID, StatusWorking, statusBase, statusBase)

	first, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev})
	if err != nil {
		t.Fatalf("first insert: %v", err)
	}
	if first != 1 {
		t.Errorf("first insert reported %d new rows, want 1", first)
	}

	// The whole point of a client-generated id: a batch redelivered after a
	// timeout costs a conflict check and changes nothing.
	second, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev})
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if second != 0 {
		t.Errorf("replay reported %d new rows, want 0", second)
	}
}

// Duplicate ids inside ONE statement are the case that forces collapseByID on
// stop events, because ON CONFLICT DO UPDATE raises a cardinality violation.
// DO NOTHING does not, and this test is what lets worker status skip that
// collapse step rather than carrying it on faith.
func TestInsertWorkerStatusEventsToleratesDuplicateIDsWithinOneBatch(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	vehicleID, err := s.VehicleIDForDevice(ctx, "device-status")
	if err != nil {
		t.Fatalf("resolve vehicle: %v", err)
	}

	ev := statusEvent(vehicleID, StatusWorking, statusBase, statusBase)

	n, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev, ev, ev})
	if err != nil {
		t.Fatalf("insert with intra-batch duplicates: %v", err)
	}
	if n != 1 {
		t.Errorf("inserted %d rows from three copies of one id, want 1", n)
	}
}

func TestInsertWorkerStatusEventsEmptyIsNoop(t *testing.T) {
	s := testStore(t)

	n, err := s.InsertWorkerStatusEvents(context.Background(), nil)
	if err != nil {
		t.Fatalf("empty insert: %v", err)
	}
	if n != 0 {
		t.Errorf("empty insert reported %d rows", n)
	}
}

func TestWorkerStatusForDistinguishesItsThreeAnswers(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	// (1) No such vehicle.
	_, err := s.WorkerStatusFor(ctx, uuid.New())
	if !errors.Is(err, ErrVehicleNotFound) {
		t.Errorf("unknown vehicle gave %v, want ErrVehicleNotFound", err)
	}

	vehicleID, err := s.VehicleIDForDevice(ctx, "device-status")
	if err != nil {
		t.Fatalf("resolve vehicle: %v", err)
	}

	// (2) A vehicle that exists and has never declared a status. This is every
	// vehicle in the system before phase 7, so it is the common case rather
	// than the edge one.
	snap, err := s.WorkerStatusFor(ctx, vehicleID)
	if err != nil {
		t.Fatalf("status for a silent vehicle: %v", err)
	}
	if snap.Current != nil {
		t.Errorf("expected no current status, got %+v", snap.Current)
	}
	if snap.QueueDepth != nil || snap.QueueDepthAt != nil {
		t.Errorf("expected no sync state, got depth=%v at=%v", snap.QueueDepth, snap.QueueDepthAt)
	}

	// (3) A declared status.
	lat, lon := 49.2827, -123.1207
	ev := statusEvent(vehicleID, StatusWorking, statusBase, statusBase.Add(90*time.Second))
	ev.Lat, ev.Lon = &lat, &lon
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev}); err != nil {
		t.Fatalf("insert: %v", err)
	}

	snap, err = s.WorkerStatusFor(ctx, vehicleID)
	if err != nil {
		t.Fatalf("status after insert: %v", err)
	}
	if snap.Current == nil {
		t.Fatal("expected a current status")
	}
	if snap.Current.Status != StatusWorking {
		t.Errorf("status = %q, want %q", snap.Current.Status, StatusWorking)
	}
	if snap.Current.Lat == nil || *snap.Current.Lat != lat {
		t.Errorf("lat = %v, want %v", snap.Current.Lat, lat)
	}
	// The pair is what makes the position usable; a round trip that drops one
	// of them would pass a lat-only assertion.
	if snap.Current.Lon == nil || *snap.Current.Lon != lon {
		t.Errorf("lon = %v, want %v", snap.Current.Lon, lon)
	}
}

// The ordering rule, which is the one thing in this query that is easy to get
// wrong and impossible to notice: a late-draining outbox delivers an OLD
// transition AFTER a newer one. Ordering by received_at would let the stale
// row win simply by arriving second.
func TestWorkerStatusForOrdersByRecordedAtNotReceivedAt(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	vehicleID, err := s.VehicleIDForDevice(ctx, "device-status")
	if err != nil {
		t.Fatalf("resolve vehicle: %v", err)
	}

	// The worker went off shift at 17:00 and the device delivered it promptly.
	off := statusEvent(vehicleID, StatusOffShift, statusBase.Add(9*time.Hour), statusBase.Add(9*time.Hour))
	// A "working" transition from 08:00 that was stuck in the outbox all day
	// and only drained at 18:00 -- later in received_at, earlier in recorded_at.
	work := statusEvent(vehicleID, StatusWorking, statusBase, statusBase.Add(10*time.Hour))

	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{off, work}); err != nil {
		t.Fatalf("insert: %v", err)
	}

	snap, err := s.WorkerStatusFor(ctx, vehicleID)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if snap.Current == nil {
		t.Fatal("expected a current status")
	}
	if snap.Current.Status != StatusOffShift {
		t.Errorf("status = %q, want %q: the newest event by recorded_at must win, "+
			"not the last one to arrive", snap.Current.Status, StatusOffShift)
	}
}

func TestRecordDeviceSyncStateRoundTrips(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	vehicleID, err := s.VehicleIDForDevice(ctx, "device-status")
	if err != nil {
		t.Fatalf("resolve vehicle: %v", err)
	}

	at := statusBase.Add(6 * time.Hour)
	if err := s.RecordDeviceSyncState(ctx, vehicleID, 214, at); err != nil {
		t.Fatalf("record depth 214: %v", err)
	}

	snap, err := s.WorkerStatusFor(ctx, vehicleID)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if snap.QueueDepth == nil || *snap.QueueDepth != 214 {
		t.Fatalf("queue_depth = %v, want 214", snap.QueueDepth)
	}
	if snap.QueueDepthAt == nil || !snap.QueueDepthAt.Equal(at) {
		t.Errorf("queue_depth_at = %v, want %v", snap.QueueDepthAt, at)
	}

	// Zero is a real, meaningful depth -- it is what a drained queue reports,
	// and it is the only value that makes a timesheet settled. It must survive
	// the round trip as 0 rather than collapsing into "unknown".
	drained := at.Add(time.Hour)
	if err := s.RecordDeviceSyncState(ctx, vehicleID, 0, drained); err != nil {
		t.Fatalf("record depth 0: %v", err)
	}
	snap, err = s.WorkerStatusFor(ctx, vehicleID)
	if err != nil {
		t.Fatalf("status after drain: %v", err)
	}
	if snap.QueueDepth == nil {
		t.Fatal("a depth of 0 came back as nil; 0 and unknown are different answers")
	}
	if *snap.QueueDepth != 0 {
		t.Errorf("queue_depth = %d, want 0", *snap.QueueDepth)
	}
}
