package wire

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func validStatusEvent() WorkerStatusEvent {
	return WorkerStatusEvent{
		EventID:    uuid.MustParse("018f3c4a-0000-7000-8000-00000000000a"),
		Status:     StatusWorking,
		RecordedAt: testNow.Add(-time.Minute),
		Lat:        ptr(49.2827),
		Lon:        ptr(-123.1207),
	}
}

func TestWorkerStatusEventValidate(t *testing.T) {
	for _, tc := range []struct {
		name    string
		mutate  func(*WorkerStatusEvent)
		wantErr string // substring; empty means the event must be accepted
	}{
		{name: "valid"},
		{
			name:    "zero event id",
			mutate:  func(e *WorkerStatusEvent) { e.EventID = uuid.Nil },
			wantErr: "event_id is required",
		},
		{
			name:    "unknown status",
			mutate:  func(e *WorkerStatusEvent) { e.Status = "on_lunch" },
			wantErr: `status "on_lunch" is not recognised`,
		},
		{
			name:    "empty status",
			mutate:  func(e *WorkerStatusEvent) { e.Status = "" },
			wantErr: "is not recognised",
		},
		{
			name:    "zero recorded_at",
			mutate:  func(e *WorkerStatusEvent) { e.RecordedAt = time.Time{} },
			wantErr: "recorded_at is required",
		},
		{
			// The same asymmetry Reading.Validate has, for the same reason: a
			// claim timestamped in the past is what an offline queue produces
			// and is entirely normal, while one from the future cannot be
			// legitimate.
			name:    "recorded_at far in the future",
			mutate:  func(e *WorkerStatusEvent) { e.RecordedAt = testNow.Add(25 * time.Hour) },
			wantErr: "in the future",
		},
		{
			name:   "recorded_at hours in the past is fine",
			mutate: func(e *WorkerStatusEvent) { e.RecordedAt = testNow.Add(-9 * time.Hour) },
		},
		{
			name:   "no position at all is fine",
			mutate: func(e *WorkerStatusEvent) { e.Lat, e.Lon = nil, nil },
		},
		{
			name:    "lat without lon",
			mutate:  func(e *WorkerStatusEvent) { e.Lon = nil },
			wantErr: "together or not at all",
		},
		{
			name:    "lon without lat",
			mutate:  func(e *WorkerStatusEvent) { e.Lat = nil },
			wantErr: "together or not at all",
		},
		{
			name:    "lat out of range",
			mutate:  func(e *WorkerStatusEvent) { e.Lat = ptr(91.0) },
			wantErr: "lat 91 out of range",
		},
		{
			name:    "lon out of range",
			mutate:  func(e *WorkerStatusEvent) { e.Lon = ptr(-180.5) },
			wantErr: "lon -180.5 out of range",
		},
		{
			name:    "NaN latitude",
			mutate:  func(e *WorkerStatusEvent) { e.Lat = ptr(nan()) },
			wantErr: "lat NaN out of range",
		},
		{
			// ADR-014 bars entering privacy mode from working, and that is a UI
			// constraint on purpose. An illegal transition arriving here is the
			// only evidence the device misbehaved, so it is stored and flagged
			// rather than refused -- refusing it destroys the evidence.
			name:   "privacy is accepted; transition legality is not checked here",
			mutate: func(e *WorkerStatusEvent) { e.Status = StatusPrivacy },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := validStatusEvent()
			if tc.mutate != nil {
				tc.mutate(&e)
			}

			err := e.Validate(testNow)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("expected the event to be accepted, got %v", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected an error containing %q, got nil", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("expected an error containing %q, got %v", tc.wantErr, err)
			}
		})
	}
}

func nan() float64 {
	zero := 0.0
	return zero / zero
}

func TestBatchValidateAcceptsStatusEventsAlone(t *testing.T) {
	// A worker pressing "off shift" indoors has no fix to offer and no stop to
	// report. Requiring a position alongside would make the button unusable in
	// exactly the place it is most likely to be pressed.
	b := Batch{
		DeviceID:     "device-1",
		SentAt:       testNow,
		StatusEvents: []WorkerStatusEvent{validStatusEvent()},
	}
	if err := b.Validate(); err != nil {
		t.Errorf("a status-only batch should be accepted, got %v", err)
	}
}

func TestBatchValidateStatusEventAndQueueDepthLimits(t *testing.T) {
	for _, tc := range []struct {
		name    string
		mutate  func(*Batch)
		wantErr string
	}{
		{
			name: "too many status events",
			mutate: func(b *Batch) {
				b.StatusEvents = make([]WorkerStatusEvent, MaxStatusEventsPerBatch+1)
			},
			wantErr: "status_events, limit is",
		},
		{
			name:   "queue depth of zero is a real answer",
			mutate: func(b *Batch) { b.QueueDepth = ptr(0) },
		},
		{
			name:   "queue depth omitted is a different answer",
			mutate: func(b *Batch) { b.QueueDepth = nil },
		},
		{
			name:    "negative queue depth",
			mutate:  func(b *Batch) { b.QueueDepth = ptr(-1) },
			wantErr: "queue_depth -1 must not be negative",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b := Batch{
				DeviceID:     "device-1",
				SentAt:       testNow,
				StatusEvents: []WorkerStatusEvent{validStatusEvent()},
			}
			tc.mutate(&b)

			err := b.Validate()
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("expected the batch to be accepted, got %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("expected an error containing %q, got %v", tc.wantErr, err)
			}
		})
	}
}

// queue_depth and the position pair all use pointers so that "the device did
// not report this" stays distinguishable from a reported zero. For queue_depth
// that distinction is the whole feature: an app older than the field and a
// drained queue must not look the same, or every pre-upgrade device reads as
// permanently settled.
func TestStatusWireOmitsAbsentFieldsRatherThanSendingZero(t *testing.T) {
	raw, err := json.Marshal(Batch{
		DeviceID:     "device-1",
		SentAt:       testNow,
		StatusEvents: []WorkerStatusEvent{{EventID: uuid.New(), Status: StatusOffShift, RecordedAt: testNow}},
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, key := range []string{"queue_depth", "lat", "lon"} {
		if strings.Contains(string(raw), key) {
			t.Errorf("%q should be omitted when absent, body was %s", key, raw)
		}
	}

	raw, err = json.Marshal(Batch{
		DeviceID:     "device-1",
		SentAt:       testNow,
		QueueDepth:   ptr(0),
		StatusEvents: []WorkerStatusEvent{{EventID: uuid.New(), Status: StatusOffShift, RecordedAt: testNow}},
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !strings.Contains(string(raw), `"queue_depth":0`) {
		t.Errorf("a reported depth of 0 must appear on the wire, body was %s", raw)
	}
}
