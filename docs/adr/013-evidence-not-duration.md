# ADR-013: A stop is evidence of presence, not an absence of departure

- **Status:** accepted for points 1, 2, 3 and 5. **Point 4 is withdrawn** — see
  "Cut 2026-12-11, after a second review" below. It is not implemented, and the
  Decision list below is not safe to reimplement from without reading that section.
- **Date:** 2026-12-11

## Context

The derivation pass has a gap rule for trips and none for stops. That asymmetry
is the defect.

`detectTrips` splits a trip wherever consecutive samples are more than
`TripGapDuration` (10 min) apart, and `detect.go` says why: the device was off,
out of battery, or out of coverage, and *"pretending the vehicle travelled in a
straight line across the gap would invent distance that never happened."*

`detectStops` makes exactly that mistake in the other direction. Its inner loop
advances purely on distance:

```go
j := i + 1
for j < len(samples) && distanceM(anchor.Lat, anchor.Lon, samples[j].Lat, samples[j].Lon) <= cfg.StopRadiusM {
    j++
}
```

There is no time test. If the device goes silent for a week and the next usable
fix lands inside the radius, `j` advances straight across the silence and the
dwell spans it. Inventing distance is forbidden; inventing presence is not.

The device's `foldFix` has the same hole for the same reason — it advances
`lastInsideAt` on any fix inside the radius, however stale.

### What that produced, measured 2026-12-11 over all history

164 stops across 9,622 positions, re-derived after ADR-012:

| source | duration | arrived |
|---|---|---|
| derived | **380.4 h** (15.9 days) | 2026-09-20 20:27:06 |
| derived | 232.6 h | 2026-10-20 15:44:44 |
| **client** | **232.6 h** | 2026-10-20 15:44:44 |
| derived | 42.5 h | 2026-10-06 17:38:29 |
| **client** | **42.5 h** | 2026-10-06 17:38:29 |

Traced on 2026-10-31, the 232.6 h case is a coverage gap end to end: arrived
10-20 15:44:44, then **no fixes at all for 207.9 h**, then a fix 3 m from the
anchor — inside the radius, so the dwell window swallowed the whole gap — and a
fix at 58 m finally closed it on 10-30.

Two things follow. First, a 15.9-day stop is not a measurement; the vehicle was
observed at that spot twice, a fortnight apart, and everything between is
assumed. Second, **the two sides agree to the millisecond on the pathological
rows**, which is not reassurance — it is both detectors making the same mistake,
and it is why ADR-012's rule applies again: a threshold changed on one side only
produces disagreement that measures nothing.

This matters beyond tidiness because of where the project is going. Phase 9
reconciles a *claim* ("I was on site 14:00–16:00") against evidence. A detector
that reports presence across unobserved time cannot refute a false claim — it
corroborates it. The product is GPS-**verified** field work, and a stop that
spans silence verifies nothing.

## Decision

**A stop ends at the last fix that evidenced it.** Presence must be
continuously re-observed; silence ends the span rather than extending it.

1. **A new `StopMaxGap`, default 10 minutes.** Inside a candidate cluster, a gap
   between consecutive usable samples longer than `StopMaxGap` closes the stop
   at the earlier sample. Fixes after the gap start a fresh candidate, which
   becomes its own stop if it independently meets `StopMinDuration`.

   A separate knob from `TripGapDuration` rather than a shared one, despite the
   identical default. They answer different questions — "may I draw a line
   across this?" versus "do I still have evidence the vehicle is here?" — and
   fusing them would mean a future change to one silently moving the other.
   ADR-012's lesson is about the *same* question answered differently on two
   sides, which is the next point, not this one.

2. **The same rule, same constant, on the device.** `foldFix` gets the staleness
   test too, and `StopMaxGap` joins the four constants ADR-012 requires to match
   by construction. The two detectors now share five gates: radius, dwell,
   still-speed, accuracy, and gap.

3. **`departed_at` means "last observed here", not "observed departing".** This
   is a clarification, not a change: `foldFix` already closes at `lastInsideAt`
   rather than at the departing fix, and the server already stamps departure
   from `samples[j-1]`. Writing it down makes the gap rule a consequence of the
   existing semantic rather than a new one.

4. **WITHDRAWN 2026-12-11 — do not implement from this entry.** See "Cut
   2026-12-11, after a second review" below for why; the text is kept only as the
   record of what was decided and then retracted. It read: *"A stop stays open
   only while the evidence is fresh. A cluster running to the end of the window is
   left open — `departed_at` nil, 'not known to have left' — only when the last
   usable fix is within `StopMaxGap` of the window's end. Otherwise it closes at
   that last fix. 'Still there' is a claim about the present, and a 40-day-old fix
   does not support it."*

   In the shipped code a stop is open precisely when its cluster runs to the last
   usable sample — the pre-ADR-013 rule, unchanged. The gap rule still closes
   stops, because a cluster cut short by `StopMaxGap` leaves samples behind it.

## Decided while writing the tests, 2026-12-11

*Point 1 below reasons about the original point 4, which the amendment further
down replaces. It is kept as the record of what was decided and when; where the
two disagree, the amendment wins.*

Five questions the Decision above did not answer. Settled here rather than left
to whatever the implementation happened to do.

1. **Both boundaries are inclusive.** Point 1 says "longer than `StopMaxGap`",
   which is unambiguous (`>`), but point 4's "within `StopMaxGap` of the
   window's end" was not. A gap of *exactly* `StopMaxGap` therefore neither
   splits a stop nor closes an open one. Chosen for consistency between the two
   rules, not because either answer is better at the millisecond.

2. **Freshness is measured against the window end, not wall-clock now.**
   *(Superseded by the amendment below: the horizon is now measured against the
   newest `received_at`, and `StopMaxGap` is no longer the constant used.)*
   `runVehicle` passes its `to`, so the periodic runner and a full
   re-derivation both close every stale stop, which is the intent. Re-deriving a
   window whose `to` is in the past leaves a stop open at that window's edge —
   and that is correct: the claim is "not known to have left **as of the end of
   this window**", which is the only thing the window's evidence can support.

3. **A stop closed by silence is not distinguished from an observed
   departure.** Both write `departed_at = the last fix observed at the stop`.
   Deferred deliberately rather than overlooked, because the information is not
   lost: a stop closed by silence has no usable fix shortly after its
   `departed_at`, and one the vehicle drove away from does. It is recoverable
   from `positions` whenever something needs it. Denormalising it into a column
   now would mean guessing the shape before shifts (ADR-014) and claim-versus-
   evidence (ADR-018) exist, which are the two things that will actually consume
   it. Revisit there, not here.

4. **A stale gap resets an unreported candidate and emits nothing.** If the
   dwell has not yet been crossed there is no stop to close, so the post-gap fix
   simply becomes a new candidate. This is exactly the measured 207.9 h case,
   where the device emitted an arrival *after* the silence dated to before it.

5. **The post-gap candidate is still a candidate.** ADR-012's speed and accuracy
   gates apply to it unchanged — a moving fix cannot anchor the new stop any
   more than it could anchor the old one.

## Cut 2026-12-11, after a second review: point 4 leaves this ADR entirely

**The abandon horizon is not in this slice.** Points 1, 2, 3 and 5 — the gap
rule on both detectors — ship. Point 4 does not, and the two sections below are
kept as the record of why it took two attempts to find that out.

Review found the shipped horizon **could never fire**. The arithmetic:
`SamplesForDerivation` filters on `recorded_at >= from`, and `received_at` is
never earlier than `recorded_at`, so `windowEnd - newestReceived` is at most the
lookback. With `DERIVE_LOOKBACK_MS` and `StopAbandonAfter` both at 24 h, the
strict `>` is unsatisfiable. The rule was dead code, and every test that proved
it worked passed a `windowEnd` far beyond the window the runner actually uses —
which is the lesson worth keeping from this.

Widening the lookback does not rescue it. `VehiclesWithPositionsIn` also filters
on `recorded_at`, so a device silent longer than the window is never handed to
`Detect` at all. And including such vehicles would be worse than useless:
`ReplaceDerived` **deletes** the window's derived rows and reinserts whatever
`Detect` returns, so a vehicle with no samples in the window loses its open stop
rather than having it closed.

That third point is the real finding, and it is structural rather than a bug.
**Closing an abandoned stop is an `UPDATE` to an old row. Derivation is a
`REPLACE` of a window.** No arrangement of thresholds reconciles those, which is
why two attempts at this failed in two unrelated ways: the first invented
departures during an upload outage, the second could not fire.

It belongs to a separate sweep that updates `departed_at` on open stops whose
vehicle has not been heard from — and that is the same shape as the 8 h backstop
ADR-014 already owes for shifts. The two should be designed together rather than
one of them bolted onto a detector that cannot express it.

Consequently `StopAbandonAfter`, `WithWindowEnd` and `DERIVE_STOP_ABANDON_MS`
are removed, and the "stop stays open while its evidence is fresh" behaviour
reverts to what it always was: open exactly when the cluster runs to the last
usable sample. **The known gap about stops that stay open forever is still open**
and is explicitly not addressed here.

`store.Sample.ReceivedAt` and its query change are kept, with no consumer. The
sweep needs them, the column is free, and the test that pins `received_at` as
strictly after `recorded_at` is worth more than the three lines it costs.

## Superseded: amended 2026-12-11, after review: point 4 conflated two questions

Point 4 as first written closes an open stop when its last fix is older than
`StopMaxGap` relative to the window end. Review found that this **invents
departures during an upload outage**, which is the precise thing this ADR
exists to forbid.

The mechanism: the device queues readings offline and drains later, so
`recorded_at` falling behind the server's clock means "evidence has not arrived
yet", not "nothing happened". CLAUDE.md records a verified ~90-minute transport
failure with 151 readings queued and zero loss. Under the original point 4,
every 60-second derivation pass during that outage stamps `departed_at` on a
stop the vehicle never left. Worse, it does not always self-heal: once
`departed_at` is older than `DERIVE_LOOKBACK_MS`, the row no longer overlaps the
re-derivation window, and `ReplaceDerived` never revisits it.

Two different questions had been given one constant:

1. **"Is there a hole in the evidence I hold?"** — `StopMaxGap`, 10 minutes,
   measured on `recorded_at` between consecutive usable samples. Unchanged, and
   correct: both samples exist, so the gap is a fact about observed data.
2. **"Have I given up on hearing from this device at all?"** — a different
   question, a different horizon, and the wrong clock entirely.

**`StopAbandonAfter`, default 24 h, measured against the newest `received_at`
for that vehicle.** A stop running to the end of the window closes only when the
server has heard *nothing whatsoever* from the device for that long.
`departed_at` is still stamped at the last fix observed at the stop, so point 3
is unchanged.

`received_at` rather than `recorded_at` because the question is about the
server's own receiving, not the device's recording. It is also the only one of
the two that survives a device with a skewed clock. `store.Sample` does not
currently carry it; it must be added.

### Five details the amendment left open, settled 2026-12-11

1. **"Heard anything at all" means any delivery, not any *usable* fix.** The
   horizon is measured over every sample in the window, before
   `usableForStops`. A 300 m fix cannot place the vehicle, but it is still the
   device making contact, and closing a stop on it would claim a departure
   during a silence that did not happen. Note this reverses the reading of the
   gap rule one paragraph up, deliberately: `StopMaxGap` asks about *placement*
   and so reads usable samples only; this asks about *contact* and so reads all
   of them.

2. **A zero `ReceivedAt` never closes a stop.** Not defensive clutter: until
   the coder changes it, `SamplesForDerivation` does not select `received_at`,
   and a literal reading of the zero value measures the horizon from year 1 and
   closes every open stop in the fleet with an invented departure. The defect
   would re-enter through the data layer having been fixed in the detector.

3. **The horizon is scoped to the window, not the fleet's whole history.**
   `Detect` sees only the samples it was given, so "newest `received_at`" means
   newest *in this window*. The true answer would need a `max(received_at)` per
   vehicle from the store, which is a query and an interface change for a case
   this does not reach. The cost is a requirement instead:
   **`DERIVE_LOOKBACK_MS` must be at least `StopAbandonAfter`.** Both default to
   24 h, which satisfies it exactly and leaves no margin; raising the lookback
   is free and buys some.

4. **A device that is talking but recording nothing usable keeps its stop open
   indefinitely.** Thirty hours of contact with no placeable fix is not a
   departure, so this rule correctly declines to call one. It is the other half
   of phase 6 — "silence closes a stop" in the sense of a *shift* ending — and
   the two rules meet in ADR-014. It is not a bug in this one.

5. **`StopAbandonAfter` is server-only and is NOT a sixth shared gate.** The
   device has no window and no `received_at`, so there is nothing for it to
   match. Adding a sixth row to the five-gate test would be the wrong fix for a
   failure there, which is why that test now says so in a comment.

### What this still does not fix, stated plainly

An outage longer than `StopAbandonAfter` closes a stop that may not have ended.
That is unavoidable — a parked device that is offline and a departed device that
is offline are the same silence, and no column distinguishes them. The horizon
only makes the guess cheap at 90 minutes and expensive at 40 days, which is the
right shape.

For a wrongly-closed stop to self-heal, the drained backlog must land inside
`DERIVE_LOOKBACK_MS`. Both default to 24 h, so an outage near that boundary is
exactly where it does not. Raising `DERIVE_LOOKBACK_MS` above
`StopAbandonAfter` buys the margin; a full re-derivation always fixes it.

## Consequences

- **Stop counts rise and durations fall, on both sides, for all history.** One
  380 h stop becomes two stops with a fortnight of nothing between them. Every
  number in CLAUDE.md derived from stop durations is invalidated and must be
  re-measured after a full re-derivation, not edited to taste.
- **The matched-pair figures will move.** 75 pairs / 71 exact is a measurement
  of the *current* detectors; splitting stops changes the population being
  matched. Re-measure and quote the new date and pair count, per the standing
  rule. The four 69–120 s outliers are a different mechanism (`foldFix`
  discarding a recoverable anchor) and should survive untouched — if they do
  not, something else moved and wants explaining.
- ~~**Two of the three open stops should close.**~~ Withdrawn twice over. The
  abandon horizon is cut (see the top of this ADR), and the claim was wrong even
  on its own terms: two of those three rows are `source = 'client'`, and
  `ReplaceDerived` and `detectStops` touch derived rows only. Nothing in this
  slice can close a stop the device reported.
- **Predicted, unmeasured: trip counts may rise, with ~0 m trips.** Where
  neither side of a gap meets the dwell, a cluster that used to be one stop
  becomes none — and `detectTrips` then sees those samples as un-parked and
  emits short zero-distance trips in their place, split by `TripGapDuration`.
  Same mechanism as ADR-012's "a creeping vehicle no longer produces a stop", so
  not new behaviour, but this ADR's "stop counts rise and durations fall" does
  not cover it. Deliberately not pinned by a test, because the honest thing is
  to measure it after the re-derivation rather than guess the shape now. If it
  is ugly, the answer is a minimum distance on `detectTrips`, which is its own
  decision.
- **The device keeps no window, so one asymmetry survives this change.** Point 4
  is about a cluster running to the end of a derivation *window*, and the
  on-device detector is incremental — it has no window. A device that goes
  silent therefore leaves its stop open and emits nothing until the next fix
  arrives, which then closes it at `lastInsideAt`. The server will close such a
  stop as stale; the device will not, until it hears something. That is what
  "incremental" means rather than a defect in this slice, but it is the one
  place the two detectors are no longer symmetric, and it is probably answered
  by phase 7's 8 h backstop rather than here.
- **`StopMaxGap = 0` means "split everything", not "disabled".** Every gap then
  exceeds it, no cluster grows past one sample, and no stops are derived at all.
  `TripGapDuration` has always had the same property, so this is consistent
  rather than new — but the knob reads as though 0 might turn the rule off, and
  it does the opposite.
- **It cannot be rolled back silently.** `ReplaceDerived` deletes and reinserts
  a window, so re-deriving under the old constants restores the old shape — but
  client-side stops are *reported*, not derived, and a device shipping the new
  rule writes new-shaped rows that no server-side revert will undo.
- **The device needs a release to benefit.** The server's half can be deployed
  alone, and until the app is rebuilt the two sides will disagree on exactly the
  stops that span a gap. That disagreement is expected, bounded, and visible —
  it is not the four-outlier mechanism, and the two must not be conflated when
  reading the next measurement.
- **10 minutes is a guess, like the other five.** It is comfortably above the
  ~52 s stationary sampling interval measured in ADR-008, so an ordinary tier
  change cannot trip it, and far below the gaps actually observed (207.9 h).
  The honest claim is "clearly inside the right order of magnitude", not
  "tuned". It is a knob for the same reason the others are.
