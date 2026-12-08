# ADR-009: How the dashboard reads the system

- **Status:** accepted
- **Date:** 2026-11-05

## Context

Phase 4 starts a React dashboard in `/web`, which until now held nothing but a
`.gitkeep`. A browser reading this API raises four questions the mobile client
never did, because a native client is not subject to the same-origin policy and
a phone is not a public URL.

Four decisions, taken together because they are the same decision — how a
browser reads this system — and because three of them turn on the same
measurement.

**The measurement that decides most of this.** The device drains its SQLite
outbox on a 30-second timer (`PERIODIC_DRAIN_MS` in
`mobile/src/queue/autodrain.ts`), and ADR-008 measured 52 seconds between
stationary fixes. The ingest pipeline flushes to Postgres in 250 ms. So the
server-side latency is negligible and **the data is never fresher than roughly
half a minute, usually minutes**. Anything that races to deliver it faster than
that is racing to deliver something that has not arrived.

**The second measurement.** Derivation over a 24-hour window on the development
machine, warm, including process start and connecting to Postgres:

| Lookback | Vehicles | Trips | Derived stops | Duration |
| --- | --- | --- | --- | --- |
| 7 d | 1 | 15 | 25 | ~38 ms |
| 30 d | 1 | 45 | 59 | ~55 ms |
| 60 d (all 8,720 positions) | 1 | 70 | 91 | ~75 ms |

CPU is not the constraint. Write churn is: `ReplaceDerived` deletes and
reinserts every derived row in the window on every pass, changed or not.

## Decision

**1. A Vite dev proxy, not CORS.** `server.proxy` maps `/api` to
`http://localhost:8080` and strips the prefix. The browser only ever talks to
the Vite origin, so there is no cross-origin request and no preflight. The Go
service is unchanged and `go.mod` keeps its four direct dependencies.

The client builds **relative** URLs — `/api/v1/...`, never an absolute origin.
That is what keeps the production choice open as a config change rather than a
rewrite.

**2. Polling, not SSE or WebSocket.** TanStack Query with `refetchInterval:
15_000` and `refetchIntervalInBackground: false`, set once on the `QueryClient`
in `main.tsx`. 15 s is below the rate at which the data can change, so the board
is never more than one cycle behind reality.

**3. No authentication while it is local.** This matches the existing posture
rather than contradicting it: device auto-registration is already a documented
non-authentication, and `usesCleartextTraffic` is still on. A shared bearer
token lands **before anything is exposed**, together with TLS and the
cleartext removal, because they are one piece of work.

**4. `DERIVE_INTERVAL_MS=60000` locally; 0 stays the production default.** The
in-process periodic runner exists for exactly this — so a dashboard reads
derived data that moves — and production uses an external scheduler, because
every API replica running derivation would duplicate the work.

Two new endpoints came with the dashboard rather than after it:

- `GET /v1/fleet/latest` — every vehicle with its newest position in one query.
- `GET /v1/reconciliation/matches` — the pairs behind the aggregate, plus the
  unmatched events on both sides.

## Alternatives considered

**CORS instead of the proxy.** Three ways, all rejected for now. Hand-written
middleware is ~20 lines and correct for this API — no cookies, no credentials,
GET and POST — but it only earns its place once something is deployed
cross-origin, and it is easy to get subtly wrong (preflight `OPTIONS`, a missing
`Vary: Origin` that poisons caches, `*` with credentials being invalid).
`github.com/go-chi/cors` handles all of that, but it would be a fifth direct
dependency on a repo with four, in a project whose README makes a point of
"standard library first". Serving the built SPA from the Go binary via `embed.FS`
— the pattern the migrations already use — removes CORS permanently and is
probably the eventual answer, but it couples the frontend build into the Go
build and dev would still need the proxy for HMR. **The proxy costs nothing and
defers the choice at no risk**, because moving to any of these is a one-file
change.

**SSE.** The right shape — one-directional, plain HTTP/1.1, `EventSource`
reconnects by itself. Rejected because there is no publish mechanism to hook
into: `grep` finds no `http.Flusher`, no websocket, nothing. The batch writer
would need a subscriber registry with slow-consumer handling and backpressure,
added to the one component that already has a documented durability gap
(ADR-003's crash between `202` and the flush). That is real concurrency work
spent reducing a 30-second latency the device sets anyway.

**WebSocket.** Every cost of SSE, plus bidirectionality nothing needs, plus a
dependency.

**A shared token now.** Cheap — ~15 lines, no dependency — but meaningless
without TLS, and the token has to live where browser JS can read it, so it stops
drive-by access and not a determined reader who has the URL. Deferring it to the
TLS work keeps one decision instead of two halves.

**Real auth, sessions or OIDC.** A user table, credential or provider
integration, session handling, CSRF — plausibly as much work as the dashboard
itself, for a single-user system. It would crowd out the parts of this project
that are actually distinctive.

**`DERIVE_INTERVAL_MS=15000`**, which was the first instinct. Rejected on the
measurements above: at 15 s the pass re-derives data that cannot have changed
5,760 times a day, and each pass rewrites the window's derived rows, generating
WAL and dead tuples for autovacuum with nothing to show for it. 60 s matches the
rate the data actually arrives.

**N+1 for the fleet board** — list vehicles, then one `positions?limit=1` per
vehicle. Works today, and with one real vehicle it is two requests. Rejected as
a starting point because the board's whole purpose is showing the fleet at once,
and its freshness would be hostage to the slowest of N requests. The single
query is ~40 lines with a test.

**`DISTINCT ON (vehicle_id)` for that query**, which is what the plan said
before the index was looked at. It has to sort every row in `positions` before
discarding all but the first per vehicle, so its cost grows with history.
`LEFT JOIN LATERAL` does one index seek per vehicle against
`positions_vehicle_recorded_idx` — the composite index ADR-001 created — so its
cost grows with the fleet instead. At 8,720 rows the difference is invisible; at
a year of data it is a seek versus a sort.

**Generated TypeScript types.** Three options, all rejected. An OpenAPI spec
maintained by hand and fed to `openapi-typescript` gives a real contract, but
the spec can drift from the Go code — the problem moves rather than goes away.
`tygo` reads the Go structs directly, which does make field names a single
source of truth, but it handles `*T` plus `omitempty` badly, and that is exactly
the nuance that matters here. Both add a toolchain to keep seven endpoints in
step.

Instead: **hand-written types plus a Go contract test.**
`api/internal/api/contract_test.go` pins the exact JSON key set of every
response, and a second case pins which keys vanish on a zero value — the
`field?: T` versus `field: T | null` distinction that `web/src/api/types.ts`
encodes. Rename a Go field and a Go test fails naming the TypeScript file.
Revisit if the API passes roughly fifteen endpoints.

## Consequences

**What this buys.** The dashboard starts with no new Go dependency and no change
to the request path. The expensive decisions — CORS versus embedding, the token,
TLS — all move to the deploy conversation, where they belong together. The
interview answer on transport is also the stronger one: *"I polled, because the
device uploads every 30 seconds — a push channel would have cut a latency the
client does not have."*

**What it costs.**

- The proxy only works in development. The production origin question returns,
  and until then genuine CORS misconfiguration is masked.
- A request per interval per client even when nothing changed. At 15 s and one
  viewer that is ~240 an hour, which is noise; it scales as
  clients × endpoints ÷ interval and would need thought at a hundred
  dispatchers.
- The contract test catches **Go-side** changes only. It does not verify the
  TypeScript is correct — a field mistyped in `types.ts` on day one passes every
  test and only fails in a browser.
- 60-second derivation still rewrites the window's derived rows every minute
  whether or not anything changed. Idempotent, cheap here, and pure waste. A
  pass that detected no new positions and skipped the write would fix it.
- `/v1/reconciliation/matches` filters on `source` and `arrived_at` across every
  vehicle, and `stop_events` is indexed on `(vehicle_id, arrived_at DESC)`, so
  it is a sequential scan. At 177 rows that is the right trade; an index chosen
  now would be guessing at a query pattern the dashboard has not demonstrated.
- The detail endpoint inherits the summary's windowing asymmetry: a pair counts
  when its *client* event is in the window, so a pair whose derived half sits
  just outside still reads as matched. Deliberate — the alternative is a detail
  table whose counts contradict the headline beside it.

**Unchanged and still true:** with no authentication, this must not be exposed.
If it is deployed, the data is six weeks of one person's real movement history.
A shared token over HTTPS is a reasonable bar for that; HTTP with no token is
not. Deploying with simulator data instead is the option that removes the
question rather than managing it, and is deferred to the deploy decision.

**What would make us revisit.** A second viewer who needs sub-15-second updates,
or a fleet large enough that polling N endpoints is visible in the API's load —
either makes SSE worth its complexity. A public URL forces decisions 1 and 3
together. Fifteen or more endpoints makes codegen cheaper than the contract
test.

## Amendment, 2026-11-26: a response's row order is not part of the contract

Added with slice 3d, the first screen to read two list endpoints and need both
in the same order.

### Context

Five read endpoints carry an `ORDER BY`. Three are pinned by a Go test that
fails if the order changes. Two are pinned by nothing.

| Endpoint | SQL order | Pinned by a test |
| --- | --- | --- |
| `/v1/fleet/latest` | `last_reported_at DESC NULLS LAST` | `TestFleetLatestOrdersMostRecentlyActiveFirstAndSilentLast` |
| `/v1/vehicles/{id}/positions` | `recorded_at` | `TestListPositionsReturnsOldestFirst` |
| `/v1/vehicles/{id}/days` | `day DESC` | `TestListActiveDaysGroupsByDayNewestFirst` |
| `/v1/vehicles/{id}/stops` | `arrived_at` | **no** |
| `/v1/vehicles/{id}/trips` | `started_at DESC` | **no** |

Neither README states any of these orders and no store doc comment does either,
so a test is the only place three of them are written down. `contract_test.go`
does not help: it pins each response's key set and which keys vanish on a zero
value, which is a question about shape, not sequence.

For stops and trips the order therefore exists only in the SQL text — real,
observable from any client, and asserted by nothing. The two also disagree with
each other, stops oldest-first and trips newest-first, and nothing in the repo
records that either direction was chosen rather than typed.

### Decision

**The server keeps its clauses and the client sorts anyway.**
`stopsChronological` and `tripsChronological` in `web/src/vehicle/route.ts` copy
the array and sort it; `Vehicle.tsx` renders their output. No Go code changed —
`trips.go:39` was not touched.

The rule that follows, for both halves of the system: **a client may rely on a
row order that a test pins, and must sort anything else itself.** Positions,
days and the fleet board keep relying on the server — `toRouteLine` draws the
route in array order and `pickDay` takes `days[0]`, both correct because a test
fails if that order moves. Stops and trips do not get that trust until someone
pins them.

### Consequences

- Each screen states the order it needs next to the code that needs it, instead
  of inheriting it from a SQL clause three layers away.
- An unpinned order can move under an ordinary refactor — a join added, a
  `DISTINCT ON` swapped for a lateral, a `LIMIT` with a different tiebreak — and
  a screen that depended on it would render a day's stops backwards with every
  test still green. That is the failure this removes.
- The sorts are pinned by tests, one of which asserts they do not mutate their
  input. Sorting the array TanStack Query handed over would reorder the cached
  array in place and change what every other component reading that query sees.
- It is redundant work. Stops already arrive in the order the screen wants and
  are sorted again. At tens of rows a day that is unmeasurable, and `Date.parse`
  on an ISO string is the cheap part of rendering a table.
- The alternative — document both clauses and pin them, making order a real part
  of the contract — is the better long-term answer and is deliberately not taken
  here. It is a larger change than a three-line sort and buys nothing until a
  second consumer wants the same order.
- None of this makes the existing clauses wrong or licenses removing them. They
  are what keeps the client-side sorts redundant rather than load-bearing.

**What would make us revisit.** A second consumer of `/stops` or `/trips`
needing the same order, at which point pinning it server-side is cheaper than
sorting in two places. Or pagination on either endpoint: a `LIMIT` makes order
part of *which* rows come back, and a client cannot sort rows it was never sent,
so order would have to become a promise.
