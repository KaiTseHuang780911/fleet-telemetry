-- Creates the development role and databases. Run once, as the postgres superuser:
--     npm run db:setup
--
-- The application connects as `fleet`, never as `postgres`. Running an app as a
-- superuser hides permission bugs until they surface in production.

\set ON_ERROR_STOP on

-- CREATE ROLE has no IF NOT EXISTS, so guard it. The DO block is plpgsql, which
-- is available in every Postgres install by default.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fleet') THEN
    CREATE ROLE fleet WITH LOGIN PASSWORD 'fleet';
  END IF;
END
$$;

-- CREATE DATABASE cannot run inside a transaction block or a DO block, so these
-- are plain statements. \gexec runs the SELECT's result as SQL, which gives us a
-- conditional create without erroring when the database already exists.
SELECT 'CREATE DATABASE fleet OWNER fleet'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fleet')\gexec

SELECT 'CREATE DATABASE fleet_test OWNER fleet'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fleet_test')\gexec

-- A third database purely so the store tests and the end-to-end pipeline tests
-- do not share one. `go test ./...` runs packages in parallel, and both suites
-- truncate; pointed at the same database they delete each other's rows mid-run
-- and fail in ways that look like flakiness. Separate databases remove the
-- shared state rather than papering over it with `-p 1`, which only works for
-- whoever remembers the flag.
SELECT 'CREATE DATABASE fleet_pipeline_test OWNER fleet'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fleet_pipeline_test')\gexec

-- A fourth database for the simulator, and the only one it is allowed to write
-- to. `fleet` holds six weeks of real GPS from a real phone, and the project's
-- headline numbers are measurements of it. Simulated readings carry a plausible
-- accuracy and the vehicles table has no column marking them synthetic, so once
-- they are mixed in they cannot be separated out again — unlike the 1,500 stray
-- debug rows removed on 2026-10-31, which were only identifiable by the
-- accident of accuracy_m IS NULL.
--
-- Separate from fleet_test because these two are used differently: the test
-- databases are truncated by every run, while this one is meant to be filled
-- and then looked at. See docs/adr/019-demo-data-isolation.md.
SELECT 'CREATE DATABASE fleet_demo OWNER fleet'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fleet_demo')\gexec

\echo 'Databases ready: fleet, fleet_test, fleet_pipeline_test, fleet_demo (owner: fleet)'
