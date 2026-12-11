package main

import (
	"strings"
	"testing"
)

// TestDatabaseNameFromDSN pins both spellings pgx accepts, and — more
// importantly — pins that the password never comes back. This value is logged
// at startup and served over HTTP by /healthz, so a widening of its return
// would publish a credential. See docs/adr/019-demo-data-isolation.md.
func TestDatabaseNameFromDSN(t *testing.T) {
	tests := []struct {
		name string
		dsn  string
		want string
	}{
		{
			name: "url form, the shape in .env",
			dsn:  "postgres://fleet:fleet@localhost:5432/fleet?sslmode=disable",
			want: "fleet",
		},
		{
			name: "url form, demo database",
			dsn:  "postgres://fleet:fleet@localhost:5432/fleet_demo?sslmode=disable",
			want: "fleet_demo",
		},
		{
			name: "postgresql scheme is equally valid",
			dsn:  "postgresql://fleet:fleet@localhost:5432/fleet_test",
			want: "fleet_test",
		},
		{
			name: "no query string",
			dsn:  "postgres://fleet@localhost/fleet_pipeline_test",
			want: "fleet_pipeline_test",
		},
		{
			name: "keyword form",
			dsn:  "host=localhost port=5432 dbname=fleet_demo user=fleet password=fleet",
			want: "fleet_demo",
		},
		{
			name: "keyword form, dbname last",
			dsn:  "host=localhost user=fleet dbname=fleet",
			want: "fleet",
		},
		{
			name: "url form with no database names nothing",
			dsn:  "postgres://fleet:fleet@localhost:5432",
			want: "",
		},
		{
			name: "keyword form with no dbname names nothing",
			dsn:  "host=localhost user=fleet password=fleet",
			want: "",
		},
		{
			name: "empty",
			dsn:  "",
			want: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := databaseNameFromDSN(tt.dsn)
			if got != tt.want {
				t.Errorf("databaseNameFromDSN(%q) = %q, want %q", tt.dsn, got, tt.want)
			}
		})
	}
}

// TestDatabaseNameFromDSNNeverLeaksCredentials is the property that matters,
// asserted separately so it cannot be lost in a table edit.
func TestDatabaseNameFromDSNNeverLeaksCredentials(t *testing.T) {
	const secret = "hunter2"

	dsns := []string{
		"postgres://fleet:" + secret + "@localhost:5432/fleet?sslmode=disable",
		"host=localhost dbname=fleet user=fleet password=" + secret,
		"postgres://fleet:" + secret + "@localhost:5432",
	}

	for _, dsn := range dsns {
		got := databaseNameFromDSN(dsn)
		if strings.Contains(got, secret) {
			t.Errorf("databaseNameFromDSN leaked the password: %q", got)
		}
		if strings.Contains(got, "@") || strings.Contains(got, "password=") {
			t.Errorf("databaseNameFromDSN returned more than a name: %q", got)
		}
	}
}
