package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
	"github.com/KaiTseHuang780911/fleet-telemetry/internal/wire"
)

func getStatus(t *testing.T, h http.Handler, id string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/v1/vehicles/"+id+"/status", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestVehicleStatusRejectsANonUUIDPath(t *testing.T) {
	h := newTestServer(t, &fakeStore{}, &fakeWriter{accept: true})

	rec := getStatus(t, h, "not-a-uuid")
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

// The distinction this endpoint exists to make. 404 is "no such vehicle";
// 200 with a null `current` is "this worker has never declared anything", which
// is true of every vehicle recorded before phase 7. Every read before this one
// could conflate the two, because an empty list answers both.
func TestVehicleStatusSeparatesUnknownVehicleFromSilentOne(t *testing.T) {
	t.Run("unknown vehicle is 404", func(t *testing.T) {
		st := &fakeStore{snapErr: store.ErrVehicleNotFound}
		h := newTestServer(t, st, &fakeWriter{accept: true})

		rec := getStatus(t, h, uuid.New().String())
		if rec.Code != http.StatusNotFound {
			t.Errorf("status = %d, want 404", rec.Code)
		}
	})

	t.Run("known vehicle with no status is 200 and null", func(t *testing.T) {
		id := uuid.New()
		st := &fakeStore{snapshot: store.WorkerStatusSnapshot{VehicleID: id}}
		h := newTestServer(t, st, &fakeWriter{accept: true})

		rec := getStatus(t, h, id.String())
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}

		// Asserted on the raw body, not on a decoded struct: the whole contract
		// is that the KEY is present and the value is null. Decoding into
		// WorkerStatusResponse would give a nil pointer either way and prove
		// nothing about what a browser receives.
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
			t.Fatalf("decode: %v", err)
		}
		for _, key := range []string{"current", "queue_depth", "queue_depth_at"} {
			v, ok := raw[key]
			if !ok {
				t.Errorf("%q is missing; it must be present and null so a client can ask the question", key)
				continue
			}
			if string(v) != "null" {
				t.Errorf("%q = %s, want null", key, v)
			}
		}
	})
}

func TestVehicleStatusReportsTheDeclaredStatusAndItsLag(t *testing.T) {
	id := uuid.New()
	recorded := time.Date(2026, 12, 19, 8, 0, 0, 0, time.UTC)
	lat, lon := 49.2827, -123.1207

	st := &fakeStore{snapshot: store.WorkerStatusSnapshot{
		VehicleID: id,
		Current: &store.WorkerStatusEvent{
			ID:         uuid.New(),
			VehicleID:  id,
			Status:     store.StatusWorking,
			RecordedAt: recorded,
			// Six hours late: the device was offline, or its clock is slow.
			// One event cannot tell those apart, which is why the number is
			// published rather than acted on. See ADR-014.
			ReceivedAt: recorded.Add(6 * time.Hour),
			Lat:        &lat,
			Lon:        &lon,
		},
		QueueDepth:   ptr(214),
		QueueDepthAt: ptr(recorded.Add(6 * time.Hour)),
	}}
	h := newTestServer(t, st, &fakeWriter{accept: true})

	rec := getStatus(t, h, id.String())
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body)
	}

	var got WorkerStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Current == nil {
		t.Fatal("expected a current status")
	}
	if got.Current.Status != store.StatusWorking {
		t.Errorf("status = %q, want %q", got.Current.Status, store.StatusWorking)
	}
	if got.Current.LagSeconds != 6*3600 {
		t.Errorf("lag_seconds = %d, want %d", got.Current.LagSeconds, 6*3600)
	}
	if got.QueueDepth == nil || *got.QueueDepth != 214 {
		t.Errorf("queue_depth = %v, want 214", got.QueueDepth)
	}
}

func TestTelemetryStoresStatusEvents(t *testing.T) {
	st := &fakeStore{}
	h := newTestServer(t, st, &fakeWriter{accept: true})

	body := fmt.Sprintf(`{
		"device_id":"device-1",
		"sent_at":%q,
		"status_events":[
		  {"event_id":%q,"status":"working","recorded_at":%q,"lat":49.2827,"lon":-123.1207},
		  {"event_id":%q,"status":"off_shift","recorded_at":%q}
		]
	}`,
		time.Now().UTC().Format(time.RFC3339Nano),
		uuid.New(), time.Now().UTC().Add(-2*time.Hour).Format(time.RFC3339Nano),
		uuid.New(), time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano),
	)

	rec := postTelemetry(t, h, body)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202: %s", rec.Code, rec.Body)
	}

	var resp wire.IngestResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.AcceptedStatus != 2 {
		t.Errorf("accepted_status = %d, want 2", resp.AcceptedStatus)
	}
	if len(st.insertedStatus) != 2 {
		t.Fatalf("store received %d status events, want 2", len(st.insertedStatus))
	}
	// The second event carried no position, and that must survive as absent
	// rather than becoming (0, 0) -- which is a real place in the Gulf of
	// Guinea and would plot there.
	if st.insertedStatus[1].Lat != nil || st.insertedStatus[1].Lon != nil {
		t.Errorf("a status event with no fix stored lat=%v lon=%v, want both nil",
			st.insertedStatus[1].Lat, st.insertedStatus[1].Lon)
	}
}

// One bad status event must not cost the good ones, for the same reason one bad
// reading does not: the client's durable queue would retry the batch forever
// and never drain again.
func TestTelemetryRejectsOneBadStatusEventAndKeepsTheRest(t *testing.T) {
	st := &fakeStore{}
	h := newTestServer(t, st, &fakeWriter{accept: true})

	goodID, badID := uuid.New(), uuid.New()
	body := fmt.Sprintf(`{
		"device_id":"device-1",
		"sent_at":%q,
		"status_events":[
		  {"event_id":%q,"status":"working","recorded_at":%q},
		  {"event_id":%q,"status":"on_lunch","recorded_at":%q}
		]
	}`,
		time.Now().UTC().Format(time.RFC3339Nano),
		goodID, time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano),
		badID, time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano),
	)

	rec := postTelemetry(t, h, body)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202: %s", rec.Code, rec.Body)
	}

	var resp wire.IngestResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.AcceptedStatus != 1 {
		t.Errorf("accepted_status = %d, want 1", resp.AcceptedStatus)
	}
	if len(resp.RejectedStatus) != 1 {
		t.Fatalf("rejected_status has %d entries, want 1", len(resp.RejectedStatus))
	}
	if resp.RejectedStatus[0].ID != badID.String() {
		t.Errorf("rejected the wrong event: %s", resp.RejectedStatus[0].ID)
	}
	if len(st.insertedStatus) != 1 || st.insertedStatus[0].ID != goodID {
		t.Errorf("the good event did not reach the store: %+v", st.insertedStatus)
	}
}

func TestTelemetryRecordsQueueDepth(t *testing.T) {
	t.Run("a reported depth is stored", func(t *testing.T) {
		st := &fakeStore{}
		h := newTestServer(t, st, &fakeWriter{accept: true})

		body := fmt.Sprintf(`{"device_id":"device-1","sent_at":%q,"queue_depth":214,"readings":[%s]}`,
			time.Now().UTC().Format(time.RFC3339Nano), validReadingJSON(uuid.New().String(), -time.Minute))

		if rec := postTelemetry(t, h, body); rec.Code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202: %s", rec.Code, rec.Body)
		}
		if st.syncCalls != 1 {
			t.Fatalf("RecordDeviceSyncState called %d times, want 1", st.syncCalls)
		}
		if st.syncDepth != 214 {
			t.Errorf("depth = %d, want 214", st.syncDepth)
		}
	})

	t.Run("a depth of 0 is stored, not skipped", func(t *testing.T) {
		// 0 is the only value that makes a timesheet settled, so treating it as
		// "nothing to report" would discard the one answer worth having.
		st := &fakeStore{}
		h := newTestServer(t, st, &fakeWriter{accept: true})

		body := fmt.Sprintf(`{"device_id":"device-1","sent_at":%q,"queue_depth":0,"readings":[%s]}`,
			time.Now().UTC().Format(time.RFC3339Nano), validReadingJSON(uuid.New().String(), -time.Minute))

		if rec := postTelemetry(t, h, body); rec.Code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202: %s", rec.Code, rec.Body)
		}
		if st.syncCalls != 1 {
			t.Errorf("a depth of 0 should still be recorded; calls = %d", st.syncCalls)
		}
	})

	t.Run("an omitted depth writes nothing", func(t *testing.T) {
		st := &fakeStore{}
		h := newTestServer(t, st, &fakeWriter{accept: true})

		body := fmt.Sprintf(`{"device_id":"device-1","sent_at":%q,"readings":[%s]}`,
			time.Now().UTC().Format(time.RFC3339Nano), validReadingJSON(uuid.New().String(), -time.Minute))

		if rec := postTelemetry(t, h, body); rec.Code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202: %s", rec.Code, rec.Body)
		}
		if st.syncCalls != 0 {
			t.Errorf("an app that does not report a depth must not write one; calls = %d", st.syncCalls)
		}
	})

	t.Run("a failed depth write does not fail the batch", func(t *testing.T) {
		// The readings are already accepted and durable by this point. Telling
		// the client to resend over a cosmetic write would turn a nuisance into
		// data loss on a client that trusts the error.
		st := &fakeStore{syncErr: errors.New("boom")}
		h := newTestServer(t, st, &fakeWriter{accept: true})

		body := fmt.Sprintf(`{"device_id":"device-1","sent_at":%q,"queue_depth":5,"readings":[%s]}`,
			time.Now().UTC().Format(time.RFC3339Nano), validReadingJSON(uuid.New().String(), -time.Minute))

		if rec := postTelemetry(t, h, body); rec.Code != http.StatusAccepted {
			t.Errorf("status = %d, want 202 despite the sync-state failure: %s", rec.Code, rec.Body)
		}
	})
}

func TestTelemetryReportsAStatusStoreFailure(t *testing.T) {
	st := &fakeStore{statusErr: errors.New("boom")}
	h := newTestServer(t, st, &fakeWriter{accept: true})

	body := fmt.Sprintf(`{"device_id":"device-1","sent_at":%q,"status_events":[{"event_id":%q,"status":"working","recorded_at":%q}]}`,
		time.Now().UTC().Format(time.RFC3339Nano),
		uuid.New(), time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano),
	)

	rec := postTelemetry(t, h, body)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500: %s", rec.Code, rec.Body)
	}
}
