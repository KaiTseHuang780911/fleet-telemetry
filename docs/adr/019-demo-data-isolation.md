# ADR-019: Simulated data lives in its own database, enforced at the writer

- **Status:** accepted
- **Date:** 2026-12-11

## Context

The dashboard's screens are sparse. One vehicle, 9,622 positions, 17 active days
in a 47-day span, and a fleet board with a single row. The obvious fix is to run
the simulator — which already exists, generates ten vehicles with deterministic
traces, and can produce a day of activity in four minutes.

Doing that against the development database would be irreversible.

`fleet` holds six weeks of real GPS from a real phone, and essentially every
claim this project makes is a measurement of it: 75 matched pairs, 71 exact,
median 0 s, the +20.3 s bias that produced ADR-012, the 380 h stop that produced
ADR-013. Those numbers are the portfolio. A simulated reading is indistinguishable
from a real one once stored — the `vehicles` table is `id, external_id, label,
created_at` with no synthetic flag, and the simulator emits a plausible
`accuracy_m`, so it would not even have the accidental tell that made the 1,500
stray debug rows removable on 2026-10-31 (`accuracy_m IS NULL`).

Two live traps made this more than theoretical:

- **`npm run dev` was `run-p dev:api dev:sim`.** Typing the most obvious command
  in the repo started the simulator against the real database.
- **`SIM_API_URL` defaulted to `http://localhost:8080`**, which is the real API.

There is also a second, quieter argument, and it is the one that decides *where*
the synthetic data may be used. A reconciliation chart built on simulated data
is a chart of its own assumptions: the simulator decides when the vehicle stops,
then "detects" that stop with `clientMinStopDuration = 45s`, so whatever Δt
distribution appears is a consequence of constants someone chose. It cannot
surprise anyone. The real corpus could and did — no simulator would have
produced the +20.3 s bias, because that came from real decelerating fixes and
real low-accuracy readings the device had discarded.

## Decision

**A fourth database, `fleet_demo`, and the simulator refuses to write anywhere
else.**

1. **`fleet_demo`, created by `npm run db:setup`** alongside `fleet`,
   `fleet_test` and `fleet_pipeline_test`. Separate from the test databases
   because it is used differently: those are truncated by every run, this one is
   filled and then looked at.

2. **`GET /healthz` reports the database it is serving, asked of the connection
   rather than parsed from the DSN.** `SELECT current_database()` over the pool
   `store.New` just opened is by definition the database being written to and
   cannot disagree with it.

   The first implementation re-parsed the DSN with `net/url`, and review found
   it disagrees with pgx in two cases, both failing **open** — the one direction
   this ADR must not break in. Verified against `pgconn.ParseConfig`:
   `postgres://…/fleet_demo?dbname=fleet` and
   `host=… dbname=fleet_demo dbname=fleet` both connect to `fleet`, while the
   parser returned `fleet_demo`. `/healthz` would then advertise `fleet_demo`,
   the simulator's preflight would pass, and synthetic readings would land in
   the real corpus. Two parsers for one value is one too many; ask the thing
   that knows. The key is always
   present and empty when unknown, so a client can tell "an API too old to
   answer" from "an API serving fleet_demo". The API also logs it once at
   startup, which nothing did before.

3. **The simulator preflights and fails closed.** Before posting a single
   reading it reads `/healthz` and compares against `SIM_ALLOW_DATABASE`
   (default `fleet_demo`). Mismatch, missing field, non-200, non-JSON or
   unreachable all abort. A false stop costs one retyped environment variable; a
   false go costs the corpus.

4. **`npm run dev` no longer starts the simulator.** It is `npm run dev:api`.
   `dev:all` runs the API and the dashboard together — still not the simulator,
   which is now only ever started deliberately by `npm run demo:sim`.

5. **Demo configuration lives in `.env.demo`**, loaded by a twenty-line Node
   launcher rather than a `cross-env` dependency. The demo API runs on **:8090**
   so both stacks can run at once. Not 8081, which is Metro's — with Metro up
   first the demo API cannot bind, and the simulator then preflights against
   Metro and aborts with a message that reads as a broken API.

6. **Synthetic data may exercise code. It may not produce a published number.**
   Load paths, the `truncated` flag, the outbox drop path, phase 6's gap
   scenarios — all legitimate. Anything quoted in CLAUDE.md, the README or an
   interview comes from `fleet`, and keeping the two in separate databases is
   what keeps that line enforceable rather than remembered.

## Consequences

- **The simulator cannot silently contaminate the corpus.** Not "should not" —
  the check runs before the first POST and the default target is a database the
  real API never serves. Nine table-driven cases cover it, including the
  old-API-reports-nothing path.
- **An escape hatch exists and is honest.** `SIM_ALLOW_DATABASE=fleet` works,
  logs loudly, and is never the right answer. A guard with no override gets
  worked around in ways that leave no trace.
- **Phase 6 gains a place to build pathological data.** ADR-013's gap rule needs
  a device that goes silent for 200 hours and returns 3 m from its anchor.
  Waiting for that to happen again is not a test plan; generating it in
  `fleet_demo` is.
- **The dashboard still points at :8080.** Vite's proxy target is a constant, so
  viewing demo data means editing `web/vite.config.ts`. Deliberate — a runtime
  switch would need `@types/node` and an env var for a knob nobody has asked
  for yet, and the wrong default there would be a worse failure than the typing.
- **`npm run db:reset` still drops `fleet` with no confirmation.** Out of scope
  here and left alone rather than changed quietly, but it is now the sharpest
  remaining edge in the repo: a destructive command one keystroke from
  `db:setup`. `demo:reset` is a separate file naming exactly one database for
  precisely this reason.
- **`/healthz` grew a key.** It is liveness, consumed by nothing in `/web`, and
  the contract test does not pin it — but it is a public response shape, and
  anything that starts reading it inherits the "empty means unknown" rule.
