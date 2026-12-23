# ADR-014: Worker status is declared, privacy mode requires off-shift

- **Status:** accepted. Phase 7 (7a–7e) implements §3–§6. Not built: the timesheet
  in §7, the clock-lag alert in §8, and the contradiction alert in §1.
- **Date:** 2026-12-18
- **Amended:** 2026-12-23: a server close is withdrawn when late evidence
  contradicts it, and is shown as needing review.
- **Amended:** 2026-12-22, by slice 7e. Two changes, both below under
  *Amendments*: §6's backstop writes an append-only INSERT rather than the
  UPDATE this ADR assumed, which removes its concurrency problem entirely; and
  status events gained a `source` column, without which the server's inference
  would be stored in the same shape as a worker's claim.

## Context

Phase 7 adds the first thing in this system a worker *says* rather than a thing
a sensor *measured*. Everything shipped so far is one-directional and
device-authored: a position is a fact the GPS reported, and a client stop is a
fact the device's detector concluded. Neither can be wrong on purpose.

A shift button can. "I started at 08:00" is a claim, and the hours it produces
are a payroll artifact. That changes what the schema owes: a claim has to be
stored as a claim, kept next to the evidence, and compared — never silently
corrected and never refused. ADR-002 already established that shape for the two
stop detectors; this extends it to a human.

Three pressures force the decision now rather than later.

**The 232 h stop.** `fleet` holds client stops of 232.6 h, 195.4 h and 42.5 h,
and one client stop open since 2026-09-20 — 89 days as of today. ADR-013's gap
rule fixed the mechanism on both detectors (no `derived` row now exceeds 12 h),
but it fixed *stops*, and a stop is not a working period. A vehicle parked
overnight at the depot is correctly one long stop. The thing that should have
ended at 17:00 is the *work*, and nothing in the schema represents work.

**Silence is ambiguous and the fleet board renders it as one thing.** A quiet
device is privacy mode, a crashed app, a dead battery, or a worker out of
coverage. Today all four draw identically as "silent". An unexplained silence is
an incident; a declared one is not, and a dispatcher cannot act on a board that
refuses to tell them which they are looking at.

**"Are you tracking people at home?"** is the question this project has to be
able to answer in an interview, and the honest answer has to be a mechanism, not
a policy.

## Decision

### 1. Three status axes, recorded independently, never cross-validated on write

| axis | authored by | values | ADR |
| --- | --- | --- | --- |
| **worker status** | the worker, on the device | `working`, `on_break`, `off_shift` | this one |
| **moving status** | the server, from the position stream | `stationary`, `travelling` | this one, §5 |
| **job status** | dispatcher and worker | `unassigned`, `assigned`, `enroute`, `onsite`, `working`, `completed`, `skipped` | ADR-017 |

A write on one axis is never rejected because of a value on another. `on_break`
at 70 mph is not a contradiction — it is a passenger, a commute, or lunch
somewhere else. `working` at 50 mph on a highway probably is a contradiction,
and the system records both and raises an alert for a human rather than
deciding. The reasoning is ADR-002's, unchanged: keep both sides and measure the
delta; a system that auto-resolves a disagreement destroys the measurement it
exists to make.

### 2. There is no shift schedule

No roster, no assigned start time, no named shift. A worker presses a button and
the system records the transition. Hours worked are computed from the transitions
afterward, for a timesheet.

This is a deliberate narrowing. "Late for shift" cannot be computed, because
there is nothing to be late for. In exchange, nothing in the system can be wrong
about a schedule it does not hold, and the whole category of roster, timezone and
rotation logic does not get built.

### 3. Status is an event log, reduced to a state

`worker_status_events` is append-only: one row per transition, carrying the
status, the worker's clock (`recorded_at`), the server's clock (`received_at`),
and the position at the time if one is available. Current status is the latest
event by `recorded_at`. Nothing is updated in place.

An event log rather than a column on `vehicles`, because a timesheet is a
question about history and a column only answers questions about now — and
because a late-draining outbox *amends the past*, which an append-only log
absorbs and a mutable column cannot.

The reducer must be idempotent. Delivery is at-least-once by design (ADR-005),
and the field has produced 20,913 duplicate rejections against 101 stored rows;
the same transition arriving twice must not produce two.

### 4. Privacy mode requires off-shift first, and announces itself

The rule, in full:

- **While `working`, GPS tracks and uploads continuously.** There is no
  opt-out. This is the evidence half of the system; without it there is nothing
  to verify a claim against.
- **On `off_shift`, tracking continues** — loss prevention for the vehicle, the
  behaviour a fleet product like Samsara has.
- **Privacy mode fully stops GPS**, and is reachable **only from `off_shift`**.
  Entering it from `working` is not a state the UI offers.
- **Entering privacy mode sends a flag before the GPS stops.** That is what
  separates a declared silence from a crash or a dead battery, and the fleet
  board renders it as its own state.
- **Going back on shift always resumes tracking and clears privacy mode**,
  whatever state the device was in.

Requiring off-shift first is what makes the rest coherent. Because privacy mode
cannot be entered while working, **a silence during `working` is always an
incident** — there is no benign explanation to rule out first. That is a
stronger property than making privacy mode available at all times and then
reasoning about when it was legitimate.

### 5. Moving status is derived server-side only, from the gates that already exist

It reads `StillSpeedMps` (1 m/s), which is already one of the five gates ADR-012
equalised and `TestDefaultConfigSharesFiveGatesWithTheDevice` pins. No new
constant is introduced.

The device's existing `motionFrom` in `mobile/src/location/mapping.ts` stays what
its comment already says it is — *"deliberately crude ... a human reading raw
rows can see roughly what was happening"* — and must **not** become the source of
a moving status anything depends on. Its thresholds are 0.5 and 2.5 m/s against
the server's 1.0, so a fix at 0.7 m/s is `walking` on the device and stationary
on the server. Today that costs nothing because nothing load-bearing reads the
field. The moment an alert fires on it, those two numbers disagree by
construction and the alert measures the constants rather than the worker. That
is precisely the failure ADR-012 was written about, and the cheapest fix is not
to create the second detector.

### 6. A forgotten off-shift is closed by a stationarity backstop, at last evidence

If a worker is `working` and the vehicle has neither moved nor reported for
**8 hours**, the server closes the working period — at the timestamp of the last
evidence, not at the moment the sweep ran.

Both conditions, deliberately. The rule as first stated was "no location *and* no
movement for 8 hours", which never fires: a phone sitting on a kitchen counter
reports location continuously and the condition is never met. The 232.6 h stop
came from 207.9 h of total silence; a continuously-reporting stationary phone
produces an equally wrong working period by the opposite route. One horizon,
either trigger.

Closing at last evidence rather than at the horizon follows ADR-013: the system
knows where the worker was last seen and does not know when they stopped working,
so it records the former and does not invent the latter.

The backstop is a **sweep**, not part of derivation. Derivation is a `REPLACE` of
a window; closing an abandoned period is an `UPDATE` to an old row. ADR-013's
point 4 was cut for exactly this reason. This is its successor.

### 7. All timestamps are UTC; the day boundary is a display concern

Stored in UTC, rendered in the viewer's local zone. Midnight **closes nothing** —
not a stop, not a working period. It is a bucket for display: which part of a
route belongs under which date.

With one carve-out. A **timesheet total is not display**, and two viewers in
different zones must not disagree about which day an 23:50 entry belongs to. A
timesheet row therefore stores the IANA zone it was bucketed in. The mechanism
already exists: `/v1/vehicles/{id}/days` takes a `tz` and the query is
`date_trunc('day', recorded_at AT TIME ZONE $tz)`.

Work crossing midnight is split into two days, each day carrying its own hours,
even where the data obviously shows one continuous stretch. Accepted knowingly;
it is wrong for a night shift and this system has no night shifts (§2).

### 8. The device clock is trusted, and the discrepancy is recorded

`recorded_at` is the device's clock. `received_at` is the server's, server-side
only, `DEFAULT now()`, never on the wire and not present in the device's SQLite.

`00001_init.sql` claims *"Trip and stop boundaries are never derived from
`recorded_at` alone."* **That comment is false today** — `detectStops` reads
`RecordedAt` exclusively and nothing in derivation consults `received_at`. The
comment should be corrected rather than the code: a boundary derived from
arrival time would be wrong for every reading the outbox held, which is the
normal case.

So worker status events are stamped by a clock the worker controls. A phone set
back two hours yields two extra paid hours, and no amount of server-side logic
recovers the truth. What the server *can* do is notice: an event claiming 08:00
that arrived at 14:00 either sat in the outbox for six hours or is a lie, and the
two are indistinguishable from one event — but the shape over a week is not.
`received_at - recorded_at` is recorded on every status event and a large one
raises an alert. That is detection, not prevention, and it is stated as such.

## Alternatives considered

**A `current_status` column on `vehicles`.** Simpler to read and unable to
represent a timesheet, which is a question about history. It also loses to the
outbox: a status event delivered four hours late must amend the past, and a
column has no past to amend.

**Privacy mode available while working, with the silence justified afterward.**
More flexible and strictly worse. It makes every on-shift silence ambiguous, so a
dispatcher must investigate each one to learn whether it needed investigating.
Requiring off-shift first converts that into a property: on-shift silence is
always an incident.

**No privacy mode at all.** Defensible for a vehicle, indefensible for a phone
the worker carries home, and it gives the wrong answer to the question in the
Context.

**Midnight closes the working period.** Non-arbitrary, and it bounds every span
to 24 h, which is the headline problem. Rejected because it posts a 16-hour day
to the timesheet for a worker who forgot to press off-shift at 17:00 — it bounds
the absurdity without removing it. The stationarity backstop closes that case at
roughly the right time; midnight only reduces how wrong it is.

**An 8-hour horizon on silence only**, as originally proposed. It cannot fire in
the case that motivates it most, per §6.

**Refusing contradictory status writes.** The device would then need the server's
opinion before it could record what the worker did, which fails offline — the one
condition the whole outbox exists for. And it destroys the measurement: a
contradiction that cannot be stored cannot be counted.

**Deriving moving status on the device from `motionFrom`.** It is already there
and it is already computed, which is what makes it tempting. §5 is why not.

## Consequences

- **The first claim/evidence pair in the schema.** Phase 10 compares a job's
  claimed timeline against its evidenced one; this is the same comparison with a
  smaller subject, and it arrives three phases earlier where it is cheaper to get
  wrong.
- **An on-shift silence becomes actionable**, because privacy mode cannot
  produce one.
- **A known, bounded asymmetry in privacy mode.** No fixes arrive, so the device
  never evaluates the backstop and the server closes the working period alone on
  the next sweep. The device learns about it on reconnect. Acceptable: the
  worker declared off-shift before entering privacy mode, so the period was
  already closed by their own action in every ordinary case.
- **Today's timesheet can change tomorrow.** A late-draining outbox amends
  history by design. A timesheet reading is provisional until the queue is empty,
  and there is no point at which the server knows the queue is empty. Any
  timesheet UI must say "as of" rather than imply finality.
- **The backstop is a sweep that runs nowhere in production.**
  `DERIVE_INTERVAL_MS` is 0 in production for the reason ADR-009 gives — every
  replica would duplicate the work — and this inherits that unsolved problem
  plus a worse one: derivation is idempotent and a sweep that writes `UPDATE`s
  is not safely run twice at once.
  **Superseded by the 7e amendment.** Half of this is wrong: the sweep writes an
  INSERT with a deterministic id, so it *is* idempotent and concurrency-safe. The
  first half stands — nothing schedules it in production.
- **A worker who stays still all shift is closed at zero hours.** Added by 7e.
  "Last evidence" is last *movement*. The sensor is the worker's phone, not the
  vehicle, so walking outdoors usually exceeds 1 m/s and counts; the exposed case
  is a worker indoors or at a bench, whose fixes are also likelier to fail the
  accuracy gate. Crediting every such hour would pay out for the phone on the
  kitchen counter, and nothing before phase 9 can tell the two apart.
- **A worker who is only offline gets closed too, and then reopened.** The sweep
  judges by what has *arrived*, so eight hours without coverage reads as eight
  hours without movement. The close is withdrawn once the outbox drains; see the
  2026-12-23 amendment. Until then the board shows them as off shift, needs review.
- **The phone does not learn of a close.** The privacy consequence above assumes it
  does "on reconnect", and nothing implements that. A worker who forgot to end
  Monday still sees `working` on Tuesday, has no Start work button to press, and
  Tuesday is never declared. `sweep` must not be scheduled until this is settled.
- **8 hours is a guess, like the six thresholds before it.** It is far above a
  lunch break and far below the 207.9 h silence that motivated it; the honest
  claim is the right order of magnitude, not a tuned value.
- **The clock remains forgeable.** §8 detects, it does not prevent. ADR-015's
  per-device token does not help here either — the forger holds the token.
  Evidence is the only real defence, which is the argument for this project
  existing.
- **`00001_init.sql` carries a false comment** that this ADR obliges someone to
  fix.

## Amendments

### 7e, 2026-12-22: the backstop writes an INSERT, so it needs no lock

§6 says the backstop is "an `UPDATE` to an old row" and the Consequences warn
that "a sweep that writes `UPDATE`s is not safely run twice at once". Both
sentences are wrong, and they are wrong because §6 was written against ADR-013's
abandoned-stop problem — where closing a stop genuinely is an `UPDATE` — without
re-reading §3 of this document.

§3 made worker status an append-only event log whose current value is a
reduction. Under that model there is no row to update: closing a working period
is *appending an `off_shift` event*. And once it is an insert, idempotence is
free. The close's id is a UUIDv5 over `(vehicle_id, closing instant)`, so two
passes over the same evidence compute the same id and the second collides with
the `ON CONFLICT (id) DO NOTHING` that §3 already required for at-least-once
delivery.

So the sweep is safe to run twice, and safe to run two copies at once, with no
lock, no advisory lock and no leader election. That removes the sharpest edge in
the Consequences. What it does not remove is the other half: **nothing schedules
it in production**, for the reason ADR-009 gives, and `sweep` ships as a
subcommand rather than an in-process loop. Deliberately no `SWEEP_INTERVAL_MS`
to match `DERIVE_INTERVAL_MS` — a developer needs derivation running to see
anything at all, and nobody needs a working period auto-closed to develop
against. This write is the server overriding a human's claim about their own
paid hours, and it should not begin happening because an environment variable
was left set.

### 7e, 2026-12-22: status events carry a source

This ADR never says how a server-authored close is distinguished from a button
press, and nothing in §3's schema could. That is a hole: the sweep's inference
would be stored in exactly the shape of a worker's claim, and a timesheet built
on §2 would bill the two identically — which is the single thing the ADR-002 /
ADR-014 lineage exists to prevent.

`worker_status_events.source` is `'worker'` or `'server'`, defaulting to
`'worker'`. The schema solved this before: `stop_events.source` separates the
device's detector from the server's, and ADR-012's whole measurement is possible
only because the two are distinguishable rows rather than one merged opinion.

Deliberately not `'client'`/`'derived'`. The parallel is real, but a status
event is not *derived* from anything — it is declared by a person or inferred by
a sweep — and naming the second one 'derived' would invite reading an inference
as evidence, which is the error the column exists to stop.

The wire format does **not** carry a source, and must not: a device could set it
and claim the server's authority for its own guesses. Ingestion writes
`'worker'` unconditionally; only the sweep names `'server'`.

### 7e, 2026-12-22: the reducer breaks ties on received_at

§3 says current status is "the latest event by `recorded_at`" and leaves two
events claiming the same instant undefined. The backstop makes that reachable: a
worker who declares working and never moves is closed at the declaration's own
timestamp, so the close and the declaration tie exactly.

The reducer now orders by `(recorded_at DESC, received_at DESC)`. Of two events
claiming one moment, the one learned later is the later truth. Without it
Postgres picks arbitrarily and the sweep appears to have done nothing,
intermittently — the worst available failure mode for a write this consequential.

### 7e, 2026-12-22: "last evidence" means last movement

§6 says a period closes "at the timestamp of the last evidence" and glosses it
as "where the worker was last seen", which reads like the last position report.
It cannot be. §6's own argument for the second trigger is that a phone on a
kitchen counter reports continuously; anchoring on reports would close the
period at roughly *now* and post a full day to the timesheet — the same
absurdity as the 232.6 h stop, reached from the opposite direction.

Last evidence is therefore the **last movement**, falling back to the working
declaration itself when the vehicle has not moved since. The fallback yields a
zero-length period for a worker who declared working and never moved. That reads
harshly and is correct: the system has no evidence of work and must not invent
any. It also mis-serves a worker who genuinely worked all day in one spot, which
is a real cost and is listed in the Consequences.

### 2026-12-23: a close is an assertion, and late evidence can refute it

7e as shipped never reconsidered a close. A worker nine hours out of coverage was
closed, their outbox then delivered a day of driving, and the close stood.

A close at T asserts that nothing happened for a whole horizon after T. So it can
be checked again: movement, or any button press by the worker, recorded in
`(T, T + 8 h)` proves it false. The next sweep then appends `working`, source
`server`, at T. It wins over the close through the `received_at` tiebreak, so no
reader changed, and the log keeps the close, its withdrawal and when each was
decided. The id is deterministic, so this is as safe to repeat as closing is.

The upper bound matters. Someone who forgot to end Monday and drives in on Tuesday
has also moved after the close, but fifteen hours after it. The close was right
and stands.

Rejected: **not closing a silent device at all**, because a dead phone would hold
a shift open forever, which is the 232 h problem. **Deleting the false close**,
because the log is append-only and what the server believed, and when, is part of
the record. **Working it out on every read**, because the board, the status
endpoint and a future timesheet would each have to apply the rule.

A server close is a question, not an answer: the board marks it *needs review*,
and the hours are a person's to confirm. A withdrawn close carries no mark, since
what it restores is the worker's own claim. Confirming needs the timesheet (§7).

**Revisit when:** a worker needs privacy while on shift for a legitimate reason
nobody has thought of; a second worker shares a vehicle, which breaks the
one-device-one-worker identity ADR-015 depends on; or the timesheet needs to be
*final* rather than provisional, which means a cutoff and a reconciliation
process and is a much larger change than it sounds.
