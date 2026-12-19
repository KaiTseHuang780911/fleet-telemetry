package api

import (
	"context"
	"net/http"
	"time"
)

// handleHealthz is liveness: is this process up and serving?
//
// It deliberately does not touch the database. Conflating liveness with
// dependency health means a slow database gets the process killed and
// restarted, which does nothing for the database and drops whatever the ingest
// writer was holding.
// It also names the database this process is serving. That is not diagnostics
// decoration: it is the only way a writer can tell the demo corpus from the
// real one before it posts, and the simulator refuses to start without it. See
// docs/adr/019-demo-data-isolation.md.
//
// The key is always present, empty when unknown, so a client distinguishes "an
// API too old to answer" from "an API serving fleet_demo" — both of which must
// fail closed, but only one of which is worth a different error message.
func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{
		"status":   "ok",
		"database": s.databaseName,
	})
}

// handleReadyz is readiness: can this process actually serve traffic right now?
//
// This one does check the database, because a process that cannot reach
// Postgres should be taken out of the load balancer rotation — but not
// restarted.
func (s *Server) handleReadyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()

	if err := s.store.Ping(ctx); err != nil {
		s.logger.Warn("readiness check failed", "err", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"status": "unavailable",
			"reason": "database unreachable",
		})
		return
	}

	stats := s.writer.Stats()
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ready",
		"ingest": stats,
	})
}
