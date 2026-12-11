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

// receivedAll rewrites when the SERVER stored every sample, leaving recorded_at
// alone. That is what a drained offline queue looks like: hours-old recorded_at
// arriving in one batch, minutes-old received_at.
func receivedAll(specs []gatedSpec, offset time.Duration) []gatedSpec {
	out := make([]gatedSpec, len(specs))
	for i, sp := range specs {
		sp.receivedOffset = &offset
		out[i] = sp
	}
	return out
}

// ADR-013 point 4, as amended 2026-12-11. A cluster running to the end of the
// window stays open until the server has heard NOTHING AT ALL from the device
// for StopAbandonAfter — measured on the newest received_at, never on
// recorded_at.
//
// The amendment exists because the first version of this rule used
// StopMaxGap on recorded_at, which invents a departure every time the offline
// queue backs up: recorded_at falling behind the server's clock means
// "evidence has not arrived yet", not "nothing happened". The gap rule keeps
// the question it can answer, where both samples exist and the hole is a fact.
func TestDetectClosesAnOpenStopOnlyWhenTheServerHasHeardNothing(t *testing.T) {
	cfg := DefaultConfig() // StopAbandonAfter 24 h, StopMaxGap 10 m

	// One cluster with no departure in the data: the vehicle is parked and the
	// window closes while it is still there.
	const last = 300 * time.Second
	parked := parkedSpecs(0, last, 30*time.Second, 0)

	tests := []struct {
		name      string
		specs     []gatedSpec
		windowEnd *time.Duration // nil = no WithWindowEnd at all
		want      []wantStop
	}{
		{
			// Fifteen call sites pass no window end and none of them is
			// testing abandonment, so "unknown" keeps the old behaviour:
			// reaching the last sample is enough to stay open.
			name:      "no window end at all keeps the pre-ADR-013 open stop",
			specs:     parked,
			windowEnd: nil,
			want:      []wantStop{{0, nil}},
		},
		{
			name:      "the window ends minutes after the newest reading",
			specs:     parked,
			windowEnd: dur(last + 5*time.Minute),
			want:      []wantStop{{0, nil}},
		},
		{
			// The clock test, and the one that fails on the amended-away rule
			// in two different ways. recorded_at is 30 h stale — past both
			// StopMaxGap and StopAbandonAfter — but the server heard from this
			// device a minute ago, so it has not been abandoned. 30 h is
			// chosen deliberately: anything under 24 h would also pass while
			// reading the right horizon off the wrong clock.
			name:      "a backlog recorded thirty hours ago and received a minute ago",
			specs:     receivedAll(parked, 30*time.Hour+last-time.Minute),
			windowEnd: dur(last + 30*time.Hour),
			want:      []wantStop{{0, nil}},
		},
		{
			// Inclusive, consistent with the dwell and gap boundaries: exactly
			// the horizon has not passed it.
			name:      "exactly StopAbandonAfter since the newest reading",
			specs:     parked,
			windowEnd: dur(last + 24*time.Hour),
			want:      []wantStop{{0, nil}},
		},
		{
			name:      "a millisecond past StopAbandonAfter",
			specs:     parked,
			windowEnd: dur(last + 24*time.Hour + time.Millisecond),
			want:      []wantStop{{0, dur(last)}},
		},
		{
			// Two of the three stops open in live data are anchored to fixes
			// more than 40 days old, on a device that has said nothing since.
			// Those are the ones this closes — at the last fix observed at the
			// stop, which is recorded_at and point 3, unchanged.
			name:      "a device silent for forty days",
			specs:     parked,
			windowEnd: dur(last + 40*24*time.Hour),
			want:      []wantStop{{0, dur(last)}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var opts []DetectOption
			if tt.windowEnd != nil {
				opts = append(opts, WithWindowEnd(base.Add(*tt.windowEnd)))
			}

			got := Detect(testVehicle, gatedSamples(tt.specs...), cfg, opts...)
			assertStops(t, got.Stops, tt.want)
		})
	}
}

// The measured outage, not a hypothetical. CLAUDE.md records a verified
// transport failure where every upload was rejected for ~90 minutes, 151
// readings stayed queued, 0 were quarantined and 0 dropped, and they uploaded
// on their own via the reconnect trigger.
//
// Derivation runs every 60 s, so under the amended-away rule that outage
// stamped departed_at on a stop the vehicle never left, ninety times over. It
// does not even self-heal reliably: once departed_at is older than
// DERIVE_LOOKBACK_MS the row stops overlapping the window and ReplaceDerived
// never revisits it.
func TestDetectDoesNotInventADepartureDuringAnUploadOutage(t *testing.T) {
	cfg := DefaultConfig()

	const last = 300 * time.Second
	const outage = 90 * time.Minute
	parked := parkedSpecs(0, last, 30*time.Second, 0)
	windowEnd := base.Add(last + outage)

	t.Run("mid-outage: nothing has been received for ninety minutes", func(t *testing.T) {
		// The samples the server holds are the ones delivered before the
		// transport failed. The other 151 are on the device, which is still
		// sitting exactly where it was.
		got := Detect(testVehicle, gatedSamples(parked...), cfg, WithWindowEnd(windowEnd))

		assertStops(t, got.Stops, []wantStop{{0, nil}})
	})

	t.Run("the backlog drains: ninety-minute-old readings, received just now", func(t *testing.T) {
		// Same evidence, received in one batch a minute ago. recorded_at is
		// unchanged and still ends 90 minutes before the window does, which is
		// precisely why recorded_at cannot answer this question.
		drained := receivedAll(parked, last+outage-time.Minute)

		got := Detect(testVehicle, gatedSamples(drained...), cfg, WithWindowEnd(windowEnd))

		assertStops(t, got.Stops, []wantStop{{0, nil}})
	})
}

// A fix too imprecise to place the vehicle is still contact: the server heard
// from the device, which is the only question StopAbandonAfter asks. Closing
// the stop here would claim a departure on the strength of a silence that did
// not happen.
//
// Note the division of labour, which is the whole point of the amendment. The
// junk fix does NOT extend the stop — usableForStops drops it, so departed_at
// could only ever be the last usable fix — but it does prove the device is
// alive, so there is nothing to abandon.
func TestDetectTreatsAnyDeliveryAsHearingFromTheDevice(t *testing.T) {
	cfg := DefaultConfig()

	specs := parkedSpecs(0, 300*time.Second, 30*time.Second, 0)
	// 36 h later, well past StopAbandonAfter, a fix accurate to 300 m.
	specs = append(specs, gatedSpec{
		offset:      36 * time.Hour,
		metresNorth: 0,
		speedMps:    f32(0),
		accuracyM:   f32(300),
	})

	got := Detect(testVehicle, gatedSamples(specs...), cfg,
		WithWindowEnd(base.Add(36*time.Hour+time.Minute)))

	assertStops(t, got.Stops, []wantStop{{0, nil}})
}

// Inferred, not specified — see the report accompanying these tests.
//
// A zero ReceivedAt means the caller did not say when the reading arrived, and
// the only safe answer to "have I heard nothing for 24 hours?" is "I cannot
// tell", which cannot support stamping a departure. It matters because
// SamplesForDerivation does not select received_at today: an abandon rule that
// reads the zero value literally measures the horizon from year 1 and closes
// every open stop in the fleet with an invented departure, which is the defect
// the amendment exists to remove, re-entering through the data layer.
func TestDetectWillNotCloseAStopWithoutKnowingWhenEvidenceArrived(t *testing.T) {
	cfg := DefaultConfig()

	withoutReceivedAt := gatedSamples(parkedSpecs(0, 300*time.Second, 30*time.Second, 0)...)
	for i := range withoutReceivedAt {
		withoutReceivedAt[i].ReceivedAt = time.Time{}
	}

	got := Detect(testVehicle, withoutReceivedAt, cfg,
		WithWindowEnd(base.Add(300*time.Second+40*24*time.Hour)))

	assertStops(t, got.Stops, []wantStop{{0, nil}})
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
//
// StopAbandonAfter is deliberately NOT a sixth row here, and adding one would
// be the wrong fix for a failure. It is server-only: the device has no
// derivation window and no received_at, so it cannot ask "have I heard from
// myself lately". The asymmetry is recorded in ADR-013's Consequences.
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
