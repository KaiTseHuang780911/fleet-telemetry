package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Sample is one position reduced to what derivation actually needs.
//
// SpeedMPS and AccuracyM are nil when the device did not report them, which is
// genuinely different from zero — a nil accuracy is "unknown", not "perfect".
// Both are input gates for stop detection rather than outputs; see
// derive.Config and ADR-012.
type Sample struct {
	RecordedAt time.Time
	// ReceivedAt is when the SERVER stored this reading, not when the device
	// observed it. The two diverge by hours whenever the offline queue drains,
	// and that difference is the only thing distinguishing "no evidence" from
	// "evidence that has not arrived yet".
	//
	// No production code reads this yet. It is carried for the deferred
	// abandon sweep — ADR-013's point 4, cut from phase 6 because closing an
	// abandoned stop is an UPDATE to an old row while derivation is a REPLACE
	// of a window. samples_received_at_test.go is what stops received_at being
	// dropped from the SELECT below as unused.
	ReceivedAt time.Time
	Lat        float64
	Lon        float64
	SpeedMPS   *float32
	AccuracyM  *float32
}

// StopEventMatch records that a client-reported stop and a server-derived stop
// are believed to describe the same real-world event, and how far apart the two
// sources were.
type StopEventMatch struct {
	ClientEventID  uuid.UUID
	DerivedEventID uuid.UUID
	DeltaSeconds   int
	DeltaMeters    float64
}

// VehiclesWithPositionsIn returns the vehicles that have any position in the
// window, so derivation only walks vehicles that could have changed.
func (s *Store) VehiclesWithPositionsIn(ctx context.Context, from, to time.Time) ([]uuid.UUID, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT vehicle_id
		  FROM positions
		 WHERE recorded_at >= $1 AND recorded_at < $2
	`, from, to)
	if err != nil {
		return nil, fmt.Errorf("query vehicles with positions: %w", err)
	}
	defer rows.Close()

	out := make([]uuid.UUID, 0)
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan vehicle id: %w", err)
		}
		out = append(out, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate vehicle ids: %w", err)
	}
	return out, nil
}

// SamplesForDerivation returns a vehicle's positions in the window, ordered by
// the device clock.
//
// Ordered by recorded_at, not received_at: derivation reconstructs what the
// vehicle did, and that happened in device-clock order. A drained backlog
// arrives in a received_at order that has nothing to do with the route. This is
// exactly why derivation recomputes a window instead of streaming.
//
// received_at is returned all the same, because the one question recorded_at
// cannot answer is whether the server has heard from the device at all. See
// ADR-013's abandon horizon.
func (s *Store) SamplesForDerivation(ctx context.Context, vehicleID uuid.UUID, from, to time.Time) ([]Sample, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT recorded_at, received_at, lat, lon, speed_mps, accuracy_m
		  FROM positions
		 WHERE vehicle_id = $1
		   AND recorded_at >= $2 AND recorded_at < $3
		 ORDER BY recorded_at
	`, vehicleID, from, to)
	if err != nil {
		return nil, fmt.Errorf("query samples: %w", err)
	}
	defer rows.Close()

	out := make([]Sample, 0)
	for rows.Next() {
		var sm Sample
		if err := rows.Scan(&sm.RecordedAt, &sm.ReceivedAt, &sm.Lat, &sm.Lon, &sm.SpeedMPS, &sm.AccuracyM); err != nil {
			return nil, fmt.Errorf("scan sample: %w", err)
		}
		out = append(out, sm)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate samples: %w", err)
	}
	return out, nil
}

// ReplaceDerived swaps a vehicle's derived trips and stops for the window in a
// single transaction.
//
// Replace rather than upsert. Derivation output depends on the thresholds it
// ran with, so retuning them shifts boundaries and changes how many events
// exist. Upserting by a content-derived id would strand rows from the previous
// tuning; replacing the window means the derived data always corresponds to one
// consistent run.
//
// Rows are matched by overlap with the window rather than containment, so a
// trip that began before the window and is still open gets recomputed instead
// of duplicated. Client-reported rows are never touched.
func (s *Store) ReplaceDerived(
	ctx context.Context, vehicleID uuid.UUID, from, to time.Time,
	trips []Trip, stops []StopEvent,
) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	// Rollback after a successful Commit is a no-op, so this is safe as
	// unconditional cleanup and guarantees no transaction is left open on an
	// early return.
	defer func() { _ = tx.Rollback(ctx) }()

	// Stops first: stop_events.trip_id references trips.
	if _, err := tx.Exec(ctx, `
		DELETE FROM stop_events
		 WHERE vehicle_id = $1 AND source = 'derived'
		   AND arrived_at < $3
		   AND coalesce(departed_at, now()) >= $2
	`, vehicleID, from, to); err != nil {
		return fmt.Errorf("clear derived stops: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		DELETE FROM trips
		 WHERE vehicle_id = $1 AND source = 'derived'
		   AND started_at < $3
		   AND coalesce(ended_at, now()) >= $2
	`, vehicleID, from, to); err != nil {
		return fmt.Errorf("clear derived trips: %w", err)
	}

	for _, t := range trips {
		if _, err := tx.Exec(ctx, `
			INSERT INTO trips (id, vehicle_id, source, started_at, ended_at, distance_m)
			VALUES ($1, $2, 'derived', $3, $4, $5)
		`, t.ID, vehicleID, t.StartedAt, t.EndedAt, t.DistanceM); err != nil {
			return fmt.Errorf("insert derived trip: %w", err)
		}
	}

	for _, e := range stops {
		if _, err := tx.Exec(ctx, `
			INSERT INTO stop_events (id, vehicle_id, trip_id, source, arrived_at, departed_at, lat, lon)
			VALUES ($1, $2, $3, 'derived', $4, $5, $6, $7)
		`, e.ID, vehicleID, e.TripID, e.ArrivedAt, e.DepartedAt, e.Lat, e.Lon); err != nil {
			return fmt.Errorf("insert derived stop: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// ReplaceStopEventMatches swaps the reconciliation results for one vehicle's
// window. Matches are recomputed whenever either side changes, so the same
// replace-the-window reasoning applies.
func (s *Store) ReplaceStopEventMatches(
	ctx context.Context, vehicleID uuid.UUID, from, to time.Time, matches []StopEventMatch,
) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Scoped by joining through the client side of the match, so reconciling
	// one vehicle never disturbs another's rows.
	if _, err := tx.Exec(ctx, `
		DELETE FROM stop_event_matches m
		 USING stop_events e
		 WHERE m.client_event_id = e.id
		   AND e.vehicle_id = $1
		   AND e.arrived_at >= $2 AND e.arrived_at < $3
	`, vehicleID, from, to); err != nil {
		return fmt.Errorf("clear matches: %w", err)
	}

	if len(matches) > 0 {
		rows := make([][]any, len(matches))
		for i, m := range matches {
			rows[i] = []any{m.ClientEventID, m.DerivedEventID, m.DeltaSeconds, m.DeltaMeters}
		}
		// CopyFrom is usable here precisely because the delete above already
		// guaranteed there is nothing to conflict with. The positions path
		// cannot use it, because that one needs ON CONFLICT and COPY has no
		// equivalent.
		if _, err := tx.CopyFrom(ctx,
			pgx.Identifier{"stop_event_matches"},
			[]string{"client_event_id", "derived_event_id", "delta_seconds", "delta_meters"},
			pgx.CopyFromRows(rows),
		); err != nil {
			return fmt.Errorf("insert matches: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// ReconciliationSummary counts how the two sources compared over a window.
// This is the number ADR-002 exists to produce.
type ReconciliationSummary struct {
	ClientStops     int     `json:"client_stops"`
	DerivedStops    int     `json:"derived_stops"`
	Matched         int     `json:"matched"`
	ClientOnly      int     `json:"client_only"`
	DerivedOnly     int     `json:"derived_only"`
	MeanDeltaSecs   float64 `json:"mean_delta_seconds"`
	MeanDeltaMeters float64 `json:"mean_delta_meters"`
}

// SummariseReconciliation reports agreement between the two sources across all
// vehicles in the window.
func (s *Store) SummariseReconciliation(ctx context.Context, from, to time.Time) (ReconciliationSummary, error) {
	var out ReconciliationSummary
	err := s.pool.QueryRow(ctx, `
		WITH windowed AS (
			SELECT id, source FROM stop_events
			 WHERE arrived_at >= $1 AND arrived_at < $2
		),
		matched AS (
			SELECT m.client_event_id, m.derived_event_id, m.delta_seconds, m.delta_meters
			  FROM stop_event_matches m
			  JOIN windowed w ON w.id = m.client_event_id
		)
		SELECT
			(SELECT count(*) FROM windowed WHERE source = 'client'),
			(SELECT count(*) FROM windowed WHERE source = 'derived'),
			(SELECT count(*) FROM matched),
			(SELECT count(*) FROM windowed w WHERE w.source = 'client'
			   AND NOT EXISTS (SELECT 1 FROM matched m WHERE m.client_event_id = w.id)),
			(SELECT count(*) FROM windowed w WHERE w.source = 'derived'
			   AND NOT EXISTS (SELECT 1 FROM matched m WHERE m.derived_event_id = w.id)),
			coalesce((SELECT avg(abs(delta_seconds)) FROM matched), 0),
			coalesce((SELECT avg(delta_meters) FROM matched), 0)
	`, from, to).Scan(
		&out.ClientStops, &out.DerivedStops, &out.Matched,
		&out.ClientOnly, &out.DerivedOnly,
		&out.MeanDeltaSecs, &out.MeanDeltaMeters,
	)
	if err != nil {
		return out, fmt.Errorf("summarise reconciliation: %w", err)
	}
	return out, nil
}

// MaxReconciliationRows bounds one detail read.
//
// The aggregate above is always one row however much history it covers; the
// detail is one row per pair, so an unqualified window over a year of a real
// fleet would be large. 1,000 is well above anything a human reads and well
// below anything that strains a browser.
const MaxReconciliationRows = 1000

// MatchedStopPair is one reconciled pair with both sides' facts, not just the
// deltas between them.
//
// StopEventMatch — the type derivation writes — carries only the two ids and
// the deltas, and has no JSON tags because nothing has ever serialised it.
// "19.8 s apart" is not useful without the two stops it is a distance between,
// so this is the shape the API returns.
type MatchedStopPair struct {
	DeltaSeconds int       `json:"delta_seconds"`
	DeltaMeters  float64   `json:"delta_meters"`
	Client       StopEvent `json:"client"`
	Derived      StopEvent `json:"derived"`
}

// ReconciliationDetail is the per-pair breakdown behind ReconciliationSummary.
type ReconciliationDetail struct {
	Matched []MatchedStopPair `json:"matched"`

	// ClientOnly and DerivedOnly are the unmatched events on each side, and
	// they are the point of the report rather than a remainder. A client-only
	// stop means the thresholds disagree; a derived-only stop means the device
	// missed a stop the position stream shows.
	ClientOnly  []StopEvent `json:"client_only"`
	DerivedOnly []StopEvent `json:"derived_only"`

	// Truncated reports that at least one of the three lists hit the cap, for
	// the same reason PositionPage carries it: a shortened list is otherwise
	// indistinguishable from a short one.
	Truncated bool `json:"truncated"`
}

// DetailReconciliation returns the pairs and the unmatched events in a window.
//
// The windowing deliberately mirrors SummariseReconciliation exactly — both
// sides filtered on arrived_at, and a pair included when its *client* event
// falls in the window. That asymmetry is inherited, not chosen: it means a pair
// whose derived half sits just outside the window still counts as matched, and
// a derived event whose client partner is outside reads as derived-only. The
// alternative is a detail view whose counts contradict the summary shown beside
// it, which is worse than an explainable edge.
func (s *Store) DetailReconciliation(
	ctx context.Context, from, to time.Time, limit int,
) (ReconciliationDetail, error) {
	if limit <= 0 || limit > MaxReconciliationRows {
		limit = MaxReconciliationRows
	}

	out := ReconciliationDetail{
		Matched:     make([]MatchedStopPair, 0),
		ClientOnly:  make([]StopEvent, 0),
		DerivedOnly: make([]StopEvent, 0),
	}

	// One more than asked for, so "there were more" needs no second count.
	rows, err := s.pool.Query(ctx, `
		SELECT m.delta_seconds, m.delta_meters,
		       c.id, c.vehicle_id, c.trip_id, c.source, c.arrived_at, c.departed_at, c.lat, c.lon,
		       d.id, d.vehicle_id, d.trip_id, d.source, d.arrived_at, d.departed_at, d.lat, d.lon
		  FROM stop_event_matches m
		  JOIN stop_events c ON c.id = m.client_event_id
		  JOIN stop_events d ON d.id = m.derived_event_id
		 WHERE c.arrived_at >= $1 AND c.arrived_at < $2
		 ORDER BY c.arrived_at DESC
		 LIMIT $3
	`, from, to, limit+1)
	if err != nil {
		return ReconciliationDetail{}, fmt.Errorf("query matched pairs: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var p MatchedStopPair
		if err := rows.Scan(
			&p.DeltaSeconds, &p.DeltaMeters,
			&p.Client.ID, &p.Client.VehicleID, &p.Client.TripID, &p.Client.Source,
			&p.Client.ArrivedAt, &p.Client.DepartedAt, &p.Client.Lat, &p.Client.Lon,
			&p.Derived.ID, &p.Derived.VehicleID, &p.Derived.TripID, &p.Derived.Source,
			&p.Derived.ArrivedAt, &p.Derived.DepartedAt, &p.Derived.Lat, &p.Derived.Lon,
		); err != nil {
			return ReconciliationDetail{}, fmt.Errorf("scan matched pair: %w", err)
		}
		out.Matched = append(out.Matched, p)
	}
	if err := rows.Err(); err != nil {
		return ReconciliationDetail{}, fmt.Errorf("iterate matched pairs: %w", err)
	}
	if len(out.Matched) > limit {
		out.Matched = out.Matched[:limit]
		out.Truncated = true
	}

	clientOnly, truncated, err := s.unmatchedStops(ctx, SourceClient, from, to, limit)
	if err != nil {
		return ReconciliationDetail{}, err
	}
	out.ClientOnly = clientOnly
	out.Truncated = out.Truncated || truncated

	derivedOnly, truncated, err := s.unmatchedStops(ctx, SourceDerived, from, to, limit)
	if err != nil {
		return ReconciliationDetail{}, err
	}
	out.DerivedOnly = derivedOnly
	out.Truncated = out.Truncated || truncated

	return out, nil
}

// unmatchedStops lists stop events of one source in the window that no match
// row refers to.
//
// Two constant queries rather than one with the join column chosen at runtime.
// A CASE inside the correlated predicate would be one query, but it could not
// use either index on stop_event_matches, and building the column name into the
// string is the kind of SQL assembly worth avoiding even where it is provably
// safe.
//
// Note on cost: the outer filter is source + arrived_at across every vehicle,
// and stop_events is indexed on (vehicle_id, arrived_at DESC), so this is a
// sequential scan. At 160 rows that is the right trade — an index chosen for a
// table this small would be guessing at a query pattern the dashboard has not
// yet demonstrated. Revisit if stop_events reaches a size where it shows.
func (s *Store) unmatchedStops(
	ctx context.Context, source string, from, to time.Time, limit int,
) ([]StopEvent, bool, error) {
	const clientSideQuery = `
		SELECT e.id, e.vehicle_id, e.trip_id, e.source, e.arrived_at, e.departed_at, e.lat, e.lon
		  FROM stop_events e
		 WHERE e.source = 'client'
		   AND e.arrived_at >= $1 AND e.arrived_at < $2
		   AND NOT EXISTS (
		        SELECT 1 FROM stop_event_matches m WHERE m.client_event_id = e.id
		   )
		 ORDER BY e.arrived_at DESC
		 LIMIT $3`

	const derivedSideQuery = `
		SELECT e.id, e.vehicle_id, e.trip_id, e.source, e.arrived_at, e.departed_at, e.lat, e.lon
		  FROM stop_events e
		 WHERE e.source = 'derived'
		   AND e.arrived_at >= $1 AND e.arrived_at < $2
		   AND NOT EXISTS (
		        SELECT 1 FROM stop_event_matches m WHERE m.derived_event_id = e.id
		   )
		 ORDER BY e.arrived_at DESC
		 LIMIT $3`

	var query string
	switch source {
	case SourceClient:
		query = clientSideQuery
	case SourceDerived:
		query = derivedSideQuery
	default:
		return nil, false, fmt.Errorf("unmatched stops: unknown source %q", source)
	}

	rows, err := s.pool.Query(ctx, query, from, to, limit+1)
	if err != nil {
		return nil, false, fmt.Errorf("query unmatched %s stops: %w", source, err)
	}
	defer rows.Close()

	out := make([]StopEvent, 0)
	for rows.Next() {
		var e StopEvent
		if err := rows.Scan(
			&e.ID, &e.VehicleID, &e.TripID, &e.Source,
			&e.ArrivedAt, &e.DepartedAt, &e.Lat, &e.Lon,
		); err != nil {
			return nil, false, fmt.Errorf("scan unmatched %s stop: %w", source, err)
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterate unmatched %s stops: %w", source, err)
	}

	if len(out) > limit {
		return out[:limit], true, nil
	}
	return out, false, nil
}
