package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
	"github.com/KaiTseHuang780911/fleet-telemetry/internal/wire"
)

// maxBodyBytes caps a telemetry request. Comfortably above a full
// MaxReadingsPerBatch payload, and low enough that a malformed or hostile
// client cannot make the server allocate without bound.
const maxBodyBytes = 4 << 20 // 4 MiB

// retryAfterSeconds is what the server suggests when it sheds load.
//
// Deliberately short: the device holds the batch in durable storage, so a quick
// retry is cheap. The client is responsible for adding jitter — if every device
// obeys the same interval exactly, the retry wave arrives together and recreates
// the overload that caused the 503.
const retryAfterSeconds = "2"

// maxLiveAge separates a live upload from one that is catching up. Stationary
// fixes arrive about 52 s apart and the outbox drains every 30 s, so a reading
// this much older than its own batch was held back.
const maxLiveAge = 5 * time.Minute

func (s *Server) handleTelemetry(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)

	var batch wire.Batch
	// Unknown fields are tolerated on purpose. Mobile clients update on their
	// own schedule, and a newer app sending a field this server does not know
	// yet must not have its entire queue rejected.
	if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge,
				"request body exceeds 4 MiB; split the batch")
			return
		}
		writeError(w, http.StatusBadRequest, "malformed JSON: "+err.Error())
		return
	}

	// Batch-level problems are the client's fault in a way it can fix without
	// guessing, so they are a hard 400. Reading-level problems are handled
	// per-reading below.
	if err := batch.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	vehicleID, err := s.store.VehicleIDForDevice(ctx, batch.DeviceID)
	if err != nil {
		s.logger.Error("resolve vehicle", "device_id", batch.DeviceID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not resolve device")
		return
	}

	receivedAt := time.Now().UTC()

	// The difference between the device's send time and ours is its clock
	// offset. Logged rather than stored for now: acting on it needs a column
	// that does not exist yet, and inventing one before the derivation work in
	// ADR-002 needs it would be speculative.
	if !batch.SentAt.IsZero() {
		s.logger.Debug("clock offset",
			"device_id", batch.DeviceID,
			"offset_ms", receivedAt.Sub(batch.SentAt).Milliseconds())
	}

	positions := make([]store.Position, 0, len(batch.Readings))
	var rejected []wire.Rejection

	for _, rd := range batch.Readings {
		if err := rd.Validate(receivedAt); err != nil {
			rejected = append(rejected, wire.Rejection{
				ID:     rd.ReadingID.String(),
				Reason: err.Error(),
			})
			continue
		}
		positions = append(positions, store.Position{
			ReadingID:   rd.ReadingID,
			VehicleID:   vehicleID,
			RecordedAt:  rd.RecordedAt.UTC(),
			ReceivedAt:  receivedAt,
			Lat:         rd.Lat,
			Lon:         rd.Lon,
			SpeedMPS:    rd.SpeedMPS,
			HeadingDeg:  rd.HeadingDeg,
			AccuracyM:   rd.AccuracyM,
			BatteryPct:  rd.BatteryPct,
			MotionState: rd.MotionState,
		})
	}

	if len(positions) > 0 && !s.writer.Enqueue(positions) {
		// Shed load. Nothing is dropped — the device still holds these readings
		// and will resend. See ADR-003 for why this beats blocking or dropping.
		//
		// Deliberately before the stop-event write: if the readings could not
		// be taken, the client resends the whole batch, and doing the stop
		// write first would leave it done twice. It is idempotent, so that
		// would be harmless — but skipping it is both cheaper and easier to
		// reason about.
		w.Header().Set("Retry-After", retryAfterSeconds)
		writeError(w, http.StatusServiceUnavailable, "ingest buffer full, retry shortly")
		return
	}

	acceptedStops, rejectedStops := s.storeStopEvents(ctx, w, batch, vehicleID, receivedAt)
	if acceptedStops < 0 {
		return // storeStopEvents already wrote the error response
	}

	acceptedStatus, rejectedStatus := s.storeStatusEvents(ctx, w, batch, vehicleID, receivedAt)
	if acceptedStatus < 0 {
		return // storeStatusEvents already wrote the error response
	}

	s.recordSyncState(ctx, batch, vehicleID, receivedAt)

	// 202, not 200: the readings are queued, not yet durably written. Claiming
	// otherwise would be a lie the client acts on by deleting its only copy.
	writeJSON(w, http.StatusAccepted, wire.IngestResponse{
		Accepted:       len(positions),
		AcceptedStops:  acceptedStops,
		AcceptedStatus: acceptedStatus,
		Rejected:       rejected,
		RejectedStops:  rejectedStops,
		RejectedStatus: rejectedStatus,
		ServerStatus:   s.serverStatusFor(ctx, batch, vehicleID),
	})
}

// serverStatusFor is what the device should hear about its own status, or nil
// when there is nothing it does not already know — ADR-016.
//
// Only a status the server wrote is news to the phone. Errors are logged and
// answered with nil: the batch is already accepted, and failing it here would
// make the device resend data the server has.
func (s *Server) serverStatusFor(ctx context.Context, batch wire.Batch, vehicleID uuid.UUID) *wire.ServerStatus {
	if isBacklog(batch) {
		return nil
	}

	snap, err := s.store.WorkerStatusFor(ctx, vehicleID)
	if err != nil {
		s.logger.Warn("read status for reply", "device_id", batch.DeviceID, "err", err)
		return nil
	}
	c := snap.Current
	if c == nil || c.Source != store.SourceServer {
		return nil
	}

	if c.Status == store.StatusOffShift {
		refuted, err := s.store.CloseIsRefuted(ctx, vehicleID, c.RecordedAt, s.movement, s.abandonAfter)
		if err != nil {
			s.logger.Warn("check close for reply", "device_id", batch.DeviceID, "err", err)
			return nil
		}
		if refuted {
			return nil
		}
	}
	return &wire.ServerStatus{EventID: c.ID, Status: c.Status, RecordedAt: c.RecordedAt}
}

// isBacklog reports whether the device is catching up after being offline.
//
// Positions are written after the reply, so the evidence that disproves a close
// can be inside the batch being answered. The next live upload can answer
// safely. Both times are the device's own clock, so a wrong clock cancels out.
func isBacklog(batch wire.Batch) bool {
	for _, r := range batch.Readings {
		if batch.SentAt.Sub(r.RecordedAt) > maxLiveAge {
			return true
		}
	}
	return false
}

// storeStatusEvents validates and writes the worker status transitions in a
// batch.
//
// Written synchronously, like stop events and for the same reason: a worker
// presses these buttons a handful of times a day, so there is nothing to batch,
// and writing inline means the 202 genuinely means "stored" for this part of
// the payload. That matters more here than it does for positions -- this is the
// half of the payload a timesheet is built from.
//
// Returns -1 if it has already written an error response.
func (s *Server) storeStatusEvents(
	ctx context.Context,
	w http.ResponseWriter,
	batch wire.Batch,
	vehicleID uuid.UUID,
	receivedAt time.Time,
) (int, []wire.Rejection) {
	if len(batch.StatusEvents) == 0 {
		return 0, nil
	}

	events := make([]store.WorkerStatusEvent, 0, len(batch.StatusEvents))
	var rejected []wire.Rejection

	for _, se := range batch.StatusEvents {
		if err := se.Validate(receivedAt); err != nil {
			rejected = append(rejected, wire.Rejection{
				ID:     se.EventID.String(),
				Reason: err.Error(),
			})
			continue
		}
		events = append(events, store.WorkerStatusEvent{
			ID:         se.EventID,
			VehicleID:  vehicleID,
			Status:     se.Status,
			RecordedAt: se.RecordedAt.UTC(),
			ReceivedAt: receivedAt,
			Lat:        se.Lat,
			Lon:        se.Lon,
		})
	}

	if len(events) == 0 {
		return 0, rejected
	}

	inserted, err := s.store.InsertWorkerStatusEvents(ctx, events)
	if err != nil {
		s.logger.Error("store worker status events", "device_id", batch.DeviceID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not store status events")
		return -1, nil
	}
	if dupes := len(events) - inserted; dupes > 0 {
		s.logger.Debug("worker status events already present",
			"device_id", batch.DeviceID, "duplicates", dupes)
	}
	return len(events), rejected
}

// recordSyncState stores how much the device still had queued.
//
// Deliberately does not fail the request. The batch is already accepted and
// durable by this point, and a device that cannot write its queue depth must
// not be told to resend data the server has taken -- that would turn a
// cosmetic write into data loss on a client that trusts the error. Logged
// instead, which is the honest trade: a stale depth makes a timesheet look more
// provisional than it is, and that errs the safe way.
func (s *Server) recordSyncState(
	ctx context.Context,
	batch wire.Batch,
	vehicleID uuid.UUID,
	receivedAt time.Time,
) {
	if batch.QueueDepth == nil {
		return
	}
	if err := s.store.RecordDeviceSyncState(ctx, vehicleID, *batch.QueueDepth, receivedAt); err != nil {
		s.logger.Warn("record device sync state",
			"device_id", batch.DeviceID, "depth", *batch.QueueDepth, "err", err)
	}
}

// storeStopEvents validates and writes the device-reported stops in a batch.
//
// These are written synchronously rather than going through the ingest buffer.
// Stops are orders of magnitude rarer than positions — a vehicle makes tens a
// day, not thousands an hour — so they do not need batching, and writing them
// inline means a 202 genuinely does mean "stored" for this half of the payload.
//
// Returns -1 if it has already written an error response.
func (s *Server) storeStopEvents(
	ctx context.Context,
	w http.ResponseWriter,
	batch wire.Batch,
	vehicleID uuid.UUID,
	receivedAt time.Time,
) (int, []wire.Rejection) {
	if len(batch.StopEvents) == 0 {
		return 0, nil
	}

	events := make([]store.StopEvent, 0, len(batch.StopEvents))
	var rejected []wire.Rejection

	for _, se := range batch.StopEvents {
		if err := se.Validate(receivedAt); err != nil {
			rejected = append(rejected, wire.Rejection{
				ID:     se.EventID.String(),
				Reason: err.Error(),
			})
			continue
		}
		events = append(events, store.StopEvent{
			ID:         se.EventID,
			VehicleID:  vehicleID,
			Source:     store.SourceClient,
			ArrivedAt:  se.ArrivedAt.UTC(),
			DepartedAt: se.DepartedAt,
			Lat:        se.Lat,
			Lon:        se.Lon,
		})
	}

	if len(events) == 0 {
		return 0, rejected
	}

	inserted, err := s.store.InsertClientStopEvents(ctx, events)
	if err != nil {
		s.logger.Error("store client stop events", "device_id", batch.DeviceID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not store stop events")
		return -1, nil
	}

	// inserted counts genuinely new rows, so a replayed batch reports fewer
	// than were offered. The client is told how many it sent that were valid,
	// because "you already sent me that" is not something it needs to act on —
	// but the gap is worth seeing when diagnosing a device that retries too
	// eagerly.
	if dupes := len(events) - inserted; dupes > 0 {
		s.logger.Debug("client stop events already present",
			"device_id", batch.DeviceID, "duplicates", dupes)
	}
	return len(events), rejected
}
