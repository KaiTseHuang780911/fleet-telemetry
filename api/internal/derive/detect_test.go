package derive

import (
	"math"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

var (
	testVehicle = uuid.MustParse("018f3c4a-0000-7000-8000-00000000dead")
	base        = time.Date(2026, 9, 1, 9, 0, 0, 0, time.UTC)
	depot       = struct{ Lat, Lon float64 }{49.2827, -123.1207}
)

// pointAt returns a coordinate approximately metresNorth of the depot.
//
// Approximate on purpose: it uses the equatorial degree length, so at this
// latitude it is out by roughly 0.1%. That is irrelevant for spacing samples
// far enough apart to be inside or outside a 50m radius, which is all these
// tests need it for. Nothing asserts an exact distance through it.
func pointAt(metresNorth float64) (float64, float64) {
	const degPerMetre = 1.0 / 111_320.0
	return depot.Lat + metresNorth*degPerMetre, depot.Lon
}

type sampleSpec struct {
	offset      time.Duration
	metresNorth float64
}

func samples(specs ...sampleSpec) []store.Sample {
	out := make([]store.Sample, len(specs))
	for i, sp := range specs {
		lat, lon := pointAt(sp.metresNorth)
		out[i] = store.Sample{
			RecordedAt: base.Add(sp.offset),
			// Received when recorded: an online device with an empty queue.
			// Left equal rather than zero because a zero ReceivedAt is a
			// different fact — see the abandon-horizon tests in gap_test.go.
			ReceivedAt: base.Add(sp.offset),
			Lat:        lat,
			Lon:        lon,
		}
	}
	return out
}

// gatedSpec is sampleSpec plus the two fields the input gates read. It is a
// separate type rather than extra fields on sampleSpec because most literals
// above are positional, and widening that struct would mean rewriting every one
// of them to say nothing new.
//
// Leaving speed or accuracy nil means "the device did not report it", which
// both gates accept.
type gatedSpec struct {
	offset      time.Duration
	metresNorth float64
	speedMps    *float32
	accuracyM   *float32

	// receivedOffset is when the SERVER stored the sample, as an offset from
	// base. Nil means "received when it was recorded", which is what an online
	// device with an empty queue looks like; a later offset is what a drained
	// offline queue looks like. Only ADR-013's abandon horizon reads this
	// clock, so nearly every literal leaves it nil.
	receivedOffset *time.Duration
}

func gatedSamples(specs ...gatedSpec) []store.Sample {
	out := make([]store.Sample, len(specs))
	for i, sp := range specs {
		lat, lon := pointAt(sp.metresNorth)
		received := sp.offset
		if sp.receivedOffset != nil {
			received = *sp.receivedOffset
		}
		out[i] = store.Sample{
			RecordedAt: base.Add(sp.offset),
			ReceivedAt: base.Add(received),
			Lat:        lat,
			Lon:        lon,
			SpeedMPS:   sp.speedMps,
			AccuracyM:  sp.accuracyM,
		}
	}
	return out
}

// f32 takes the address of a literal, which Go will not do directly. The store
// uses pointers so "not reported" stays distinguishable from zero.
func f32(v float32) *float32 { return &v }

// A vehicle parked in one place for well over the dwell threshold is one stop.
func TestDetectFindsASimpleStop(t *testing.T) {
	cfg := DefaultConfig()

	var specs []sampleSpec
	for i := 0; i <= 10; i++ {
		specs = append(specs, sampleSpec{offset: time.Duration(i) * 30 * time.Second, metresNorth: 0})
	}

	got := Detect(testVehicle, samples(specs...), cfg)

	if len(got.Stops) != 1 {
		t.Fatalf("found %d stops, want 1", len(got.Stops))
	}
	if !got.Stops[0].ArrivedAt.Equal(base) {
		t.Errorf("arrived_at = %v, want %v", got.Stops[0].ArrivedAt, base)
	}
	if got.Stops[0].Source != store.SourceDerived {
		t.Errorf("source = %q, want derived", got.Stops[0].Source)
	}
	// Never moved, so there is no trip to report.
	if len(got.Trips) != 0 {
		t.Errorf("found %d trips for a stationary vehicle, want 0", len(got.Trips))
	}
}

// A pause shorter than StopMinDuration is a traffic light, not a delivery.
// Counting it would drown the stops that matter.
func TestDetectIgnoresBriefPauses(t *testing.T) {
	cfg := DefaultConfig() // 120s minimum

	got := Detect(testVehicle, samples(
		sampleSpec{0, 0},
		sampleSpec{30 * time.Second, 300},
		// 60s stationary — under the threshold.
		sampleSpec{60 * time.Second, 600},
		sampleSpec{90 * time.Second, 605},
		sampleSpec{120 * time.Second, 610},
		sampleSpec{150 * time.Second, 900},
		sampleSpec{180 * time.Second, 1200},
	), cfg)

	if len(got.Stops) != 0 {
		t.Errorf("found %d stops for a 60s pause under a 120s threshold, want 0", len(got.Stops))
	}
}

func TestDetectRespectsThresholds(t *testing.T) {
	tests := []struct {
		name      string
		dwell     time.Duration
		minDwell  time.Duration
		wantStops int
	}{
		{"dwell well over threshold", 10 * time.Minute, 2 * time.Minute, 1},
		{"dwell exactly at threshold", 2 * time.Minute, 2 * time.Minute, 1},
		{"dwell just under threshold", 90 * time.Second, 2 * time.Minute, 0},
		{"threshold relaxed to admit a short stop", 90 * time.Second, 30 * time.Second, 1},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := DefaultConfig()
			cfg.StopMinDuration = tt.minDwell

			// Drive in, sit still for `dwell`, drive off.
			specs := []sampleSpec{
				{0, 0},
				{30 * time.Second, 400},
			}
			stopStart := 60 * time.Second
			for at := time.Duration(0); at <= tt.dwell; at += 30 * time.Second {
				specs = append(specs, sampleSpec{stopStart + at, 800})
			}
			specs = append(specs,
				sampleSpec{stopStart + tt.dwell + 30*time.Second, 1200},
				sampleSpec{stopStart + tt.dwell + 60*time.Second, 1600},
			)

			got := Detect(testVehicle, samples(specs...), cfg)
			if len(got.Stops) != tt.wantStops {
				t.Errorf("found %d stops, want %d", len(got.Stops), tt.wantStops)
			}
		})
	}
}

// The anchor must not drift. A vehicle creeping forward a few metres per sample
// would stay inside a *running centroid* forever and read as parked, which is
// why the cluster anchors on its first sample.
func TestDetectDoesNotTreatSlowCreepAsAStop(t *testing.T) {
	cfg := DefaultConfig() // 50m radius

	var specs []sampleSpec
	// 20m per sample for 20 samples = 400m travelled over 10 minutes.
	for i := 0; i <= 20; i++ {
		specs = append(specs, sampleSpec{time.Duration(i) * 30 * time.Second, float64(i) * 20})
	}

	got := Detect(testVehicle, samples(specs...), cfg)

	for _, s := range got.Stops {
		t.Errorf("a vehicle covering 400m was reported stopped at %v", s.ArrivedAt)
	}
}

func TestDetectSplitsTripsAtStops(t *testing.T) {
	cfg := DefaultConfig()

	specs := []sampleSpec{
		// Trip one.
		{0, 0}, {30 * time.Second, 400}, {60 * time.Second, 800},
	}
	// Stop for 5 minutes.
	for at := time.Duration(0); at <= 5*time.Minute; at += 30 * time.Second {
		specs = append(specs, sampleSpec{90*time.Second + at, 1000})
	}
	// Trip two.
	specs = append(specs,
		sampleSpec{7 * time.Minute, 1400},
		sampleSpec{7*time.Minute + 30*time.Second, 1800},
		sampleSpec{8 * time.Minute, 2200},
	)

	got := Detect(testVehicle, samples(specs...), cfg)

	if len(got.Stops) != 1 {
		t.Fatalf("found %d stops, want 1", len(got.Stops))
	}
	if len(got.Trips) != 2 {
		t.Fatalf("found %d trips, want 2 (one either side of the stop)", len(got.Trips))
	}
	if !got.Trips[0].EndedAt.Before(got.Trips[1].StartedAt) {
		t.Error("trips overlap; the first must end before the second begins")
	}
	for i, tr := range got.Trips {
		if tr.DistanceM <= 0 {
			t.Errorf("trip %d has distance %v, want a positive distance", i, tr.DistanceM)
		}
	}
}

// A coverage or power gap must break the trip. Drawing a straight line across
// it would invent distance the vehicle never travelled.
func TestDetectSplitsTripsAtCoverageGaps(t *testing.T) {
	cfg := DefaultConfig() // 10 minute gap threshold

	got := Detect(testVehicle, samples(
		sampleSpec{0, 0},
		sampleSpec{30 * time.Second, 400},
		sampleSpec{60 * time.Second, 800},
		// 30 minutes of silence — device off or out of coverage.
		sampleSpec{31 * time.Minute, 40000},
		sampleSpec{31*time.Minute + 30*time.Second, 40400},
		sampleSpec{32 * time.Minute, 40800},
	), cfg)

	if len(got.Trips) != 2 {
		t.Fatalf("found %d trips, want 2 (split at the gap)", len(got.Trips))
	}
	// The 40km jump must not appear in either trip's distance.
	for i, tr := range got.Trips {
		if tr.DistanceM > 5000 {
			t.Errorf("trip %d distance %v includes the gap; it should not", i, tr.DistanceM)
		}
	}
}

// A stop still in progress at the end of the window has no known departure.
// Inventing one at the last sample would report a vehicle as having left when
// it may still be sitting there.
func TestDetectLeavesAnOngoingStopOpen(t *testing.T) {
	cfg := DefaultConfig()

	var specs []sampleSpec
	specs = append(specs, sampleSpec{0, 0}, sampleSpec{30 * time.Second, 400})
	for at := time.Duration(0); at <= 10*time.Minute; at += 30 * time.Second {
		specs = append(specs, sampleSpec{60*time.Second + at, 800})
	}

	got := Detect(testVehicle, samples(specs...), cfg)

	if len(got.Stops) != 1 {
		t.Fatalf("found %d stops, want 1", len(got.Stops))
	}
	if got.Stops[0].DepartedAt != nil {
		t.Errorf("departed_at = %v, want nil for a stop still in progress", got.Stops[0].DepartedAt)
	}
}

func TestDetectHandlesDegenerateInput(t *testing.T) {
	cfg := DefaultConfig()

	tests := []struct {
		name    string
		samples []store.Sample
	}{
		{"no samples", nil},
		{"empty slice", []store.Sample{}},
		{"a single sample", samples(sampleSpec{0, 0})},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := Detect(testVehicle, tt.samples, cfg)
			if len(got.Trips) != 0 || len(got.Stops) != 0 {
				t.Errorf("got %d trips and %d stops, want none", len(got.Trips), len(got.Stops))
			}
			// Non-nil slices so callers and JSON encoders see [] not null.
			if got.Trips == nil || got.Stops == nil {
				t.Error("result slices must be non-nil")
			}
		})
	}
}

// Determinism matters because derivation replaces a window on every run. If the
// same input produced different boundaries, every pass would churn the data.
func TestDetectIsDeterministic(t *testing.T) {
	cfg := DefaultConfig()

	specs := []sampleSpec{{0, 0}, {30 * time.Second, 400}, {60 * time.Second, 800}}
	for at := time.Duration(0); at <= 5*time.Minute; at += 30 * time.Second {
		specs = append(specs, sampleSpec{90*time.Second + at, 1000})
	}
	specs = append(specs, sampleSpec{7 * time.Minute, 1400}, sampleSpec{8 * time.Minute, 1800})

	a := Detect(testVehicle, samples(specs...), cfg)
	b := Detect(testVehicle, samples(specs...), cfg)

	if len(a.Trips) != len(b.Trips) || len(a.Stops) != len(b.Stops) {
		t.Fatalf("counts differ between runs: %d/%d vs %d/%d",
			len(a.Trips), len(a.Stops), len(b.Trips), len(b.Stops))
	}
	for i := range a.Stops {
		if !a.Stops[i].ArrivedAt.Equal(b.Stops[i].ArrivedAt) {
			t.Errorf("stop %d arrived_at differs between runs", i)
		}
	}
	for i := range a.Trips {
		if !a.Trips[i].StartedAt.Equal(b.Trips[i].StartedAt) ||
			math.Abs(a.Trips[i].DistanceM-b.Trips[i].DistanceM) > 1e-9 {
			t.Errorf("trip %d differs between runs", i)
		}
	}
}

func TestDistanceM(t *testing.T) {
	tests := []struct {
		name           string
		lat1, lon1     float64
		lat2, lon2     float64
		wantM, toleran float64
	}{
		{"identical points", 49.28, -123.12, 49.28, -123.12, 0, 0.001},
		// Reference values, independent of the pointAt helper: that helper uses
		// the equatorial degree length and is only meant for spacing samples
		// roughly, not for asserting distances to the metre.
		{"one degree of latitude at the equator", 0, 0, 1, 0, 111_195, 100},
		{"a hundredth of a degree of latitude", 0, 0, 0.01, 0, 1111.95, 1},
		{"one degree of longitude at the equator", 0, 0, 0, 1, 111_195, 100},
		// Longitude lines converge toward the poles, so the same angular step
		// spans far less ground at 60 degrees north — half, by cos(60).
		{"one degree of longitude at 60 north", 60, 0, 60, 1, 55_597, 100},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := distanceM(tt.lat1, tt.lon1, tt.lat2, tt.lon2)
			if math.Abs(got-tt.wantM) > tt.toleran {
				t.Errorf("distance = %v, want %v (+/- %v)", got, tt.wantM, tt.toleran)
			}
		})
	}
}

// A stop must be linked to the journey that arrived at it.
//
// Regression test: the original condition asked whether the stop's arrival fell
// *inside* a trip's span. Trips are the movement between stops, so that is
// never true, and every trip_id came out nil while the code read plausibly.
func TestDetectLinksStopsToTheArrivingTrip(t *testing.T) {
	cfg := DefaultConfig()

	specs := []sampleSpec{{0, 0}, {30 * time.Second, 400}, {60 * time.Second, 800}}
	// First stop.
	for at := time.Duration(0); at <= 5*time.Minute; at += 30 * time.Second {
		specs = append(specs, sampleSpec{90*time.Second + at, 1000})
	}
	// Drive on.
	specs = append(specs,
		sampleSpec{7 * time.Minute, 1400},
		sampleSpec{7*time.Minute + 30*time.Second, 1800})
	// Second stop.
	for at := time.Duration(0); at <= 5*time.Minute; at += 30 * time.Second {
		specs = append(specs, sampleSpec{8*time.Minute + at, 2000})
	}

	got := Detect(testVehicle, samples(specs...), cfg)

	if len(got.Stops) != 2 {
		t.Fatalf("found %d stops, want 2", len(got.Stops))
	}
	if len(got.Trips) < 2 {
		t.Fatalf("found %d trips, want at least 2", len(got.Trips))
	}

	for i, s := range got.Stops {
		if s.TripID == nil {
			t.Errorf("stop %d has no arriving trip; both stops here follow a journey", i)
			continue
		}

		var linked *store.Trip
		for j := range got.Trips {
			if got.Trips[j].ID == *s.TripID {
				linked = &got.Trips[j]
				break
			}
		}
		if linked == nil {
			t.Errorf("stop %d references a trip that is not in the result", i)
			continue
		}
		if linked.EndedAt == nil || linked.EndedAt.After(s.ArrivedAt) {
			t.Errorf("stop %d is linked to a trip that had not ended when it began", i)
		}
	}

	// Each stop should follow its own trip, not share one.
	if *got.Stops[0].TripID == *got.Stops[1].TripID {
		t.Error("both stops linked to the same trip; each follows a separate journey")
	}
}

// ---------------------------------------------------------------------------
// Input gates (ADR-012)
//
// These are the regression tests for the +20.3 s systematic bias measured on
// 2026-11-12 over 68 matched pairs. The cause was not a threshold: both
// detectors already reported arrival as the anchor sample's own timestamp with
// the same 50 m radius, so they should have agreed exactly. They disagreed
// because the device filtered its input and the server did not, and so the
// server anchored on samples the device had already discarded.
// ---------------------------------------------------------------------------

// A vehicle decelerating into a parking spot is inside the stop radius before
// it has stopped. Arrival is where it came to rest, not where it entered the
// radius still doing 8 m/s.
//
// This is the bias in miniature: against the ungated detector every sample
// below is within radius of the first one, so the anchor was t=0 and arrival
// was reported 40 s before the vehicle actually stopped.
func TestDetectWillNotAnchorAStopOnAMovingSample(t *testing.T) {
	cfg := DefaultConfig()

	got := Detect(testVehicle, gatedSamples(
		gatedSpec{offset: 0, speedMps: f32(8)},                                   // arriving
		gatedSpec{offset: 20 * time.Second, speedMps: f32(3)},                    // braking
		gatedSpec{offset: 40 * time.Second, speedMps: f32(0)},                    // stopped: arrival
		gatedSpec{offset: 100 * time.Second, speedMps: f32(0)},                   //
		gatedSpec{offset: 200 * time.Second, speedMps: f32(0)},                   //
		gatedSpec{offset: 260 * time.Second, speedMps: f32(9), metresNorth: 800}, // leaves
	), cfg)

	if len(got.Stops) != 1 {
		t.Fatalf("found %d stops, want 1", len(got.Stops))
	}
	want := base.Add(40 * time.Second)
	if !got.Stops[0].ArrivedAt.Equal(want) {
		t.Errorf("arrived_at = %v, want %v (the first stationary sample, not the first in-radius one)",
			got.Stops[0].ArrivedAt, want)
	}
}

// A fix accurate to 300 m cannot be placed inside a 50 m radius, so it must not
// define where or when the stop began. The device drops such fixes outright;
// before ADR-012 the server happily anchored on them.
func TestDetectIgnoresSamplesTooInaccurateToPlace(t *testing.T) {
	cfg := DefaultConfig()

	got := Detect(testVehicle, gatedSamples(
		gatedSpec{offset: 0, speedMps: f32(0), accuracyM: f32(300)},
		gatedSpec{offset: 30 * time.Second, speedMps: f32(0), accuracyM: f32(10)},
		gatedSpec{offset: 120 * time.Second, speedMps: f32(0), accuracyM: f32(10)},
		gatedSpec{offset: 200 * time.Second, speedMps: f32(0), accuracyM: f32(10)},
		gatedSpec{offset: 260 * time.Second, speedMps: f32(9), accuracyM: f32(10), metresNorth: 800},
	), cfg)

	if len(got.Stops) != 1 {
		t.Fatalf("found %d stops, want 1", len(got.Stops))
	}
	want := base.Add(30 * time.Second)
	if !got.Stops[0].ArrivedAt.Equal(want) {
		t.Errorf("arrived_at = %v, want %v (the 300 m fix must not anchor a 50 m cluster)",
			got.Stops[0].ArrivedAt, want)
	}
}

// A deliberate consequence, recorded so it is not mistaken for a regression: a
// vehicle creeping through a car park never comes to rest, so it no longer
// produces a stop even though every sample stays inside the radius for well
// over the dwell threshold. The ungated detector called this a stop.
// Distinct from TestDetectDoesNotTreatSlowCreepAsAStop above, which covers a
// creep that leaves the radius and is caught by geometry alone. This one never
// leaves it, so only the speed gate can reject it.
func TestDetectDoesNotCallAnInRadiusCreepAStop(t *testing.T) {
	cfg := DefaultConfig()

	var specs []gatedSpec
	for i := 0; i <= 10; i++ {
		specs = append(specs, gatedSpec{
			offset:      time.Duration(i) * 30 * time.Second,
			metresNorth: float64(i) * 2, // 2 m per 30 s, never leaves the radius
			speedMps:    f32(2),         // ...but always moving
		})
	}

	if got := Detect(testVehicle, gatedSamples(specs...), cfg); len(got.Stops) != 0 {
		t.Errorf("found %d stops, want 0: every sample reported movement", len(got.Stops))
	}
}

// The gate boundaries, and the nil handling that has to mirror the device's.
// Both gates accept nil: "not reported" is not evidence of a bad fix, and
// rejecting it would stop a platform that never reports these fields from ever
// recording anything.
func TestInputGateBoundaries(t *testing.T) {
	cfg := DefaultConfig() // StillSpeedMps 1, MaxAccuracyM 50

	t.Run("stationary", func(t *testing.T) {
		tests := []struct {
			name  string
			speed *float32
			want  bool
		}{
			{"nil speed counts as stationary", nil, true},
			{"zero", f32(0), true},
			{"exactly at the threshold", f32(1), true},
			{"just above the threshold", f32(1.01), false},
			{"driving", f32(11.12), false}, // the fastest sample seen anchoring a real stop
		}
		for _, tt := range tests {
			t.Run(tt.name, func(t *testing.T) {
				got := stationary(store.Sample{SpeedMPS: tt.speed}, cfg)
				if got != tt.want {
					t.Errorf("stationary(%v) = %v, want %v", tt.speed, got, tt.want)
				}
			})
		}
	})

	t.Run("usableForStops", func(t *testing.T) {
		tests := []struct {
			name     string
			accuracy *float32
			want     int
		}{
			{"nil accuracy is kept", nil, 1},
			{"exactly at the threshold", f32(50), 1},
			{"just above the threshold", f32(50.01), 0},
			{"the worst fix in the corpus", f32(373), 0},
		}
		for _, tt := range tests {
			t.Run(tt.name, func(t *testing.T) {
				in := []store.Sample{{AccuracyM: tt.accuracy}}
				if got := len(usableForStops(in, cfg)); got != tt.want {
					t.Errorf("kept %d samples, want %d", got, tt.want)
				}
			})
		}
	})
}

// Trips deliberately read the unfiltered stream, so a low-accuracy sample still
// contributes to distance even though it cannot anchor a stop. Pinned because
// it is a judgement call rather than an oversight: dropping it from a distance
// sum is a separate question, and changing it would move every trip distance.
func TestTripsStillSeeSamplesThatStopDetectionIgnores(t *testing.T) {
	cfg := DefaultConfig()

	withJunk := Detect(testVehicle, gatedSamples(
		gatedSpec{offset: 0, speedMps: f32(9), accuracyM: f32(10)},
		gatedSpec{offset: 30 * time.Second, speedMps: f32(9), accuracyM: f32(300), metresNorth: 400},
		gatedSpec{offset: 60 * time.Second, speedMps: f32(9), accuracyM: f32(10), metresNorth: 800},
	), cfg)

	if len(withJunk.Trips) != 1 {
		t.Fatalf("found %d trips, want 1", len(withJunk.Trips))
	}
	// All three samples contribute: ~800 m end to end, not the ~400 m that
	// skipping the middle one would give.
	if d := withJunk.Trips[0].DistanceM; d < 700 || d > 900 {
		t.Errorf("distance = %.0f m, want ~800 m (the inaccurate sample still counts for trips)", d)
	}
}
