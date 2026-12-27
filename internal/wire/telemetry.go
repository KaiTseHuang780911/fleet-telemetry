// Package wire defines the telemetry payload exchanged between the driver app
// (and the simulator) and the ingest API.
//
// It lives at the repo root rather than under api/ because Go scopes an
// internal/ package to the subtree rooted at its parent: api/internal/wire
// would be invisible to sim/. Both producers and the consumer share these
// types, so the JSON contract cannot drift between them.
package wire

import (
	"fmt"
	"time"

	"github.com/google/uuid"
)

// MaxReadingsPerBatch bounds a single request. A device draining a long offline
// backlog must split it across requests rather than sending one enormous body:
// the batch writer's memory is bounded by (buffer depth x batch size), and an
// unbounded batch would blow through that.
const MaxReadingsPerBatch = 1000

// MaxClockSkewAhead is how far a device's clock may run ahead of the server
// before its readings are rejected.
//
// The asymmetry is deliberate. Readings arriving from the *past* are entirely
// normal — that is exactly what an offline queue produces when a device
// reconnects after hours without signal, and rejecting them would break the
// feature. Readings from the *future* cannot be legitimate and indicate a
// broken device clock, so they are refused before they can corrupt any
// time-ordered aggregate.
const MaxClockSkewAhead = 24 * time.Hour

// Motion states accepted by the server. Kept in sync with the CHECK constraint
// on positions.motion_state — see api/migrations/00001_init.sql.
const (
	MotionStill   = "still"
	MotionWalking = "walking"
	MotionDriving = "driving"
	MotionUnknown = "unknown"
)

// Worker statuses accepted by the server. Kept in sync with the CHECK
// constraint on worker_status_events.status -- see
// api/migrations/00002_worker_status.sql.
//
// StatusPrivacy is a status rather than a parallel flag because a worker in
// privacy mode is not working, and a boolean alongside the others would admit
// "working AND private", which is not a thing. See ADR-014.
const (
	StatusWorking  = "working"
	StatusOnBreak  = "on_break"
	StatusOffShift = "off_shift"
	StatusPrivacy  = "privacy"
)

// MaxStatusEventsPerBatch bounds the status transitions in one request.
//
// Smaller even than the stop limit: a worker presses these buttons a handful of
// times a day. A device offering hundreds in one batch is looping, and the cap
// is what stops a looping device from filling a payroll table.
const MaxStatusEventsPerBatch = 100

// MaxStopEventsPerBatch bounds the stop events in one request. Far smaller than
// the reading limit because stops are rare by nature — a device reporting
// hundreds in one batch is malfunctioning, not busy.
const MaxStopEventsPerBatch = 200

// Batch is one upload from a device.
type Batch struct {
	// DeviceID maps to vehicles.external_id. The client never sees or supplies
	// our internal vehicle UUID.
	DeviceID string `json:"device_id"`

	// SentAt is the device's clock at the moment of transmission. Compared
	// against the server's receive time it yields a per-batch clock offset,
	// which is what makes the device's recorded_at values interpretable at all.
	SentAt time.Time `json:"sent_at"`

	Readings []Reading `json:"readings"`

	// StopEvents the device detected for itself. Optional: a batch may carry
	// only positions.
	//
	// These ride along with the telemetry rather than going to a separate
	// endpoint. A battery-constrained device should not spend a second round
	// trip and a second radio wake-up on data it already has in hand, and one
	// request means one idempotency story rather than two.
	//
	// The server derives its own stop events independently and stores both.
	// Neither overwrites the other — see ADR-002.
	StopEvents []StopEvent `json:"stop_events,omitempty"`

	// StatusEvents are the worker's own declarations of what they were doing.
	// Optional, and rare: a handful a day against thousands of positions.
	//
	// They ride along with the telemetry for the same reasons stop events do —
	// one radio wake-up, one idempotency story — but they are a different kind
	// of thing. A position is a measurement; this is a claim, and the server
	// stores it as one. See ADR-014.
	StatusEvents []WorkerStatusEvent `json:"status_events,omitempty"`

	// QueueDepth is how many items the device held when it sent this batch, this
	// batch included.
	//
	// A pointer, so "an older app that does not report it" stays
	// distinguishable from "a drained queue". Collapsing those would make every
	// pre-upgrade device look permanently settled, which is the exact
	// misreading this field exists to prevent. See ADR-014.
	QueueDepth *int `json:"queue_depth,omitempty"`
}

// WorkerStatusEvent is a worker declaring what they are doing.
//
// Unlike every other item on this wire it is not derived from a sensor, so it
// is the first thing here that can be wrong on purpose. It is still stored
// exactly as reported: a claim that disagrees with the evidence is the
// measurement this system exists to make, and one that cannot be stored cannot
// be counted. See ADR-014.
type WorkerStatusEvent struct {
	// EventID is client-generated, same UUIDv7 reasoning as ReadingID.
	EventID uuid.UUID `json:"event_id"`

	// Status is one of the StatusWorking..StatusPrivacy constants above.
	Status string `json:"status"`

	// RecordedAt is the device clock when the worker pressed the button. The
	// worker controls this clock; see the schema comment for what that costs.
	RecordedAt time.Time `json:"recorded_at"`

	// Where the worker was, when the device had a fix. Both or neither: half a
	// coordinate is not a location.
	Lat *float64 `json:"lat,omitempty"`
	Lon *float64 `json:"lon,omitempty"`
}

// Validate reports why a status event is unacceptable, or nil if it is fine.
//
// Deliberately absent: any check that the transition is legal. ADR-014 bars
// entering privacy mode while working, and that is enforced in the UI, not
// here. An illegal transition reaching this point means the device
// misbehaved — and the event is the only evidence of it, so refusing the
// write would destroy exactly the thing worth keeping.
func (e WorkerStatusEvent) Validate(now time.Time) error {
	if e.EventID == uuid.Nil {
		return fmt.Errorf("event_id is required")
	}
	switch e.Status {
	case StatusWorking, StatusOnBreak, StatusOffShift, StatusPrivacy:
	default:
		return fmt.Errorf("status %q is not recognised", e.Status)
	}
	if e.RecordedAt.IsZero() {
		return fmt.Errorf("recorded_at is required")
	}
	if e.RecordedAt.After(now.Add(MaxClockSkewAhead)) {
		return fmt.Errorf("recorded_at is more than %s in the future", MaxClockSkewAhead)
	}
	if (e.Lat == nil) != (e.Lon == nil) {
		return fmt.Errorf("lat and lon must be given together or not at all")
	}
	if e.Lat != nil {
		if *e.Lat < -90 || *e.Lat > 90 || isNotFinite(*e.Lat) {
			return fmt.Errorf("lat %v out of range [-90, 90]", *e.Lat)
		}
		if *e.Lon < -180 || *e.Lon > 180 || isNotFinite(*e.Lon) {
			return fmt.Errorf("lon %v out of range [-180, 180]", *e.Lon)
		}
	}
	return nil
}

// StopEvent is a stop the device detected on its own, using sensor context the
// server never sees.
type StopEvent struct {
	// EventID is client-generated, same UUIDv7 reasoning as ReadingID: it makes
	// replay a no-op.
	EventID uuid.UUID `json:"event_id"`

	ArrivedAt time.Time `json:"arrived_at"`

	// Nil while the vehicle is still stopped. A device reports arrival
	// immediately and departure later, so an open stop is normal rather than
	// an error.
	DepartedAt *time.Time `json:"departed_at,omitempty"`

	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
}

// Validate reports why a stop event is unacceptable, or nil if it is fine.
// Mirrors the CHECK constraints on stop_events for the same reason
// Reading.Validate does — a bad row would abort the whole insert.
func (s StopEvent) Validate(now time.Time) error {
	if s.EventID == uuid.Nil {
		return fmt.Errorf("event_id is required")
	}
	if s.ArrivedAt.IsZero() {
		return fmt.Errorf("arrived_at is required")
	}
	if s.ArrivedAt.After(now.Add(MaxClockSkewAhead)) {
		return fmt.Errorf("arrived_at is more than %s in the future", MaxClockSkewAhead)
	}
	if s.DepartedAt != nil {
		if s.DepartedAt.Before(s.ArrivedAt) {
			return fmt.Errorf("departed_at is before arrived_at")
		}
		if s.DepartedAt.After(now.Add(MaxClockSkewAhead)) {
			return fmt.Errorf("departed_at is more than %s in the future", MaxClockSkewAhead)
		}
	}
	if s.Lat < -90 || s.Lat > 90 || isNotFinite(s.Lat) {
		return fmt.Errorf("lat %v out of range [-90, 90]", s.Lat)
	}
	if s.Lon < -180 || s.Lon > 180 || isNotFinite(s.Lon) {
		return fmt.Errorf("lon %v out of range [-180, 180]", s.Lon)
	}
	return nil
}

// Reading is a single position sample.
//
// Optional fields are pointers rather than values so that "the device did not
// report this" is distinguishable from "the device reported zero". A missing
// speed decoded as 0 would silently turn an unknown sample into a stationary
// one and corrupt every idle-time aggregate downstream — see ADR-001.
type Reading struct {
	// ReadingID is generated by the client as a UUIDv7 and is the primary key.
	// It is what makes replay a no-op: the server inserts ON CONFLICT DO
	// NOTHING, so a batch redelivered after a timeout costs a conflict check.
	ReadingID uuid.UUID `json:"reading_id"`

	// RecordedAt is the device clock at sample time. Not trusted on its own.
	RecordedAt time.Time `json:"recorded_at"`

	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`

	SpeedMPS    *float32 `json:"speed_mps,omitempty"`
	HeadingDeg  *float32 `json:"heading_deg,omitempty"`
	AccuracyM   *float32 `json:"accuracy_m,omitempty"`
	BatteryPct  *int16   `json:"battery_pct,omitempty"`
	MotionState *string  `json:"motion_state,omitempty"`
}

// Rejection names one item the server refused, and why.
type Rejection struct {
	// ID is the reading_id or event_id the server refused. A string rather than
	// a uuid.UUID because an item can be rejected precisely for having an
	// unparseable or zero id, and the client still needs to know which entry in
	// its queue to discard.
	ID     string `json:"id"`
	Reason string `json:"reason"`
}

// IngestResponse is returned for an accepted batch.
//
// Partial acceptance is deliberate. Rejecting an entire batch because one
// reading is malformed turns that batch into a poison message: the client's
// durable queue retries it forever and never drains again, permanently breaking
// offline sync for that device. Instead the valid readings are taken and the
// bad ones are named, so the client can drop exactly those and make progress.
type IngestResponse struct {
	Accepted       int `json:"accepted"`
	AcceptedStops  int `json:"accepted_stops"`
	AcceptedStatus int `json:"accepted_status"`

	Rejected       []Rejection `json:"rejected,omitempty"`
	RejectedStops  []Rejection `json:"rejected_stops,omitempty"`
	RejectedStatus []Rejection `json:"rejected_status,omitempty"`

	// ServerStatus is present only when the vehicle's newest status was written
	// by the server rather than the worker, which is how a phone learns that its
	// forgotten shift was closed. See ADR-016.
	ServerStatus *ServerStatus `json:"server_status,omitempty"`
}

// ServerStatus is a status event the server authored, as told to the device.
type ServerStatus struct {
	// EventID is stable across replies, so hearing it again is a no-op.
	EventID    uuid.UUID `json:"event_id"`
	Status     string    `json:"status"`
	RecordedAt time.Time `json:"recorded_at"`
}

// Validate reports why a reading is unacceptable, or nil if it is fine.
//
// These rules deliberately mirror the CHECK constraints in the positions table.
// That duplication is load-bearing rather than sloppy: the batch writer inserts
// a flush as a single multi-row statement, so one row violating a constraint
// would abort the insert for every other row in that flush. Catching it here
// keeps one bad reading from destroying a batch of five hundred good ones.
func (r Reading) Validate(now time.Time) error {
	if r.ReadingID == uuid.Nil {
		return fmt.Errorf("reading_id is required")
	}
	if r.RecordedAt.IsZero() {
		return fmt.Errorf("recorded_at is required")
	}
	if r.RecordedAt.After(now.Add(MaxClockSkewAhead)) {
		return fmt.Errorf("recorded_at is more than %s in the future", MaxClockSkewAhead)
	}
	if r.Lat < -90 || r.Lat > 90 {
		return fmt.Errorf("lat %v out of range [-90, 90]", r.Lat)
	}
	if r.Lon < -180 || r.Lon > 180 {
		return fmt.Errorf("lon %v out of range [-180, 180]", r.Lon)
	}
	// NaN and Inf decode happily from some JSON producers but cannot be stored
	// as a Postgres double precision, so they have to be caught here.
	if isNotFinite(r.Lat) || isNotFinite(r.Lon) {
		return fmt.Errorf("lat/lon must be finite numbers")
	}
	if r.SpeedMPS != nil && (*r.SpeedMPS < 0 || isNotFinite32(*r.SpeedMPS)) {
		return fmt.Errorf("speed_mps %v must be a finite non-negative number", *r.SpeedMPS)
	}
	if r.HeadingDeg != nil && (*r.HeadingDeg < 0 || *r.HeadingDeg > 360 || isNotFinite32(*r.HeadingDeg)) {
		return fmt.Errorf("heading_deg %v out of range [0, 360]", *r.HeadingDeg)
	}
	if r.AccuracyM != nil && (*r.AccuracyM < 0 || isNotFinite32(*r.AccuracyM)) {
		return fmt.Errorf("accuracy_m %v must be a finite non-negative number", *r.AccuracyM)
	}
	if r.BatteryPct != nil && (*r.BatteryPct < 0 || *r.BatteryPct > 100) {
		return fmt.Errorf("battery_pct %d out of range [0, 100]", *r.BatteryPct)
	}
	if r.MotionState != nil {
		switch *r.MotionState {
		case MotionStill, MotionWalking, MotionDriving, MotionUnknown:
		default:
			return fmt.Errorf("motion_state %q is not recognised", *r.MotionState)
		}
	}
	return nil
}

// Validate checks batch-level invariants. Individual readings are validated
// separately so that they can be rejected individually.
func (b Batch) Validate() error {
	if b.DeviceID == "" {
		return fmt.Errorf("device_id is required")
	}
	// A batch must carry something. Any one alone is fine: a device with
	// nothing but a departure to report should not have to invent a position,
	// and a worker pressing "off shift" indoors with no fix should not have to
	// wait for one.
	if len(b.Readings) == 0 && len(b.StopEvents) == 0 && len(b.StatusEvents) == 0 {
		return fmt.Errorf("batch must contain readings, stop_events or status_events")
	}
	if len(b.Readings) > MaxReadingsPerBatch {
		return fmt.Errorf("batch has %d readings, limit is %d", len(b.Readings), MaxReadingsPerBatch)
	}
	if len(b.StopEvents) > MaxStopEventsPerBatch {
		return fmt.Errorf("batch has %d stop_events, limit is %d", len(b.StopEvents), MaxStopEventsPerBatch)
	}
	if len(b.StatusEvents) > MaxStatusEventsPerBatch {
		return fmt.Errorf("batch has %d status_events, limit is %d", len(b.StatusEvents), MaxStatusEventsPerBatch)
	}
	// Negative is not "unknown" -- that is what omitting the field means. A
	// negative depth is a client bug, and taking it would put a number in the
	// table that no reader can interpret.
	if b.QueueDepth != nil && *b.QueueDepth < 0 {
		return fmt.Errorf("queue_depth %d must not be negative", *b.QueueDepth)
	}
	return nil
}

// Written out rather than using math.IsNaN/IsInf so the intent reads clearly at
// each call site: x != x is only true for NaN.
func isNotFinite(f float64) bool {
	return f != f || f > 1e308 || f < -1e308
}

func isNotFinite32(f float32) bool {
	return f != f || f > 3.4e38 || f < -3.4e38
}
