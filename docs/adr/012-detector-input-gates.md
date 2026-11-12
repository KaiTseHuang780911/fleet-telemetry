# ADR-012: The two stop detectors share their input gates

- **Status:** accepted
- **Date:** 2026-11-12

## Context

ADR-002 runs two independent stop detectors — one on the device, one over the
position stream on the server — and reconciles them so their disagreement is a
measurable number rather than an opinion. Slice 3b put that number on screen for
the first time, and it was not what the API reported.

`/v1/reconciliation` reports `avg(abs(delta_seconds))`, which cannot tell
scatter from bias. `/v1/reconciliation/matches` returns the signed per-pair
deltas, and over 68 matched pairs on 2026-11-10 those gave:

| statistic | value |
|---|---|
| mean `abs(Δt)` | 21.4 s |
| mean **signed** Δt | **+20.3 s** |
| sign split | 51 positive, 2 negative, 15 zero |

The signed mean being 95 % of the absolute mean is the finding. That is not two
detectors disagreeing noisily; it is one of them being consistently later than
the other. The sign convention is `client.arrived_at - derived.arrived_at`, so
the device was declaring arrival about twenty seconds *after* the server derived
it, almost every time.

This looked like a threshold problem, and both thresholds were documented as
untuned guesses, so that was the obvious reading. It was wrong.

### What it actually was

Both detectors report arrival as **the anchor sample's own timestamp**, and both
use a 50 m radius — `radiusM` in `mobile/src/stops/detect.ts` was deliberately
set to match `StopRadiusM`. Given the same input they should therefore agree not
approximately but *exactly*. They were not given the same input.

The device applied two input gates with no equivalent on the server:

| gate | device | server, before this ADR |
|---|---|---|
| refuse to anchor on a moving fix | `speedMps <= 1` | **none** |
| discard an imprecise fix | `accuracyM > 50` → skip | **none** |

So the server anchored stops on samples the device had already thrown away. A
vehicle decelerating into a parking space is inside a 50 m radius of that space
*before* it stops, and the server took the first such sample — sometimes one
recorded at 11.1 m/s, 40 km/h — while the device waited for the vehicle to
actually come to rest.

Measured over the 68 pairs, taking for each one the first sample at or after the
server's arrival that the device's gates would have accepted:

```
predicted the device's arrival EXACTLY (sub-second)   64 of 68 pairs
off by >= 30s                                          3    (see below)
within 30s                                             1
```

Apportioned:

```
speed gate alone     +16.97 s   delayed 48 of 68 pairs   ~84% of the bias
accuracy gate alone   +0.72 s   delayed  3 of 68 pairs
```

Of the 80 samples lying inside a disagreement gap, 71 reported movement and 6
exceeded the accuracy cap. The bias was an artefact of asymmetric filtering, and
nothing to do with either threshold.

A second, separate mismatch surfaced while measuring: the dwell thresholds were
never equal either. The device required **90 s**, the server **120 s**. Any stop
dwelling between the two was reported by the device and structurally invisible to
the server, so it could never be matched however well the two agreed. Six of the
eighteen unmatched client stops were exactly that.

## Decision

**Input conditioning is shared; the detection algorithm stays independent.**

`derive.Config` gains `StillSpeedMps` (1 m/s) and `MaxAccuracyM` (50 m), equal to
the device's values, applied in `detectStops`: samples worse than the accuracy
cap are dropped before clustering, and only a stationary sample may anchor a
stop. The device's `minDwellMs` rises from 90 s to 120 s to match
`StopMinDuration`.

All four thresholds now match by construction, and `DefaultConfig` and
`DEFAULT_STOP_THRESHOLDS` each carry a comment saying so and pointing here.

The distinction this rests on: ADR-002's independence is about **how the two
sides cluster evidence**, not about feeding them different evidence. Two
detectors reading differently-filtered streams produce a delta that measures the
filter mismatch, which is what it had been measuring. Keeping the gates equal is
what makes the remaining delta attributable to the algorithms — which is the only
reason the second detector exists.

The two gates are overridable by `DERIVE_STILL_SPEED_MPS` and
`DERIVE_MAX_ACCURACY_M`, but unlike the other thresholds they are **not free
knobs**: changing one side alone reintroduces the bias. `.env.example` says so.

## Consequences

**The bias is gone, and agreement is now near-exact.** Re-derived over all
history (9,622 positions, 2026-09-16 to 11-01) on 2026-11-12:

| | before | after |
|---|---|---|
| matched pairs | 68 | **75** |
| mean `abs(Δt)` | 21.4 s | **5.3 s** |
| mean signed Δt | +20.3 s | **+5.3 s** |
| mean Δdistance | 18.4 m | **1.2 m** |
| pairs identical in time *and* place | 15 | **71 of 75** |
| client-only / derived-only | 18 / 23 | **11 / 3** |
| derived stops | 91 | 78 |
| trips | 70 | 69 |

71 of 75 pairs now agree to the same second and the same point to within a
millimetre, because both detectors select literally the same anchor sample.
`derived_only` falling from 23 to 3 is the clearest single effect: most of those
were not stops the device missed, they were the server calling an arrival on a
moving vehicle.

**The remaining disagreement is one mechanism, and this ADR does not fix it.**
All four non-zero pairs are client-later, by 69 s to 120 s. The cause is not
input gating but an asymmetry in how each side recovers from a bad candidate:

- `foldFix` in `detect.ts`, on a fix that is both outside the radius *and*
  moving, returns `{anchor: null, lastInsideAt: null, openStop: null}` — it
  discards the whole candidate and must wait for the next stationary fix.
- `detectStops` in `detect.go`, when a cluster is too short, advances its anchor
  by **one sample** and retries, so it recovers a stop starting mid-cluster.

Traced on 2026-10-31: the device anchored at 20:20:38, saw a fix at 20:21:51 that
was 65 m away and doing 1.42 m/s, reset, and could not anchor again until
20:23:11. The server advanced one sample at a time, found that 20:21:11 yielded a
long-enough cluster, and reported arrival 120 s earlier. **The server is right
there** — it found a real stop the device threw away. Fixing it means changing
the device's recovery, which is an algorithm change on the side that is wrong,
and it belongs in its own slice.

**Trips deliberately still read the unfiltered stream.** A low-accuracy fix
cannot anchor a stop but still says the vehicle was somewhere, and removing it
from a distance sum is a separate question that would move every trip distance
ever computed. Pinned by a test so it reads as a decision rather than an
oversight.

**A creeping vehicle no longer produces a stop.** A vehicle moving slowly enough
to stay inside a 50 m radius for over two minutes was previously recorded as
stopped; it now is not, because every sample reports movement. This is the
intended reading of "stopped" and matches the device, but it is a behaviour
change with no migration — derived history is recomputed, not amended.

**The device change is forward-looking only.** Raising `minDwellMs` to 120 s
stops *new* sub-120 s stops being recorded; the 7 already in the database were
detected on-device under the old threshold and remain unmatchable. They will age
out of the interesting window rather than being deleted.

**The match tolerance still truncates the statistics**, though far less. A
disagreement worse than `MatchMaxTimeDelta` (120 s) is not a bad pair but no pair
at all, landing in the unmatched counts instead — so the mean is conditioned on
having agreed well enough to be paired. Pairs within 100 m but 120–1800 s apart
fell from **10 to 2** with this change, which is itself evidence the gates were
the problem.

**The mean is now a poor summary, and the dashboard says something slightly
wrong because of it.** With 71 of 75 pairs at exactly zero and four outliers at
69–120 s, the distribution is bimodal, and `mean signed == mean abs` no longer
means "systematic bias across all pairs" — it means every outlier points the same
way. The reconciliation screen's explanatory copy still reads that equality as
pointing at a threshold, which was true when written and is not now. A count of
exactly-agreeing pairs, or a median, would describe this honestly; neither exists
yet.

**Thresholds are still untuned guesses.** This ADR removed a measurement
artefact, not an uncertainty: 50 m, 120 s, 1 m/s and 50 m accuracy are all still
picked rather than derived. What changed is that the reconciliation delta is now
worth tuning *against*, because it finally measures detector disagreement rather
than a filtering difference.

## Alternatives considered

**Expose the signed mean and document the asymmetry, changing no detection.**
Cheapest and fully honest, and `Summarise` already computes
`MeanSignedDeltaSeconds`. Rejected as insufficient: it leaves the two detectors
measuring different things, so every future tuning decision would have to reason
around a known 20 s offset rather than read the number directly.

**Remove the device's gates instead, making it as permissive as the server.**
Symmetric, and it would have equalised the two just as well. Rejected because it
equalises them on the wrong behaviour: it means stamping `arrived_at` on a fix
recorded at 40 km/h, and feeding a fix accurate to 373 m into a 50 m radius test.
The device's gates were the correct half of the asymmetry.

**Give the server a speed gate only.** Fixes ~84 % of the bias for less change,
and keeps the server able to use low-accuracy fixes on sparse days — which has
value, since derived-only stops clustered on days with holes in the stream.
Rejected because a 50 m radius test cannot meaningfully consume a 373 m fix in
either direction, and the cost of excluding them turned out to be 5.1 % of
samples.

**Tune the dwell thresholds against the bias.** The obvious first reading, and
what the "untuned guesses" note in CLAUDE.md invited. Rejected once the cause was
measured: no dwell value removes the offset, because dwell does not enter the
reported arrival time at all. Both detectors report the anchor's timestamp, and
dwell only decides *whether* a stop is emitted. Had this been tried first it
would have changed the stop count and left the bias untouched.
