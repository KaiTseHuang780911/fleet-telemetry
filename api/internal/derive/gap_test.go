package derive

import (
	"testing"
	"time"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// ---------------------------------------------------------------------------
// Stop gaps and evidence freshness (ADR-013)
//
// A stop is evidence of presence, not an absence of departure. Before this,
// detectStops advanced its cluster on distance alone: a device that went quiet
// and came back inside the radius had the whole silence absorbed into the
// dwell, producing a 380.4 h derived stop and a 232.6 h stop that appeared
// identically on BOTH detectors — the vehicle observed twice, a fortnight
// apart, with everything between assumed.
//
// The four groups below are the four numbered points of ADR-013's Decision:
// the gap rule (1), the shared constant (2 — the device's half is in
// mobile/src/stops/detect.test.ts), what departed_at means (3), and when a
// stop may stay open (4).
// ---------------------------------------------------------------------------

// parkedSpecs returns stationary, precisely-located samples at one spot, every
// `every` from `from` to `to` inclusive (offsets from base).
func parkedSpecs(from, to, every time.Duration, metresNorth float64) []gatedSpec {
	var out []gatedSpec
	for at := from; at <= to; at += every {
		out = append(out, gatedSpec{
			offset:      at,
			metresNorth: metresNorth,
			speedMps:    f32(0),
			accuracyM:   f32(8),
		})
	}
	return out
}

// drivingSpec is one fix taken well outside the stop radius while moving: what
// leaving actually looks like. Needed to close a cluster, since a cluster that
// runs to the last sample is a different case (point 4).
func drivingSpec(offset time.Duration) gatedSpec {
	return gatedSpec{offset: offset, metresNorth: 800, speedMps: f32(9), accuracyM: f32(8)}
}

// wantStop is an expected stop, as offsets from base. A nil departedAt means
// the stop must still be open.
type wantStop struct {
	arrivedAt  time.Duration
	departedAt *time.Duration
}

// dur takes the address of a Duration literal, which Go will not do directly —
// the same reason f32 exists above. A pointer here is how "open" stays
// distinguishable from "departed at base+0".
func dur(d time.Duration) *time.Duration { return &d }

func assertStops(t *testing.T, got []store.StopEvent, want []wantStop) {
	t.Helper()

	if len(got) != len(want) {
		for i, s := range got {
			t.Logf("stop %d: arrived %v departed %v", i, s.ArrivedAt.Sub(base), departedOffset(s, base))
		}
		t.Fatalf("found %d stops, want %d", len(got), len(want))
	}

	for i, w := range want {
		wantArrived := base.Add(w.arrivedAt)
		if !got[i].ArrivedAt.Equal(wantArrived) {
			t.Errorf("stop %d arrived_at = base+%v, want base+%v",
				i, got[i].ArrivedAt.Sub(base), w.arrivedAt)
		}
		switch {
		case w.departedAt == nil:
			if got[i].DepartedAt != nil {
				t.Errorf("stop %d departed_at = base+%v, want nil (still there)",
					i, got[i].DepartedAt.Sub(base))
			}
		case got[i].DepartedAt == nil:
			t.Errorf("stop %d departed_at = nil, want base+%v", i, *w.departedAt)
		default:
			if !got[i].DepartedAt.Equal(base.Add(*w.departedAt)) {
				t.Errorf("stop %d departed_at = base+%v, want base+%v",
					i, got[i].DepartedAt.Sub(base), *w.departedAt)
			}
		}
	}
}

func departedOffset(s store.StopEvent, from time.Time) string {
	if s.DepartedAt == nil {
		return "nil (open)"
	}
	return s.DepartedAt.Sub(from).String()
}

// ADR-013 point 1. A gap between consecutive usable samples longer than
// StopMaxGap closes the stop at the EARLIER sample; samples after the gap start
// a fresh candidate, which is a stop only if it independently meets
// StopMinDuration.
//
// Every case here parks the tail 3 m from the head, inside the 50 m radius, so
// nothing splits on geometry. Only the clock can split these.
func TestDetectSplitsAStopAtAGapInItsEvidence(t *testing.T) {
	cfg := DefaultConfig() // StopMaxGap 10m, StopMinDuration 120s, radius 50m

	tests := []struct {
		name    string
		headDur time.Duration // dwell of the cluster before the silence
		gap     time.Duration // silence between the last head fix and the first tail fix
		tailDur time.Duration // dwell of the cluster after it
		want    []wantStop
	}{
		{
			// The 71-of-75 exactly-agreeing pairs live here. Nothing about an
			// ordinary stop may move.
			name:    "an ordinary cadence is no gap at all, so the stop is one stop",
			headDur: 180 * time.Second,
			gap:     30 * time.Second,
			tailDur: 180 * time.Second,
			want:    []wantStop{{0, dur(390 * time.Second)}},
		},
		{
			// The rule is "longer than StopMaxGap". Exactly at it is still
			// evidence, so this must not split — and the boundary is pinned
			// because an implementation using >= instead of > passes every
			// other case in this table.
			name:    "a gap of exactly StopMaxGap does not split the stop",
			headDur: 180 * time.Second,
			gap:     10 * time.Minute,
			tailDur: 180 * time.Second,
			want:    []wantStop{{0, dur(960 * time.Second)}},
		},
		{
			name:    "a gap one millisecond over StopMaxGap splits the stop",
			headDur: 180 * time.Second,
			gap:     10*time.Minute + time.Millisecond,
			tailDur: 180 * time.Second,
			want: []wantStop{
				// Ends at the earlier sample, not at the fix after the gap.
				{0, dur(180 * time.Second)},
				{780*time.Second + time.Millisecond, dur(960*time.Second + time.Millisecond)},
			},
		},
		{
			name:    "both sides of a long gap meet the dwell, so there are two stops",
			headDur: 180 * time.Second,
			gap:     20 * time.Minute,
			tailDur: 180 * time.Second,
			want: []wantStop{
				{0, dur(180 * time.Second)},
				{1380 * time.Second, dur(1560 * time.Second)},
			},
		},
		{
			name:    "fixes after the gap are too brief to be a stop of their own",
			headDur: 180 * time.Second,
			gap:     20 * time.Minute,
			tailDur: 60 * time.Second,
			want:    []wantStop{{0, dur(180 * time.Second)}},
		},
		{
			name:    "fixes before the gap are too brief to be a stop of their own",
			headDur: 60 * time.Second,
			gap:     20 * time.Minute,
			tailDur: 180 * time.Second,
			want:    []wantStop{{1260 * time.Second, dur(1440 * time.Second)}},
		},
		{
			// Today this is one stop of 22 minutes, almost all of it silence.
			name:    "neither side of the gap meets the dwell, so there is no stop",
			headDur: 60 * time.Second,
			gap:     20 * time.Minute,
			tailDur: 60 * time.Second,
			want:    []wantStop{},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			specs := parkedSpecs(0, tt.headDur, 30*time.Second, 0)
			tailFrom := tt.headDur + tt.gap
			specs = append(specs, parkedSpecs(tailFrom, tailFrom+tt.tailDur, 30*time.Second, 3)...)
			// Drives off afterwards, so every stop above has a known departure
			// and the open-stop rule is not what is under test here.
			specs = append(specs, drivingSpec(tailFrom+tt.tailDur+30*time.Second))

			got := Detect(testVehicle, gatedSamples(specs...), cfg)
			assertStops(t, got.Stops, tt.want)
		})
	}
}

// The measured failure, not a hypothetical. From CLAUDE.md and ADR-013: a
// client and derived stop of 232h 38m, arrived 2026-10-20 15:44:44, then no
// fixes at all for 207.9 h, then a fix 3 m from the anchor — inside the radius,
// so the dwell swallowed the whole silence — then a fix at 58 m which finally
// closed it on 10-30.
//
// The vehicle was observed at that spot twice, nine days apart. One stop
// spanning that is not a measurement, and phase 9 would read it as
// corroborating a claim nobody evidenced.
func TestDetectDoesNotSpanTheMeasured207HourSilence(t *testing.T) {
	cfg := DefaultConfig()

	const silence = 207*time.Hour + 54*time.Minute // 207.9 h

	specs := []gatedSpec{
		// Arrival, and then the device goes quiet.
		{offset: 0, metresNorth: 0, speedMps: f32(0), accuracyM: f32(12)},
	}
	// Back, 3 m from the anchor, and parked there long enough to be its own
	// stop.
	specs = append(specs, parkedSpecs(silence, silence+10*time.Minute, time.Minute, 3)...)
	// The fix at 58 m that closed it: outside the 50 m radius.
	specs = append(specs, gatedSpec{
		offset:      silence + 11*time.Minute,
		metresNorth: 58,
		speedMps:    f32(4),
		accuracyM:   f32(12),
	})

	got := Detect(testVehicle, gatedSamples(specs...), cfg)

	// The single fix before the silence evidences a location, never a dwell, so
	// the only stop here is the one after the gap.
	assertStops(t, got.Stops, []wantStop{
		{silence, dur(silence + 10*time.Minute)},
	})

	for i, s := range got.Stops {
		if s.DepartedAt == nil {
			continue
		}
		if d := s.DepartedAt.Sub(s.ArrivedAt); d > cfg.StopMaxGap+30*time.Minute {
			t.Errorf("stop %d lasted %v, which spans the silence; the vehicle was seen twice, %v apart",
				i, d, silence)
		}
	}
}

// The gap rule reads usable samples, after the accuracy gate — the same stream
// the clustering reads. A fix too imprecise to place inside a 50 m radius is
// not evidence that the vehicle is still there, so it cannot bridge a silence
// either.
func TestDetectMeasuresTheGapBetweenUsableSamplesOnly(t *testing.T) {
	cfg := DefaultConfig()

	// Head, a lone junk fix in the middle of the silence, tail 3 m away.
	junk := func(offset time.Duration) gatedSpec {
		return gatedSpec{offset: offset, metresNorth: 0, speedMps: f32(0), accuracyM: f32(300)}
	}

	tests := []struct {
		name     string
		junkAt   time.Duration
		tailFrom time.Duration
		want     []wantStop
	}{
		{
			// 180s -> 1380s is 20 minutes of usable silence however many
			// unusable fixes sit inside it.
			name:     "a junk fix inside the gap does not rescue the stop",
			junkAt:   780 * time.Second,
			tailFrom: 1380 * time.Second,
			want: []wantStop{
				{0, dur(180 * time.Second)},
				{1380 * time.Second, dur(1560 * time.Second)},
			},
		},
		{
			// Dropping the junk fix leaves two usable samples exactly
			// StopMaxGap apart, which is not a split. The gap is measured
			// between what survived the gate, not between what arrived.
			name:     "two usable samples exactly StopMaxGap apart still make one stop",
			junkAt:   480 * time.Second,
			tailFrom: 780 * time.Second,
			want:     []wantStop{{0, dur(960 * time.Second)}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			specs := parkedSpecs(0, 180*time.Second, 30*time.Second, 0)
			specs = append(specs, junk(tt.junkAt))
			specs = append(specs, parkedSpecs(tt.tailFrom, tt.tailFrom+180*time.Second, 30*time.Second, 3)...)
			specs = append(specs, drivingSpec(tt.tailFrom+210*time.Second))

			got := Detect(testVehicle, gatedSamples(specs...), cfg)
			assertStops(t, got.Stops, tt.want)
		})
	}
}

// ADR-013 point 3, pinned rather than changed: departed_at is "last observed
// here", not "observed departing". The departing fix is already somewhere else,
// so dating the stop from it would stretch the stop across the drive away — and
// across a silence, which is how the 232 h stop got its end as well as its
// start. This passes today; it exists so a refactor cannot quietly move the
// semantic the gap rule is built on.
func TestDetectDatesDepartureFromTheLastFixObservedAtTheStop(t *testing.T) {
	cfg := DefaultConfig()

	specs := parkedSpecs(0, 180*time.Second, 30*time.Second, 0)
	specs = append(specs, drivingSpec(210*time.Second))

	got := Detect(testVehicle, gatedSamples(specs...), cfg)

	assertStops(t, got.Stops, []wantStop{{0, dur(180 * time.Second)}})
}

// ADR-013 point 4. A cluster running to the end of the window is left open
// only while its last usable fix is fresh; "still there" is a claim about the
// present, and a 40-day-old fix does not support it.
func TestDetectLeavesAStopOpenOnlyWhileItsEvidenceIsFresh(t *testing.T) {
	cfg := DefaultConfig()

	const last = 300 * time.Second // the newest fix in the window
	specs := parkedSpecs(0, last, 30*time.Second, 0)

	tests := []struct {
		name string
		opts []DetectOption
		want []wantStop
	}{
		{
			// Fifteen call sites pass no window end and none of them is
			// testing freshness, so "unknown" has to keep the old behaviour:
			// reaching the last sample is enough to stay open.
			name: "no window end at all keeps the pre-ADR-013 open stop",
			opts: nil,
			want: []wantStop{{0, nil}},
		},
		{
			name: "the window ends on the last fix",
			opts: []DetectOption{WithWindowEnd(base.Add(last))},
			want: []wantStop{{0, nil}},
		},
		{
			name: "the last fix is well inside StopMaxGap of the window end",
			opts: []DetectOption{WithWindowEnd(base.Add(last + 5*time.Minute))},
			want: []wantStop{{0, nil}},
		},
		{
			// Same boundary as the split rule above: "within StopMaxGap" is
			// inclusive, so exactly 10 minutes of silence is still fresh.
			name: "the last fix is exactly StopMaxGap before the window end",
			opts: []DetectOption{WithWindowEnd(base.Add(last + 10*time.Minute))},
			want: []wantStop{{0, nil}},
		},
		{
			name: "the last fix is a millisecond staler than StopMaxGap",
			opts: []DetectOption{WithWindowEnd(base.Add(last + 10*time.Minute + time.Millisecond))},
			want: []wantStop{{0, dur(last)}},
		},
		{
			// The three open stops in live data, two of which are anchored to
			// fixes more than 40 days old. Both must close.
			name: "the last fix is forty days old",
			opts: []DetectOption{WithWindowEnd(base.Add(last + 40*24*time.Hour))},
			want: []wantStop{{0, dur(last)}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := Detect(testVehicle, gatedSamples(specs...), cfg, tt.opts...)
			assertStops(t, got.Stops, tt.want)
		})
	}
}

// Freshness is measured from the last *usable* fix, for the same reason the gap
// is: a 300 m fix arriving a minute ago is not evidence that the vehicle is
// still inside a 50 m radius.
func TestDetectDoesNotKeepAStopOpenOnAJunkFix(t *testing.T) {
	cfg := DefaultConfig()

	specs := parkedSpecs(0, 300*time.Second, 30*time.Second, 0)
	specs = append(specs, gatedSpec{
		offset:      900 * time.Second,
		metresNorth: 0,
		speedMps:    f32(0),
		accuracyM:   f32(300),
	})

	got := Detect(testVehicle, gatedSamples(specs...), cfg, WithWindowEnd(base.Add(960*time.Second)))

	assertStops(t, got.Stops, []wantStop{{0, dur(300 * time.Second)}})
}

// The no-regression case for the 75 matched pairs. A vehicle parked for forty
// minutes at the ~52 s stationary cadence measured in ADR-008, still reporting
// when the window closes, is one open stop arriving at the anchor. If the gap
// rule can be tripped by the ordinary cadence it is wrong, and this is where
// that shows up rather than in the next reconciliation.
func TestDetectLeavesAContinuouslyEvidencedStopUntouched(t *testing.T) {
	cfg := DefaultConfig()

	specs := parkedSpecs(0, 40*time.Minute, 52*time.Second, 0)
	lastOffset := specs[len(specs)-1].offset

	got := Detect(testVehicle, gatedSamples(specs...), cfg,
		WithWindowEnd(base.Add(lastOffset+30*time.Second)))

	assertStops(t, got.Stops, []wantStop{{0, nil}})
}

// ADR-013 point 2 from this side: the constant itself. StopMaxGap is the fifth
// gate the two detectors must share by construction, and a rule applied on one
// side only manufactures disagreement that measures nothing — ADR-012. The
// device's half of this assertion is in mobile/src/stops/detect.test.ts.
func TestDefaultConfigSharesFiveGatesWithTheDevice(t *testing.T) {
	cfg := DefaultConfig()

	tests := []struct {
		name      string
		got, want float64
	}{
		{"StopRadiusM mirrors radiusM", cfg.StopRadiusM, 50},
		{"StopMinDuration mirrors minDwellMs", float64(cfg.StopMinDuration / time.Millisecond), 120_000},
		{"StillSpeedMps mirrors stillSpeedMps", cfg.StillSpeedMps, 1},
		{"MaxAccuracyM mirrors maxAccuracyM", cfg.MaxAccuracyM, 50},
		{"StopMaxGap mirrors maxGapMs", float64(cfg.StopMaxGap / time.Millisecond), 600_000},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.got != tt.want {
				t.Errorf("got %v, want %v; change both sides or neither (ADR-012, ADR-013)", tt.got, tt.want)
			}
		})
	}
}

// The candidate started after a gap is still a candidate, so ADR-012's speed
// gate applies to it: the first fix after the silence reports movement, so the
// vehicle is driving through its old parking spot and arrival is the next fix
// at rest. The device's half of this is "will not anchor the candidate after
// the gap on a moving fix" in mobile/src/stops/detect.test.ts.
func TestDetectWillNotAnchorThePostGapCandidateOnAMovingSample(t *testing.T) {
	cfg := DefaultConfig()

	specs := parkedSpecs(0, 180*time.Second, 30*time.Second, 0)
	// 20 minutes of silence, then back at the same spot but still rolling.
	specs = append(specs, gatedSpec{
		offset:      1380 * time.Second,
		metresNorth: 3,
		speedMps:    f32(9),
		accuracyM:   f32(8),
	})
	specs = append(specs, parkedSpecs(1440*time.Second, 1620*time.Second, 30*time.Second, 3)...)
	specs = append(specs, drivingSpec(1650*time.Second))

	got := Detect(testVehicle, gatedSamples(specs...), cfg)

	assertStops(t, got.Stops, []wantStop{
		{0, dur(180 * time.Second)},
		{1440 * time.Second, dur(1620 * time.Second)},
	})
}
