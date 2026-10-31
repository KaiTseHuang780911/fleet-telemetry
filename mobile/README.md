# mobile/

React Native + TypeScript driver app (Expo SDK 57, RN 0.86, Android target).
TypeScript strict plus `noUncheckedIndexedAccess`.

> **Phase 2, five slices of six.** The durable outbox, background location, on-device
> arrival detection, battery-aware sampling, and the route map are all built and proven on
> a real phone. Slice 2f — an EAS build to a signed APK — is the one that remains.
> **241 unit tests across 16 suites**, none of which need a device.

## What exists

### Slice 1 — the durable outbox

The piece everything else in the app depends on.

```
capture → SQLite outbox → drain → POST /v1/telemetry
                            ↑ delete only on confirmed 202
```

The design claim it rests on: **at-least-once delivery plus an idempotent server is
effectively-once.** Rows are removed only after the server confirms them, so a process
killed mid-request resends and the server's `ON CONFLICT (reading_id) DO NOTHING`
absorbs the duplicate. This is why Phase 1 put a client-generated UUIDv7 on the
server's primary key.

It also means the queue holds **no in-flight state** — and it is exactly that state,
written to disk between "sending" and "sent", that loses data when Android kills an app
at the wrong moment.

| Concern | How it's handled |
|---|---|
| Server rejects an item | Deleted, not retried — it will never be accepted, and keeping it blocks the queue |
| Server sheds load (`503`) | Backoff honouring `Retry-After`, **without** counting against attempts |
| Network failure | Exponential backoff with full jitter |
| Item fails repeatedly | Quarantined to `outbox_dead` after N attempts, so the queue drains |
| Queue grows unbounded | Capped; oldest dropped, and the loss is counted and surfaced |
| Response omits an item | Kept, not assumed sent |

See [ADR-005](../docs/adr/005-mobile-offline-outbox.md).

### Slice 2 — background location

Real fixes through a foreground service, `expo-location` plus `expo-task-manager`, feeding
the outbox. The task survives the app being backgrounded and force-stopped.

### Slice 2c — on-device arrival detection

The device decides its own stops from sensor context the server never sees, and reports
them alongside positions. The server derives its own independently and never overwrites
them; `stop_event_matches` records how far apart the two agree. See
[ADR-007](../docs/adr/007-client-side-arrival-detection.md) and
[ADR-002](../docs/adr/002-hybrid-trip-and-stop-reconciliation.md).

### Slice 2d — battery-aware sampling

Accuracy and displacement tiers chosen from movement state. Measured over eleven days:
drain fell from 5.56 %/h to 3.06 %/h. The mechanism turned out **not** to be the one
predicted — delivery rate barely moved, so the saving comes from the displacement filter
widening rather than from fewer fixes. [ADR-008](../docs/adr/008-battery-aware-sampling.md)
records both the prediction and the correction.

### Slice 2e — the route map

`expo-maps` (Google Maps) with the day's path and stop markers, over a scrollable panel of
the same stops. Tapping either side selects both: a row moves the camera and opens the
pin's callout; a pin highlights its row and scrolls the list to it **only if it is not
already visible**. The two decisions worth getting wrong are isolated as pure functions in
[`src/route/selection.ts`](src/route/selection.ts) and unit-tested without a device.

## Layout

```
src/queue/policy.ts      pure decisions: backoff, quarantine, response interpretation
src/queue/sync.ts        the engine: orchestrates store, transport, policy
src/queue/sqlite.ts      durable store (expo-sqlite)
src/queue/memory.ts      same contract, in memory, for tests
src/queue/autodrain.ts   the triggers that start a drain
src/api/transport.ts     HTTP for ingest; owns status codes and nothing else
src/api/read.ts          the read-side endpoints the route screen uses
src/telemetry/           sample -> outbox item, where the UUIDv7 is minted
src/location/            permissions, the background task, sampling tiers, status
src/stops/detect.ts      on-device arrival detection
src/route/               geometry, local/server merge, vehicle pick, map/list selection
src/screens/             the route screen
App.tsx                  tab shell and the outbox debug screen
.maestro/                E2E flows
```

The split is deliberate: everything likely to be *wrong* — backoff, quarantine, what a
response means, when to scroll — is pure and runs as a fast unit test with no device
involved.

## Running it

```bash
cp .env.example .env     # EXPO_PUBLIC_API_URL and GOOGLE_MAPS_API_KEY
npm install
npm start                # then press 'a', or scan with a dev build
```

`.env` needs two values and `.env.example` explains both:

- **`EXPO_PUBLIC_API_URL`** — your machine's LAN address. `localhost` will not work from a
  phone; it resolves to the phone. The emulator's alias for the host is `10.0.2.2`.
- **`GOOGLE_MAPS_API_KEY`** — required, or `app.config.js` throws at build time. Set
  `EXPO_SKIP_MAPS_KEY_CHECK=1` to build without one (CI does this); the map then draws its
  frame and no tiles.

```bash
npm test            # 241 unit tests, no device needed
npm run typecheck   # tsc --noEmit, strict + noUncheckedIndexedAccess
npm run lint        # eslint, --max-warnings 0
npm run e2e         # Maestro flows; needs a device and an installed build
```

Android toolchain setup on Windows, and the three platform defects that cost the most time,
are in [ADR-006](../docs/adr/006-android-platform-accommodations.md). **Read it before
touching the build.** `expo-task-manager` is patched and builds from source, so every Expo
upgrade has to re-test it.

## Verified on hardware

A OnePlus 5, Android 10. Headline results are in the [root README](../README.md); the ones
specific to this app:

- 500 readings queued across two sessions, 500 distinct `reading_id`, **0 duplicates**, with
  250 of them surviving a force-stop mid-queue. Client ids confirmed genuine UUIDv7 and
  time-ordered with no inversions — the property [ADR-001](../docs/adr/001-schema-and-index-strategy.md) relies on
- 151 readings held through ~90 minutes of total transport failure: 0 quarantined, 0 dropped
- **20,913 rejected duplicates against 101 stored rows, zero loss**, when the API answered
  `500` for hours. The guarantee above is the one that held when everything around it did not

## Gaps

- **`SqliteOutbox` has no unit test.** The engine is tested through the same `OutboxStore`
  interface the SQLite store implements, so the *contract* is covered, but the SQL itself
  runs only on a device — where it now has for weeks, with the results above. A test
  against an in-process SQLite would still be worth having
- **A long silence ending where it began absorbs the gap into the stop.** `foldFix` closes
  a stop at the last fix seen *inside* the radius, which protects against a coverage gap
  the vehicle drives away from — but not against one it returns from. One real stop
  measured **232 h**: 207.9 hours with no fixes at all, then a fix 3 m from the anchor
  that advanced `lastInsideAt` across the entire gap. Needs a staleness rule on the input
  side, and an ADR, because it changes what a stop means
- **Readings minted by the debug Record buttons bypass the detector.** `detectStops` runs
  only in the background location task, so synthetic readings reach the server without
  updating detector state. Convenient for exercising the queue; it also leaves the
  device's stop state stale while the server's derivation sees movement, which shows up as
  a reconciliation disagreement that is not a real one
- **Thresholds are guesses** — 90 s dwell, 50 m radius — now with reconciliation data to
  tune against
- **Local route history covers 7 days.** Older windows are fetched from the server every
  time they are selected, held in React state only, and unavailable offline
- **No vehicle selector on the route screen.** It picks the most recently reporting vehicle
  and shows "1 of N"; you cannot choose a different one
- **`outbox_dead` is never drained or reported**
- **The 50,000-row cap has never been reached**, so the drop path is the least-exercised
  branch in the queue
- **`usesCleartextTraffic` is on** and release builds currently sign with the **debug**
  keystore. Both must be dealt with in slice 2f, and the flag deleted rather than narrowed
- **The Maestro flows are not on CI** — they run locally against a USB device. See
  [`.maestro/README.md`](.maestro/README.md)
