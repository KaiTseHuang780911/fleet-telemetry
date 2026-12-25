package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
	"github.com/KaiTseHuang780911/fleet-telemetry/internal/wire"
)

// What an upload is told about the worker's status — ADR-016. Saying nothing is
// always safe, so most of these are about when to stay quiet.
func TestTelemetryReplyServerStatus(t *testing.T) {
	closedAt := time.Now().UTC().Add(-15 * time.Hour).Truncate(time.Millisecond)
	event := func(status, source string) *store.WorkerStatusEvent {
		return &store.WorkerStatusEvent{ID: uuid.New(), Status: status, Source: source, RecordedAt: closedAt}
	}
	const live, held = -30 * time.Second, -20 * time.Minute

	for _, tc := range []struct {
		name  string
		st    *fakeStore
		ages  []time.Duration // of the readings, relative to now
		clock time.Duration   // how far the phone's clock is off
		want  string          // status told, empty for none
	}{
		{name: "a close is told", ages: []time.Duration{live},
			st: &fakeStore{}, want: store.StatusOffShift},
		{name: "a withdrawal is told", ages: []time.Duration{live},
			st:   &fakeStore{snapshot: store.WorkerStatusSnapshot{Current: event(store.StatusWorking, store.SourceServer)}},
			want: store.StatusWorking},
		{name: "the worker's own status is not news", ages: []time.Duration{live},
			st: &fakeStore{snapshot: store.WorkerStatusSnapshot{Current: event(store.StatusOffShift, store.SourceWorker)}}},
		{name: "a close already disproved is not told", ages: []time.Duration{live},
			st: &fakeStore{refuted: true}},
		// The evidence may be in this very batch, and it is written after the
		// reply. One held reading is enough.
		{name: "a device catching up is not told", ages: []time.Duration{held, live},
			st: &fakeStore{}},
		{name: "a slow phone clock does not look like catching up", ages: []time.Duration{live},
			clock: -time.Hour, st: &fakeStore{}, want: store.StatusOffShift},
		{name: "a failed status read does not fail the upload", ages: []time.Duration{live},
			st: &fakeStore{snapErr: errors.New("connection reset")}},
		{name: "a failed check does not fail the upload", ages: []time.Duration{live},
			st: &fakeStore{refutedErr: errors.New("connection reset")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.st.snapshot.Current == nil {
				tc.st.snapshot.Current = event(store.StatusOffShift, store.SourceServer)
			}
			readings := ""
			for i, age := range tc.ages {
				if i > 0 {
					readings += ","
				}
				readings += validReadingJSON(uuid.NewString(), age+tc.clock)
			}
			body := fmt.Sprintf(`{"device_id":"device-1","sent_at":%q,"readings":[%s]}`,
				time.Now().UTC().Add(tc.clock).Format(time.RFC3339Nano), readings)

			rec := postTelemetry(t, newTestServer(t, tc.st, &fakeWriter{accept: true}), body)
			if rec.Code != http.StatusAccepted {
				t.Fatalf("status = %d, want 202: %s", rec.Code, rec.Body)
			}
			var resp wire.IngestResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if tc.want == "" {
				if resp.ServerStatus != nil {
					t.Errorf("told %+v, want nothing", *resp.ServerStatus)
				}
				return
			}
			if resp.ServerStatus == nil {
				t.Fatalf("told nothing, want %s", tc.want)
			}
			if got := *resp.ServerStatus; got.Status != tc.want || !got.RecordedAt.Equal(closedAt) ||
				got.EventID != tc.st.snapshot.Current.ID {
				t.Errorf("told %+v, want %s at %v", got, tc.want, closedAt)
			}
		})
	}
}
