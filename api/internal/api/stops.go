package api

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// handleVehicleStops returns a vehicle's stop events.
//
// ?source=client or ?source=derived narrows to one side; omitting it returns
// both. Returning both by default is deliberate — a caller who does not know
// the two sources exist will see the duplication immediately rather than
// silently reading only half the picture and wondering why the counts look odd.
func (s *Server) handleVehicleStops(w http.ResponseWriter, r *http.Request) {
	vehicleID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "vehicle id must be a UUID")
		return
	}

	from, to, ok := parseWindow(w, r)
	if !ok {
		return
	}

	source := r.URL.Query().Get("source")
	switch source {
	case "", store.SourceClient, store.SourceDerived:
	default:
		writeError(w, http.StatusBadRequest, `source must be "client" or "derived"`)
		return
	}

	stops, err := s.store.ListStopEvents(r.Context(), vehicleID, from, to, source)
	if err != nil {
		s.logger.Error("list stop events", "vehicle_id", vehicleID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not list stop events")
		return
	}
	writeJSON(w, http.StatusOK, stops)
}

// handleVehiclePositions returns a vehicle's position stream over a window.
//
// The route layer needs this and nothing else did until now, which is why the
// composite index ADR-001 created for exactly this query — (vehicle_id,
// recorded_at DESC) — had never been used by anything.
//
// ?limit= narrows the cap; the response reports whether it truncated, because a
// route drawn from a silently shortened stream looks identical to a vehicle
// that simply stopped moving.
func (s *Server) handleVehiclePositions(w http.ResponseWriter, r *http.Request) {
	vehicleID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "vehicle id must be a UUID")
		return
	}

	from, to, ok := parseWindow(w, r)
	if !ok {
		return
	}

	limit := store.MaxPositionsPerQuery
	if v := r.URL.Query().Get("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed <= 0 {
			writeError(w, http.StatusBadRequest, "limit must be a positive integer")
			return
		}
		limit = parsed
	}

	page, err := s.store.ListPositions(r.Context(), vehicleID, from, to, limit)
	if err != nil {
		s.logger.Error("list positions", "vehicle_id", vehicleID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not list positions")
		return
	}
	writeJSON(w, http.StatusOK, page)
}

// handleVehicleDays lists the days a vehicle has data for.
//
// Feeds the route screen's day picker. Offering only days that hold something
// is the difference between a picker that answers "when did this vehicle move?"
// and one that makes you guess.
func (s *Server) handleVehicleDays(w http.ResponseWriter, r *http.Request) {
	vehicleID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "vehicle id must be a UUID")
		return
	}

	limit := 0
	if v := r.URL.Query().Get("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed <= 0 {
			writeError(w, http.StatusBadRequest, "limit must be a positive integer")
			return
		}
		limit = parsed
	}

	// The caller's zone decides where a day begins. Defaulting to UTC rather
	// than guessing keeps a caller that says nothing predictable, but any UI
	// labelling these with a local date must send one — see ListActiveDays.
	tz := r.URL.Query().Get("tz")

	days, err := s.store.ListActiveDays(r.Context(), vehicleID, tz, limit)
	if err != nil {
		// An unrecognised zone is the caller's mistake, not ours, and saying so
		// beats a 500 that looks like the server is broken.
		if strings.Contains(err.Error(), "time zone") {
			writeError(w, http.StatusBadRequest, "tz must be an IANA time zone name")
			return
		}
		s.logger.Error("list active days", "vehicle_id", vehicleID, "err", err)
		writeError(w, http.StatusInternalServerError, "could not list active days")
		return
	}
	writeJSON(w, http.StatusOK, days)
}

// handleReconciliation reports how far the device's own stop detection and the
// server's derivation disagree over a window.
//
// This is the number ADR-002 exists to produce. "How often does on-device
// detection disagree with the server, and by how much" is answerable with a
// figure rather than an opinion.
func (s *Server) handleReconciliation(w http.ResponseWriter, r *http.Request) {
	from, to, ok := parseWindow(w, r)
	if !ok {
		return
	}

	summary, err := s.store.SummariseReconciliation(r.Context(), from, to)
	if err != nil {
		s.logger.Error("summarise reconciliation", "err", err)
		writeError(w, http.StatusInternalServerError, "could not summarise reconciliation")
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

// defaultWindow bounds an unqualified query. Without it, the first request
// against a year of data would try to serialise all of it.
const defaultWindow = 24 * time.Hour

// parseWindow reads ?from= and ?to= as RFC 3339, defaulting to the last 24
// hours. It writes the error response itself and reports false when the
// caller should stop.
//
// A bad timestamp is rejected rather than silently falling back to the default:
// a caller who mistyped a date should find out, not receive plausible-looking
// data for a window they did not ask for.
func parseWindow(w http.ResponseWriter, r *http.Request) (from, to time.Time, ok bool) {
	to = time.Now().UTC()
	from = to.Add(-defaultWindow)

	if v := r.URL.Query().Get("from"); v != "" {
		parsed, err := time.Parse(time.RFC3339, v)
		if err != nil {
			writeError(w, http.StatusBadRequest, "from must be an RFC 3339 timestamp")
			return from, to, false
		}
		from = parsed.UTC()
	}
	if v := r.URL.Query().Get("to"); v != "" {
		parsed, err := time.Parse(time.RFC3339, v)
		if err != nil {
			writeError(w, http.StatusBadRequest, "to must be an RFC 3339 timestamp")
			return from, to, false
		}
		to = parsed.UTC()
	}
	if !from.Before(to) {
		writeError(w, http.StatusBadRequest, "from must be earlier than to")
		return from, to, false
	}
	return from, to, true
}

// handleReconciliationDetail returns the pairs behind the reconciliation
// aggregate, plus the unmatched events on both sides.
//
// handleReconciliation answers "how far apart are the two sources"; this
// answers "which stops, and by how much". The second question is the one that
// tunes a threshold — a mean of 19.8 s says nothing about whether the worst
// case is one bad pair or a systematic bias.
func (s *Server) handleReconciliationDetail(w http.ResponseWriter, r *http.Request) {
	from, to, ok := parseWindow(w, r)
	if !ok {
		return
	}

	limit := 0
	if v := r.URL.Query().Get("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed <= 0 {
			writeError(w, http.StatusBadRequest, "limit must be a positive integer")
			return
		}
		limit = parsed
	}

	detail, err := s.store.DetailReconciliation(r.Context(), from, to, limit)
	if err != nil {
		s.logger.Error("detail reconciliation", "err", err)
		writeError(w, http.StatusInternalServerError, "could not detail reconciliation")
		return
	}
	writeJSON(w, http.StatusOK, detail)
}
