// Package store owns all SQL. Nothing outside this package writes queries.
package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Store is a handle on the database.
type Store struct {
	pool *pgxpool.Pool

	// Vehicle ids are looked up by external_id on every batch. There are few
	// vehicles, they are never deleted, and their ids never change, so the
	// mapping is cached rather than hit for every request.
	vehicles *vehicleCache
}

// New opens a connection pool and verifies it can actually reach the database.
// pgxpool.New alone is lazy — it does not connect until first use — so a bad
// DSN would otherwise surface as a confusing failure on the first request
// rather than at startup.
func New(ctx context.Context, dsn string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}

	// The batch writer is a single goroutine, so the pool exists mainly to
	// serve read queries concurrently. Kept modest deliberately: Postgres
	// handles connections with processes, and an oversized pool moves the
	// bottleneck into the database rather than removing it.
	cfg.MaxConns = 10
	cfg.MinConns = 1
	cfg.MaxConnIdleTime = 5 * time.Minute
	cfg.MaxConnLifetime = time.Hour

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("create connection pool: %w", err)
	}

	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("connect to database: %w", err)
	}

	return &Store{pool: pool, vehicles: newVehicleCache()}, nil
}

// Close releases the pool. Safe to call more than once.
func (s *Store) Close() {
	if s.pool != nil {
		s.pool.Close()
	}
}

// TruncateAll empties every table. For tests and local development only.
//
// Deliberately does NOT invalidate the vehicle cache, even though truncating
// makes every cached id dangling. That omission is the point: production has no
// hook that fires when rows vanish, so a test which tidied up after itself here
// would be testing a world the real system does not live in — which is exactly
// how a three-day outage went unnoticed by a green suite. Recovery has to come
// from the production path or not at all.
func (s *Store) TruncateAll(ctx context.Context) error {
	_, err := s.pool.Exec(ctx,
		`TRUNCATE positions, stop_event_matches, stop_events, trips, vehicles RESTART IDENTITY CASCADE`)
	if err != nil {
		return fmt.Errorf("truncate all: %w", err)
	}
	return nil
}

// Ping backs the readiness probe.
func (s *Store) Ping(ctx context.Context) error {
	return s.pool.Ping(ctx)
}

// CurrentDatabase names the database this pool is actually connected to.
//
// Asked of the connection rather than parsed out of the DSN, because the two
// can disagree and the DSN loses. pgx lets a query parameter override the URL
// path (postgres://.../fleet_demo?dbname=fleet connects to fleet) and takes the
// last of repeated keywords, so a hand-rolled parser reports a database nobody
// is writing to. ADR-019 hangs the simulator's whole contamination guard on
// this value, and every disagreement fails open. One parser, and it belongs to
// Postgres. See ADR-019.
func (s *Store) CurrentDatabase(ctx context.Context) (string, error) {
	var name string
	if err := s.pool.QueryRow(ctx, `SELECT current_database()`).Scan(&name); err != nil {
		return "", fmt.Errorf("query current database: %w", err)
	}
	return name, nil
}

// Vehicle is the API representation of a tracked vehicle.
type Vehicle struct {
	ID         uuid.UUID `json:"id"`
	ExternalID string    `json:"external_id"`
	Label      string    `json:"label"`
	CreatedAt  time.Time `json:"created_at"`

	// LastReportedAt is the newest position this vehicle has, or nil if it has
	// never reported.
	//
	// Exposed because "which vehicle should a screen show by default" is a
	// question only this answers. A client picking the first row of a list
	// ordered by creation picks the *oldest* vehicle, which is exactly wrong
	// after a device re-registers: the stale vehicle wins and the live one is
	// invisible. That happened.
	LastReportedAt *time.Time `json:"last_reported_at"`
}

// ListVehicles returns every known vehicle, most recently active first.
//
// Ordered by last report rather than creation so that the first row is the one
// a single-vehicle client should display. Vehicles that have never reported
// sort last — they are real rows but there is nothing to show for them.
func (s *Store) ListVehicles(ctx context.Context) ([]Vehicle, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT v.id, v.external_id, v.label, v.created_at,
		       (SELECT max(p.recorded_at) FROM positions p WHERE p.vehicle_id = v.id)
		         AS last_reported_at
		  FROM vehicles v
		 ORDER BY last_reported_at DESC NULLS LAST, v.external_id
	`)
	if err != nil {
		return nil, fmt.Errorf("query vehicles: %w", err)
	}
	defer rows.Close()

	// Non-nil empty slice so the handler encodes [] rather than null — a JSON
	// null where a client expects an array is a needless source of client bugs.
	out := make([]Vehicle, 0)
	for rows.Next() {
		var v Vehicle
		if err := rows.Scan(&v.ID, &v.ExternalID, &v.Label, &v.CreatedAt, &v.LastReportedAt); err != nil {
			return nil, fmt.Errorf("scan vehicle: %w", err)
		}
		out = append(out, v)
	}
	// rows.Err reports failures that occurred mid-iteration; without this check
	// a truncated result set reads as a successful short one.
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate vehicles: %w", err)
	}
	return out, nil
}
