package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
)

// FleetVehicle is one vehicle together with its newest known position.
//
// Vehicle is embedded rather than nested, so the JSON is flat: id, external_id,
// label and the rest sit alongside "latest". Embedding in Go promotes the inner
// struct's fields to the outer one — it is field promotion, not inheritance,
// and encoding/json flattens it the same way.
type FleetVehicle struct {
	Vehicle

	// Latest is the vehicle's newest position, or nil if it has never reported.
	//
	// Nil rather than omitted: a vehicle that has registered and never sent a
	// fix is a real state a dispatcher needs to see, and a missing key reads as
	// "no such field" rather than "no data yet".
	Latest *Position `json:"latest"`

	// WorkerStatus is the newest status the worker declared, and WorkerStatusAt
	// is when they declared it. Both nil for a vehicle that has never reported
	// one, which is every vehicle registered before phase 7.
	//
	// Two scalars rather than a nested WorkerStatusEvent. The board needs the
	// value and its age and nothing else; carrying the event whole would put the
	// declaration's coordinates on a screen that has no use for them, and a
	// worker's position is the thing this feature exists to stop publishing.
	//
	// No omitempty, deliberately. A nil pointer with omitempty drops the key
	// entirely and types as `field?: T` in TypeScript; without it the key is
	// present as null and types as `field: T | null`. The second is what the
	// dashboard wants — "declared nothing" is an answer, not an absent field —
	// and contract_test.go pins the difference.
	WorkerStatus   *string    `json:"worker_status"`
	WorkerStatusAt *time.Time `json:"worker_status_at"`

	// WorkerStatusSource is who authored that status: SourceWorker for a button
	// press, SourceServer for a close the backstop inferred — ADR-014 §6.
	//
	// On the board rather than left to the per-vehicle endpoint, because the
	// row it changes the meaning of is on the board: "off shift" that a worker
	// declared and "off shift" the server guessed at are different facts, and a
	// dispatcher deciding whether to call someone needs to know which they are
	// looking at.
	WorkerStatusSource *string `json:"worker_status_source"`

	// LastMovedAt is the newest sample inside the movement horizon that
	// exceeded StillSpeedMps — ADR-014 §5's moving status, as a timestamp
	// rather than a label.
	//
	// A timestamp because the label is the smaller fact. "Travelling" is
	// LastMovedAt equal to the newest fix; everything a dispatcher actually
	// wants to know past that — moving, parked ten minutes, parked since
	// Tuesday — is the age of this value, and a label would throw it away.
	//
	// Nil means no movement inside the horizon, which is deliberately two
	// situations in one value: never moved, and not moved lately. See
	// MovementGates.Horizon.
	LastMovedAt *time.Time `json:"last_moved_at"`
}

// LatestPerVehicle returns every vehicle with its newest position, in one
// round trip, most recently active first.
//
// This is the dispatch board's query. The alternative — list vehicles, then ask
// for each one's last position — is N+1 requests for a screen whose whole job
// is showing the fleet at once.
//
// LEFT JOIN LATERAL, not DISTINCT ON. Both express "newest row per group", but
// DISTINCT ON has to sort every row in positions before it can discard all but
// the first per vehicle, so its cost grows with history. The lateral runs one
// index seek per vehicle against positions_vehicle_recorded_idx — the composite
// index from ADR-001 — so its cost grows with the fleet instead. With 8,720
// positions and one vehicle that difference is invisible; with a year of data
// it is the difference between a seek and a sort.
//
// LEFT, so a vehicle that has never reported still appears. An INNER join would
// make a freshly registered device invisible on the board that exists to show
// it — which is the same failure mode that once left the route screen showing a
// wiped device's empty window.
//
// The second lateral is the worker's declared status, added in 7c. It is here
// rather than left to a per-vehicle call for the same reason as the first: the
// board shows the whole fleet, and a dispatcher who cannot tell declared
// silence from a flat battery is reading the one thing ADR-014 exists to
// disambiguate. Two laterals, still one round trip, still one index seek each.
//
// Newest status by recorded_at, not received_at — the same rule as
// WorkerStatusFor, and it has to be the same or the board and the vehicle's own
// status endpoint would disagree about a late-draining outbox.
//
// The third lateral is movement, added in 7d, and it is the *same SQL text* as
// the per-vehicle read — see movementLateralSQL. Shared rather than retyped
// because two queries that each decide what "moving" means are two detectors,
// and ADR-012 is the record of what that costs.
func (s *Store) LatestPerVehicle(ctx context.Context, g MovementGates) ([]FleetVehicle, error) {
	// One instant for the whole board, so every row's horizon is measured from
	// the same moment rather than drifting across the query's execution.
	since := time.Now().UTC().Add(-g.Horizon)

	rows, err := s.pool.Query(ctx, `
		SELECT v.id, v.external_id, v.label, v.created_at,
		       p.reading_id, p.recorded_at, p.received_at, p.lat, p.lon,
		       p.speed_mps, p.heading_deg, p.accuracy_m, p.battery_pct, p.motion_state,
		       e.status, e.recorded_at, e.source,
		       m.recorded_at
		  FROM vehicles v
		  LEFT JOIN LATERAL (
		        SELECT reading_id, recorded_at, received_at, lat, lon,
		               speed_mps, heading_deg, accuracy_m, battery_pct, motion_state
		          FROM positions
		         WHERE vehicle_id = v.id
		         ORDER BY recorded_at DESC
		         LIMIT 1
		  ) p ON true
		  LEFT JOIN LATERAL (
		        SELECT status, recorded_at, source
		          FROM worker_status_events
		         WHERE vehicle_id = v.id
		         ORDER BY recorded_at DESC, received_at DESC
		         LIMIT 1
		  ) e ON true
		  LEFT JOIN LATERAL (`+movementLateralSQL+`
		  ) m ON true
		 ORDER BY p.recorded_at DESC NULLS LAST, v.external_id
	`, g.StillSpeedMps, g.MaxAccuracyM, since)
	if err != nil {
		return nil, fmt.Errorf("query fleet latest: %w", err)
	}
	defer rows.Close()

	// Non-nil empty slice so the handler encodes [] rather than null.
	out := make([]FleetVehicle, 0)
	for rows.Next() {
		var (
			fv FleetVehicle

			// Every column from the lateral is nullable because the join is
			// LEFT, including the ones that are NOT NULL in the table. Scanning
			// them into pointers is what lets "this vehicle has no position" be
			// distinguished from "latitude zero".
			readingID  *uuid.UUID
			recordedAt *time.Time
			receivedAt *time.Time
			lat, lon   *float64

			speedMPS    *float32
			headingDeg  *float32
			accuracyM   *float32
			batteryPct  *int16
			motionState *string
		)

		if err := rows.Scan(
			&fv.ID, &fv.ExternalID, &fv.Label, &fv.CreatedAt,
			&readingID, &recordedAt, &receivedAt, &lat, &lon,
			&speedMPS, &headingDeg, &accuracyM, &batteryPct, &motionState,
			&fv.WorkerStatus, &fv.WorkerStatusAt, &fv.WorkerStatusSource,
			&fv.LastMovedAt,
		); err != nil {
			return nil, fmt.Errorf("scan fleet vehicle: %w", err)
		}

		// recorded_at of the newest row is by definition max(recorded_at), so
		// LastReportedAt comes free here rather than needing the correlated
		// subquery ListVehicles uses.
		fv.LastReportedAt = recordedAt

		if readingID != nil && recordedAt != nil && receivedAt != nil && lat != nil && lon != nil {
			fv.Latest = &Position{
				ReadingID:   *readingID,
				VehicleID:   fv.ID,
				RecordedAt:  *recordedAt,
				ReceivedAt:  *receivedAt,
				Lat:         *lat,
				Lon:         *lon,
				SpeedMPS:    speedMPS,
				HeadingDeg:  headingDeg,
				AccuracyM:   accuracyM,
				BatteryPct:  batteryPct,
				MotionState: motionState,
			}
		}

		out = append(out, fv)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate fleet latest: %w", err)
	}
	return out, nil
}
