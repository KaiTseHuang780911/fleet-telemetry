package api

import (
	"net/http"
)

// handleFleetLatest returns every vehicle with its newest position.
//
// The dispatch board's one request. Without it a board showing N vehicles makes
// N+1 calls — list the vehicles, then ask each for its last position — which
// works and does not scale, and puts the fleet's freshness at the mercy of
// whichever of those requests is slowest.
//
// No window parameter. "Where is everything now" has no window: the answer is
// each vehicle's newest row whether that is ten seconds or ten days old, and a
// caller deciding what counts as stale can compare recorded_at itself. A
// ?stale_after= would be the server guessing at a policy the UI owns.
func (s *Server) handleFleetLatest(w http.ResponseWriter, r *http.Request) {
	fleet, err := s.store.LatestPerVehicle(r.Context(), s.movement)
	if err != nil {
		s.logger.Error("fleet latest", "err", err)
		writeError(w, http.StatusInternalServerError, "could not read fleet")
		return
	}
	writeJSON(w, http.StatusOK, fleet)
}
