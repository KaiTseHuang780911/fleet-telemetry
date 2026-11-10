# web — fleet dashboard

Vite + React + TypeScript. Reads the Go API; writes nothing.

**Built so far:**

- **3a, the fleet board** — every vehicle with its newest position, polled. Deliberately
  the dullest possible first screen; its job was to prove the whole path works (proxy,
  fetch wrapper, hand-written types, polling) with nothing else in the frame that could be
  the thing that broke.
- **3b, reconciliation** — how far apart the device's own stop detector and the server's
  derivation are, over a selectable window. Does not poll: history does not change while
  you look at it.
- **3c, the vehicle route map** — one vehicle, one day, on a MapLibre map, with its stops
  from both detectors and a day picker. The day lives in the URL.

The decisions behind them are [ADR-009](../docs/adr/009-dashboard-read-path.md) — dev
proxy instead of CORS, polling instead of SSE, no authentication while it stays local, a
60-second derivation interval — [ADR-010](../docs/adr/010-dashboard-navigation.md),
hand-rolled hash routing instead of a router dependency, and
[ADR-011](../docs/adr/011-map-tiles.md), OpenStreetMap raster tiles with no API key.

## What the reconciliation screen is for

ADR-002 runs two stop detectors and makes neither the authority: the phone decides it has
stopped using its own dwell logic, and the server derives stops independently from the raw
position stream. This screen is the evidence for how far apart they are, which is the only
thing that can tune either — CLAUDE.md lists both thresholds as untuned guesses.

Two things on it are deliberate and easy to undo by accident:

**It defaults to all history, not the API's 24 hours.** The window is a measurement
corpus, not a live view. A 24-hour default renders an empty screen any time the phone did
not report that day, which looks exactly like reconciliation being broken.

**It computes a mean _signed_ delta, which the API does not expose.** `/v1/reconciliation`
reports `avg(abs(delta_seconds))`, and that number cannot tell scatter from bias. The
detail endpoint returns the signed per-pair deltas, so the screen averages them itself.
Measured 2026-11-10: mean |Δt| 21.4 s against mean signed Δt **+20.3 s** over 68 pairs, 51
positive to 2 negative — the device declares arrival about twenty seconds later than the
server derives it, almost every time. That is a miscalibrated threshold, not noisy data,
and the absolute mean alone would never have said so.

Open stops render their running duration at full size rather than being skipped or rounded.
That is not a display quirk to tidy up: a stop the vehicle never leaves stays open forever,
overlaps every later window, and so returns from every query. Three are open as of
2026-11-10, the oldest since September. Making that visible is most of the point.

## Running it

```bash
npm install                 # in this directory, once
npm --prefix .. run dev:api # the Go API, on :8080
npm run dev                 # this, on :5173
```

The API must be on **8080**. `vite.config.ts` proxies `/api` there and strips the prefix,
so the browser only ever talks to one origin. If the API moves, change the constant in
that file — it is not read from the environment, because that would mean `process` and
therefore `@types/node`.

## Layout

```
src/
  main.tsx                     QueryClient defaults — the poll interval lives here
  App.tsx                      shell: nav plus whichever screen the hash names
  Nav.tsx                      plain anchors with hash hrefs
  routes.ts                    hash routing — parseHash, hrefFor, useRoute
  format.ts                    pure display helpers, tested
  styles.css                   plain CSS, no framework
  api/
    types.ts                   hand-written wire types mirroring the Go json tags
    client.ts                  fetch wrapper: relative URLs, typed errors
    queries.ts                 TanStack Query hooks
  fleet/
    Fleet.tsx                  the fleet board
  reconciliation/
    Reconciliation.tsx         the agreement screen
    stops.ts                   pure: windows, durations, signed mean, sort order
  vehicle/
    Vehicle.tsx                day picker, summary, stop list
    RouteMap.tsx               MapLibre — the only imperative component here
    route.ts                   pure: day keys, windows, GeoJSON, bounds, distance
```

## Two things to know before editing

**URLs must stay relative.** Always `/api/v1/...`, never an absolute origin. The proxy is
what removes CORS; hardcode `http://localhost:8080` anywhere in `src/` and it buys nothing,
and the eventual production choice stops being a config change.

**`src/api/types.ts` is hand-written, and the thing that keeps it honest lives in Go.**
`api/internal/api/contract_test.go` pins the exact JSON key set of every response, so
renaming a Go field fails a Go test that names this file. It also pins which keys *vanish*
when empty, which is the subtlety worth internalising:

| In Go | On the wire | In TypeScript |
|---|---|---|
| `*T` with `json:"f,omitempty"` | key **absent** when nil | `f?: T` |
| `*T` with `json:"f"` | key present, value `null` | `f: T \| null` |

One more wire subtlety the contract test cannot catch, because the key is present and the
type is right: **`ActiveDay.day` is a naive local date wearing a `Z`.** The server builds
it with `date_trunc('day', recorded_at AT TIME ZONE $tz)`, which has no zone, and it is
serialised as if it were UTC. Parse it as an instant and format it locally and you render
the previous day anywhere west of UTC — and draw the wrong day's route. `dayKeyOf` reads
it as text for exactly this reason.

Getting those backwards type-checks cleanly and fails at runtime. Note the limit: that
test catches Go-side changes only. It does not verify this file is correct — a field
mistyped here on day one passes every test in the repo.

## Checks

```bash
npm run typecheck   # tsc --noEmit, strict + noUncheckedIndexedAccess
npm run lint        # ESLint, type-aware, --max-warnings 0
npm test            # vitest — 107 tests
npm run build       # typecheck then a production build
```

All four also run from the repo root as `web:typecheck`, `web:lint`, `test:web` and
`web:build`, and the root `npm test` and `npm run lint` include them.

Vitest defaults to the `node` environment, so the pure tests do not pay jsdom's startup
cost. The component tests opt in per file with `// @vitest-environment jsdom` on the first
line. `@testing-library/react` and `jsdom` are dev dependencies for exactly that.

TypeScript runs under the same flags as `/mobile` — `strict` plus
`noUncheckedIndexedAccess` — so both halves of the TypeScript in this repo answer to one
standard. ESLint is 10.x here against 9.x in `/mobile`; type-aware rules are scoped to
`**/*.ts(x)` because `eslint.config.js` itself is not in a tsconfig project.

## Not here yet

Recharts is in the project's fixed stack but **not installed**. It arrives with slice 3e,
so that the dependency lands in a commit whose message can explain it.

No vehicle *selector* on the map screen beyond the fleet board's links, no trips layer,
and no charts.

No authentication. This is local-only and must stay that way until there is some — the
data is weeks of one person's real movement history.
