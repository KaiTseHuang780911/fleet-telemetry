/**
 * Wire types for the Go API, written by hand to mirror the `json:"..."` tags on
 * the structs in api/internal/store and internal/wire.
 *
 * Hand-written rather than generated. There is no OpenAPI spec to generate
 * from, and the two tools that could produce one — a spec maintained beside the
 * Go code, or tygo reading the structs — each add a toolchain to keep seven
 * endpoints in step. See ADR-009.
 *
 * The drift that choice risks is covered instead by
 * api/internal/api/contract_test.go, which pins the exact JSON key set of every
 * response. Rename a Go field and that Go test fails naming this file. It does
 * NOT verify this file is right — only that the server still sends what this
 * file was written against.
 *
 * ## The one subtlety worth reading before editing
 *
 * `?:` and `| null` mean different things here, and they are not
 * interchangeable:
 *
 * - `field?: T` — Go has `json:"field,omitempty"` on a pointer, so when it is
 *   unset **the key is absent from the response entirely**. Reading it gives
 *   `undefined`, never `null`.
 * - `field: T | null` — Go has no `omitempty`, so the key is always present and
 *   arrives as `null` when unset.
 *
 * Getting these backwards type-checks cleanly and fails at runtime. The
 * TestOptionalKeysVanishWhenEmpty case in contract_test.go is what holds each
 * one to its Go tag.
 */

/** A UUID as the API renders it. v7 for anything the device mints. */
export type UUID = string;

/** An RFC 3339 timestamp. Go parses and emits these; JS needs `new Date(...)`. */
export type Timestamp = string;

/**
 * Both halves of the hybrid in ADR-002: what the device decided for itself, and
 * what the server derived from the raw position stream. The database enforces
 * this with a CHECK constraint, so the union is exhaustive.
 */
export type EventSource = 'client' | 'derived';

/** GET /v1/vehicles */
export interface Vehicle {
  id: UUID;
  external_id: string;
  label: string;
  created_at: Timestamp;
  /** Newest position's recorded_at, or null if the vehicle has never reported. */
  last_reported_at: Timestamp | null;
}

/**
 * One row of GET /v1/fleet/latest.
 *
 * `extends Vehicle` because the Go struct embeds Vehicle, which promotes its
 * fields — the JSON is flat, with `latest` sitting alongside `id` and `label`
 * rather than wrapping them.
 */
export interface FleetVehicle extends Vehicle {
  /** Null for a registered device that has not sent a fix yet. */
  latest: Position | null;
  /**
   * The worker's newest declared status, and when they declared it.
   *
   * Both null for a device that has never declared one, which is every vehicle
   * registered before phase 7. `null`, not `?` — the Go fields carry no
   * omitempty, so the keys are always present, and `api/internal/api/
   * contract_test.go` fails if that ever changes.
   *
   * Typed as the enum rather than `string` to match CurrentWorkerStatus below,
   * which made the same call. The database's CHECK constraint is what makes it
   * true; if a fifth status is ever added, both of these have to change.
   */
  worker_status: WorkerStatusValue | null;
  worker_status_at: Timestamp | null;
  /**
   * Who authored that status — ADR-014 §6.
   *
   * `'worker'` is a button press. `'server'` is a close the backstop inferred
   * after a declared-working vehicle stopped producing evidence, and it changes
   * what the status *means*: an off_shift the worker declared is a fact about
   * their day, an off_shift the server wrote says only that it stopped seeing
   * them, at an instant it chose. The server also writes `working`, to withdraw
   * a close that late data proved wrong. Null exactly when `worker_status` is
   * null.
   */
  worker_status_source: StatusSource | null;
  /**
   * The newest fix inside the server's movement horizon that exceeded the
   * still-speed gate — ADR-014 §5's moving status.
   *
   * Null means "has not moved inside the horizon", which deliberately covers
   * both "never moved" and "not moved lately"; the horizon is served on
   * `/v1/vehicles/{id}/status` as `movement_horizon_s`. Compare it against
   * `latest.recorded_at` to decide whether the vehicle is moving *now*: equal
   * means the newest fix is itself a moving one.
   *
   * This is the server's answer, not the device's. `Position.motion_state` is
   * the device's and ADR-014 §5 forbids anything depending on it — its
   * thresholds are 0.5 and 2.5 m/s against the server's 1.0, so the two
   * disagree by construction.
   */
  last_moved_at: Timestamp | null;
}

/** A single reading. Every optional field here is a sensor that may be absent. */
export interface Position {
  reading_id: UUID;
  vehicle_id: UUID;
  /** When the vehicle was there. Hours older than received_at after an outage. */
  recorded_at: Timestamp;
  /** When the server heard about it. */
  received_at: Timestamp;
  lat: number;
  lon: number;
  speed_mps?: number;
  heading_deg?: number;
  /** Metres. Absent on readings the debug Record buttons minted — see CLAUDE.md. */
  accuracy_m?: number;
  battery_pct?: number;
  motion_state?: string;
}

/** GET /v1/vehicles/{id}/positions */
export interface PositionPage {
  positions: Position[];
  /**
   * True when the window held more rows than the cap allowed. Worth surfacing:
   * a route drawn from a truncated stream looks exactly like a vehicle that
   * stopped reporting.
   */
  truncated: boolean;
}

/** GET /v1/vehicles/{id}/days */
export interface ActiveDay {
  /**
   * Midnight of that day in the zone `?tz=` asked for — **and the `Z` on it is
   * not earned.**
   *
   * The server computes this as `date_trunc('day', recorded_at AT TIME ZONE
   * $tz)`, which yields a *naive* local timestamp with no zone, and it reaches
   * the wire stamped `Z` anyway. Verified live 2026-11-10: with
   * `tz=America/Vancouver` the day labelled `2026-11-01T00:00:00Z` holds fixes
   * beginning `2026-11-01T00:02:16-07:00`.
   *
   * So `new Date(day)` then formatting locally renders the day *before* it,
   * anywhere west of UTC. Read it as text — `dayKeyOf` in
   * `vehicle/route.ts` does — never as an instant.
   *
   * `first` and `last` below are ordinary instants and have no such problem.
   */
  day: Timestamp;
  fixes: number;
  first: Timestamp;
  last: Timestamp;
}

/** GET /v1/vehicles/{id}/stops */
export interface StopEvent {
  id: UUID;
  vehicle_id: UUID;
  trip_id: UUID | null;
  source: EventSource;
  arrived_at: Timestamp;
  /** Null while the stop is still open — the vehicle has not left yet. */
  departed_at: Timestamp | null;
  lat: number;
  lon: number;
}

/** GET /v1/vehicles/{id}/trips */
export interface Trip {
  id: UUID;
  vehicle_id: UUID;
  source: EventSource;
  started_at: Timestamp;
  ended_at: Timestamp | null;
  distance_m: number;
  received_at: Timestamp;
}

/** GET /v1/reconciliation */
export interface ReconciliationSummary {
  client_stops: number;
  derived_stops: number;
  matched: number;
  /** Stops the device reported that the server never derived. */
  client_only: number;
  /** Stops the server derived that the device never reported. */
  derived_only: number;
  mean_delta_seconds: number;
  mean_delta_meters: number;
}

/** One reconciled pair, with both stops rather than only the deltas. */
export interface MatchedStopPair {
  delta_seconds: number;
  delta_meters: number;
  client: StopEvent;
  derived: StopEvent;
}

/** GET /v1/reconciliation/matches */
export interface ReconciliationDetail {
  matched: MatchedStopPair[];
  client_only: StopEvent[];
  derived_only: StopEvent[];
  truncated: boolean;
}

/**
 * What a worker says they are doing.
 *
 * 'privacy' is a status rather than a parallel flag because a worker in privacy
 * mode is not working, and a boolean alongside the others would admit
 * "working AND private", which is not a thing. The cost is that "is this worker
 * off shift" has to ask for both 'off_shift' and 'privacy'. See ADR-014.
 */
export type WorkerStatusValue = 'working' | 'on_break' | 'off_shift' | 'privacy';

/**
 * Who authored a status event — ADR-014 §6.
 *
 * Not the `'client' | 'derived'` pair `EventSource` uses for stops. The
 * parallel is real, but a status event is not derived from anything: it is
 * declared by a person or inferred by a sweep, and calling the second 'derived'
 * would invite reading an inference as evidence.
 */
export type StatusSource = 'worker' | 'server';

/** The newest status a worker declared. */
export interface CurrentWorkerStatus {
  status: WorkerStatusValue;
  /** The worker's own device clock when they pressed the button. */
  recorded_at: Timestamp;
  /** Ours, when it reached the server. */
  received_at: Timestamp;
  /**
   * received_at - recorded_at: how long this claim took to arrive.
   *
   * Large for two very different reasons -- a device offline for six hours, and
   * a device whose clock is six hours slow -- and a single event cannot tell
   * them apart. Shown because the shape across many events can.
   */
  lag_seconds: number;
  /** null when the device had no fix when the button was pressed. */
  lat: number | null;
  lon: number | null;
}

/**
 * GET /v1/vehicles/{id}/status
 *
 * Note that `current` is `| null`, not optional. The server sends the key with
 * a null value for a vehicle that exists and has never declared a status --
 * which is every vehicle recorded before phase 7 -- so a client can tell
 * "never declared" from "this server predates the field". A 404 means there is
 * no such vehicle, which is a different answer again.
 */
export interface WorkerStatusResponse {
  vehicle_id: UUID;
  current: CurrentWorkerStatus | null;
  /**
   * How many items the device still held when it last sent a batch, and when
   * that was true. Both null for a device that has never reported it.
   *
   * Read them together or not at all: a depth of 0 from this morning does not
   * mean the queue is empty now. A timesheet read from an offline-first system
   * is provisional, and this is what makes that legible rather than hidden.
   */
  queue_depth: number | null;
  queue_depth_at: Timestamp | null;
}

/** The body of any 4xx or 5xx from this API. */
export interface ErrorBody {
  error: string;
}
