package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Worker status values. Kept in sync with the CHECK constraint on
// worker_status_events.status and with the wire constants of the same names.
const (
	StatusWorking  = "working"
	StatusOnBreak  = "on_break"
	StatusOffShift = "off_shift"
	StatusPrivacy  = "privacy"
)

// ErrVehicleNotFound separates "no such vehicle" from "this vehicle has nothing
// to report", which every read before this one was able to conflate: an empty
// list is a perfectly good answer for trips or stops. A status snapshot is not
// a list, so the distinction has to be made somewhere, and making it here keeps
// the handler from having to issue a second existence check.
var ErrVehicleNotFound = errors.New("vehicle not found")

// WorkerStatusEvent is a worker's declaration of what they were doing.
//
// Lat/Lon are a pair or absent; the table's CHECK enforces it and
// wire.WorkerStatusEvent.Validate refuses the half-populated case before it
// reaches here.
type WorkerStatusEvent struct {
	ID         uuid.UUID `json:"id"`
	VehicleID  uuid.UUID `json:"vehicle_id"`
	Status     string    `json:"status"`
	RecordedAt time.Time `json:"recorded_at"`
	ReceivedAt time.Time `json:"received_at"`
	Lat        *float64  `json:"lat"`
	Lon        *float64  `json:"lon"`

	// Source is who authored this event: SourceWorker for a button press,
	// SourceServer for a close the backstop inferred — ADR-014 §6.
	//
	// Empty means worker. The zero value has to be the common case, because
	// every caller but the sweep builds these from the wire, where there is no
	// source field and must not be one: a device could set it and claim the
	// server's authority for its own guesses. InsertWorkerStatusEvents
	// normalises the empty string, so this is a default rather than a hole.
	Source string `json:"source"`
}

// WorkerStatusSnapshot answers "what is this worker doing, and how much do I
// trust the answer".
//
// Current is nil for a vehicle that exists and has never reported a status,
// which is every vehicle in the system before phase 7 ships. That is a real
// answer rather than an error, so it is modelled as one.
type WorkerStatusSnapshot struct {
	VehicleID uuid.UUID
	Current   *WorkerStatusEvent

	// QueueDepth is how many items the device still held when it last spoke to
	// us, and QueueDepthAt is when that was true. Both nil for a device that
	// has never reported it -- an app older than this feature, or one that has
	// not sent a batch since. See ADR-014 on why the "as of" is not optional.
	QueueDepth   *int
	QueueDepthAt *time.Time
}

// InsertWorkerStatusEvents stores worker-declared status transitions.
//
// Same unnest shape as InsertPositions so the parameter count does not grow
// with the row count.
//
// DO NOTHING rather than the upsert InsertClientStopEvents needs: a stop is
// reported twice under one id (arrival, then departure), but a status
// transition is a point in time and never changes afterward. A replay is
// therefore a pure no-op, and duplicate ids *within* one batch are tolerated by
// DO NOTHING -- the cardinality error that forces collapseByID on stop events
// is specific to DO UPDATE.
//
// Returns the count of genuinely new rows, so a replayed batch reports fewer
// than were offered.
func (s *Store) InsertWorkerStatusEvents(ctx context.Context, events []WorkerStatusEvent) (int, error) {
	if len(events) == 0 {
		return 0, nil
	}

	n := len(events)
	var (
		ids         = make([]uuid.UUID, n)
		vehicleIDs  = make([]uuid.UUID, n)
		statuses    = make([]string, n)
		recordedAts = make([]time.Time, n)
		receivedAts = make([]time.Time, n)
		lats        = make([]*float64, n)
		lons        = make([]*float64, n)
		sources     = make([]string, n)
	)
	for i, e := range events {
		ids[i] = e.ID
		vehicleIDs[i] = e.VehicleID
		statuses[i] = e.Status
		recordedAts[i] = e.RecordedAt
		receivedAts[i] = e.ReceivedAt
		lats[i] = e.Lat
		lons[i] = e.Lon

		// Normalised here rather than left to the column's DEFAULT, because an
		// explicit value in the INSERT list overrides the default even when it
		// is the empty string — and '' fails the CHECK. Everything arriving
		// from the wire has a zero Source and means worker.
		sources[i] = e.Source
		if sources[i] == "" {
			sources[i] = SourceWorker
		}
	}

	tag, err := s.pool.Exec(ctx, `
		INSERT INTO worker_status_events
		            (id, vehicle_id, status, recorded_at, received_at, lat, lon, source)
		SELECT id, vehicle_id, status, recorded_at, received_at, lat, lon, source
		  FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::timestamptz[],
		              $5::timestamptz[], $6::float8[], $7::float8[], $8::text[])
		    AS t(id, vehicle_id, status, recorded_at, received_at, lat, lon, source)
		ON CONFLICT (id) DO NOTHING
	`, ids, vehicleIDs, statuses, recordedAts, receivedAts, lats, lons, sources)
	if err != nil {
		return 0, fmt.Errorf("insert %d worker status events: %w", n, err)
	}
	return int(tag.RowsAffected()), nil
}

// RecordDeviceSyncState stores how much the device still had queued.
//
// Written on every batch, which is roughly every 30 s per device. Both columns
// move together because a depth without the time it was true cannot be
// interpreted -- see the migration comment.
func (s *Store) RecordDeviceSyncState(ctx context.Context, vehicleID uuid.UUID, depth int, at time.Time) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE vehicles
		   SET queue_depth = $2, queue_depth_at = $3
		 WHERE id = $1
	`, vehicleID, depth, at)
	if err != nil {
		return fmt.Errorf("record sync state for %s: %w", vehicleID, err)
	}
	return nil
}

// WorkerStatusFor returns the vehicle's newest status and its sync state.
//
// One query rather than two. The LATERAL subquery is Postgres's way to run a
// correlated "top 1 per row" — it can reference v.id, which a plain subquery in
// the FROM clause cannot — and LEFT JOIN ... ON true keeps the vehicle row even
// when no status event exists. That is what lets a single result distinguish
// the three answers the caller needs: no such vehicle (no rows), a vehicle with
// no status yet (null columns), and a status.
//
// Newest by recorded_at, not received_at. A late-draining outbox amends the
// past, and an event the worker made at 08:00 that arrived at 14:00 is still an
// 08:00 event — ordering by arrival would let a stale transition overwrite a
// newer one simply by being delivered later.
//
// received_at breaks the tie, added in 7e. ADR-014 §3 says "the latest event by
// recorded_at" and leaves two events at the same instant undefined; the
// backstop makes that reachable, because a worker who declares working and
// never moves is closed at the declaration's own timestamp. Of two events
// claiming one moment, the one learned later is the later truth — and without
// this the reducer would pick arbitrarily and the sweep would appear to have
// done nothing, intermittently.
func (s *Store) WorkerStatusFor(ctx context.Context, vehicleID uuid.UUID) (WorkerStatusSnapshot, error) {
	snap := WorkerStatusSnapshot{VehicleID: vehicleID}

	var (
		eventID    *uuid.UUID
		status     *string
		recordedAt *time.Time
		receivedAt *time.Time
		lat, lon   *float64
		source     *string
	)

	err := s.pool.QueryRow(ctx, `
		SELECT e.id, e.status, e.recorded_at, e.received_at, e.lat, e.lon, e.source,
		       v.queue_depth, v.queue_depth_at
		  FROM vehicles v
		  LEFT JOIN LATERAL (
		        SELECT id, status, recorded_at, received_at, lat, lon, source
		          FROM worker_status_events
		         WHERE vehicle_id = v.id
		         ORDER BY recorded_at DESC, received_at DESC
		         LIMIT 1
		  ) e ON true
		 WHERE v.id = $1
	`, vehicleID).Scan(
		&eventID, &status, &recordedAt, &receivedAt, &lat, &lon, &source,
		&snap.QueueDepth, &snap.QueueDepthAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return WorkerStatusSnapshot{}, ErrVehicleNotFound
	}
	if err != nil {
		return WorkerStatusSnapshot{}, fmt.Errorf("worker status for %s: %w", vehicleID, err)
	}

	// eventID is the witness for the whole left-joined side: the subquery
	// selects a primary key, so it is null exactly when no status row matched.
	if eventID != nil {
		snap.Current = &WorkerStatusEvent{
			ID:         *eventID,
			VehicleID:  vehicleID,
			Status:     *status,
			RecordedAt: *recordedAt,
			ReceivedAt: *receivedAt,
			Lat:        lat,
			Lon:        lon,
			Source:     *source,
		}
	}
	return snap, nil
}
