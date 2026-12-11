# Fleet Telemetry Platform

[![CI](https://github.com/KaiTseHuang780911/fleet-telemetry/actions/workflows/ci.yml/badge.svg)](https://github.com/KaiTseHuang780911/fleet-telemetry/actions/workflows/ci.yml)

**GPS-verified field work.** A dispatcher assigns a job to a worker; the worker's phone
receives it, reports position continuously, and records what the worker claims happened —
en route, on site, working, done. The server keeps both streams and measures them against
each other: *did the job happen where and when it was claimed?*

Roughly a small mixture of Jobber (create a job, assign it, track its status) and Samsara
(continuous telemetry, trip history, route replay) — Jobber's verbs over Samsara's
evidence. Built as one coherent system rather than four unrelated demos: the mobile app is
what generates the data everything else consumes.

> **Status — 2026-12-09. The telemetry half is built; the work-management half is not.**
> An Android app, a Go ingest service and a React dashboard are running against a real
> phone, with seven weeks of tracking in Postgres and a measured reconciliation between
> two independent stop detectors. There are **no jobs, no shifts and no workers in the
> schema yet** — phases 6 through 10 add them, in the order given below.
>
> Phase 2 has one slice left (a signed release build) and phase 4 has one (charts). The NL
> query layer is deliberately last. Everything missing is listed under [Gaps](#gaps), not
> quietly omitted.

---

## Where it actually is

| Phase | | State |
|---|---|---|
| 0 | Environment, repo, CI | Done |
| 1 | Schema, ingestion, derivation, reconciliation | Done. CI green on Linux with the race detector and a real `SIGTERM` shutdown test |
| 2 | Android app | Five of six slices done and **proven on hardware**. Slice 2f (EAS build to a signed APK) is deferred — no release is planned, and signing one would break the map |
| 3 | Hardening | ESLint done. Maestro E2E flows written and passing against a USB device; the CI job for them is not written. Sentry not started |
| 4 | Dashboard (`web/`) | Slices 3a–3d done: Vite + React + TypeScript, hash routing, a fleet board, a reconciliation view, a per-vehicle route map on MapLibre and the stops/trips tables, all reading live data through the dev proxy. **118 unit tests.** Charts (3e) remain |
| 6 | Evidence rules | Not started. A stop closes on *silence*, a shift on *stationarity* — see below |
| 7 | Shifts | Not started. On/off/break buttons, an off-shift privacy mode, an 8-hour backstop |
| 8 | Identity | Not started. Per-device token, TLS, a real release keystore |
| 9 | Jobs | Not started. `jobs` + `job_events`, a downstream poll, dispatcher assignment |
| 10 | Claim vs evidence | Not started. Job reconciliation, estimate against actual |
| 5 | NL query layer | Not started. Deliberately **after** 10 |
| 11 | Planning | Not started. Routing for job scheduling, mobile-created jobs |

**Why identity (8) comes before jobs (9).** Everything built so far is one-directional and
device-authored, so the missing auth is a *deployment* problem. `GET /v1/devices/{id}/jobs`
is the first endpoint that hands data **to** a named party, and with no identity any caller
who guesses a device id reads that worker's assignments. That is a correctness problem, not
a shipping problem.

**Why the NL query layer is last.** "Which jobs ran long last week" is a far better
demonstration than "where was the vehicle", and it should be written against the final
schema rather than migrated onto it.

Phase 2's slices: **1** durable offline outbox · **2** background location via a foreground
service · **2c** on-device arrival detection · **2d** battery-aware sampling · **2e** route
map with linked map/list selection · **2f** signed release build *(deferred)*.

## Proven on hardware

A OnePlus 5 running Android 10, not an emulator. These are the numbers the design claims
were tested against, including the runs that went wrong.

| | |
|---|---|
| Queue durability | 500 readings across two sessions, 500 distinct `reading_id`, **0 duplicates**. 250 of them survived a force-stop mid-queue |
| Total transport failure | 151 readings held through ~90 minutes of every upload being rejected — **0 quarantined, 0 dropped** — then delivered on the reconnect trigger |
| Sustained tracking | A 45-minute drive: 101 real fixes (7.5–352 m accuracy, up to 19.6 m/s) and three on-device stops, through the background task and the offline queue |
| Reconciliation | **75 matched pairs** across the full history, agreeing to **5.3 s and 1.2 m on average** — with **71 of the 75 identical in both time and place** — alongside 11 client-only and 3 derived-only stops. Re-derived 2026-11-12 after [ADR-012](docs/adr/012-detector-input-gates.md); re-read from the API 2026-12-09, unchanged. These figures move whenever derivation runs over new data *or* a detector changes, so they are quoted with a date and a pair count or not at all |
| Battery (slice 2d) | Drain fell from **5.56 %/h to 3.06 %/h** over eleven days — 18 hours of tracking from full, up to 32.7. Holds after matching on fix rate |
| Delivery under a real server fault | A batch the API answered `500` to for hours produced **20,913 rejected duplicates against 101 stored rows, and zero loss** |

That last row is the one worth reading twice: the at-least-once guarantee in
[ADR-005](docs/adr/005-mobile-offline-outbox.md) is the thing that held when everything
around it did not.

## Architecture

```
 ┌──────────────────────┐
 │  Driver App (RN+TS)  │  background location, offline queue,
 │  Android             │  route/stop list, arrival detection
 └──────────┬───────────┘
            │ batch POST  (HTTP today; TLS is a gap, see below)
            ▼
 ┌──────────────────────┐
 │  Ingest API (Go)     │  buffered channel → batch writer
 │  + Postgres          │  trips, positions, stop events
 └──────────┬───────────┘
            │ REST
     ┌──────┴───────┐
     ▼              ▼
┌──────────┐  ┌──────────────────┐
│ Dashboard│  │ NL Query (LLM    │  tool calling over the platform's
│ React+TS │  │ function calling)│  own API, plus an eval suite
│ (Phase 4)│  │ (Phase 5)        │
└──────────┘  └──────────────────┘
```

## Layout

```
api/            Go ingest + REST API
  cmd/api/      service entrypoint
  internal/     handlers, ingestion pipeline, derivation, storage
  migrations/   SQL migrations
sim/            Vehicle telemetry simulator (Go)
internal/wire/  Telemetry wire format, shared by api/ and sim/
mobile/         React Native + TypeScript driver app       (Phase 2)
  .maestro/     E2E flows
web/            Vite + React + TypeScript dashboard        (Phase 4)
  src/api/      hand-written wire types, fetch client, query hooks
scripts/        Database setup and reset SQL
docs/adr/       Architecture decision records (001-009)
docs/BUILD_LOG.md
```

One Go module at the repo root covers `api/`, `sim/`, and `internal/wire/`. Go scopes an
`internal/` package to the subtree rooted at its parent, so a root-level `internal/wire/`
is importable from both services — `api/internal/wire/` would have been private to `api/`.

## Stack

| Layer | Choice | Why |
|---|---|---|
| Mobile | Expo dev build, TypeScript strict | Background location and native config plugins without ejecting; EAS keeps the Android toolchain off the critical path |
| API | Go, chi, pgx | Standard library first; no framework |
| Database | PostgreSQL 17, plain | A well-indexed `positions` table holds millions of rows at this scale. Timescale is a later ADR, not a day-one dependency |
| Ingestion | HTTP → buffered channel → batch writer | A real backpressure decision that can be explained line by line. A broker here would be resume-driven |
| Web | Vite, React, TypeScript, TanStack Query, MapLibre GL | Slices 3a-3c. A dev proxy removes CORS without touching the Go service, and polling beats a push channel when the device only uploads every 30 s — ADR-009. Routing is ~40 hand-rolled lines rather than a dependency — ADR-010. Map tiles are OpenStreetMap raster with no API key — ADR-011. MapLibre is lazy-loaded; statically imported it quadruples the initial bundle. Recharts arrives with slice 3e |
| E2E | Maestro | YAML flows, minimal setup, and it runs natively on Windows against a USB device — no WSL2. Running it on a CI emulator is planned, not done |

## Prerequisites

- **Go 1.25.7+** — `go.mod` declares `1.25.7`, which `go mod tidy` set from goose's own
  requirement rather than a choice. Development happens on the 1.26 toolchain
- **Node 20+**
- **PostgreSQL 17** running locally on port 5432
- *For the mobile app only:* JDK 17 and the Android SDK. See [`mobile/README.md`](mobile/README.md)

## Quickstart

```bash
git clone https://github.com/KaiTseHuang780911/fleet-telemetry
cd fleet-telemetry

cp .env.example .env      # adjust if your Postgres differs
npm install

npm run db:setup          # creates the `fleet` role and four databases
npm run db:migrate
npm run dev               # the API
npm run dev:web           # the dashboard, in a second terminal
```

Note `npm run dev` does **not** start the simulator. Simulated readings cannot be
distinguished from real ones once stored, so they live in a separate `fleet_demo`
database and the simulator refuses to write anywhere else — it reads `GET /healthz`,
compares the database the API reports against `SIM_ALLOW_DATABASE`, and aborts on any
mismatch. To use it:

```bash
cp .env.demo.example .env.demo
npm run demo:migrate
npm run demo:api          # :8081 against fleet_demo
npm run demo:sim          # in a second terminal
```

See [ADR-019](docs/adr/019-demo-data-isolation.md).

## API

| Endpoint | |
|---|---|
| `POST /v1/telemetry` | Batch of readings. Returns `202` with `{accepted, rejected}`; `503` with `Retry-After` when shedding load |
| `GET /v1/vehicles` | All known vehicles |
| `GET /v1/vehicles/{id}/trips` | Trips overlapping `?from=`/`?to=` (RFC 3339, default last 24h) |
| `GET /v1/vehicles/{id}/stops` | Stop events overlapping the window; `?source=client` or `?source=derived` to narrow. Both by default |
| `GET /v1/vehicles/{id}/positions` | The position stream over a window |
| `GET /v1/vehicles/{id}/days` | Days that have data, with fix counts — what the route screen's day picker is built from |
| `GET /v1/reconciliation` | How far the device's own stop detection and the server's derivation disagree |
| `GET /v1/reconciliation/matches` | The pairs behind that aggregate, plus the unmatched events on both sides. `?limit=` caps it and the response reports truncation |
| `GET /v1/fleet/latest` | Every vehicle with its newest position, in one query. The dispatch board's request — the alternative is N+1 |
| `GET /healthz` | Liveness — never touches the database |
| `GET /readyz` | Readiness — pings the database, reports ingest counters |

Ingestion is idempotent: readings carry a client-generated UUIDv7 primary key, so a
device that retries after a timeout costs a conflict check rather than a duplicate row.
A batch containing one malformed reading has that reading returned in `rejected` while
the rest are accepted — failing the whole batch would make it a poison message that
blocks the device's queue forever. See [ADR-003](docs/adr/003-ingestion-pipeline-and-backpressure.md).

**There is still no CORS middleware, deliberately.** The dashboard's Vite dev server
proxies `/api` to the Go service, so the browser only ever talks to one origin and there
is no cross-origin request to permit. That keeps `go.mod` at four direct dependencies and
leaves the production choice — real CORS, a reverse proxy, or serving the built SPA from
the Go binary via `embed.FS` — as a one-file change rather than a commitment made early.
See [ADR-009](docs/adr/009-dashboard-read-path.md).

The response shapes are declared by hand in `web/src/api/types.ts`, and
`api/internal/api/contract_test.go` pins every response's JSON key set so a Go field
rename fails a Go test naming that file. It also pins which keys *vanish* when empty,
because `omitempty` on a nil pointer drops the key entirely while a nil pointer without it
serialises to `null` — a distinction the TypeScript encodes and no type checker verifies.

## Commands

| Command | Does |
|---|---|
| `npm run dev` | The API alone. Deliberately **not** the simulator — see ADR-019 |
| `npm run dev:all` | API and dashboard together |
| `npm run dev:api` / `dev:web` | One at a time |
| `npm run demo:api` / `demo:sim` / `demo:migrate` / `demo:derive` | The demo stack on :8081 against `fleet_demo` |
| `npm run demo:reset` | Drop and recreate `fleet_demo` only — destructive, and names exactly one database |
| `npm run build` | Build both Go binaries into `bin/` |
| `npm run derive` | Recompute trips, stops, and reconciliation over the lookback window |
| `npm test` | Go tests, the mobile unit suite **and** the web unit suite. Store integration tests skip unless `TEST_DATABASE_URL` is set |
| `npm run test:integration` | Store tests against a real Postgres |
| `npm run lint` | `go vet`, a gofmt check, then `tsc --noEmit` and ESLint for both mobile and web |
| `npm run mobile:test` / `mobile:typecheck` / `mobile:lint` | The mobile checks individually |
| `npm run mobile:e2e` | Maestro flows — needs a connected device and an installed build |
| `npm run test:web` / `web:typecheck` / `web:lint` / `web:build` | The dashboard checks individually |
| `npm run mobile:start` / `mobile:android` | Metro, and a debug build onto a device |
| `npm run db:setup` | Create role and databases (idempotent) |
| `npm run db:migrate` / `db:migrate:status` / `db:migrate:down` | Migrations |
| `npm run db:reset` | Drop and recreate `fleet` and `fleet_test` — destructive, and takes the real corpus with it |
| `npm run db:psql` | psql shell as the app user |

A `Makefile` wraps these so `make dev` works too.

## Deviations from the original brief

Recorded here rather than silently — each was a deliberate call.

- **npm scripts instead of `make` as the task runner.** Development happens on Windows,
  which has no GNU make by default. Node is already a dependency of the web and mobile
  workspaces, so npm is the one runner guaranteed to be present. The `Makefile` delegates
  to it for anyone on a Unix machine.
- **Native PostgreSQL instead of Docker.** WSL2 was not installed on the development
  machine, making Docker Desktop a multi-reboot setup for something a single MSI provides.
  Nothing so far needs containers: CI uses GitHub Actions' own Postgres service, and
  Fly.io builds images on its remote builder. A compose file can be added when local image
  testing actually earns its keep.
- **BRIN index on `received_at`, not `recorded_at`.** BRIN only helps when physical row
  order correlates with the indexed column. `recorded_at` comes from the device clock, and
  the offline queue deliberately drains hours-old readings in a single batch — scattering
  old timestamps across fresh pages. The correlated column is `received_at`. Time-range
  queries by vehicle are served by a composite B-tree instead. See
  [ADR-001](docs/adr/001-schema-and-index-strategy.md).

## Two sources, reconciled

Stops come from two places and both are kept. The device detects its own using sensor
context the server never sees; the server derives its own from the position stream, where
it can apply consistent thresholds across the fleet and cannot be misled by a buggy client.
Neither overwrites the other, and `stop_event_matches` records which pairs correspond and
how far apart they were.

The unmatched events are the point. A run over 8 simulated vehicles for an hour:

```
client stops 72   derived 52   matched 52   client-only 20   derived-only 0
mean signed delta +5.9s        mean distance 30.8m
```

Every figure there is explainable. The 20 client-only stops are the simulated device
reporting after 45s where the server requires 120s. Zero derived-only follows: anything
long enough for the server is long enough for the device. And the +5.9s is a *consistent
bias*, not scatter — the device times arrival from the moment motion ceases, while the
server can only anchor on the first sample already at rest. That is what a signed mean is
for; an absolute mean would report the same number for random disagreement.

Real device data tells a rougher story, and it is the more useful one. Derived
2026-11-05 over the whole history — 2026-09-16 to 11-01, 9,622 positions, on a cleaned
stream:

```
client stops 86   derived 91   matched 68   client-only 18   derived-only 23
mean abs delta 21.4s       mean distance 18.4m     worst 120s / 48.4m
```

Three things to take from that. The agreement is **real but looser than the simulator's**,
which is what should be expected once GPS accuracy varies between 7 m and 350 m instead of
being synthesised. The signed mean is still a bias rather than scatter, and still in the
direction the simulator predicted — the device marks arrival when motion ceases, the server
when it first sees a sample at rest.

And **`derived-only` is 23, not 0.** An earlier reading of this data put it at zero, but
that was computed over three matched pairs from a single September afternoon, before
derivation had ever been run across October. The server finds stops the device never
reported, clustered on days with holes in the position stream — the same defect described
under [Gaps](#gaps). A stop the device cannot see because it is not sampling is a stop the
server derives from the positions that arrive either side of it. The honest conclusion is
that the 90 s threshold is not yet vindicated, and the gap rule has to land before these
numbers mean anything about threshold tuning.

These figures move every time derivation runs over new data, which is why the date and the
pair count are quoted with them. `GET /v1/reconciliation/matches` returns the pairs behind
them, so the claim is checkable rather than asserted.

Derivation recomputes a window rather than reacting to readings as they arrive, because a
device leaving a dead zone delivers hours-old readings that a streaming detector would
already have passed by. See [ADR-004](docs/adr/004-trip-and-stop-derivation.md).

## Gaps

Listed rather than hidden. Nothing here is a surprise; some of it is scheduled, some of it
is a known defect waiting for a reason to matter.

### Planned, not built

| | |
|---|---|
| **Jobs, shifts and workers** | Phases 6–10, and the largest gap here: the product's whole point is unbuilt. No `jobs` table, no `job_events`, no shift tracking, and no server→device channel of any kind — the system is one-directional today, with exactly one `POST` endpoint. Vehicle and worker are deliberately the same entity, so there is no separate worker model to build |
| **Dashboard: charts** | Phase 4, slice 3e. 3a–3d are built — fleet board, reconciliation view, route map, stops/trips tables. Recharts is not installed yet, deliberately, so it arrives with the slice that needs it. There is also no vehicle switcher on the map screen: reaching another vehicle means going back to the board |
| **Dashboard authentication** | None. It is local-only and must stay that way until there is one. A shared bearer token lands with TLS, not before — see ADR-009 |
| **Derivation in production** | Scheduled in-process locally (`DERIVE_INTERVAL_MS=60000`), which is **not** the production answer: every API replica would duplicate the work. An external scheduler does not exist yet |
| **NL query layer** | Phase 5, scheduled after phase 10. Tool calling over this API, with an eval suite |
| **Signed release build** | Slice 2f, deferred 2026-12-09. The release keystore exists but is deliberately **not** wired into `build.gradle`. Two costs, neither worth paying without a release to ship: the Google Maps key is restricted to the **debug** certificate, so a release build loses its map tiles silently, and the new app identity forces an uninstall that takes the SQLite outbox, the queued readings and the device id with it |
| **TLS, and deleting `usesCleartextTraffic`** | The manifest flag must be *removed*, not narrowed, before anything ships. It is coupled to deploying the API, so it lands with that |
| **Maestro on CI** | Two flows exist and pass against a USB device. An emulator job is designed but not written |
| **Crash reporting** | Sentry, Phase 3. Not started |
| **CORS, or whatever replaces it** | Not needed in development — the Vite proxy means there is no cross-origin request. A deployed dashboard needs middleware, a reverse proxy, or the SPA served from the Go binary. ADR-009 compares the three and defers the choice |

### Known defects and rough edges

- **A long silence ending where it began absorbs the gap into the stop.** The detector
  already refuses to time a departure from the departing fix, using the last fix seen
  *inside* the radius instead, precisely so a coverage gap cannot stretch a stop. That
  guard cannot help when the vehicle comes back to the same place. Observed: a client stop
  of **232 h**, 2026-10-20 15:44 to 2026-10-30 08:22, in which the device produced no
  fixes for 207.9 hours and its next one landed **3 m from the anchor** — inside the
  radius, so the stop's last-inside time advanced across the whole gap. The fix is on the
  input side: when the interval since the last fix exceeds a threshold, treat the anchor
  as stale and start a fresh candidate rather than extending it. It changes what a stop
  *means*, so it needs an ADR rather than a patch.
- **A stop the vehicle arrives at and never leaves stays open forever, and nothing notices.**
  The same root cause from the other side. One derived row has been open since
  2026-09-17 — and because an open stop overlaps every later window, it is returned by
  *every* query. The device closed its own stop for that same arrival after 23.5 h; the
  server never did.
- **Detection thresholds are untuned guesses** — 90 s dwell on the device, 120 s and a 50 m
  radius on the server. Reconciliation now gives real data to tune them against, which is
  more than existed when they were picked.
- **Derivation truncates trips straddling the window's start edge.**
- **Scheduled derivation rewrites unchanged rows.** `ReplaceDerived` deletes and reinserts
  every derived row in the window on every pass, so a 60-second interval over a 24-hour
  lookback rewrites a mostly-identical day 1,440 times daily. Idempotent and cheap — a full
  pass over 60 days of history measures ~75 ms — but pure WAL and dead tuples. A pass that
  noticed no new positions and skipped the write would fix it.
- **`GET /v1/reconciliation/matches` is a sequential scan.** It filters on `source` and
  `arrived_at` across every vehicle, and `stop_events` is indexed on
  `(vehicle_id, arrived_at DESC)`. At 177 rows that is the right trade; an index added now
  would be guessing at a query pattern the dashboard has not demonstrated.
- **Device auto-registration is a development convenience, not authentication.**
- **A crash between the `202` and the server-side flush loses buffered readings.** The
  durability boundary is deliberate and documented in
  [ADR-003](docs/adr/003-ingestion-pipeline-and-backpressure.md).
- **Quarantined rows accumulate in `outbox_dead` and nothing drains or reports them.**
- **The outbox size cap (50,000) has never been reached**, so the drop path is the
  least-exercised branch in the queue.
- **Local route history covers 7 days.** Older windows are fetched from the server every
  time they are selected, held in React state only, and unavailable offline. Deliberate:
  caching them would need a different pruning rule than "7 days of capture".
- **The route screen has no vehicle selector.** It picks the most recently reporting vehicle
  and says "1 of N" when there is more than one, but you cannot choose a different one.
- **`SqliteOutbox` has no unit test.** The engine is tested through the same `OutboxStore`
  interface, so the contract is covered, but the SQL itself is verified only on a device —
  where it has now run for weeks. See [`mobile/README.md`](mobile/README.md).

## Documentation

- [`docs/adr/`](docs/adr/) — architecture decision records. 001-004 cover the server, 005
  the mobile outbox and its delivery guarantees, 006 the Android/Expo accommodations, 007
  client-side arrival detection, 008 the battery measurements behind slice 2d, 009 how the
  dashboard reads the system, 010 its hand-rolled hash routing, 011 its map tiles and what
  they leak, 012 why both stop detectors share their input gates and the +20.3 s bias that
  proved they must. 013–017 are planned and will land before the code they govern
- [`.claude/agents/`](.claude/agents/) — the subagent team that implements a slice: who
  writes tests, who writes code, who is allowed to call something green, and why the
  verifier has no write access
- [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md) — per-session notes on what was delegated to
  Claude Code, what it got wrong, and what was corrected by hand. Currently behind: the
  newest entry is 2026-09-18
- [`mobile/README.md`](mobile/README.md) — the driver app
- [`mobile/.maestro/README.md`](mobile/.maestro/README.md) — the E2E flows and how to run them
