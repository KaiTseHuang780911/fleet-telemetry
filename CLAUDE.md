# CLAUDE.md

Context for Claude Code working in this repo. Keep this file current — when a decision
changes, update it here rather than re-explaining in every session.

# AI Rules and Guidelines

## Core Principles
* **Do not over complicate.** Write the simplest solution that works.
* **Do not make assumptions.** If a request is unclear, stop and ask questions.
* **Do not make unrequested changes.** Stick strictly to the task provided. No random refactoring or style changes.
* **Verify before finishing.** Double-check your work, run existing tests, and confirm functionality before stating a task is complete.

## What this is

**GPS-verified field work.** A dispatcher creates jobs and assigns them to workers; the
worker's phone receives them, reports position continuously, and records what the worker
claims happened — en route, on site, working, done. The server keeps both streams and
measures them against each other: did the job happen where and when it was claimed?

Roughly a small mixture of Jobber (create a job, assign it, track its status) and Samsara
(continuous telemetry, trip history, route replay) — Jobber's verbs over Samsara's
evidence.

**Built today: the telemetry half, plus worker status.** An Android app reports position and
stop events; a Go service ingests them and derives trips and stops; a React dashboard reads
them back and shows how far the device's detector and the server's disagree. Since phase 7 a
worker can also declare a status (`working`, `on_break`, `off_shift`, `privacy`) — the first
thing in the schema a person *says*. There are no jobs and no timesheet yet, and no separate
worker entity: one device is one worker. The phase plan below is the order the rest arrives.

This is a portfolio project built to demonstrate production practices, not a toy. Prefer
the boring, explainable choice over the clever one — every decision here has to survive
being questioned in a job interview.

## Layout

```
/mobile          React Native + TypeScript (Expo dev build), Android target
/api             Go ingest + REST API
/web             Vite + React + TypeScript dashboard
/sim             Vehicle telemetry simulator (Go)
/internal/wire   Telemetry wire format, shared by /api and /sim
/scripts         Database setup/reset SQL, and the dependency-free env launcher
/docs/adr        Architecture decision records
/.claude/agents  The subagent team that implements a slice — read its README first
```

One Go module at the repo root (`github.com/KaiTseHuang780911/fleet-telemetry`) covers
`/api`, `/sim`, and `/internal/wire`. Go scopes an `internal/` package to the subtree
rooted at its parent directory, so root-level `/internal/wire` is importable from both
services — `/api/internal/wire` would have been private to `/api`.

## Stack, fixed

- **Mobile:** Expo (dev build, not bare, not managed-only), TypeScript strict mode,
  expo-location + expo-task-manager for background tracking, expo-sqlite for the offline
  queue, TanStack Query for server state, Zustand for local state, Sentry for crash
  reporting, Maestro for E2E.
- **API:** Go 1.26 toolchain, but `go.mod` declares `go 1.25.7` — that is set by `go mod
  tidy` from goose's own requirement, not chosen, and it is also the minimum Go any static
  analyser must be built with to inspect this module. chi router, pgx for Postgres. Standard library first — do not add a
  framework.
- **Database:** PostgreSQL 17, installed natively (not Docker — see below). Plain, no
  Timescale for now. **BRIN goes on `positions.received_at`, not `recorded_at`** — BRIN
  only helps when physical row order correlates with the indexed column, and the offline
  queue deliberately drains hours-old readings in one batch, scattering `recorded_at`
  values across fresh pages. Time-range queries per vehicle are served by a composite
  B-tree on `(vehicle_id, recorded_at DESC)`.
- **Web:** Vite, React, TypeScript, MapLibre GL, Recharts, TanStack Query.
- **CI:** GitHub Actions. EAS Build for mobile artifacts.

## Development environment (Windows)

Worth knowing before suggesting commands — this machine is not a typical Unix setup.

- **Shell is PowerShell.** `&&` and `||` do not work in Windows PowerShell 5.1; chain with
  `;` or `if ($?) { ... }`.
- **No `make`.** The task runner is npm scripts in the root `package.json`. A `Makefile`
  exists but only delegates to npm, for anyone cloning on Unix.
- **No Docker, no WSL2.** Postgres 17 runs as a native Windows service. CI uses GitHub
  Actions' own Postgres service container; Fly.io builds images on its remote builder. Do
  not propose docker-compose or testcontainers without flagging that they need a WSL2
  install first.
- **Storage is split across two drives.** C: is a 250 GB SSD with limited headroom; E: is a
  1 TB spinning disk. Project source and Go caches (`GOMODCACHE`, `GOCACHE` →
  `E:\Claude\.gocache`) live on E:. Postgres data is at `E:\PostgreSQL\17\data`. In Phase 2
  the Android SDK and system images go on E:, but `GRADLE_USER_HOME` stays on C: — that is
  where the hot small-file build I/O happens.
- **git is 2.55** (upgraded 2026-08-27). Earlier sessions worked around 2.24 lacking
  `git init -b`, `git switch`, and `git restore`; those are all available now.

## Rules

1. **TypeScript strict, no `any`.** If a type is hard, model it properly or leave a `TODO`
   with a question — do not paper over it.
2. **Go: no panics in request paths.** Errors are returned and wrapped with context.
3. **Every non-obvious decision gets an ADR** in `/docs/adr`, numbered, in the format
   Context / Decision / Consequences. Short is fine — half a page.
4. **Tests alongside features, not after.** Go: table-driven tests. Mobile: unit tests for
   the sync queue and any pure logic; Maestro for flows.
5. **No secrets in the repo.** `.env.example` documents what is needed.
6. **Small commits with real messages.** The commit history is part of what this project is
   showing.

## Working style I want from you

- **Plan before writing.** For anything beyond a single file, outline the approach and wait
  for me to confirm. I need to understand this code well enough to defend it in an
  interview — a large diff I did not think about is worse than useless to me.
- **Explain unfamiliar idioms.** I have 13 years in C#/.NET and mobile, and I am newer to
  Go and to React Native. When you use an idiom specific to either, add a one-line comment
  on why it is done that way.
- **Flag tradeoffs out loud.** If there is a faster path and a more correct path, say so and
  let me choose.
- **Do not add dependencies without asking.** Every package is something I have to justify.
- **Use the `/impeccable` skill for UI and UX work** — the mobile app's screens and the
  dispatcher web pages both. Decided 2026-12-11. It applies to designing a new screen or
  reworking an existing one: layout, hierarchy, typography, colour, motion, empty states,
  UX copy and accessibility. It does not apply to plumbing a screen that already has a
  design, and it is not a substitute for the slice's tests.
- **When I am wrong, say so.** Including about architecture.

## Current phase

<!-- Update this each session. -->

**Where this is going, in order.** Settled 2026-12-09, after a scope review found that this
file and the actual destination had diverged: it described a telemetry platform, and the
goal is work verification.

| phase | what | state |
| --- | --- | --- |
| 1 | server — schema, ingestion, derivation, reconciliation | **done** |
| 2 | mobile — outbox, background location, arrival detection, maps | **2f deferred** |
| 3 | hardening — lint, E2E, Sentry | partial |
| 4 | dashboard | **done** |
| 6 | **evidence rules** — silence closes a stop | built, PR #1 open |
| 7 | **shifts** — on/off/break buttons, privacy mode, the 8 h backstop | 7a–7g built, PR #2 open; 7a–7f on the phone since 2026-12-26 |
| 8 | **identity** — per-device token, TLS, real release keystore | |
| 9 | **jobs** — `jobs` + `job_events`, the downstream poll, dispatcher assign | |
| 10 | **claim vs evidence** — job reconciliation, estimate against actual | |
| 5 | NL query — moved *after* 10 deliberately | |
| 11 | planning — routing for job scheduling, mobile-created jobs | |

NL query moved because "which jobs ran long last week" is a far better demonstration than
"where was the vehicle", and because it should be written against the final schema rather
than migrated onto it.

**Identity (8) before jobs (9), and that ordering is load-bearing.** Everything today is
one-directional and device-authored, so the missing auth is a *deployment* problem.
`GET /v1/devices/{id}/jobs` is the first endpoint that hands data **to** a named party, and
with no identity any caller who guesses a device id reads that worker's assignments and can
press their buttons. That is a correctness problem, not a shipping problem, and retrofitting
auth under a working job flow is worse than laying it first. It is also small now that
vehicle and worker are the same entity: a per-device token issued at registration, and TLS.
No user table, no login screen, no roles.

**ADRs are written before the code they govern:** 013 evidence not duration, 014 shifts and
privacy mode, 015 device identity, 016 the server→device channel (poll, not push), 017 jobs
as an event log. 018 (claim versus evidence) is written *with* phase 10, because it is a
measurement decision and the first measurement is what teaches it.

**From phase 6 on, each slice is a branch and a pull request**, not a commit straight to
main. The review step now exists — see `.claude/agents/README.md` — and a PR is where it is
visible. A commit on main says nothing about how it was reviewed.

**Phase 2. Slices 1, 2, 2c, 2d and 2e are done and device-proven. 2f is deferred
indefinitely — decided 2026-12-09.** There is no Play Store release planned, so a
release-signed APK buys nothing today, and signing one costs two things: the Google Maps
key is restricted to the **debug** certificate, so the map would silently lose its tiles
with nothing in logcat, and the new app identity forces an uninstall that takes the SQLite
outbox, the queued readings and the device id with it. Revisit when a release is actually
wanted; the keystore is already generated and waiting.
Phase 1 is complete (schema, ingestion with shed-load backpressure, derivation,
reconciliation; CI green on Linux with the race detector and a real SIGTERM test).

Phase 3 hardening has started: ESLint is in and wired into
`npm run lint`; two Maestro E2E flows exist in `mobile/.maestro` and pass against a USB
device, but **are not on CI** — that job is designed and undecided. Sentry is not started.

**Phase 4 is complete. Slices 3a, 3b, 3c, 3d and 3e are done** (3a 2026-11-05, 3b and 3c
2026-11-10, 3d 2026-11-13, 3e 2026-12-10). `/web` is a real Vite + React + TypeScript app
with **170 tests** across fourteen files, three screens and hash routing.

- **3a, the fleet board.** Every vehicle with its newest position, polled. Two endpoints
  landed with it: `GET /v1/fleet/latest` (one query, not N+1) and
  `GET /v1/reconciliation/matches`.
- **3b, reconciliation.** The pairs behind the aggregate and the unmatched stops on both
  sides. Does not poll. Defaults to **all history**, not the API's 24 hours, because a
  measurement corpus with a one-day default reads as broken whenever the phone was quiet.
- **3c, the vehicle route map.** One vehicle, one day, MapLibre, with both detectors'
  stops as coloured pins and a day picker. The day is in the URL.
- **3d, the stops and trips tables.** Both under the map on the vehicle screen, with
  durations, and open spans rendered at full size rather than hidden. One endpoint was
  already there: `GET /v1/vehicles/{id}/trips`. The table captions carry the two things
  that otherwise read as bugs — stops window on *overlap*, so an open stop comes back
  from every later day, and trip distances come from the **unfiltered** position stream,
  which is why sub-minute trips appear.
- **3e, the charts.** Two, both from data the screens already fetch, so no endpoint
  changed. A **Δt histogram** on the reconciliation screen with fixed buckets
  (`[0,1,5,15,30,60,120]`, half-open, on |Δt|), plus **Exact agreement** and
  **Median |Δt|** cards — together they say what the means could not: 71 of 75 at zero
  and 4 outliers, median 0 s against a mean of 5.3 s. And **daily activity bars** on the
  vehicle screen, from `/days`, with absent days inserted at zero and coloured as silence,
  because the endpoint omits a silent day rather than returning `fixes: 0`. Pure logic
  lives in `reconciliation/histogram.ts` and `vehicle/activity.ts`; **Recharts renders no
  SVG at all under jsdom** (`ResponsiveContainer` measures 0×0 and stubbing
  `ResizeObserver`/`offsetWidth`/`getBoundingClientRect` does not change that), so the
  numbers are tested where they are computed and the component tests assert only chrome,
  captions and empty states. Do not try to assert on bars.

Decisions: **ADR-009** (dev proxy over CORS, polling over push, no auth while local,
`DERIVE_INTERVAL_MS=60000`, and the 2026-11-26 amendment: **a response's row order is not
part of the contract** — a client may rely on an order a test pins and must sort anything
else itself, which is why `/stops` and `/trips` are sorted in `web/src/vehicle/route.ts`),
**ADR-010** (hand-rolled hash routing, ~40 lines, over a router dependency — and hash
over History API so hosting stays unconstrained), **ADR-011** (OpenStreetMap raster
tiles, no API key).

**MapLibre is lazy-loaded and must stay that way.** It is ~1 MB raw / 290 kB gzipped, by
far the largest thing in `/web`. Imported statically it took the initial bundle from
82 kB gzipped to **374 kB**, paid by every visitor to two screens that have no map.
`React.lazy` in `vehicle/Vehicle.tsx` puts it back to ~84 kB. A plain static import is a
4x regression that nothing will warn you about except the build's chunk-size notice.

**Recharts is lazy-loaded for the same reason**, measured 2026-12-10. It emits a shared
`BarChart-*.js` chunk of 416 kB raw / **118.6 kB gzipped**, pulled in by both chart
components. Behind `React.lazy` the initial bundle went 84.84 -> **85.50 kB gzipped**, a
0.66 kB delta that is the two wrappers plus `histogram.ts` — which is in the initial chunk
because the *screen* calls `medianAbsSeconds` and `exactAgreementCount` for its cards.
`activity.ts` stays out entirely. Verify with `grep -c -i recharts` on `index-*.js`: it
must be **0**, and 16 in `BarChart-*.js`. Note that 416 kB is under Vite's 500 kB warning
threshold, so a static import here would **not** trip the notice that catches MapLibre.
The grep is the check.

The mobile app is at `/mobile`: Expo SDK 57, RN 0.86, TypeScript strict plus
`noUncheckedIndexedAccess`. **402 unit tests across 23 files.** Slice 1 is the durable
offline outbox, 2 is background location through a foreground service, 2c is on-device
arrival detection, 2e is the route map.

ADRs 001-004 cover the server; **005** the mobile outbox and its delivery guarantees;
**006** the Android/Expo accommodations — not optional reading before touching the mobile
build; **007** client-side arrival detection; **008** the battery measurements behind 2d;
**009** how the dashboard reads the system; **012** why both stop detectors share their
input gates, and the +20.3 s bias that proved they must — read it before changing a
threshold on either side; **013** why a stop is evidence of presence rather than an
absence of departure; **014** worker status, privacy mode and the backstop — read its
*Amendments* too, they correct the body; **016** how the server answers the device in the
upload reply; **019** why simulated data lives in its own database; **020** the alert when the
server ends a shift.

**Web notes (`/web`), read before touching it:**
- **URLs in `src/` must stay relative** (`/api/v1/...`). The Vite proxy in
  `vite.config.ts` is what removes CORS, and an absolute `http://localhost:8080`
  anywhere defeats it — and turns the eventual production choice from a config change
  into a rewrite.
- **`web/src/api/types.ts` is hand-written** and `api/internal/api/contract_test.go` is
  what stops it drifting: it pins the exact JSON key set of every response, and pins
  which keys *vanish* on a zero value. That second case is the one that matters —
  Go's `omitempty` on a nil pointer drops the key entirely (`field?: T` in TS), while a
  nil pointer *without* `omitempty` serialises to `null` (`field: T | null`). Getting
  those backwards type-checks cleanly and fails in a browser. Change a Go `json` tag and
  that Go test fails naming the TypeScript file.
- The contract test catches Go-side changes only. It does **not** verify the TypeScript
  is right; a field mistyped on day one passes everything. The sharpest example is one the
  contract test *cannot* catch, because the key is present and the type is right:
  **`ActiveDay.day` is a naive local date wearing a `Z`.** The server builds it with
  `date_trunc('day', recorded_at AT TIME ZONE $tz)`, which carries no zone, and it is
  serialised as though it were UTC. `new Date(day)` then formatting locally renders the
  *previous* day anywhere west of UTC, and draws the wrong day's route. Read it as text —
  `dayKeyOf` in `web/src/vehicle/route.ts` does, and says why.
- ESLint is 10.x here against 9.x in `/mobile`, and type-checked rules are scoped to
  `**/*.ts(x)` — applied to every file they fail to load, because `eslint.config.js`
  itself is not in a tsconfig project.
- No `@types/node`, so no `process` in `vite.config.ts`; the proxy target is a constant.
- MapLibre GL arrived with 3c and Recharts with 3e. **Both are lazy-loaded and must stay
  that way** — see the MapLibre note above and the Recharts note beside it.
- **The repo is LF throughout**, with `core.autocrlf=false` and no `.gitattributes`, so git
  normalises nothing in either direction. A tool that writes CRLF — notably Python's default
  text mode on Windows — turns a three-line edit into a whole-file diff. The tell is
  `git diff --stat` and `git diff --stat --ignore-all-space` disagreeing wildly: 597 lines
  against 51 means the code is fine and the endings are not. Measure with bytes
  (`b.count(b'\r\n')`), not `grep -c $'\r'` — that pattern degenerates to an empty match in
  some shells and reports every line as CRLF, which has now misled two separate checks.

**Mobile toolchain notes (Windows):**
- JDK 17 (Temurin) is installed and `JAVA_HOME` points at it. `_JAVA_OPTIONS` is
  overridden at **user** level to `-Xmx4096M` because a machine-level `-Xmx1024M` would
  otherwise starve Gradle. An empty user value does NOT override a machine value.
- Android SDK is at **`E:\Android\android-sdk`** — an existing Xamarin-era SDK that
  Android Studio adopted, which is why it also holds API 15/21/22/23/25/27/28 and
  build-tools 23/25. `ANDROID_HOME`, `ANDROID_SDK_ROOT`, and PATH are set at user level.
  `GRADLE_USER_HOME` stays on C: (`C:\Users\KevinLocalAdmin\.gradle`) — that is where the
  hot small-file build I/O happens.
- **Expo SDK 57 compiles against API 36** (`compileSdkVersion 36`, `targetSdk 36`,
  `minSdk 24`, from `ExpoModulesCorePlugin.gradle`). Gradle auto-downloads a missing
  platform, so API 36 arrived on its own during the first build — no manual SDK Manager
  step was needed.
- First `assembleDebug` took 13 min; incremental ~3 min with a warm Gradle cache.
- `localhost` is unreachable from a phone. `EXPO_PUBLIC_API_URL` must be the machine's
  LAN address (currently `http://192.168.1.68:8080` in `mobile/.env`); the emulator uses
  `10.0.2.2`.
- Firewall rules allow inbound 8080 (API) and 8081 (Metro) on the **Private** profile, and
  the home Wi-Fi was reclassified Public -> Private so they apply. Verify rules with
  `netsh advfirewall firewall show rule name=all dir=in`, not `Get-NetFirewallRule` — the
  latter returns a stale view without admin and will claim rules are missing when they
  exist.
- App identity: `com.kaitsehuang.fleettelemetry`, name "Fleet Telemetry". `mobile/android/`
  is generated by `expo prebuild` and gitignored; regenerate with `--clean` after changing
  anything in `app.json`.
- `prebuild --clean` deletes `android/local.properties`, which holds `sdk.dir`. Write it
  back with `printf`, never PowerShell's `Set-Content -Encoding utf8` — that prepends a BOM
  and Gradle then reads the key as `﻿sdk.dir` and reports the SDK as missing.
- **A green Gradle build does not mean your change is in the APK.** Expo modules ship
  prebuilt AARs, so editing their `node_modules` sources compiles nothing. Check the APK's
  mtime, and verify build-affecting changes in the *packaged* manifest or in bytecode
  (`javap -c`), not in the source file.

**Phase 6 is built and in review** (PR #1, `phase-6-evidence-rules`). ADR-013 is written, the
demo-data isolation it depends on (ADR-019) is built, and the gap rule — points 1, 2, 3
and 5 — is implemented on **both** detectors. Point 4, the abandon horizon, was **cut**
after a second review found it could never fire; it moves to a sweep designed with
ADR-014's 8 h backstop, because closing an abandoned stop is an `UPDATE` to an old row
while derivation is a `REPLACE` of a window. The open-stops-forever gap stays open.
2f is deferred and 3e landed 2026-12-10, so phases 1, 2 and 4 are closed. Phase 3 remains
partial and **phase 5 is deliberately after phase 10** — the order is 6, 7, 8, 9, 10, 5, 11.

**Phase 7 is built and in review** (PR #2, `phase-7-worker-status`, stacked on phase 6).
ADR-014 governs it.

- **7a, the event log.** `worker_status_events` is append-only; current status is the newest
  by `recorded_at`, ties broken by `received_at`. `GET /v1/vehicles/{id}/status`.
- **7b, the control on the device.** Declarations go through the SQLite outbox, so they work
  offline. Privacy is reachable only from `off_shift`, and that rule is enforced on the
  device only: the server stores an illegal transition rather than refusing it.
- **7c, privacy announces itself.** `declare()` flushes the outbox for up to 5 s before it
  stops GPS, and the fleet board shows declared silence as a hollow ring, not a fault. It
  uses `SyncEngine.flush()`, which waits out a drain already running rather than giving up.
- **7d, moving status.** `last_moved_at`, computed on read with derivation's own
  `StillSpeedMps` and `MaxAccuracyM`. The board's Moving column uses it; the device's
  `motion_state` must not be used for anything (ADR-014 §5).
- **7e, the backstop.** `api sweep` appends an `off_shift` with `source = 'server'` when a
  working vehicle has not moved for 8 h, and the board marks it **needs review**: the server
  never decides hours on missing evidence, it shows the gap and a person confirms. If data
  arriving late shows movement or a button press inside those 8 h, the next sweep appends a
  `working` with `source = 'server'` at the same instant, which withdraws the close. **Nothing
  schedules the sweep, and it should not be scheduled until 7g is on the phone.**
- **7f, the phone hears about it.** The reply to `POST /v1/telemetry` carries `server_status`
  when the newest status was written by the server (ADR-016). The phone keeps it in its own
  event log with `source = 'server'`, so the screen reads Off shift, says why, and offers
  Start work. The server says nothing to a phone catching up on a backlog, or about a close
  already disproved.
- **7g, the phone says so out loud.** A local notification through `expo-notifications`, raised
  once per close and silent from 21:00 to 07:00, because the sweep normally acts at 01:00
  (ADR-020). `alerts/notify.ts` is the only file that imports the library. New JS over Metro on
  an older APK crashes at that import, background task included: rebuild first.

Not built, though ADR-014 describes them: the timesheet (§7), the alert on a large
`received_at - recorded_at` (§8; the lag is served, nothing watches it), and any alert on
contradictory axes (§1).

**The device half reached the phone on 2026-12-26**, installed over the 2026-12-12 APK with
the device id and queue intact. Nobody has pressed a status button yet, so `fleet` still holds
zero status events. Tracking stays off after that upgrade until the worker presses Start work.
Seeing it on the phone caught what no test could: 7b's screen used a bare `fontWeight`, which
this device clips, so "Start work" was drawn as "Start". Use the `bold` and `heavy` constants
(the note is in `App.tsx`) for any new text.

**Merging PR #2 and PR #3 together needs one fix.** Git merges them without a conflict, but
`Fleet.test.tsx` from #3 builds a `FleetVehicle` without the four fields phase 7 added, so
`tsc` will fail. Add them, and fold `Fleet.status.test.tsx` into that file.

**Demo data lives in `fleet_demo` and the simulator cannot write anywhere else.**
Decided 2026-12-11, ADR-019. `fleet` holds six weeks of real GPS and every number this
project quotes is a measurement of it; a simulated reading is indistinguishable from a
real one once stored, because `vehicles` has no synthetic column and the simulator emits a
plausible `accuracy_m` — so it would not even have the accidental tell (`accuracy_m IS
NULL`) that made the 1,500 stray debug rows removable on 2026-10-31.

Two live traps were removed in the process. **`npm run dev` was `run-p dev:api dev:sim`**,
so the most obvious command in the repo started the simulator against the real database;
it is now just `dev:api`, with `dev:all` for API + dashboard. And **`SIM_API_URL`
defaulted to 8080**, the real API; the compiled-in default is now 8090.

The guard is mechanical, not documentary: `GET /healthz` reports the database it serves,
and the simulator preflights it against `SIM_ALLOW_DATABASE` (default `fleet_demo`),
failing closed on a mismatch, a missing field, a non-200, a non-JSON body or an
unreachable API. Proven against the real binary 2026-12-11, both refusal paths. The
escape hatch `SIM_ALLOW_DATABASE=fleet` exists, logs loudly, and is never right.

```powershell
npm run db:setup      # creates fleet_demo too — needs the postgres superuser password
npm run demo:migrate  # then
npm run demo:api      # :8090 against fleet_demo
npm run demo:sim      # refuses any other database
npm run demo:reset    # drops and recreates fleet_demo only
```

**Run end to end for the first time on 2026-12-15**, because `fleet_demo` did not exist
until that day. It works, and one real defect fell out of it: **`DERIVE_LOOKBACK_MS` must
stay larger than `SIM_BACKFILL_MS`.** The simulator starts its clock 48 h in the past and
runs forward, so a 24 h lookback never overlaps the data — derivation ran on schedule,
reported no error, and wrote **zero trips and zero derived stops**. The same positions at
a wider lookback derived normally, so the data was always fine and only the window was
wrong. `.env.demo.example` now ships 3 days and says why. It fails *silently* because
`RunPeriodically` logs a pass only when `sum.Vehicles > 0` — correct for the idle case,
and it makes an unreachable window indistinguishable from an idle system. **Check for
`derivation pass` lines in the API log before believing the demo is working.** This is the
demo-stack instance of the lookback-expiry trap recorded above for the real stack.

The guard's *happy* path is proven now too, not only its refusals, and a third refusal
branch was exercised: pointed at the **Vite dev server** the simulator aborts with
"preflight response is not JSON" — the Metro-on-8081 scenario `.env.demo.example` warns
about, reproduced. Counts from these runs are deliberately not quoted anywhere: they are
simulated.

Demo settings live in `.env.demo` (copy `.env.demo.example`), loaded by
`scripts/with-env.mjs` — twenty lines of Node rather than a `cross-env` dependency,
because npm scripts have no portable way to set an environment variable and this repo
develops on Windows and runs CI on Linux.

**Synthetic data may exercise code; it may not produce a published number.** Load paths,
the never-yet-true `truncated` flag, the outbox drop path and phase 6's gap scenarios are
all fair game. Anything quoted in CLAUDE.md, the README or an interview comes from
`fleet`. Separate databases are what keep that line enforceable rather than remembered.

⚠️ **`npm run db:reset` still drops `fleet` with no confirmation**, one keystroke from
`db:setup`. Left alone rather than changed quietly, but it is now the sharpest edge in the
repo. `demo:reset` is a separate file naming exactly one database for that reason.

**Maps (slice 2e).** The route screen uses `expo-maps` (Google Maps, Android). The key is
read from `GOOGLE_MAPS_API_KEY` in `mobile/.env` by `app.config.js` and never committed;
`.env.example` documents obtaining and restricting it. Two gotchas cost an afternoon:
- The key must be restricted to **both** certificate fingerprints, because debug and
  release builds present different ones. Release currently signs with the *debug* keystore,
  so the debug SHA-1 is the one in use:
  `5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25`
- **A rejected key logs nothing** on the Compose-based renderer. The map draws its frame,
  attribution and zoom controls, and simply omits the tiles. Do not treat a silent logcat
  as evidence the key is fine — verify the certificate in the APK with
  `apksigner verify --print-certs` instead. Restriction changes also need a force-stop,
  not just a reopen.

**Release keystore.** Generated and sitting in `mobile/credentials/` (gitignored), with its
password beside it. Deliberately **not** wired into `build.gradle`: changing the signing key
changes the app identity, which makes `adb install -r` fail and forces an uninstall —
taking the SQLite outbox, the queued readings and the device id with it. A fresh device id
registers a *second* vehicle and orphans the existing history. Switch deliberately, with an
empty queue. Release SHA-1 is
`83:A5:31:20:83:32:F0:45:8D:41:74:D1:DE:58:C5:EB:E9:4E:EB:24`.
**That folder is not backed up anywhere else — losing it means the app can never be updated.**

**Verified on a real device (OnePlus 5, Android 10 / OxygenOS 10.0.1):**

- *Slice 1, the queue.* 250 readings queued to SQLite, held through a simulated outage,
  drained in 100-row batches; the process was force-stopped with 250 more queued and they
  survived the kill and drained after relaunch. 500 rows, 500 distinct `reading_id`,
  **0 duplicates**. Client ids confirmed genuine UUIDv7 (version nibble 7), time-ordered
  with no inversions — the property ADR-001 relies on.
- *Slice 1 again, unplanned.* 151 readings survived a total transport failure (every upload
  rejected for ~90 minutes) with 0 quarantined and 0 dropped, then uploaded on their own via
  the reconnect trigger. A better test than the one that was planned.
- *Slice 2, background location.* Real Android GPS fixes — 16-100 m accuracy, across ~90
  minutes — reached Postgres through the background task, the outbox and the drain. The
  server reported `duplicates: 2`, which is at-least-once delivery working as designed, not
  a defect. **Still untested: sustained tracking while moving, and a long offline stretch
  with real fixes.**

- *Slice 2, sustained.* A 45-minute drive produced 101 real fixes (7.5-352 m accuracy, up to
  19.6 m/s) through the background task and the offline queue, plus three on-device stops of
  6m18s, 2m36s and 12m32s. Four days of tracking since: **3,200+ positions, 30 client stops**.
- *Slice 2c, reconciled.* Re-derived **2026-12-12** over all history, after ADR-013's gap
  rule landed on the server: **79 matched pairs, mean |Δt| 5.5 s and 1.6 m**, median |Δt|
  **0 s**, with **74 of the 79 identical in both time and place**, and **17 client-only /
  41 derived-only** out of 96 client and 120 derived stops. The four outliers are still
  69–120 s and still all in one direction — the unfixed `foldFix` mechanism below.
  **`derived_only` rising from 3 to 41 is the gap rule working, not a regression**, and it
  is the number here most likely to be misread. The server can be recomputed and the device
  cannot: re-derivation rewrote every derived stop under the new rule, while the client's
  historical rows are frozen as the old detector recorded them — so the server now reports
  short evidenced stops where the device still holds one long absorbed one. The sharpest
  case: the derived stop arriving 2026-10-20 15:44:44 was **232.6 h** and is now
  **4.7 min**, followed by nothing at all across the 207.9 h silence, while the client's
  232.6 h row for that same arrival is untouched. **Every derived stop over 24 h is gone** —
  380.4 h, 232.6 h and 42.5 h all split — while the three client stops over 24 h remain, to
  age out rather than be repaired. Expect the two sides to re-converge for data recorded
  after 2026-12-12, the first day the phone ran the gap rule too.
  Supersedes **75 matched pairs, mean |Δt| 5.3 s and 1.2 m, 71 of 75 identical, 11
  client-only / 3 derived-only** out of 86 client and 78 derived stops, re-derived
  2026-11-12 after ADR-012 equalised the two detectors' input gates over the same 9,622
  positions (2026-09-16 to 11-01). That in turn superseded the
  **68 pairs / 21.4 s / 18.4 m / 18 client-only / 23 derived-only** of
  2026-11-05, which was correct for the code then running. That measurement is what exposed
  the bias ADR-012 fixed, so the improvement is a change of *code*, not of data — the same
  9,622 positions produce both. Before that, a 53-pair / 19.8 s / 19.9 m figure of
  2026-10-31, and before that a 5.7 s / 8.0 m / `derived_only = 0` claim that was the mean of
  *three* pairs from 2026-09-18, when derivation had never been run across October.
  **These numbers move whenever derivation runs over new data OR the detectors change, so
  quote the date and the pair count or do not quote them.** The old `derived_only = 23` was
  read as the server finding stops the device missed. It was not: most were the server
  calling arrival on a still-moving vehicle, and the count fell to 3 once it stopped doing
  that.
- *Slice 2d, measured.* Eleven days with the sampling tiers live: drain fell from
  **5.56 %/h to 3.06 %/h** — 18 hours from full to 32.7. Holds after matching on fix rate,
  so it is not usage mix. The mechanism is not the one ADR-008 predicted: delivery rate
  barely moved (52.3 s between stationary fixes before, 52.1 s after), so the saving comes
  from the displacement filter widening rather than from fewer fixes.
- *Slice 2e, linked selection.* Verified on the device 2026-10-31, measured from the view
  hierarchy rather than by eye. Tapping a row highlights it and opens that pin's callout;
  tapping a pin whose row is off-screen scrolls the list so the row's bottom sits **24 px**
  above the panel edge, which is the `margin: 8` in `src/route/selection.ts` at this
  device's 3.0 density; tapping that same pin again leaves every row at byte-identical
  bounds, so the already-visible branch really does decline to scroll; tapping empty map
  clears both the callout and the highlight. Note when testing by hand: a tap on a marker
  *cluster* selects whichever pin is on top, which is not necessarily the one you meant —
  check the highlighted row, not the callout, before concluding anything about scrolling.
- *Slice 1 under real failure.* A batch carrying both reports of one stop made the API answer
  500 for hours; the client kept everything and retried, producing **20,913 rejected
  duplicates against 101 stored rows and zero loss**. The guarantee ADR-005 claims is the one
  that held when everything around it did not.

Getting slice 2 to that point took three separate platform defects, none of them code. See
ADR-006 before assuming a green build means a working app.

**The recurring failure mode, stated plainly.** Five times now the code has been correct and
the *running artifact* has not: a patch edited into `node_modules` sources Expo never
compiles; a mock run against an APK built before the feature existed; a server binary three
days older than its own fix; an API process missing an endpoint added that morning; a map key
registered against the wrong certificate. Green tests and a successful build say nothing
about what is actually running. **Check the artifact** — APK mtime, packaged manifest,
bytecode, process start time, signing certificate.

**Restarting the API, because this is where that trap keeps getting set.** Until 2026-11-12
the process serving 8080 was `%TEMP%\api-3a.exe`, built 2026-11-05 and running for a week —
a stray binary from a slice, in a temp directory, with nothing naming what was in it. It now
builds to **`bin/api.exe`** (gitignored via `/bin/`), which is reproducible and inspectable:

```powershell
Get-NetTCPConnection -LocalPort 8080 -State Listen | %{ Get-Process -Id $_.OwningProcess } |
  Select Id, Path, StartTime        # what is actually serving, and since when
Stop-Process -Id <pid>
go build -o bin/api.exe ./api/cmd/api
Start-Process bin\api.exe -WorkingDirectory E:\Claude\fleet-telemetry
```

**Check `npm run db:migrate:status` first.** The server does not migrate on startup, so a new
binary over an old schema starts, answers `/healthz` with 200, and fails on the first query
that names a missing column. Caught 2026-12-22, when 7e's binary was ready and `00003` was
still pending.

`-WorkingDirectory` matters: `main.go` loads `.env` from the **current directory**, so a
process started elsewhere silently runs on defaults — no `DERIVE_INTERVAL_MS`, no derivation
loop, and nothing in the log to say so. Real env vars win over `.env`, which is how a one-off
full re-derivation is driven: `DERIVE_LOOKBACK_MS=7776000000 ./bin/api.exe derive` (90 days,
~85 ms). The in-process loop only ever looks back 24 h, so it will **not** touch historical
data however long it runs.

⚠️ **The lookback is relative to now, so "full" has an expiry date.** This read 60 days
(`5184000000`) until 2026-12-12, which was correct when written on 2026-11-12 — 60 days then
reached past the first position on 2026-09-16. It no longer does, and nothing says so: the
run succeeds, logs a cheerful summary, and silently leaves the oldest weeks on whatever the
previous detector produced. Caught on 2026-12-12 only because the 60-day pass reported
`from=2026-10-13` and the 380.4 h stop it was meant to split arrived 09-20. **Check the
`from=` in the log against the oldest position before believing a re-derivation was full.**

**Known gaps, deliberately not hidden:**
- **The shift-ended alert has not been seen on a phone.** 7g is unit-tested and its path through
  the library was read, not run.
- **Sampling tiers probably never change in the background.** Found by reading 2026-12-26, not
  yet confirmed in logcat. `applySamplingTier` restarts updates with `foregroundService` set,
  and `expo-location` refuses that unless the app is open. The error is logged and swallowed,
  and the new tier is saved first, so it is not retried. If confirmed, the 5.56 to 3.06 %/h in
  ADR-008 stands as a measurement and its explanation does not.
- **An offline worker reads as off shift until the sweep after they reconnect.** Fixed
  2026-12-23 in the sense that the close is now withdrawn, not in the sense that it never
  happens: from the server, no coverage and an abandoned shift look the same.
- **Nobody can confirm a shift that needs review.** The board shows the mark; there is no
  timesheet and no write endpoint for a dispatcher yet.
- **Two web tests time out occasionally**, `Vehicle.test.tsx` "says so plainly when a vehicle
  has never reported" and `Reconciliation.test.tsx` "renders an unclosed stop as open, at its
  real length". Diagnosed 2026-12-23, not fixed. Each runs just after a test that starts the
  lazy Recharts import, and evaluating Recharts blocks the thread; on a busy machine that has
  taken 4.9 s of the 5 s limit. Nothing is wrong with either screen.
- **A worker who stays still all shift is closed at zero hours**, marked needs review. The sensor is the
  phone, not the vehicle, so walking outdoors usually counts as movement; the exposed case is
  someone indoors or at a bench, where fixes are also likelier to fail the 50 m accuracy gate.
  A stationary phone at a job site and one on a kitchen counter are indistinguishable until
  jobs give the server a site to compare against (phases 9 and 10).
- Detection thresholds in the derivation pass are untuned guesses — but no longer *different*
  guesses from the device's. **All five** match by construction — four since ADR-012, plus
  `StopMaxGap`/`maxGapMs` since ADR-013 — and keeping them that way is not optional: a rule
  applied to one detector only manufactures disagreement that measures nothing.
- Derivation truncates trips straddling the window's start edge.
- **Trips still read the unfiltered position stream**, so a 373 m fix contributes to a trip's
  distance even though it cannot anchor a stop. Deliberate — changing it would move every
  distance ever computed — and pinned by a test so it reads as a decision. See ADR-012.
- Device auto-registration is a development convenience, not authentication.
- A crash between `202` and the server-side flush loses buffered readings. See ADR-003.
- A stop the vehicle arrives at and never leaves stays open forever, and nothing notices.
  Because an open stop overlaps every later window, it comes back from *every* query. Real,
  visible in production data, unhandled — and now visible on the reconciliation screen,
  which renders an open stop's running duration at full size rather than hiding it.
  Measured against live data **2026-12-12**, after the ADR-013 re-derivation: **three**
  stops are open, still not one — but only *one* of them is this defect.

  | source | arrived | open for | what it is |
  |---|---|---|---|
  | client | 2026-09-20 20:27:06 -07:00 | 82d | the defect |
  | client | 2026-12-11 20:07:50 -07:00 | hours | the vehicle is genuinely parked |
  | derived | 2026-12-11 20:07:50 -07:00 | hours | same, and pairs at 0 s / 0 m |

  Note the gap rule did **not** close the 09-20 client row and could not: that stop was
  recorded on the device under the old detector, and nothing re-derives client stops. It is
  matched to a derived stop that has *closed* — the server says the vehicle left, the
  device never noticed — which is this gap in one row. The 2026-10-31 pair that stood here
  on 2026-11-12 has since closed on both sides (the client row at 195.4 h). Earlier versions
  claimed one *derived* row open since **2026-09-17 14:47:07** (it closed 09-18 14:16:44 on
  both sides). That makes five successive corrections here. **Re-read it from the API before quoting it**; the
  reconciliation screen shows the current answer.
- **A long silence that ends where it began absorbs the gap into the stop.** `foldFix`
  already closes a stop at the last fix seen *inside* the radius rather than at the
  departing fix, so a coverage gap cannot stretch a stop the vehicle drives away from. It
  cannot help when the vehicle comes back. Traced on 2026-10-31: a client stop of
  **232h 38m**, arrived 10-20 15:44:44, no fixes at all for 207.9 h, next fix 3 m from the
  anchor — inside the radius, so `lastInsideAt` advanced across the whole gap — then a fix
  at 58 m closed it at 10-30 08:22:48. The fix is a staleness rule on the input side, not
  on departure, and the server's derivation needs the same rule or the two sides disagree
  by construction. **Addressed by ADR-013's gap rule** (`StopMaxGap` / `maxGapMs`, 10 min),
  implemented on both detectors on `phase-6-evidence-rules` and shipped to the device
  2026-12-12 — **not yet merged**. Two caveats: the device cannot retroactively repair
  stops it has already recorded, so the 232 h row stays until it ages out, and the derived
  side only changes once derivation is re-run over the affected window.
- **Readings from the debug Record buttons bypass the detector.** `detectStops` is called
  only from `src/location/task.ts`; `record()` enqueues straight to the outbox. Synthetic
  readings therefore reach Postgres without updating detector state, and the server derives
  movement the device never saw. 1,500 such rows were deleted on 2026-10-31 (backups in
  `E:\Claude\backups\`, outside the repo). They are identifiable by `accuracy_m IS NULL` —
  every real fix carries an accuracy.
- **Derivation runs on a schedule locally only, as of 2026-11-05.** `DERIVE_INTERVAL_MS`
  is now 60000 in `.env` and in `.env.example`, with `DERIVE_LOOKBACK_MS` still 24 h, so
  the in-process runner re-derives the last day every minute. 60 s rather than 15 s because
  the device drains every 30 s and stationary fixes arrive ~52 s apart — a shorter interval
  re-derives data that cannot have changed. A full pass over 60 days measured **~75 ms**,
  so cost was never the constraint; the reason not to go faster is that `ReplaceDerived`
  deletes and reinserts the window's rows on every pass, changed or not, which is pure WAL
  and dead tuples. **Production is still unsolved** — 0 remains the right default there,
  because every API replica running derivation duplicates the work, and no external
  scheduler exists yet. Before 2026-11-05 this was unset everywhere, which is how
  reconciliation fell six weeks behind without anything looking wrong. See ADR-009.
- Detection thresholds (**120 s** dwell, 50 m radius, 1 m/s still-speed, 50 m accuracy,
  **10 min max gap**) remain guesses — but all five now match on both sides (the gap is
  ADR-013's, and `TestDefaultConfigSharesFiveGatesWithTheDevice` pins the set), and the
  delta finally measures
  detector disagreement rather than a filtering mismatch. **The +20.3 s bias is fixed; see
  ADR-012.** It was never a threshold: both detectors report arrival as the anchor sample's
  own timestamp, so they should have agreed exactly, and the server was anchoring on
  decelerating and low-accuracy fixes the device had already discarded. Tuning dwell against
  it would have changed the stop count and left the bias untouched.
- **Four pairs still disagree, by 69–120 s, and all in the same direction.** Different
  mechanism, deliberately not fixed: `foldFix` discards its whole candidate anchor when a fix
  is outside the radius *and* moving, while the server's `detectStops` advances its anchor one
  sample at a time and recovers the stop. **The server is right there** — the device throws
  away a real stop. Fixing it is an algorithm change on the device and wants its own slice.
- **The reconciliation screen's mean was a poor summary of a bimodal distribution. Closed by
  3e, 2026-12-10.** 71 of 75 pairs are at exactly zero and 4 are at 69–120 s, so
  `mean signed == mean abs` (both 5.3 s) never meant "systematic across all pairs" — it meant
  every outlier points one way, which is the `foldFix` gap above. The screen said the former.
  It now carries a Δt histogram, an **Exact agreement** card and a **Median |Δt|** card, and
  the copy says outliers rather than thresholds. The means stay, because the contrast between
  a mean of 5.3 s and a median of 0 s is the point.
- **Unmatchable client-only stops kept being *created* until 2026-12-12, and this entry
  used to deny it.** They are recorded on-device under a 90 s dwell, below the server's
  120 s, so nothing can pair them. ADR-012 raised the device to 120 s on 2026-11-12 — **in
  the source only**. The phone went on running the 2026-10-28 APK, so for a month the
  device kept manufacturing stops the server is structurally unable to match: two on
  2026-12-11 alone, of **102 s and 110 s**, both arithmetically impossible under a 120 s
  threshold. Found by querying `/v1/vehicles/{id}/stops` on 2026-12-12 rather than by
  reading the code, which said the right thing throughout. The APK was rebuilt and
  installed that day with ADR-012's device half and ADR-013's gap rule; verified in the
  Hermes bundle, where int32 `120000` appears and `90000` does not. Existing unmatchable
  stops age out rather than being deleted. **An ADR that changes `mobile/` is not in
  effect until an APK ships** — the recurring failure mode above, disguised as a
  measurement claim, and the first instance where the stale artifact was corrupting the
  data rather than just the demo.
- The dashboard's vehicle screen is reachable only through a fleet-board link. There is no
  vehicle switcher on the screen itself, so changing vehicle means going back to the board.
  Harmless with one vehicle; the first thing to notice with ten.
- **Local history covers 7 days; anything older is server-only.** The route screen reads
  `positions_local` first and the server second, so the last week works offline and
  instantly. Older windows are fetched every time they are selected, held in React state
  only, and are unavailable with no connectivity — server results are never written back to
  the device. Deliberate as of 2026-10-17: caching them would make old days work offline and
  stop the refetching, at the cost of a table that grows with everything ever viewed and
  needs a different pruning rule than "7 days of capture". Revisit when the refetching or
  the offline gap actually gets in the way.
- The route screen has no vehicle **selector**. It now picks deliberately rather than
  arbitrarily — `pickActiveVehicle()` takes the most recently reporting vehicle, and a
  "1 of N" line appears whenever more than one exists — so it no longer shows an arbitrary
  vehicle silently, which is how a wiped device id once left the screen displaying the old
  vehicle's empty window. What remains is that you cannot choose a *different* one.
- **The map's tile requests leak which areas are viewed.** Coordinates are never sent —
  tiles are fetched as `/{z}/{x}/{y}.png` from `tile.openstreetmap.org` — but only tiles
  covering the viewport are requested, so at route-legible zooms the pattern outlines the
  viewed area to roughly 150 m at z16 and 40 m at z18, alongside the IP and a `Referer`.
  Since the only areas viewed are ones the routes cover, that is a coarse echo of the
  route. Every hosted tile provider has this property and a keyed one is worse, not
  better — it ties the requests to an identified account. `fitBounds` caps at `maxZoom: 15`
  partly for this. Self-hosting tiles is the only real fix and is disproportionate here.
  See ADR-011.
- Quarantined rows accumulate in `outbox_dead` and nothing drains or reports them.
- The outbox size cap (50,000) has never been reached, so the drop path is the
  least-exercised branch in the queue.
- `usesCleartextTraffic` is on. It must be **deleted, not narrowed**, before anything
  ships, along with TLS on the API and a real release keystore — release currently signs
  with the **debug** keystore.
- `expo-task-manager` is patched and builds from source. Every Expo upgrade must re-test
  it; `patch-package` fails loudly at install if the patch stops applying. See ADR-006.
