package api

import (
	"encoding/json"
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
	"github.com/KaiTseHuang780911/fleet-telemetry/internal/wire"
)

// The dashboard in /web declares these shapes by hand in src/api/types.ts.
// Nothing connects the two files, so renaming a Go field would leave the
// TypeScript compiling happily against a key the server no longer sends — a
// failure that shows up at runtime, as undefined, in a browser.
//
// These tests are the connection. They pin the wire shape of every response the
// API serves, so a Go-side change fails here with a message naming the file to
// update. Codegen was the alternative; this is a fraction of the machinery and
// catches the same class of mistake.
//
// What this does NOT do is verify the TypeScript is right. If a key was typed
// wrong in types.ts on the first day, these tests pass and the dashboard is
// still broken. Only using it catches that.

const typesFile = "web/src/api/types.ts"

func ptr[T any](v T) *T { return &v }

// keysOf marshals a value and returns its top-level JSON keys, sorted.
func keysOf(t *testing.T, v any) []string {
	t.Helper()

	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %T: %v", v, err)
	}

	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		t.Fatalf("unmarshal %T into a key map: %v", v, err)
	}

	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func equalKeys(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// populatedPosition has every optional field set, so the full key set is
// visible. The zero-value case is covered separately below.
func populatedPosition() store.Position {
	return store.Position{
		ReadingID:   uuid.New(),
		VehicleID:   uuid.New(),
		RecordedAt:  time.Now().UTC(),
		ReceivedAt:  time.Now().UTC(),
		Lat:         49.2827,
		Lon:         -123.1207,
		SpeedMPS:    ptr(float32(12.5)),
		HeadingDeg:  ptr(float32(180)),
		AccuracyM:   ptr(float32(8.5)),
		BatteryPct:  ptr(int16(80)),
		MotionState: ptr("driving"),
	}
}

func populatedStopEvent(source string) store.StopEvent {
	departed := time.Now().UTC()
	return store.StopEvent{
		ID:         uuid.New(),
		VehicleID:  uuid.New(),
		TripID:     ptr(uuid.New()),
		Source:     source,
		ArrivedAt:  departed.Add(-10 * time.Minute),
		DepartedAt: &departed,
		Lat:        49.2827,
		Lon:        -123.1207,
	}
}

func populatedVehicle() store.Vehicle {
	return store.Vehicle{
		ID:             uuid.New(),
		ExternalID:     "device-1",
		Label:          "device-1",
		CreatedAt:      time.Now().UTC(),
		LastReportedAt: ptr(time.Now().UTC()),
	}
}

// TestResponseJSONKeys pins the complete key set of every response body.
//
// Sorted exact comparison, not a subset check: an added key has to be added
// here too, which is the point — a new field the dashboard does not know about
// should be a deliberate act, not a silent one.
func TestResponseJSONKeys(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value any
		want  []string
	}{
		{
			name:  "Vehicle (GET /v1/vehicles)",
			value: populatedVehicle(),
			want:  []string{"created_at", "external_id", "id", "label", "last_reported_at"},
		},
		{
			// Vehicle is embedded, so its fields are promoted and appear
			// alongside "latest" rather than nested under it. If that ever
			// changes to a named field the key set collapses to two and this
			// test says so.
			name: "FleetVehicle (GET /v1/fleet/latest)",
			value: store.FleetVehicle{
				Vehicle:            populatedVehicle(),
				Latest:             ptr(populatedPosition()),
				WorkerStatus:       ptr(store.StatusPrivacy),
				WorkerStatusAt:     ptr(time.Now().UTC()),
				LastMovedAt:        ptr(time.Now().UTC()),
				WorkerStatusSource: ptr(store.SourceServer),
			},
			want: []string{
				"created_at", "external_id", "id", "label", "last_moved_at",
				"last_reported_at", "latest", "worker_status", "worker_status_at",
				"worker_status_source",
			},
		},
		{
			name:  "Position",
			value: populatedPosition(),
			want: []string{
				"accuracy_m", "battery_pct", "heading_deg", "lat", "lon", "motion_state",
				"reading_id", "received_at", "recorded_at", "speed_mps", "vehicle_id",
			},
		},
		{
			name:  "PositionPage (GET /v1/vehicles/{id}/positions)",
			value: store.PositionPage{Positions: []store.Position{populatedPosition()}, Truncated: true},
			want:  []string{"positions", "truncated"},
		},
		{
			name: "ActiveDay (GET /v1/vehicles/{id}/days)",
			value: store.ActiveDay{
				Day: time.Now().UTC(), Fixes: 800,
				First: time.Now().UTC(), Last: time.Now().UTC(),
			},
			want: []string{"day", "first", "fixes", "last"},
		},
		{
			name:  "StopEvent (GET /v1/vehicles/{id}/stops)",
			value: populatedStopEvent(store.SourceClient),
			want: []string{
				"arrived_at", "departed_at", "id", "lat", "lon", "source", "trip_id", "vehicle_id",
			},
		},
		{
			name: "Trip (GET /v1/vehicles/{id}/trips)",
			value: store.Trip{
				ID: uuid.New(), VehicleID: uuid.New(), Source: store.SourceDerived,
				StartedAt: time.Now().UTC(), EndedAt: ptr(time.Now().UTC()),
				DistanceM: 1234.5, ReceivedAt: time.Now().UTC(),
			},
			want: []string{
				"distance_m", "ended_at", "id", "received_at", "source", "started_at", "vehicle_id",
			},
		},
		{
			name:  "ReconciliationSummary (GET /v1/reconciliation)",
			value: store.ReconciliationSummary{},
			want: []string{
				"client_only", "client_stops", "derived_only", "derived_stops",
				"matched", "mean_delta_meters", "mean_delta_seconds",
			},
		},
		{
			name: "MatchedStopPair",
			value: store.MatchedStopPair{
				DeltaSeconds: 20, DeltaMeters: 22.3,
				Client:  populatedStopEvent(store.SourceClient),
				Derived: populatedStopEvent(store.SourceDerived),
			},
			want: []string{"client", "delta_meters", "delta_seconds", "derived"},
		},
		{
			name:  "ReconciliationDetail (GET /v1/reconciliation/matches)",
			value: store.ReconciliationDetail{},
			want:  []string{"client_only", "derived_only", "matched", "truncated"},
		},
		{
			name: "IngestResponse (POST /v1/telemetry)",
			value: wire.IngestResponse{
				Accepted: 100, AcceptedStops: 2, AcceptedStatus: 1,
				Rejected:       []wire.Rejection{{ID: uuid.New().String(), Reason: "stale"}},
				RejectedStops:  []wire.Rejection{{ID: uuid.New().String(), Reason: "stale"}},
				RejectedStatus: []wire.Rejection{{ID: uuid.New().String(), Reason: "stale"}},
				ServerStatus:   &wire.ServerStatus{EventID: uuid.New(), Status: wire.StatusOffShift},
			},
			want: []string{
				"accepted", "accepted_status", "accepted_stops",
				"rejected", "rejected_status", "rejected_stops", "server_status",
			},
		},
		{
			// Read by mobile/src/api/transport.ts, which ignores the whole
			// object if any of these is missing.
			name:  "ServerStatus (inside IngestResponse)",
			value: wire.ServerStatus{},
			want:  []string{"event_id", "recorded_at", "status"},
		},
		{
			// Every pointer here is deliberately without omitempty, so the key
			// set does not change between a worker who has declared a status
			// and one who never has. The zero-value case below is the half
			// that matters.
			name: "WorkerStatusResponse (GET /v1/vehicles/{id}/status)",
			value: WorkerStatusResponse{
				VehicleID:    uuid.New(),
				Current:      &CurrentWorkerStatus{Status: "working", Lat: ptr(49.28), Lon: ptr(-123.12)},
				QueueDepth:   ptr(0),
				QueueDepthAt: ptr(time.Now()),
				LastMovedAt:  ptr(time.Now()),
			},
			want: []string{
				"current", "last_moved_at", "movement_horizon_s", "queue_depth",
				"queue_depth_at", "vehicle_id",
			},
		},
		{
			name:  "CurrentWorkerStatus (nested in the above)",
			value: CurrentWorkerStatus{Status: "working", Lat: ptr(49.28), Lon: ptr(-123.12)},
			want: []string{
				"lag_seconds", "lat", "lon", "received_at", "recorded_at", "source", "status",
			},
		},
		{
			name:  "Rejection",
			value: wire.Rejection{ID: uuid.New().String(), Reason: "stale"},
			want:  []string{"id", "reason"},
		},
		{
			name:  "errorBody (any 4xx or 5xx)",
			value: errorBody{Error: "vehicle id must be a UUID"},
			want:  []string{"error"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := keysOf(t, tc.value)
			if !equalKeys(got, tc.want) {
				t.Errorf("JSON keys changed.\n got: %v\nwant: %v\nUpdate %s to match, then update this test.",
					got, tc.want, typesFile)
			}
		})
	}
}

// TestOptionalKeysVanishWhenEmpty pins which keys disappear from the wire when
// unset, as opposed to arriving as null.
//
// This is the distinction types.ts encodes as `field?: T` versus `field: T |
// null`, and it is easy to get backwards: Go's omitempty on a nil pointer drops
// the key entirely, while a nil pointer without omitempty serialises to null.
// A client that writes `=== null` for a key that is absent, or checks for
// undefined on a key that is always present, is wrong in a way no type checker
// reports.
func TestOptionalKeysVanishWhenEmpty(t *testing.T) {
	for _, tc := range []struct {
		name     string
		value    any
		want     []string
		optional []string // documented as absent: TypeScript `?:`
	}{
		{
			name:     "Position drops every sensor field it has no value for",
			value:    store.Position{},
			want:     []string{"lat", "lon", "reading_id", "received_at", "recorded_at", "vehicle_id"},
			optional: []string{"accuracy_m", "battery_pct", "heading_deg", "motion_state", "speed_mps"},
		},
		{
			name: "StopEvent keeps trip_id and departed_at as null",
			// No omitempty on either, so an open stop still carries the keys.
			value: store.StopEvent{},
			want: []string{
				"arrived_at", "departed_at", "id", "lat", "lon", "source", "trip_id", "vehicle_id",
			},
			optional: nil,
		},
		{
			name:     "Vehicle keeps last_reported_at as null",
			value:    store.Vehicle{},
			want:     []string{"created_at", "external_id", "id", "label", "last_reported_at"},
			optional: nil,
		},
		{
			name:  "FleetVehicle keeps latest and the worker status as null",
			value: store.FleetVehicle{},
			// The status pair is the case this test exists for. Every vehicle
			// registered before phase 7 has never declared a status, so null is
			// the common answer, not the edge one — and a dropped key would make
			// the dashboard's `worker_status === null` check compile cleanly and
			// never match.
			want: []string{
				"created_at", "external_id", "id", "label", "last_moved_at",
				"last_reported_at", "latest", "worker_status", "worker_status_at",
				"worker_status_source",
			},
			optional: nil,
		},
		{
			name:  "Trip keeps ended_at as null for an open trip",
			value: store.Trip{},
			want: []string{
				"distance_m", "ended_at", "id", "received_at", "source", "started_at", "vehicle_id",
			},
			optional: nil,
		},
		{
			name:     "IngestResponse drops the rejection lists and server_status when there are none",
			value:    wire.IngestResponse{},
			want:     []string{"accepted", "accepted_status", "accepted_stops"},
			optional: []string{"rejected", "rejected_status", "rejected_stops", "server_status"},
		},
		{
			// The point of the whole endpoint's shape. A vehicle that exists
			// and has never declared a status answers 200 with current: null,
			// and a consumer has to be able to see that key to ask the
			// question. An omitempty here would make "never declared" and "the
			// server is older than this field" the same wire bytes.
			name:  "WorkerStatusResponse keeps current, the queue depth and last_moved_at as null",
			value: WorkerStatusResponse{},
			// last_moved_at is null for every vehicle that has not moved inside
			// the horizon, which is the normal state of a parked fleet — so a
			// dropped key would make the dashboard's null check compile and
			// never match. movement_horizon_s is not a pointer and is always
			// present, because a null last_moved_at cannot be read without it.
			want: []string{
				"current", "last_moved_at", "movement_horizon_s", "queue_depth",
				"queue_depth_at", "vehicle_id",
			},
			optional: nil,
		},
		{
			name:  "CurrentWorkerStatus keeps lat and lon as null when the device had no fix",
			value: CurrentWorkerStatus{},
			want: []string{
				"lag_seconds", "lat", "lon", "received_at", "recorded_at", "source", "status",
			},
			optional: nil,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := keysOf(t, tc.value)
			if !equalKeys(got, tc.want) {
				t.Errorf("keys present on a zero value changed.\n got: %v\nwant: %v\nThe optional (?:) fields in %s depend on this.",
					got, tc.want, typesFile)
			}
			// Guard against the list above drifting out of step with itself.
			for _, k := range tc.optional {
				for _, present := range got {
					if k == present {
						t.Errorf("%q is documented as optional but is present on a zero value", k)
					}
				}
			}
		})
	}
}
