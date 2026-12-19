package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestCheckTarget covers the preflight that stands between the simulator and
// the real corpus. Every case that is not an exact match must fail, because a
// simulated reading cannot be distinguished from a real one once stored.
func TestCheckTarget(t *testing.T) {
	tests := []struct {
		name string
		// handler nil means "no server at all" — the unreachable case.
		handler       http.HandlerFunc
		allowDatabase string
		wantErr       bool
		// wantErrContains is checked only when wantErr is true, so a passing
		// test cannot be passing for the wrong reason.
		wantErrContains string
	}{
		{
			name: "matching database is allowed",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"status":"ok","database":"fleet_demo"}`))
			},
			allowDatabase: "fleet_demo",
			wantErr:       false,
		},
		{
			name: "the real database is refused",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"status":"ok","database":"fleet"}`))
			},
			allowDatabase:   "fleet_demo",
			wantErr:         true,
			wantErrContains: `serving database "fleet"`,
		},
		{
			name: "an explicit override of the real database is allowed",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"status":"ok","database":"fleet"}`))
			},
			allowDatabase: "fleet",
			wantErr:       false,
		},
		{
			name: "an API that reports no database is refused",
			handler: func(w http.ResponseWriter, r *http.Request) {
				// What every API built before ADR-019 answers.
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			},
			allowDatabase:   "fleet_demo",
			wantErr:         true,
			wantErrContains: "did not report a database name",
		},
		{
			name: "an empty database field is refused",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"status":"ok","database":""}`))
			},
			allowDatabase:   "fleet_demo",
			wantErr:         true,
			wantErrContains: "did not report a database name",
		},
		{
			name: "a non-200 is refused",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusServiceUnavailable)
			},
			allowDatabase:   "fleet_demo",
			wantErr:         true,
			wantErrContains: "returned 503",
		},
		{
			name: "a non-JSON body is refused",
			handler: func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`<html>definitely not the API</html>`))
			},
			allowDatabase:   "fleet_demo",
			wantErr:         true,
			wantErrContains: "not JSON",
		},
		{
			name:            "an unreachable API is refused",
			handler:         nil,
			allowDatabase:   "fleet_demo",
			wantErr:         true,
			wantErrContains: "preflight to",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var url string
			if tt.handler != nil {
				srv := httptest.NewServer(tt.handler)
				defer srv.Close()
				url = srv.URL
			} else {
				// A port nothing is listening on. Closing the server first
				// guarantees the address is dead rather than guessing one.
				dead := httptest.NewServer(http.NotFoundHandler())
				url = dead.URL
				dead.Close()
			}

			err := checkTarget(&http.Client{Timeout: 2 * time.Second}, url, tt.allowDatabase)

			if tt.wantErr && err == nil {
				t.Fatalf("checkTarget(%q) = nil, want an error", tt.allowDatabase)
			}
			if !tt.wantErr && err != nil {
				t.Fatalf("checkTarget(%q) = %v, want nil", tt.allowDatabase, err)
			}
			if tt.wantErr && !strings.Contains(err.Error(), tt.wantErrContains) {
				t.Errorf("error %q does not contain %q", err, tt.wantErrContains)
			}
		})
	}
}

// TestCheckTargetTrailingSlash pins that the URL is joined correctly. A
// trailing slash in SIM_API_URL producing //healthz would 404 and read as "the
// API is broken" rather than "your URL has a slash".
func TestCheckTargetTrailingSlash(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		_, _ = w.Write([]byte(`{"status":"ok","database":"fleet_demo"}`))
	}))
	defer srv.Close()

	if err := checkTarget(&http.Client{Timeout: 2 * time.Second}, srv.URL+"/", "fleet_demo"); err != nil {
		t.Fatalf("checkTarget with a trailing slash: %v", err)
	}
	if gotPath != "/healthz" {
		t.Errorf("requested path = %q, want %q", gotPath, "/healthz")
	}
}
