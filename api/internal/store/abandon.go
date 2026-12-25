package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
)

// Status event authorship. ADR-014 §6 has the server close a working period the
// worker forgot to end, and without a way to tell that apart from a button
// press a timesheet would bill an inference as a claim.
//
// Deliberately not the 'client'/'derived' pair stop_events uses. The parallel
// is real but the words would be wrong: a status event is not derived from
// anything, it is declared by a person or inferred by a sweep, and calling the
// second 'derived' invites reading it as evidence.
const (
	SourceWorker = "worker"
	SourceServer = "server"
)

// DefaultAbandonAfter is how long a declared-working vehicle may go without
// moving or reporting before the server closes the period — ADR-014 §6.
//
// Eight hours, and the ADR is explicit that it is a guess: far above a lunch
// break and far below the 207.9 h silence that motivated it. The honest claim
// is the order of magnitude, not a tuned value.
const DefaultAbandonAfter = 8 * time.Hour

// abandonNamespace seeds the deterministic ids of server-authored closes.
//
// A fixed UUID rather than one of the RFC 4122 predefined namespaces, because
// this names a concept in this system rather than a DNS name or a URL. Its
// value is arbitrary and must never change: changing it would make every
// previously written close un-matchable, so a re-run would insert duplicates
// instead of colliding.
var abandonNamespace = uuid.MustParse("6f2a2b1e-5c8d-4e3a-9b07-1f3d6a1c9e40")

// WorkingVehicle is a vehicle whose newest declared status is 'working',
// together with the evidence that bears on whether it still is.
type WorkingVehicle struct {
	VehicleID uuid.UUID

	// DeclaredAt is the working event's recorded_at — the worker's own clock.
	DeclaredAt time.Time

	// LastMovedAt is the newest moving sample since DeclaredAt, nil if the
	// vehicle has not moved since the worker said they were working.
	LastMovedAt *time.Time

	// LastReportedAt is the newest position of any kind since DeclaredAt, nil
	// if the device has sent nothing at all since.
	//
	// Not part of the decision — see Abandoned — and carried anyway, because it
	// is what separates the two situations the sweep closes for identical
	// reasons: a device that went silent and a device that reported all day
	// without moving. The log line says which, and the distinction is the one
	// ADR-014's Context is built on.
	LastReportedAt *time.Time
}

// LastEvidence is the most recent moment this vehicle produced evidence of
// work, and the instant a close is stamped with.
//
// Movement, falling back to the declaration itself. Not the last *report*,
// which is the trap ADR-014 §6 names: a phone on a kitchen counter reports
// continuously, so anchoring on reports would close the period at roughly now
// and post a full day to the timesheet — the exact absurdity the backstop
// exists to remove, arrived at by the opposite route from the 232.6 h stop.
//
// Falling back to the declaration yields a zero-length period for a worker who
// declared working and never moved. That reads harshly and is correct: the
// system has no evidence of work, and inventing some would be the one thing it
// must not do. A worker who genuinely spent the day on foot at one site is
// mis-served, and ADR-014's "revisit when" covers it.
func (w WorkingVehicle) LastEvidence() time.Time {
	if w.LastMovedAt != nil && w.LastMovedAt.After(w.DeclaredAt) {
		return *w.LastMovedAt
	}
	return w.DeclaredAt
}

// Abandoned reports whether this working period should be closed as of now.
//
// One test, not two, and that is the point rather than a shortcut. ADR-014 §6
// corrects its own first draft — "no location *and* no movement" can never fire,
// because a stationary phone reports location forever — and settles on "one
// horizon, either trigger". Those two triggers collapse into this one check:
// every moving sample is also a report, so a device that has not reported has
// not moved either, and both arrive here as a LastEvidence that has stopped
// advancing. Writing them as separate conditions would suggest a case where
// they disagree, and there is none.
func (w WorkingVehicle) Abandoned(now time.Time, after time.Duration) bool {
	return now.Sub(w.LastEvidence()) >= after
}

// Silent reports whether the device itself had stopped reporting, as opposed to
// reporting all along without moving.
//
// Not part of the decision, only of the explanation. It has to be judged against
// the horizon: "has it reported at all since the declaration" is false only for
// a device that never sent a single fix, so a phone that died at noon would be
// logged as having reported.
func (w WorkingVehicle) Silent(now time.Time, after time.Duration) bool {
	return w.LastReportedAt == nil || now.Sub(*w.LastReportedAt) >= after
}

// AbandonEvent builds the status event that closes this period.
//
// The id is a UUIDv5 over the vehicle and the closing instant, which is what
// makes the sweep safe to run twice — and safe to run twice *concurrently*,
// since the existing ON CONFLICT (id) DO NOTHING absorbs the collision in the
// database rather than in a lock the sweep would otherwise need.
//
// ADR-014 §6 says the backstop "is not safely run twice at once" because it
// writes UPDATEs. That was true of the shape the ADR imagined and is not true
// of this one: §3 made the log append-only, so closing a period is an INSERT.
// See the ADR's 7e amendment.
//
// No position. The server does not know where the worker was when they stopped
// working — that is precisely what it failed to observe — and attaching the
// coordinates of the last fix would dress an inference as a sighting.
func (w WorkingVehicle) AbandonEvent() WorkerStatusEvent {
	at := w.LastEvidence().UTC()

	// uuid.NewSHA1 is UUIDv5: a hash of namespace plus name, so the same
	// inputs always produce the same id. Go idiom note — this is the standard
	// way to get a content-addressed UUID; uuid.New() is random and would
	// defeat the whole point here.
	id := uuid.NewSHA1(abandonNamespace, []byte(w.VehicleID.String()+"|"+at.Format(time.RFC3339Nano)))

	return WorkerStatusEvent{
		ID:        id,
		VehicleID: w.VehicleID,
		Status:    StatusOffShift,
		// The worker's last evidenced moment, not the sweep's clock. ADR-013's
		// reasoning: the system knows when it last saw them and does not know
		// when they stopped, so it records the former and invents nothing.
		RecordedAt: at,
		ReceivedAt: time.Now().UTC(),
		Source:     SourceServer,
	}
}

// RefutedClose is a server-authored close that later evidence contradicts.
//
// A close at T asserts that nothing happened for a whole horizon after T. The
// sweep judges by what has *arrived*, so a phone out of coverage looks exactly
// like an abandoned shift until its outbox drains. When it does, the assertion
// can be checked again, and this is one that failed.
type RefutedClose struct {
	VehicleID uuid.UUID
	// ClosedAt is the instant the close was stamped with.
	ClosedAt time.Time
	// EvidenceAt is the earliest thing that contradicts it.
	EvidenceAt time.Time
}

// ReopenEvent builds the event that withdraws the close.
//
// An append, not a delete: the log keeps the close, the withdrawal and when each
// was decided. It restores 'working' at the instant the close was stamped with,
// and wins over it through the reducer's existing received_at tiebreak, so no
// reader needs to know that reopening exists.
//
// SourceServer, because the server wrote it. It restores the worker's own claim
// rather than making a new one, but it is still not a button press.
//
// Deterministic id for the same reason as AbandonEvent's, with a suffix so the
// two cannot collide with each other.
func (r RefutedClose) ReopenEvent() WorkerStatusEvent {
	at := r.ClosedAt.UTC()
	id := uuid.NewSHA1(abandonNamespace,
		[]byte(r.VehicleID.String()+"|"+at.Format(time.RFC3339Nano)+"|reopen"))

	return WorkerStatusEvent{
		ID:         id,
		VehicleID:  r.VehicleID,
		Status:     StatusWorking,
		RecordedAt: at,
		ReceivedAt: time.Now().UTC(),
		Source:     SourceServer,
	}
}

// RefutedCloses returns every server close contradicted by evidence recorded
// less than `after` later, and not already withdrawn.
//
// Evidence is movement or a button press. Both prove the shift had not been
// forgotten at that instant.
//
// The upper bound is what makes this correct rather than merely generous. A
// worker who forgot to end Monday's shift and drives in on Tuesday has moved
// after the close too, but fifteen hours after it: the horizon really did pass
// with nothing in it, so the close stands. It mirrors Abandoned's >=.
//
// Every server close is checked, not only the newest status. A worker who
// pressed off shift while still offline already reads correctly on the board,
// but the false close is in the middle of their history, and a timesheet reads
// history.
func (s *Store) RefutedCloses(ctx context.Context, g MovementGates, after time.Duration) ([]RefutedClose, error) {
	return s.refutedCloses(ctx, g, after, nil)
}

// CloseIsRefuted reports whether the server's close of this vehicle at closedAt
// is already contradicted, and so about to be withdrawn by the next sweep.
//
// The same query as the sweep's, so the two cannot disagree about it.
func (s *Store) CloseIsRefuted(
	ctx context.Context, vehicleID uuid.UUID, closedAt time.Time, g MovementGates, after time.Duration,
) (bool, error) {
	refuted, err := s.refutedCloses(ctx, g, after, &vehicleID)
	if err != nil {
		return false, err
	}
	for _, r := range refuted {
		if r.ClosedAt.Equal(closedAt) {
			return true, nil
		}
	}
	return false, nil
}

// refutedCloses is both reads above. A nil vehicle means every vehicle.
func (s *Store) refutedCloses(
	ctx context.Context, g MovementGates, after time.Duration, vehicle *uuid.UUID,
) ([]RefutedClose, error) {
	// LEAST ignores NULLs in Postgres, so it is "whichever came first" even when
	// only one of the two exists. pgx encodes a time.Duration as an interval.
	rows, err := s.pool.Query(ctx, `
		SELECT c.vehicle_id, c.recorded_at, LEAST(m.recorded_at, w.recorded_at)
		  FROM worker_status_events c
		  LEFT JOIN LATERAL (
		        SELECT recorded_at
		          FROM positions
		         WHERE vehicle_id = c.vehicle_id
		           AND recorded_at > c.recorded_at
		           AND recorded_at < c.recorded_at + $3::interval
		           AND`+movingSampleSQL+`
		         ORDER BY recorded_at
		         LIMIT 1
		  ) m ON true
		  LEFT JOIN LATERAL (
		        SELECT recorded_at
		          FROM worker_status_events
		         WHERE vehicle_id = c.vehicle_id
		           AND source = $4
		           AND recorded_at > c.recorded_at
		           AND recorded_at < c.recorded_at + $3::interval
		         ORDER BY recorded_at
		         LIMIT 1
		  ) w ON true
		 WHERE c.source = $5
		   AND c.status = $6
		   AND ($8::uuid IS NULL OR c.vehicle_id = $8)
		   AND (m.recorded_at IS NOT NULL OR w.recorded_at IS NOT NULL)
		   AND NOT EXISTS (
		        SELECT 1
		          FROM worker_status_events r
		         WHERE r.vehicle_id = c.vehicle_id
		           AND r.recorded_at = c.recorded_at
		           AND r.source = $5
		           AND r.status = $7
		   )
		 ORDER BY c.vehicle_id, c.recorded_at
	`, g.StillSpeedMps, g.MaxAccuracyM, after,
		SourceWorker, SourceServer, StatusOffShift, StatusWorking, vehicle)
	if err != nil {
		return nil, fmt.Errorf("list refuted closes: %w", err)
	}
	defer rows.Close()

	out := make([]RefutedClose, 0)
	for rows.Next() {
		var r RefutedClose
		if err := rows.Scan(&r.VehicleID, &r.ClosedAt, &r.EvidenceAt); err != nil {
			return nil, fmt.Errorf("scan refuted close: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate refuted closes: %w", err)
	}
	return out, nil
}

// VehiclesDeclaredWorking returns every vehicle whose newest status event is
// 'working', with the evidence bearing on whether it still should be.
//
// The candidate set is small by construction — at most one row per worker on
// shift — so the per-vehicle laterals here cost nothing like they would on the
// fleet board. Both are bounded by the declaration rather than by a horizon,
// which makes the scan exactly as long as the shift and makes LastEvidence
// exact rather than saturating at DefaultMovementHorizon.
func (s *Store) VehiclesDeclaredWorking(ctx context.Context, g MovementGates) ([]WorkingVehicle, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT v.id, e.recorded_at, m.recorded_at, p.recorded_at
		  FROM vehicles v
		  JOIN LATERAL (
		        SELECT status, recorded_at
		          FROM worker_status_events
		         WHERE vehicle_id = v.id
		         ORDER BY recorded_at DESC, received_at DESC
		         LIMIT 1
		  ) e ON true
		  LEFT JOIN LATERAL (
		        SELECT recorded_at
		          FROM positions
		         WHERE vehicle_id = v.id
		           AND recorded_at >= e.recorded_at
		           AND`+movingSampleSQL+`
		         ORDER BY recorded_at DESC
		         LIMIT 1
		  ) m ON true
		  LEFT JOIN LATERAL (
		        SELECT recorded_at
		          FROM positions
		         WHERE vehicle_id = v.id
		           AND recorded_at >= e.recorded_at
		         ORDER BY recorded_at DESC
		         LIMIT 1
		  ) p ON true
		 WHERE e.status = $3
		 ORDER BY v.external_id
	`, g.StillSpeedMps, g.MaxAccuracyM, StatusWorking)
	if err != nil {
		return nil, fmt.Errorf("list working vehicles: %w", err)
	}
	defer rows.Close()

	out := make([]WorkingVehicle, 0)
	for rows.Next() {
		var w WorkingVehicle
		if err := rows.Scan(&w.VehicleID, &w.DeclaredAt, &w.LastMovedAt, &w.LastReportedAt); err != nil {
			return nil, fmt.Errorf("scan working vehicle: %w", err)
		}
		out = append(out, w)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate working vehicles: %w", err)
	}
	return out, nil
}
