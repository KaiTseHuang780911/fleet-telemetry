package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// VehiclesDeclaredWorking is what decides who the backstop even looks at. A
// vehicle wrongly included gets a human's working day closed by a machine; one
// wrongly excluded is the 232.6 h problem left in place.

func declare(
	t *testing.T, s *Store, ctx context.Context,
	vehicleID uuid.UUID, status string, recorded time.Time,
) {
	t.Helper()
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{
		statusEvent(vehicleID, status, recorded, recorded),
	}); err != nil {
		t.Fatalf("declare %s: %v", status, err)
	}
}

func TestVehiclesDeclaredWorkingSelectsOnlyTheCurrentlyWorking(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-10 * time.Hour).Truncate(time.Millisecond)

	stillWorking := vehicleNamed(t, s, ctx, "device-a")
	declare(t, s, ctx, stillWorking, StatusWorking, base)

	// Declared working and then went off shift like a diligent human. Closing
	// this again would write a second off_shift over a period already ended.
	wentHome := vehicleNamed(t, s, ctx, "device-b")
	declare(t, s, ctx, wentHome, StatusWorking, base)
	declare(t, s, ctx, wentHome, StatusOffShift, base.Add(8*time.Hour))

	// On break, which is not working. The ADR's three axes are independent and
	// the backstop is about one of them.
	onBreak := vehicleNamed(t, s, ctx, "device-c")
	declare(t, s, ctx, onBreak, StatusWorking, base)
	declare(t, s, ctx, onBreak, StatusOnBreak, base.Add(4*time.Hour))

	// Never declared anything, which is every vehicle before phase 7.
	vehicleNamed(t, s, ctx, "device-d")

	got, err := s.VehiclesDeclaredWorking(ctx, testGates())
	if err != nil {
		t.Fatalf("working vehicles: %v", err)
	}
	if len(got) != 1 {
		ids := make([]string, len(got))
		for i, w := range got {
			ids[i] = w.VehicleID.String()
		}
		t.Fatalf("got %d working vehicles %v, want only device-a", len(got), ids)
	}
	if got[0].VehicleID != stillWorking {
		t.Errorf("selected %s, want %s", got[0].VehicleID, stillWorking)
	}
	if !got[0].DeclaredAt.Equal(base) {
		t.Errorf("declared_at = %v, want %v", got[0].DeclaredAt, base)
	}
}

func TestVehiclesDeclaredWorkingIgnoresEvidenceFromBeforeTheDeclaration(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-10 * time.Hour).Truncate(time.Millisecond)

	v := vehicleNamed(t, s, ctx, "device-a")

	// Yesterday's commute, before today's shift started.
	movedAt(t, s, ctx, v, base.Add(-3*time.Hour), 14, 10)
	declare(t, s, ctx, v, StatusWorking, base)

	got, err := s.VehiclesDeclaredWorking(ctx, testGates())
	if err != nil {
		t.Fatalf("working vehicles: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("got %d working vehicles, want 1", len(got))
	}
	// Counting it would hold today's period open on yesterday's evidence, and
	// the error compounds: every shift would inherit the previous one's last
	// movement.
	if got[0].LastMovedAt != nil {
		t.Errorf("last_moved_at = %v, want nil — that movement predates the declaration", *got[0].LastMovedAt)
	}
	if got[0].LastReportedAt != nil {
		t.Errorf("last_reported_at = %v, want nil", *got[0].LastReportedAt)
	}
}

func TestVehiclesDeclaredWorkingSeparatesSilenceFromStationaryReporting(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-12 * time.Hour).Truncate(time.Millisecond)

	// Went quiet: drove, then nothing at all.
	silent := vehicleNamed(t, s, ctx, "device-a")
	declare(t, s, ctx, silent, StatusWorking, base)
	movedAt(t, s, ctx, silent, base.Add(time.Hour), 13, 10)

	// Kept talking, stopped moving. ADR-014 §6's second trigger.
	parked := vehicleNamed(t, s, ctx, "device-b")
	declare(t, s, ctx, parked, StatusWorking, base)
	movedAt(t, s, ctx, parked, base.Add(time.Hour), 13, 10)
	movedAt(t, s, ctx, parked, base.Add(11*time.Hour), 0.2, 10)

	got, err := s.VehiclesDeclaredWorking(ctx, testGates())
	if err != nil {
		t.Fatalf("working vehicles: %v", err)
	}
	byID := map[uuid.UUID]WorkingVehicle{}
	for _, w := range got {
		byID[w.VehicleID] = w
	}

	// Both close for the same reason and they are not the same incident. The
	// sweep logs which, and it can only do that because these two fields move
	// independently.
	if w := byID[silent]; w.LastMovedAt == nil || w.LastReportedAt == nil {
		t.Fatalf("silent vehicle: moved=%v reported=%v, want both set", w.LastMovedAt, w.LastReportedAt)
	} else if !w.LastMovedAt.Equal(*w.LastReportedAt) {
		t.Errorf("silent vehicle: last moved %v but last reported %v — it sent nothing after moving",
			*w.LastMovedAt, *w.LastReportedAt)
	}

	w := byID[parked]
	if w.LastMovedAt == nil || w.LastReportedAt == nil {
		t.Fatalf("parked vehicle: moved=%v reported=%v, want both set", w.LastMovedAt, w.LastReportedAt)
	}
	if !w.LastMovedAt.Before(*w.LastReportedAt) {
		t.Errorf("parked vehicle: last moved %v, last reported %v — want the report to be later",
			*w.LastMovedAt, *w.LastReportedAt)
	}
	// And the evidence anchor is the movement, so the close lands at 10 hours
	// ago rather than at the newest report.
	if !w.LastEvidence().Equal(base.Add(time.Hour)) {
		t.Errorf("last evidence = %v, want the last movement %v", w.LastEvidence(), base.Add(time.Hour))
	}
}

func TestClosingAnAbandonedPeriodIsIdempotentAgainstTheRealTable(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-12 * time.Hour).Truncate(time.Millisecond)

	v := vehicleNamed(t, s, ctx, "device-a")
	declare(t, s, ctx, v, StatusWorking, base)
	movedAt(t, s, ctx, v, base.Add(time.Hour), 13, 10)

	working, err := s.VehiclesDeclaredWorking(ctx, testGates())
	if err != nil {
		t.Fatalf("working vehicles: %v", err)
	}
	if len(working) != 1 {
		t.Fatalf("got %d working vehicles, want 1", len(working))
	}
	ev := working[0].AbandonEvent()

	first, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev})
	if err != nil {
		t.Fatalf("first close: %v", err)
	}
	if first != 1 {
		t.Fatalf("first close inserted %d rows, want 1", first)
	}

	// The claim ADR-014 §6 said needed a lock. It does not: the id is a UUIDv5
	// over the vehicle and the closing instant, so a second pass collides on
	// the primary key and ON CONFLICT (id) DO NOTHING absorbs it.
	second, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev})
	if err != nil {
		t.Fatalf("second close: %v", err)
	}
	if second != 0 {
		t.Errorf("second close inserted %d rows, want 0 — the sweep is not idempotent", second)
	}

	// And the vehicle is no longer a candidate, so a third pass finds nothing
	// to do at all rather than relying on the conflict every time.
	after, err := s.VehiclesDeclaredWorking(ctx, testGates())
	if err != nil {
		t.Fatalf("working vehicles after close: %v", err)
	}
	if len(after) != 0 {
		t.Errorf("got %d working vehicles after closing, want 0", len(after))
	}
}

func TestAServerCloseIsStoredAsTheServersAndNotTheWorkers(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-12 * time.Hour).Truncate(time.Millisecond)

	v := vehicleNamed(t, s, ctx, "device-a")
	declare(t, s, ctx, v, StatusWorking, base)
	movedAt(t, s, ctx, v, base.Add(time.Hour), 13, 10)

	working, _ := s.VehiclesDeclaredWorking(ctx, testGates())
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{working[0].AbandonEvent()}); err != nil {
		t.Fatalf("close: %v", err)
	}

	snap, err := s.WorkerStatusFor(ctx, v)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if snap.Current == nil {
		t.Fatal("no current status after closing")
	}
	if snap.Current.Status != StatusOffShift {
		t.Errorf("status = %q, want %q", snap.Current.Status, StatusOffShift)
	}
	// The whole reason migration 00003 exists. Without this the inference is
	// stored in the same shape as a button press and a timesheet bills a guess
	// as a claim.
	if snap.Current.Source != SourceServer {
		t.Errorf("source = %q, want %q", snap.Current.Source, SourceServer)
	}

	// And the worker's own declaration kept its own authorship, untouched.
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{
		statusEvent(v, StatusWorking, base.Add(20*time.Hour), base.Add(20*time.Hour)),
	}); err != nil {
		t.Fatalf("re-declare: %v", err)
	}
	snap, err = s.WorkerStatusFor(ctx, v)
	if err != nil {
		t.Fatalf("status after re-declaring: %v", err)
	}
	if snap.Current.Source != SourceWorker {
		t.Errorf("source = %q after the worker declared again, want %q", snap.Current.Source, SourceWorker)
	}
}

func TestTheReducerPrefersALaterArrivalWhenTwoEventsClaimOneInstant(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-12 * time.Hour).Truncate(time.Millisecond)

	v := vehicleNamed(t, s, ctx, "device-a")

	// A worker who declared working and never moved is closed at the
	// declaration's own timestamp, so these two events claim the same instant.
	// ADR-014 §3 says "the latest event by recorded_at" and leaves the tie
	// undefined; without the received_at tiebreak the reducer picks arbitrarily
	// and the sweep appears to have done nothing, intermittently.
	declare(t, s, ctx, v, StatusWorking, base)

	close := WorkerStatusEvent{
		ID:         uuid.New(),
		VehicleID:  v,
		Status:     StatusOffShift,
		RecordedAt: base,
		ReceivedAt: base.Add(9 * time.Hour),
		Source:     SourceServer,
	}
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{close}); err != nil {
		t.Fatalf("close: %v", err)
	}

	snap, err := s.WorkerStatusFor(ctx, v)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if snap.Current.Status != StatusOffShift {
		t.Errorf("status = %q, want %q — of two events claiming one moment, the one learned later wins",
			snap.Current.Status, StatusOffShift)
	}
}

// RefutedCloses decides which of the server's own closes to take back. Too
// eager and yesterday's forgotten shift swallows today; too shy and a worker
// who was only offline stays closed.
func TestRefutedCloses(t *testing.T) {
	const after = DefaultAbandonAfter

	for _, tc := range []struct {
		name string
		// late adds whatever arrived after the close, given the closing instant.
		late func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time)
		want bool
	}{
		{"nothing arrived", func(*testing.T, *Store, context.Context, uuid.UUID, time.Time) {}, false},
		{"movement inside the horizon", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			movedAt(t, s, ctx, v, closed.Add(time.Hour), 13, 10)
		}, true},
		{"reports without movement", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			movedAt(t, s, ctx, v, closed.Add(time.Hour), 0.2, 10)
		}, false},
		{"movement too inaccurate to count", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			movedAt(t, s, ctx, v, closed.Add(time.Hour), 13, 300)
		}, false},
		{"driving in the next morning", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			movedAt(t, s, ctx, v, closed.Add(15*time.Hour), 13, 10)
		}, false},
		// Abandoned closes at >= the horizon, so evidence exactly there agrees
		// with the close. Counting it would reopen and reclose forever.
		{"movement exactly at the horizon", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			movedAt(t, s, ctx, v, closed.Add(after), 13, 10)
		}, false},
		{"a button press inside the horizon", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			declare(t, s, ctx, v, StatusOffShift, closed.Add(3*time.Hour))
		}, true},
		{"a button press the next day", func(t *testing.T, s *Store, ctx context.Context, v uuid.UUID, closed time.Time) {
			declare(t, s, ctx, v, StatusOffShift, closed.Add(16*time.Hour))
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := testStore(t)
			ctx := context.Background()
			base := time.Now().UTC().Add(-48 * time.Hour).Truncate(time.Millisecond)
			closed := base.Add(time.Hour)

			v := vehicleNamed(t, s, ctx, "device-a")
			declare(t, s, ctx, v, StatusWorking, base)
			movedAt(t, s, ctx, v, closed, 13, 10)
			ev := WorkingVehicle{VehicleID: v, DeclaredAt: base, LastMovedAt: &closed}.AbandonEvent()
			if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev}); err != nil {
				t.Fatalf("close: %v", err)
			}
			// Another vehicle driving inside the same window must not count.
			movedAt(t, s, ctx, vehicleNamed(t, s, ctx, "device-b"), closed.Add(time.Hour), 13, 10)

			tc.late(t, s, ctx, v, closed)

			got, err := s.RefutedCloses(ctx, testGates(), after)
			if err != nil {
				t.Fatalf("refuted closes: %v", err)
			}
			if (len(got) == 1) != tc.want || len(got) > 1 {
				t.Fatalf("refuted = %v, want refuted=%v", got, tc.want)
			}
			if !tc.want {
				return
			}
			if got[0].VehicleID != v || !got[0].ClosedAt.Equal(closed) {
				t.Errorf("got %+v, want vehicle %s closed at %v", got[0], v, closed)
			}

			// Once withdrawn it is settled, or every sweep would withdraw it again.
			if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{got[0].ReopenEvent()}); err != nil {
				t.Fatalf("reopen: %v", err)
			}
			again, err := s.RefutedCloses(ctx, testGates(), after)
			if err != nil {
				t.Fatalf("refuted closes after reopening: %v", err)
			}
			if len(again) != 0 {
				t.Errorf("still refuted after reopening: %v", again)
			}
		})
	}
}

// The board already reads correctly here, because the worker's own off_shift is
// newest. The history does not, and a timesheet reads the history.
func TestARefutedCloseIsWithdrawnEvenBehindANewerStatus(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	base := time.Now().UTC().Add(-48 * time.Hour).Truncate(time.Millisecond)

	v := vehicleNamed(t, s, ctx, "device-a")
	declare(t, s, ctx, v, StatusWorking, base)
	ev := WorkingVehicle{VehicleID: v, DeclaredAt: base}.AbandonEvent()
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{ev}); err != nil {
		t.Fatalf("close: %v", err)
	}
	movedAt(t, s, ctx, v, base.Add(2*time.Hour), 13, 10)
	declare(t, s, ctx, v, StatusOffShift, base.Add(9*time.Hour))

	got, err := s.RefutedCloses(ctx, testGates(), DefaultAbandonAfter)
	if err != nil {
		t.Fatalf("refuted closes: %v", err)
	}
	if len(got) != 1 || !got[0].EvidenceAt.Equal(base.Add(2*time.Hour)) {
		t.Fatalf("got %v, want one close refuted by the movement at +2h", got)
	}
	if _, err := s.InsertWorkerStatusEvents(ctx, []WorkerStatusEvent{got[0].ReopenEvent()}); err != nil {
		t.Fatalf("reopen: %v", err)
	}
	// The worker's word still stands as the current status.
	snap, err := s.WorkerStatusFor(ctx, v)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if snap.Current.Status != StatusOffShift || snap.Current.Source != SourceWorker {
		t.Errorf("current = %s from %s, want the worker's off_shift", snap.Current.Status, snap.Current.Source)
	}
}
