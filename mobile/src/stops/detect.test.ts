import {
  DEFAULT_STOP_THRESHOLDS,
  INITIAL_STOP_STATE,
  detectStops,
  distanceM,
  type Fix,
  type StopEmission,
  type StopState,
} from './detect';

const BASE = 1_760_000_000_000; // arbitrary fixed epoch, so failures are readable
const DEPOT = { lat: 49.2827, lon: -123.1207 };

/** Moves a point north by `metres`, which is all these tests need. */
function north(from: { lat: number; lon: number }, metres: number) {
  return { lat: from.lat + metres / 111_320, lon: from.lon };
}

function fix(over: Partial<Fix> & { at: number }): Fix {
  return { ...DEPOT, speedMps: 0, accuracyM: 8, ...over };
}

/** Fixes every `everyMs` from `fromMs` to `toMs` inclusive, at one place. */
function parked(fromMs: number, toMs: number, everyMs = 10_000, at = DEPOT): Fix[] {
  const out: Fix[] = [];
  for (let t = fromMs; t <= toMs; t += everyMs) {
    out.push(fix({ at: BASE + t, ...at }));
  }
  return out;
}

function ids() {
  let n = 0;
  return () => `event-${++n}`;
}

function run(fixes: Fix[], state: StopState = INITIAL_STOP_STATE) {
  return detectStops(state, fixes, ids());
}

function kinds(emissions: StopEmission[]) {
  return emissions.map((e) => e.kind);
}

describe('distanceM', () => {
  it('measures a short offset accurately enough for a 50m radius', () => {
    expect(distanceM(DEPOT, north(DEPOT, 100))).toBeGreaterThan(95);
    expect(distanceM(DEPOT, north(DEPOT, 100))).toBeLessThan(105);
  });

  it('is zero for the same point', () => {
    expect(distanceM(DEPOT, DEPOT)).toBe(0);
  });
});

describe('detectStops', () => {
  it('reports an arrival once the dwell threshold passes', () => {
    const { emissions, state } = run(parked(0, 120_000));

    expect(kinds(emissions)).toEqual(['arrived']);
    expect(emissions[0]).toMatchObject({ kind: 'arrived', arrivedAt: BASE });
    expect(state.openStop).not.toBeNull();
  });

  // The threshold is a minimum, not a target: a vehicle that has been still for
  // 89 seconds has not yet stopped as far as this detector is concerned.
  it('stays silent until the dwell threshold is actually reached', () => {
    const { emissions, state } = run(parked(0, 80_000));

    expect(emissions).toEqual([]);
    expect(state.anchor).not.toBeNull();
    expect(state.openStop).toBeNull();
  });

  // The case that makes a naive detector useless in a city.
  it('does not call a 45-second traffic light a stop', () => {
    const lights = [
      fix({ at: BASE, speedMps: 12 }),
      ...parked(5_000, 50_000),
      fix({ at: BASE + 60_000, speedMps: 11, ...north(DEPOT, 300) }),
    ];

    expect(run(lights).emissions).toEqual([]);
  });

  it('reports a departure when the vehicle leaves a reported stop', () => {
    const trip = [
      ...parked(0, 300_000),
      fix({ at: BASE + 360_000, speedMps: 9, ...north(DEPOT, 400) }),
    ];
    const { emissions } = run(trip);

    expect(kinds(emissions)).toEqual(['arrived', 'departed']);
    const [arrived, departed] = emissions;
    expect(departed).toMatchObject({ kind: 'departed', eventId: arrived?.eventId });
  });

  // The departure time is the last fix seen *inside* the radius, not the fix
  // that proved the vehicle had left. Using the latter would stretch every stop
  // by however long the vehicle spent driving away — or, across a coverage gap,
  // by hours.
  it('dates the departure from the last fix inside the radius', () => {
    const trip = [
      ...parked(0, 300_000),
      // Nothing for two hours — a tunnel, a dead battery, a killed process.
      fix({ at: BASE + 7_500_000, speedMps: 9, ...north(DEPOT, 800) }),
    ];
    const { emissions } = run(trip);
    const departed = emissions.find((e) => e.kind === 'departed');

    expect(departed).toMatchObject({ departedAt: BASE + 300_000 });
  });

  // GPS does not sit still while the vehicle does. Scatter inside the radius
  // has to read as one stop, not as a departure and a fresh arrival.
  it('treats GPS scatter around a parked vehicle as a single stop', () => {
    const scattered: Fix[] = [];
    for (let t = 0; t <= 300_000; t += 10_000) {
      const drift = (t / 10_000) % 2 === 0 ? 20 : -15;
      scattered.push(fix({ at: BASE + t, ...north(DEPOT, drift) }));
    }

    expect(kinds(run(scattered).emissions)).toEqual(['arrived']);
  });

  it('starts a new stop after a real departure', () => {
    const twoStops = [
      ...parked(0, 200_000),
      fix({ at: BASE + 260_000, speedMps: 10, ...north(DEPOT, 500) }),
      ...parked(300_000, 500_000, 10_000, north(DEPOT, 1_000)),
    ];
    const { emissions } = run(twoStops);

    expect(kinds(emissions)).toEqual(['arrived', 'departed', 'arrived']);
    expect(emissions[0]?.eventId).not.toBe(emissions[2]?.eventId);
  });
});

describe('state across deliveries', () => {
  // The reason this detector is incremental at all. Android delivers a few
  // fixes at a time and may kill the process in between, so a stop that spans
  // deliveries must still be detected.
  it('detects a stop spanning several deliveries', () => {
    const nextId = ids();
    let state = INITIAL_STOP_STATE;
    const all: StopEmission[] = [];

    // Tied to the threshold rather than hard-coded: three deliveries that only
    // cross it in total, so no single batch could produce the arrival. Written
    // against a literal 110_000 it silently stopped testing that when the
    // threshold moved from 90 s to 120 s — it just stopped detecting anything.
    const batches = [
      parked(0, 30_000),
      parked(40_000, 70_000),
      parked(80_000, DEFAULT_STOP_THRESHOLDS.minDwellMs + 10_000),
    ];
    for (const batch of batches) {
      const result = detectStops(state, batch, nextId);
      state = result.state;
      all.push(...result.emissions);
    }

    expect(kinds(all)).toEqual(['arrived']);
  });

  // State is persisted as JSON between deliveries, so it has to survive the
  // round trip. A Date or a Map here would silently become something else.
  it('survives serialisation to JSON and back', () => {
    const first = detectStops(INITIAL_STOP_STATE, parked(0, 120_000), ids());
    const revived: StopState = JSON.parse(JSON.stringify(first.state));

    expect(revived).toEqual(first.state);

    const after = detectStops(
      revived,
      [fix({ at: BASE + 200_000, speedMps: 10, ...north(DEPOT, 600) })],
      ids(),
    );
    expect(kinds(after.emissions)).toEqual(['departed']);
  });
});

describe('junk fixes', () => {
  // A 100m fix cannot tell "parked" from "moved half a block", so letting it
  // near a 50m radius test produces confident nonsense in both directions.
  it('ignores fixes too imprecise to place the vehicle', () => {
    const noisy = [
      ...parked(0, 120_000),
      fix({ at: BASE + 130_000, accuracyM: 500, ...north(DEPOT, 2_000) }),
      ...parked(140_000, 200_000),
    ];

    expect(kinds(run(noisy).emissions)).toEqual(['arrived']);
  });

  it('accepts fixes with no reported accuracy', () => {
    const unknown = parked(0, 120_000).map((f) => ({ ...f, accuracyM: null }));

    expect(kinds(run(unknown).emissions)).toEqual(['arrived']);
  });

  // A device that never reports speed must still be able to record a stop; the
  // radius test is what actually decides.
  it('detects a stop when speed is never reported', () => {
    const noSpeed = parked(0, 120_000).map((f) => ({ ...f, speedMps: null }));

    expect(kinds(run(noSpeed).emissions)).toEqual(['arrived']);
  });

  it('processes a batch delivered out of order', () => {
    const shuffled = [...parked(0, 120_000)].reverse();

    expect(kinds(run(shuffled).emissions)).toEqual(['arrived']);
  });

  it('ignores a fix older than what has already been folded in', () => {
    const first = detectStops(INITIAL_STOP_STATE, parked(0, 120_000), ids());
    const stale = detectStops(
      first.state,
      [fix({ at: BASE - 500_000, speedMps: 10, ...north(DEPOT, 5_000) })],
      ids(),
    );

    expect(stale.emissions).toEqual([]);
    expect(stale.state.openStop).not.toBeNull();
  });

  it('does nothing with an empty batch', () => {
    const result = detectStops(INITIAL_STOP_STATE, [], ids());

    expect(result.emissions).toEqual([]);
    expect(result.state).toEqual(INITIAL_STOP_STATE);
  });
});

describe('thresholds', () => {
  it('honours a custom dwell threshold', () => {
    const quick = { ...DEFAULT_STOP_THRESHOLDS, minDwellMs: 20_000 };
    const result = detectStops(INITIAL_STOP_STATE, parked(0, 30_000), ids(), quick);

    expect(kinds(result.emissions)).toEqual(['arrived']);
  });

  // Matching the server's radius is the whole basis of reconciliation; if this
  // drifts, disagreement in stop_event_matches stops meaning anything.
  it('defaults to the 50m radius the server derivation uses', () => {
    expect(DEFAULT_STOP_THRESHOLDS.radiusM).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// Gap staleness (ADR-013)
//
// A stop is evidence of presence, not an absence of departure. `foldFix`
// advanced `lastInsideAt` on any fix inside the radius however stale, so a
// device that went quiet and came back to the same spot had the whole silence
// absorbed into the stop: a reported client stop of 232h 38m where the vehicle
// was observed twice, nine days apart.
//
// This is ADR-013 point 2 — the same rule and the same constant as the
// server's StopMaxGap. A staleness rule applied on one side only manufactures
// disagreement in stop_event_matches that measures nothing (ADR-012).
// ---------------------------------------------------------------------------

/**
 * Narrows to the departed variant so `departedAt` is reachable without a cast.
 *
 * `flatMap` with a ternary rather than `filter`, because TypeScript narrows the
 * union inside the ternary but does not narrow through `filter` without a
 * hand-written type predicate.
 */
function departures(emissions: StopEmission[]) {
  return emissions.flatMap((e) => (e.kind === 'departed' ? [e] : []));
}

function arrivals(emissions: StopEmission[]) {
  return emissions.flatMap((e) => (e.kind === 'arrived' ? [e] : []));
}

describe('gap staleness', () => {
  // The constant itself, pinned: it is the fifth gate the two detectors share
  // by construction. The server's half of this assertion is
  // TestDefaultConfigSharesFiveGatesWithTheDevice in api/internal/derive.
  it('keeps maxGapMs equal to the server StopMaxGap of 10 minutes', () => {
    expect(DEFAULT_STOP_THRESHOLDS.maxGapMs).toBe(600_000);
  });

  it('splits a reported stop when the gap between fixes exceeds maxGapMs', () => {
    const fixes = [...parked(0, 200_000), ...parked(1_400_000, 1_600_000)];
    const { emissions, state } = run(fixes);

    expect(kinds(emissions)).toEqual(['arrived', 'departed', 'arrived']);
    expect(emissions[0]).toMatchObject({ arrivedAt: BASE });
    // Closed at the earlier fix, and the fixes after the silence are a
    // separate event with a separate id.
    expect(emissions[1]).toMatchObject({
      departedAt: BASE + 200_000,
      eventId: emissions[0]?.eventId,
    });
    expect(emissions[2]).toMatchObject({ arrivedAt: BASE + 1_400_000 });
    expect(emissions[2]?.eventId).not.toBe(emissions[0]?.eventId);
    expect(state.openStop).toMatchObject({ arrivedAt: BASE + 1_400_000 });
  });

  // The rule is "longer than maxGapMs". Exactly at it is still evidence, so
  // this must not split — pinned because an implementation using >= instead of
  // > passes every other test here.
  it('does not split on a gap of exactly maxGapMs', () => {
    const fixes = [...parked(0, 200_000), ...parked(800_000, 1_000_000)];
    const { emissions, state } = run(fixes);

    expect(kinds(emissions)).toEqual(['arrived']);
    expect(state.openStop).toMatchObject({ arrivedAt: BASE });
    expect(state.lastInsideAt).toBe(BASE + 1_000_000);
  });

  it('splits on a gap one millisecond over maxGapMs', () => {
    const fixes = [...parked(0, 200_000), ...parked(800_001, 1_000_001)];

    expect(kinds(run(fixes).emissions)).toEqual(['arrived', 'departed', 'arrived']);
  });

  // ADR-013 point 3 on this side: departed_at is "last observed here", not
  // "observed departing". A stop closed by silence is dated at the last fix
  // that evidenced it, never at the fix that ended the silence — dating it
  // there is exactly how the 232 h stop got its end as well as its start.
  it('dates a departure forced by silence at the last fix inside the radius', () => {
    const { emissions } = run([...parked(0, 200_000), ...parked(1_400_000, 1_600_000)]);
    const [departed] = departures(emissions);

    expect(departed?.departedAt).toBe(BASE + 200_000);
  });

  // The dwell has to start again after the silence, not count across it. Here
  // the candidate was never reported, so there is nothing to close — and the
  // 80 s after the gap is not a stop on its own.
  it('restarts the dwell after a stale gap rather than counting across it', () => {
    const fixes = [...parked(0, 60_000), ...parked(1_260_000, 1_340_000)];
    const { emissions, state } = run(fixes);

    expect(emissions).toEqual([]);
    expect(state.anchor).toMatchObject({ at: BASE + 1_260_000 });
    expect(state.openStop).toBeNull();
  });

  // A fresh candidate is still a candidate, so the ADR-012 speed gate applies
  // to it: the first fix after the silence reports movement, so the vehicle is
  // driving through its old parking spot and arrival is the next fix at rest.
  it('will not anchor the candidate after the gap on a moving fix', () => {
    const fixes = [
      ...parked(0, 200_000),
      fix({ at: BASE + 1_400_000, speedMps: 9 }),
      ...parked(1_460_000, 1_700_000),
    ];
    const { emissions } = run(fixes);

    expect(kinds(emissions)).toEqual(['arrived', 'departed', 'arrived']);
    expect(arrivals(emissions)[1]).toMatchObject({ arrivedAt: BASE + 1_460_000 });
  });

  // The gate order matters: accuracy first, then the gap. A fix too imprecise
  // to place inside a 50 m radius is not evidence that the vehicle is still
  // there, so it cannot bridge a silence either.
  it('does not let an imprecise fix inside the gap rescue the stop', () => {
    const fixes = [
      ...parked(0, 200_000),
      fix({ at: BASE + 700_000, accuracyM: 500 }),
      ...parked(1_400_000, 1_600_000),
    ];

    expect(kinds(run(fixes).emissions)).toEqual(['arrived', 'departed', 'arrived']);
  });

  // The measured failure, from CLAUDE.md and ADR-013: arrived 2026-10-20
  // 15:44:44, no fixes at all for 207.9 h, then a fix 3 m from the anchor, then
  // a fix at 58 m which closed a stop of 232h 38m. Nine days of silence
  // reported as presence.
  it('does not report presence across the measured 207.9 hour silence', () => {
    const silence = 748_440_000; // 207.9 h in ms
    const fixes = [
      fix({ at: BASE }), // arrival, and then the device goes quiet
      // Back, 3 m from the anchor, and parked there long enough to be its own
      // stop. The span must stay an exact multiple of the cadence: `parked`
      // steps `t <= toMs`, so 200_000 at a 60_000 cadence would stop at
      // 180_000 and the departedAt below would name a fix that does not exist.
      ...parked(silence, silence + 180_000, 60_000, north(DEPOT, 3)),
      // The 58 m fix that finally closed it: outside the 50 m radius.
      fix({ at: BASE + silence + 260_000, speedMps: 4, ...north(DEPOT, 58) }),
    ];
    const { emissions } = run(fixes);

    // The lone fix before the silence evidences a location, never a dwell, so
    // the only stop here is the cluster after the gap.
    expect(kinds(emissions)).toEqual(['arrived', 'departed']);
    const [departed] = departures(emissions);
    expect(departed).toMatchObject({
      arrivedAt: BASE + silence,
      departedAt: BASE + silence + 180_000,
    });
    expect((departed?.departedAt ?? 0) - (departed?.arrivedAt ?? 0)).toBeLessThan(
      DEFAULT_STOP_THRESHOLDS.maxGapMs + 600_000,
    );
  });

  // The no-regression case for the 71-of-75 exactly-agreeing pairs. A vehicle
  // parked for half an hour at the ~52 s stationary cadence measured in
  // ADR-008 is one stop, and the gap rule must be nowhere near it.
  it('leaves a continuously evidenced stop untouched', () => {
    const { emissions, state } = run(parked(0, 1_800_000, 52_000));

    expect(kinds(emissions)).toEqual(['arrived']);
    expect(state.openStop).toMatchObject({ arrivedAt: BASE });
  });

  // Proves the threshold is consulted rather than hard-coded: this gap splits
  // under a one-minute maxGapMs and would not split under the default.
  it('honours a custom maxGapMs', () => {
    const tight = { ...DEFAULT_STOP_THRESHOLDS, maxGapMs: 60_000 };
    const fixes = [...parked(0, 200_000), ...parked(400_000, 600_000)];
    const result = detectStops(INITIAL_STOP_STATE, fixes, ids(), tight);

    expect(kinds(result.emissions)).toEqual(['arrived', 'departed', 'arrived']);
  });
});
