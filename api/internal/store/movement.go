package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// MovementGates are the thresholds a movement read applies to the position
// stream. They are the stop detector's own gates, passed in rather than
// imported: derive imports store, so store cannot import derive.
//
// ADR-014 §5 is explicit that this introduces no new constant. Both of these
// are already in derive.DefaultConfig and already pinned as shared with the
// device by TestDefaultConfigSharesFiveGatesWithTheDevice. A movement rule with
// its own threshold would be the second detector that ADR-012 was written
// about, disagreeing with the first by construction.
type MovementGates struct {
	// StillSpeedMps: above this a sample counts as movement.
	StillSpeedMps float64

	// MaxAccuracyM: samples worse than this are ignored, exactly as stop
	// detection ignores them. A fix accurate to 373 m cannot distinguish parked
	// from moved, and letting one assert movement would keep a working period
	// open on noise.
	MaxAccuracyM float64

	// Horizon bounds how far back a movement read will look.
	//
	// Not an optimisation detail — a correctness-shaped one. Without it the
	// query scans backwards through every fix a parked vehicle ever reported
	// looking for a moving one, and this corpus already contains the
	// pathological case: a vehicle that arrived on 2026-09-20 and has a client
	// stop open ever since. "Has not moved in longer than the horizon" is the
	// only answer any caller needs past that point, and it is the answer the
	// backstop in ADR-014 §6 asks for.
	Horizon time.Duration
}

// DefaultMovementHorizon is how far back a movement read looks.
//
// Comfortably above ADR-014 §6's 8-hour backstop, so the sweep's question is
// always answerable inside the window, and short enough that the scan stays
// bounded for a vehicle parked for months. Like the seven thresholds before it
// this is a guess with a stated order of magnitude, not a tuned value — but
// unlike those it changes no measurement, only how far back "last moved" can be
// reported before it saturates.
const DefaultMovementHorizon = 48 * time.Hour

// Movement is what the position stream says about a vehicle's motion.
//
// LastMovedAt is the newest sample inside the horizon that exceeded
// StillSpeedMps, or nil for a vehicle that has not moved within it. Nil is
// therefore two situations wearing one value — never moved, and not moved
// lately — and callers that care must read it against the horizon rather than
// treating nil as "stationary since forever".
type Movement struct {
	VehicleID   uuid.UUID
	LastMovedAt *time.Time
}

// movingSampleSQL is what counts as movement, and it is the only definition of
// it in this package. Every query that asks the question embeds this fragment
// rather than retyping the comparison: two queries each deciding what moving
// means are two detectors, and ADR-012 is the record of what that costs.
//
// $1 is StillSpeedMps and $2 MaxAccuracyM. The *time bound* is deliberately not
// here — each caller has a different and correct one. The board looks back a
// fixed horizon; the sweep looks back to the moment the worker declared they
// were working, which bounds its scan far more tightly and exactly.
//
// speed_mps IS NOT NULL is load-bearing and mirrors `stationary` in
// derive/detect.go: a sample with no reported speed counts as stationary there,
// because treating unknown as movement would stop a device that never reports
// speed from ever recording a stop. The same reading has to hold here, or a
// vehicle whose GPS omits speed would appear to be permanently travelling.
//
// `> $1`, not `>=`. `stationary` is `<= StillSpeedMps`, so a sample at exactly
// 1.0 m/s is stationary there and must be stationary here.
const movingSampleSQL = `
	       speed_mps IS NOT NULL
	   AND speed_mps > $1
	   AND (accuracy_m IS NULL OR accuracy_m <= $2)`

// movementLateralSQL finds a vehicle's newest moving sample inside a horizon
// passed as $3. Used by the per-vehicle read and the fleet board.
const movementLateralSQL = `
	SELECT recorded_at
	  FROM positions
	 WHERE vehicle_id = v.id
	   AND recorded_at >= $3
	   AND` + movingSampleSQL + `
	 ORDER BY recorded_at DESC
	 LIMIT 1`

// MovementFor reports when a vehicle last moved, within the gates' horizon.
//
// Returns ErrVehicleNotFound for a vehicle that does not exist, so a caller can
// tell "no such vehicle" from "has not moved" — the same distinction
// WorkerStatusFor makes, and for the same reason.
func (s *Store) MovementFor(ctx context.Context, vehicleID uuid.UUID, g MovementGates) (Movement, error) {
	out := Movement{VehicleID: vehicleID}

	// The horizon is computed once here rather than as now() inside the SQL, so
	// that a caller sweeping several vehicles measures them all against one
	// instant instead of drifting across the loop.
	since := time.Now().UTC().Add(-g.Horizon)

	err := s.pool.QueryRow(ctx, `
		SELECT m.recorded_at
		  FROM vehicles v
		  LEFT JOIN LATERAL (`+movementLateralSQL+`
		  ) m ON true
		 WHERE v.id = $4
	`, g.StillSpeedMps, g.MaxAccuracyM, since, vehicleID).Scan(&out.LastMovedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Movement{}, ErrVehicleNotFound
	}
	if err != nil {
		return Movement{}, fmt.Errorf("movement for %s: %w", vehicleID, err)
	}
	return out, nil
}
