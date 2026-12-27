package api

import (
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// WorkerStatusResponse is the body of GET /v1/vehicles/{id}/status.
//
// A hand-written response type rather than the store struct every other read
// returns, because two of these fields are not columns: lag_seconds is
// computed, and current is a nested object that has to be *present and null*
// for a vehicle with no status yet.
//
// None of the pointers carry omitempty, and that is the whole contract. Go
// drops a nil pointer's key entirely under omitempty (`field?: T` in
// TypeScript) and serialises it as null without (`field: T | null`). A consumer
// of this endpoint must be able to ask "has this worker ever declared a
// status?" and get an answer, so the key stays and the value is null. See the
// note in CLAUDE.md and api/internal/api/contract_test.go.
type WorkerStatusResponse struct {
	VehicleID uuid.UUID `json:"vehicle_id"`

	// Current is null for a vehicle that exists and has never reported a
	// status, which is every vehicle recorded before phase 7.
	Current *CurrentWorkerStatus `json:"current"`

	// QueueDepth is how many items the device still held when it last sent a
	// batch, and QueueDepthAt is when that was true.
	//
	// Both null for a device that has never reported it. Read them together or
	// not at all: a depth of 0 from this morning does not mean the queue is
	// empty now, it means it was empty then. See ADR-014 on why a timesheet
	// read from an offline-first system is provisional.
	QueueDepth   *int       `json:"queue_depth"`
	QueueDepthAt *time.Time `json:"queue_depth_at"`

	// LastMovedAt is the newest fix inside the movement horizon that exceeded
	// the still-speed gate — ADR-014 §5's moving status, served beside the
	// declared status rather than on its own endpoint because the question
	// worth asking is about the two together. "Working and has not moved in six
	// hours" is the ADR's §6 case; neither axis says it alone.
	//
	// Null for a vehicle that has not moved inside the horizon, which is both
	// "never moved" and "not moved lately". Read it against MovementHorizonS,
	// which is served alongside precisely so a client is not left guessing what
	// a null means.
	LastMovedAt *time.Time `json:"last_moved_at"`

	// MovementHorizonS bounds the question last_moved_at answers. Published
	// because a null is otherwise uninterpretable: "has not moved" is only
	// meaningful with "...within this much time".
	MovementHorizonS int64 `json:"movement_horizon_s"`
}

// CurrentWorkerStatus is the newest status a worker declared.
type CurrentWorkerStatus struct {
	Status     string    `json:"status"`
	RecordedAt time.Time `json:"recorded_at"`
	ReceivedAt time.Time `json:"received_at"`

	// LagSeconds is received_at - recorded_at: how long this claim took to
	// reach us. Served rather than stored, because it is derivable from two
	// columns that are already here and a third copy of one fact is a third
	// thing to keep consistent.
	//
	// It is large for two very different reasons -- a device that was offline
	// for six hours, and a device whose clock is set six hours slow -- and a
	// single event cannot tell them apart. It is published because the shape
	// over many events can. See ADR-014.
	LagSeconds int64 `json:"lag_seconds"`

	// Where the worker was when they pressed the button, null when the device
	// had no fix to offer.
	Lat *float64 `json:"lat"`
	Lon *float64 `json:"lon"`

	// Source is "worker" for a button press and "server" for a close the
	// backstop inferred — ADR-014 §6. Never null: a status nobody authored
	// cannot exist.
	//
	// It changes what the status *means*, not merely where it came from. An
	// off_shift a worker declared is a fact about their day; an off_shift the
	// server wrote is a statement that it stopped seeing evidence, at an
	// instant it chose. A timesheet that bills the second as the first is the
	// failure this whole ADR lineage is about.
	Source string `json:"source"`
}

// handleVehicleStatus returns a worker's current declared status.
//
// 404 distinguishes "no such vehicle" from a vehicle that exists and has never
// declared anything, which answers with 200 and a null `current`. Every read
// before this one could conflate the two, because an empty list is a fine
// answer for trips or stops; a snapshot is not a list.
func (s *Server) handleVehicleStatus(w http.ResponseWriter, r *http.Request) {
	vehicleID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "vehicle id must be a UUID")
		return
	}

	snap, err := s.store.WorkerStatusFor(r.Context(), vehicleID)
	if errors.Is(err, store.ErrVehicleNotFound) {
		writeError(w, http.StatusNotFound, "no such vehicle")
		return
	}
	if err != nil {
		s.logger.Error("worker status", "vehicle_id", vehicleID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not read worker status")
		return
	}

	// A second round trip rather than a join, deliberately: this is one vehicle
	// and the two questions have different shapes — the status is a lateral off
	// vehicles, the movement is a bounded backwards scan of positions. The
	// fleet board, which answers both for every vehicle at once, does join them
	// (LatestPerVehicle) because there N+1 is the thing to avoid. Here N is 1.
	move, err := s.store.MovementFor(r.Context(), vehicleID, s.movement)
	if err != nil {
		// Not ErrVehicleNotFound: the status read above already proved the
		// vehicle exists, so anything arriving here is a real failure.
		s.logger.Error("movement", "vehicle_id", vehicleID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not read movement")
		return
	}

	body := WorkerStatusResponse{
		VehicleID:        snap.VehicleID,
		QueueDepth:       snap.QueueDepth,
		QueueDepthAt:     snap.QueueDepthAt,
		LastMovedAt:      move.LastMovedAt,
		MovementHorizonS: int64(s.movement.Horizon.Seconds()),
	}
	if c := snap.Current; c != nil {
		body.Current = &CurrentWorkerStatus{
			Status:     c.Status,
			RecordedAt: c.RecordedAt,
			ReceivedAt: c.ReceivedAt,
			LagSeconds: int64(c.ReceivedAt.Sub(c.RecordedAt).Seconds()),
			Lat:        c.Lat,
			Source:     c.Source,
			Lon:        c.Lon,
		}
	}
	writeJSON(w, http.StatusOK, body)
}
