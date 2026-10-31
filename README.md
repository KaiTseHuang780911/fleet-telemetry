# Fleet Telemetry Platform

[![CI](https://github.com/KaiTseHuang780911/fleet-telemetry/actions/workflows/ci.yml/badge.svg)](https://github.com/KaiTseHuang780911/fleet-telemetry/actions/workflows/ci.yml)

An end-to-end telematics system. An Android driver app produces position and stop
telemetry; a Go service ingests it into Postgres; a React dashboard and a
natural-language query layer read it back.

Built as one coherent system rather than four unrelated demos — the mobile app is what
generates the data everything else consumes.

> **Status — 2026-10-31.** Phases 1 and 2 are built and running against a real Android
> phone, with weeks of tracking in Postgres. Phase 2 has one slice left, a signed release
> build. The dashboard and the NL query layer are not started — `web/` is an empty
> placeholder. Everything missing is listed under [Gaps](#gaps), not quietly omitted.

---

## Where it actually is

| Phase | | State |
|---|---|---|
| 0 | Environment, repo, CI | Done |
| 1 | Schema, ingestion, derivation, reconciliation | Done. CI green on Linux with the race detector and a real `SIGTERM` shutdown test |
| 2 | Android driver app | Five of six slices done and **proven on hardware**. Slice 2f (EAS build to a signed APK) remains |
| 3 | Hardening | ESLint done. Maestro E2E flows written and passing against a USB device; the CI job for them is not written. Sentry not started |
| 4 | Dashboard (`web/`) | Not started. The API endpoints it needs already exist and are exercised by the mobile client |
| 5 | NL query layer | Not started |

Phase 2's slices: **1** durable offline outbox · **2** background location via a foreground
service · **2c** on-device arrival detection · **2d** battery-aware sampling · **2e** route
map with linked map/list selection · **2f** signed release build *(remaining)*.

## Proven on hardware

A OnePlus 5 running Android 10, not an emulator. These are the numbers the design claims
were tested against, including the runs that went wrong.

| | |
|---|---|
| Queue durability | 500 readings across two sessions, 500 distinct `reading_id`, **0 duplicates**. 250 of them survived a force-stop mid-queue |
| Total transport failure | 151 readings held through ~90 minutes of every upload being rejected — **0 quarantined, 0 dropped** — then delivered on the reconnect trigger |
| Sustained tracking | A 45-minute drive: 101 real fixes (7.5–352 m accuracy, up to 19.6 m/s) and three on-device stops, through the background task and the offline queue |
| Reconciliation | 53 matched pairs across the full history, agreeing to **19.8 s and 19.9 m on average** (worst 119 s / 48 m), alongside 14 client-only and 16 derived-only stops |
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
web/            Vite + React + TypeScript dashboard        (Phase 4, placeholder)
scripts/        Database setup and reset SQL
docs/adr/       Architecture decision records (001-008)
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
| Web | Vite, React, TypeScript, MapLibre GL, Recharts | Phase 4; nothing written yet |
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

npm run db:setup          # creates the `fleet` role and both databases
npm run db:migrate
npm run dev               # API + simulator
```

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
| `GET /healthz` | Liveness — never touches the database |
| `GET /readyz` | Readiness — pings the database, reports ingest counters |

Ingestion is idempotent: readings carry a client-generated UUIDv7 primary key, so a
device that retries after a timeout costs a conflict check rather than a duplicate row.
A batch containing one malformed reading has that reading returned in `rejected` while
the rest are accepted — failing the whole batch would make it a poison message that
blocks the device's queue forever. See [ADR-003](docs/adr/003-ingestion-pipeline-and-backpressure.md).

There is no CORS middleware. Nothing needs it yet — a native client is not a browser —
and it will arrive with the dashboard rather than ahead of it.

## Commands

| Command | Does |
|---|---|
| `npm run dev` | API and simulator together |
| `npm run dev:api` / `dev:sim` / `dev:web` | One at a time |
| `npm run build` | Build both Go binaries into `bin/` |
| `npm run derive` | Recompute trips, stops, and reconciliation over the lookback window |
| `npm test` | Go tests **and** the mobile unit suite. Store integration tests skip unless `TEST_DATABASE_URL` is set |
| `npm run test:integration` | Store tests against a real Postgres |
| `npm run lint` | `go vet`, a gofmt check, mobile `tsc --noEmit`, and mobile ESLint |
| `npm run mobile:test` / `mobile:typecheck` / `mobile:lint` | The mobile checks individually |
| `npm run mobile:e2e` | Maestro flows — needs a connected device and an installed build |
| `npm run mobile:start` / `mobile:android` | Metro, and a debug build onto a device |
| `npm run db:setup` | Create role and databases (idempotent) |
| `npm run db:migrate` / `db:migrate:status` / `db:migrate:down` | Migrations |
| `npm run db:reset` | Drop and recreate both databases — destructive |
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

Real device data tells a rougher story, and it is the more useful one. Derived over the
whole history on a cleaned position stream:

```
client stops 67   derived 69   matched 53   client-only 14   derived-only 16
mean signed delta +19.8s       mean distance 19.9m     worst 119s / 48m
```

Three things to take from that. The agreement is **real but looser than the simulator's**,
which is what should be expected once GPS accuracy varies between 7 m and 350 m instead of
being synthesised. The signed mean is still a bias rather than scatter, and still in the
direction the simulator predicted — the device marks arrival when motion ceases, the server
when it first sees a sample at rest.

And **`derived-only` is 16, not 0.** An earlier reading of this data put it at zero, but
that was computed over three matched pairs from a single September afternoon, before
derivation had ever been run across October. The server finds 16 stops the device never
reported, clustered on days with holes in the position stream — the same defect described
under [Gaps](#gaps). A stop the device cannot see because it is not sampling is a stop the
server derives from the positions that arrive either side of it. The honest conclusion is
that the 90 s threshold is not yet vindicated, and the gap rule has to land before these
numbers mean anything about threshold tuning.

Derivation recomputes a window rather than reacting to readings as they arrive, because a
device leaving a dead zone delivers hours-old readings that a streaming detector would
already have passed by. See [ADR-004](docs/adr/004-trip-and-stop-derivation.md).

## Gaps

Listed rather than hidden. Nothing here is a surprise; some of it is scheduled, some of it
is a known defect waiting for a reason to matter.

### Planned, not built

| | |
|---|---|
| **Dashboard** (`web/`) | Phase 4. The directory is a placeholder. Every endpoint it needs exists and is already exercised by the mobile client |
| **NL query layer** | Phase 5. Tool calling over this API, with an eval suite |
| **Signed release build** | Slice 2f. The release keystore exists but is deliberately **not** wired into `build.gradle` yet: changing the signing key changes the app identity, which forces an uninstall and takes the SQLite outbox and device id with it. It gets switched deliberately, with an empty queue |
| **TLS, and deleting `usesCleartextTraffic`** | The manifest flag must be *removed*, not narrowed, before anything ships. It is coupled to deploying the API, so it lands with that |
| **Maestro on CI** | Two flows exist and pass against a USB device. An emulator job is designed but not written |
| **Crash reporting** | Sentry, Phase 3. Not started |
| **CORS** | Arrives with the dashboard |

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
  client-side arrival detection, 008 the battery measurements behind slice 2d
- [`docs/BUILD_LOG.md`](docs/BUILD_LOG.md) — per-session notes on what was delegated to
  Claude Code, what it got wrong, and what was corrected by hand. Currently behind: the
  newest entry is 2026-09-18
- [`mobile/README.md`](mobile/README.md) — the driver app
- [`mobile/.maestro/README.md`](mobile/.maestro/README.md) — the E2E flows and how to run them
