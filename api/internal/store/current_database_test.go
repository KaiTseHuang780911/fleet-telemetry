package store

import (
	"context"
	"net/url"
	"os"
	"testing"
)

// CurrentDatabase must name the database the pool is CONNECTED to, which is a
// different question from what its DSN appears to say.
//
// ADR-019 hangs the simulator's whole contamination guard on this value: the
// preflight refuses to write unless /healthz says fleet_demo. The first
// implementation re-parsed the DSN by hand and review found two cases where it
// disagreed with pgx, both failing open — it reported fleet_demo for a pool
// actually writing to fleet, which would let synthetic readings into the real
// corpus. Asking the connection is the fix, and these tests are what hold it
// there.
//
// Needs a real Postgres, so testStore skips without TEST_DATABASE_URL, same as
// every other integration test in this package.
func TestCurrentDatabaseNamesTheConnectedDatabase(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	got, err := s.CurrentDatabase(ctx)
	if err != nil {
		t.Fatalf("CurrentDatabase: %v", err)
	}
	if got == "" {
		// An empty name means "unknown" to every consumer, and ADR-019 makes
		// unknown a refusal — so this would be a working guard that blocks the
		// simulator forever rather than a quiet hole, but it is still wrong.
		t.Fatal("CurrentDatabase returned an empty name")
	}

	// Independent round trip, so a hard-coded constant cannot pass this.
	// current_catalog is the SQL-standard spelling of current_database().
	var connected string
	if err := s.pool.QueryRow(ctx, `SELECT current_catalog`).Scan(&connected); err != nil {
		t.Fatalf("current_catalog: %v", err)
	}
	if got != connected {
		t.Errorf("CurrentDatabase() = %q, but this pool is connected to %q", got, connected)
	}

	// And it must be the database TEST_DATABASE_URL names: fleet_test on CI.
	//
	// Parsed here rather than trusted, and note the direction: if this naive
	// parse disagrees with pgx, this test FAILS. The production parser that
	// was deleted disagreed silently and shipped the wrong answer, which is
	// the whole difference.
	if named := databaseInSimpleURL(os.Getenv("TEST_DATABASE_URL")); named != "" && got != named {
		t.Errorf("CurrentDatabase() = %q, want %q — the database TEST_DATABASE_URL names", got, named)
	}
}

// The verified regression, from ADR-019 and the review that found it: pgx lets
// a dbname query parameter override the URL's path, so these two DSNs name
// different databases and connect to the same one. A value read off the string
// is wrong here; a value read off the connection cannot be.
func TestCurrentDatabaseIgnoresWhatTheDSNAppearsToName(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	var connected string
	if err := s.pool.QueryRow(ctx, `SELECT current_catalog`).Scan(&connected); err != nil {
		t.Fatalf("current_catalog: %v", err)
	}

	u, err := url.Parse(os.Getenv("TEST_DATABASE_URL"))
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		t.Skip("TEST_DATABASE_URL is not in URL form; this case needs one to doctor")
	}

	// Path says fleet_demo, query says the database we are really on. pgx
	// takes the query parameter — so a parser reading the path reports
	// fleet_demo, /healthz advertises the demo database, and the simulator's
	// preflight passes against the real corpus.
	q := u.Query()
	q.Set("dbname", connected)
	u.RawQuery = q.Encode()
	u.Path = "/fleet_demo"

	doctored, err := New(ctx, u.String())
	if err != nil {
		// Either Postgres is gone, or pgx stopped honouring the override and
		// tried to open fleet_demo. The second would mean this test's premise
		// has changed, not that the code is wrong.
		t.Fatalf("open a pool whose DSN path and dbname disagree: %v "+
			"(if this is a failure to connect to fleet_demo, pgx no longer prefers dbname; see ADR-019)", err)
	}
	defer doctored.Close()

	got, err := doctored.CurrentDatabase(ctx)
	if err != nil {
		t.Fatalf("CurrentDatabase: %v", err)
	}
	if got != connected {
		t.Errorf("CurrentDatabase() = %q for a pool connected to %q; the DSN path said fleet_demo and must not be believed",
			got, connected)
	}
	if got == "fleet_demo" {
		t.Error("CurrentDatabase believed the DSN path over the connection, which is the exact ADR-019 fail-open case")
	}
}

// databaseInSimpleURL reads the database out of a plain URL DSN, and returns ""
// for anything it is not certain about — including the keyword form and the
// overridden shapes above. It builds a test expectation about the environment;
// it is not a substitute for asking Postgres, which is the point of the code
// under test.
func databaseInSimpleURL(dsn string) string {
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		return ""
	}
	if u.Query().Get("dbname") != "" {
		return "" // ambiguous by construction; do not guess
	}
	name := u.Path
	if len(name) > 0 && name[0] == '/' {
		name = name[1:]
	}
	return name
}
