// Package derive reconstructs trips and stop events from a vehicle's position
// stream, and reconciles them against what the device reported for itself.
//
// Derivation recomputes a whole time window rather than reacting to readings as
// they arrive. That is not a simplification — it is required. A device coming
// out of a signal dead zone delivers hours of backlogged readings at once, so a
// streaming detector would already have closed trips covering that period and
// then be handed the evidence afterwards. Recomputation is also idempotent,
// which makes retrying it free and testing it possible.
//
// Everything in this file is pure: samples in, events out, no database and no
// clock. The store layer handles persistence, and Reconcile compares the two
// sources. See ADR-004.
package derive

import (
	"math"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

const earthRadiusM = 6_371_000

// Config holds the detection thresholds.
//
// These are untuned starting values, not measured ones. Real tuning needs real
// traces, and until then honest defaults with a knob beat confident-looking
// constants. Every one is overridable by environment variable.
type Config struct {
	// StopRadiusM: samples staying within this distance of the cluster's anchor
	// count as the same stop. Wide enough to absorb GPS noise while parked
	// (which is several metres even with a clear sky), narrow enough not to
	// swallow a slow crawl through a car park.
	StopRadiusM float64

	// StopMinDuration: how long the vehicle must stay inside StopRadiusM before
	// it counts as stopped. Filters out traffic lights, which would otherwise
	// dominate the stop count and drown the deliveries you care about.
	StopMinDuration time.Duration

	// TripGapDuration: a gap between consecutive samples longer than this ends
	// the trip. The device was off, out of battery, or out of coverage, and
	// pretending the vehicle travelled in a straight line across the gap would
	// invent distance that never happened.
	TripGapDuration time.Duration

	// StopMaxGap: a gap between consecutive usable samples longer than this
	// ends the stop, at the earlier sample. Fixes after the gap start a fresh
	// candidate.
	//
	// The mirror of TripGapDuration, and it exists because its absence was
	// measured. Without it the cluster loop advanced on distance alone, so a
	// device that went quiet and came back inside the radius had the whole
	// silence absorbed into the dwell: a 380.4 h derived stop, and a 232.6 h
	// stop that appeared on BOTH detectors to the millisecond, where the
	// vehicle was observed twice a fortnight apart and everything between was
	// assumed. Inventing distance was already forbidden; this forbids inventing
	// presence. See ADR-013.
	//
	// Equal to TripGapDuration by default but a separate knob, because the two
	// answer different questions — "may I draw a line across this?" versus "do
	// I still have evidence the vehicle is here?" — and fusing them would mean
	// a future change to one silently moving the other.
	//
	// MUST equal the device's maxGapMs in mobile/src/stops/detect.ts. It joins
	// the four gates ADR-012 requires to match by construction; a rule applied
	// to one side only manufactures disagreement that measures nothing.
	StopMaxGap time.Duration

	// StopAbandonAfter: how long the server may hear NOTHING AT ALL from a
	// device before an open stop is closed at its last observed fix.
	//
	// A different question from StopMaxGap and deliberately a different
	// constant. StopMaxGap asks "is there a hole in the evidence I hold?" —
	// both samples exist, so the gap is a fact. This asks "have I given up on
	// hearing from this device?", which is a judgement, and answering it with
	// ten minutes invents a departure every time the offline queue backs up.
	//
	// Measured against the newest received_at, never recorded_at: the question
	// is about the server's receiving, not the device's recording, and a
	// drained backlog carries hours-old recorded_at while proving the device is
	// very much alive. See ADR-013's 2026-12-11 amendment.
	StopAbandonAfter time.Duration

	// MatchMaxTimeDelta / MatchMaxDistance: how far apart a client-reported and
	// a server-derived stop may be while still being considered the same event.
	MatchMaxTimeDelta time.Duration
	MatchMaxDistance  float64

	// StillSpeedMps: at or below this speed a sample counts as stationary, and
	// only a stationary sample may anchor a stop.
	//
	// This exists because its absence was measured. Without it the anchor was
	// whichever sample first fell within StopRadiusM of the parking spot —
	// including one taken while still decelerating — so arrived_at could be
	// stamped on a fix recorded at 11.1 m/s (40 km/h). The device, which has
	// always had this gate, waited for the vehicle to actually stop, and the
	// two sources therefore disagreed by +20.3 s on average over 68 pairs with
	// 51 of 53 non-zero deltas pointing the same way. See ADR-012.
	StillSpeedMps float64

	// MaxAccuracyM: samples with a worse reported accuracy are ignored by stop
	// detection entirely.
	//
	// A fix accurate to 373 m — the worst in the corpus — cannot distinguish
	// "parked" from "moved three blocks", so feeding it to a 50 m radius test
	// produces confident nonsense in both directions. Dropping it costs little:
	// 5.1 % of samples, and a stop is defined by minutes while fixes arrive
	// seconds apart.
	MaxAccuracyM float64
}

// DefaultConfig returns the starting thresholds. See Config for the reasoning.
//
// StopRadiusM, StopMinDuration, StillSpeedMps and MaxAccuracyM deliberately
// equal the device's own thresholds in mobile/src/stops/detect.ts. The point of
// running two detectors is comparing how they cluster the same evidence, so any
// difference in what counts as usable evidence manufactures disagreement that
// says nothing about either detector's quality. That is not hypothetical: these
// four matching is what ADR-012 is about.
func DefaultConfig() Config {
	return Config{
		StopRadiusM:       50,
		StopMinDuration:   120 * time.Second,
		TripGapDuration:   10 * time.Minute,
		StopMaxGap:        10 * time.Minute,
		StopAbandonAfter:  24 * time.Hour,
		MatchMaxTimeDelta: 120 * time.Second,
		MatchMaxDistance:  100,
		StillSpeedMps:     1,
		MaxAccuracyM:      50,
	}
}

// Result is one vehicle's derived view of a window.
type Result struct {
	Trips []store.Trip
	Stops []store.StopEvent
}

// DetectOption customises one Detect call.
//
// Variadic options rather than a fourth parameter because windowEnd is the
// only per-run value Detect needs and fifteen existing call sites do not supply
// it — none of them is testing freshness, so forcing a mechanical edit through
// all of them would add diff noise and no meaning. Same idiom as
// api.WithDatabaseName; see the note there for why Go reaches for this.
type DetectOption func(*detectOptions)

type detectOptions struct {
	// windowEnd is when the derivation window stops, which is what decides
	// whether a cluster running to the last sample is still open or merely
	// stale. Zero means "unknown": callers that do not supply it get the
	// pre-ADR-013 behaviour, where reaching the last sample is enough to leave
	// a stop open.
	windowEnd time.Time
}

// WithWindowEnd tells Detect when the derivation window ends, so a stop whose
// last evidence is older than StopMaxGap can be closed rather than left open
// forever. See ADR-013.
func WithWindowEnd(t time.Time) DetectOption {
	return func(o *detectOptions) { o.windowEnd = t }
}

// Detect reconstructs trips and stops from samples ordered by recorded_at.
//
// The shape is a single pass that groups consecutive samples into stop
// clusters, then treats whatever lies between stops as movement.
func Detect(vehicleID uuid.UUID, samples []store.Sample, cfg Config, opts ...DetectOption) Result {
	var o detectOptions
	for _, opt := range opts {
		opt(&o)
	}
	out := Result{Trips: []store.Trip{}, Stops: []store.StopEvent{}}
	if len(samples) < 2 {
		// A single sample says where a vehicle was, never that it went
		// anywhere or stayed put for any length of time.
		return out
	}

	stops := detectStops(vehicleID, samples, cfg, o.windowEnd)
	trips := detectTrips(vehicleID, samples, stops, cfg)

	// Attach each stop to the trip that arrived at it: the latest trip ending
	// at or before the stop began.
	//
	// Note what this cannot be. Trips are the movement spans *between* stops,
	// so a stop's arrival never falls inside a trip's span — an earlier version
	// tested exactly that and consequently left every trip_id nil while looking
	// entirely reasonable. The link that means something is "the journey that
	// brought the vehicle here".
	//
	// A stop with no preceding trip keeps a nil trip_id. That is the honest
	// answer for the first stop in a window, where the arriving journey
	// happened before the data begins.
	for i := range stops {
		var best *store.Trip
		for j := range trips {
			endsAt := trips[j].EndedAt
			if endsAt == nil || endsAt.After(stops[i].ArrivedAt) {
				continue
			}
			if best == nil || endsAt.After(*best.EndedAt) {
				best = &trips[j]
			}
		}
		if best != nil {
			id := best.ID
			stops[i].TripID = &id
		}
	}

	out.Stops = stops
	out.Trips = trips
	return out
}

// detectStops groups consecutive samples that stay within StopRadiusM of the
// cluster anchor for at least StopMinDuration.
//
// The anchor is the first sample of the cluster rather than a running centroid.
// A centroid drifts: each new sample pulls it slightly, so a vehicle creeping
// forward can stay "within radius" indefinitely and a slow crawl reads as a
// stop. A fixed anchor cannot drift.
//
// windowEnd is when the derivation window closes, or the zero Time when the
// caller did not say. It only decides whether a cluster running to the last
// sample is still open or abandoned. See ADR-013.
func detectStops(vehicleID uuid.UUID, samples []store.Sample, cfg Config, windowEnd time.Time) []store.StopEvent {
	stops := []store.StopEvent{}

	// Read BEFORE the accuracy gate, which is the opposite of everything below
	// and is the point. The abandon horizon asks "have I heard from this device
	// at all?", and a 300 m fix cannot place the vehicle but is still the device
	// making contact. The gap rule asks about placement and so reads usable
	// samples only; this asks about contact and so reads every delivery.
	newestReceived := newestReceivedAt(samples)

	// Gate the input before clustering, not after. A sample too imprecise to
	// place inside a 50 m radius must not influence the dwell window either,
	// and dropping it here means every index below refers to usable evidence
	// only — including the j < len(samples) test that decides whether a stop is
	// still open.
	//
	// Trips are deliberately left reading the unfiltered stream: a low-accuracy
	// fix still says the vehicle was somewhere, and removing it from a distance
	// sum is a separate question from whether it can anchor a stop.
	samples = usableForStops(samples, cfg)

	i := 0
	for i < len(samples) {
		// Only a stationary sample may anchor a stop. Anchoring on a moving one
		// starts the dwell window before the vehicle arrived, which both
		// back-dates arrived_at and inflates the dwell by the time spent
		// covering the last few dozen metres.
		if !stationary(samples[i], cfg) {
			i++
			continue
		}

		anchor := samples[i]
		j := i + 1

		// Two tests, not one. Distance says the vehicle is still in the same
		// place; the gap test says we are still being told so. Without the
		// second, a silence between two usable samples inside the radius was
		// absorbed into the dwell — a device quiet for 207.9 h came back 3 m
		// from its anchor and the whole fortnight became one stop. The gap is
		// measured between consecutive *usable* samples because that is the
		// stream clustering reads: a fix too imprecise to place inside a 50 m
		// radius is not evidence the vehicle is still there either. ADR-013.
		for j < len(samples) &&
			samples[j].RecordedAt.Sub(samples[j-1].RecordedAt) <= cfg.StopMaxGap &&
			distanceM(anchor.Lat, anchor.Lon, samples[j].Lat, samples[j].Lon) <= cfg.StopRadiusM {
			j++
		}

		// samples[i:j] all sit within the radius of the anchor.
		last := samples[j-1]
		dwell := last.RecordedAt.Sub(anchor.RecordedAt)

		if dwell >= cfg.StopMinDuration {
			departed := last.RecordedAt

			// The cluster ran to the end of the window, so the vehicle may
			// still be there. Leaving departed_at nil says "not known to have
			// left" rather than inventing a departure at the last sample —
			// until the server has given up on hearing from the device at all,
			// which is what closed two live stops anchored to 40-day-old fixes.
			//
			// Measured on received_at, never on recorded_at. recorded_at
			// falling behind the server's clock means "evidence has not
			// arrived yet", not "nothing happened": the offline queue drains
			// hours-old readings in one batch, and a verified ~90-minute
			// transport failure would otherwise have stamped an invented
			// departure on every pass for its whole duration.
			//
			// Three ways this declines to close a stop, all deliberate:
			//   - a zero windowEnd, meaning the caller did not say when the
			//     window ends, which keeps the pre-ADR-013 answer;
			//   - a zero newestReceived, meaning nothing said when the
			//     evidence arrived. Reading the zero value literally measures
			//     the horizon from year 1 and closes every open stop in the
			//     fleet, so the defect would re-enter through the data layer;
			//   - exactly StopAbandonAfter, which has not passed it. Inclusive,
			//     consistent with the dwell and gap boundaries.
			//
			// See ADR-013's 2026-12-11 amendment.
			abandoned := !windowEnd.IsZero() && !newestReceived.IsZero() &&
				windowEnd.Sub(newestReceived) > cfg.StopAbandonAfter

			var departedAt *time.Time
			if j < len(samples) || abandoned {
				departedAt = &departed
			}

			stops = append(stops, store.StopEvent{
				ID:         uuid.New(),
				VehicleID:  vehicleID,
				Source:     store.SourceDerived,
				ArrivedAt:  anchor.RecordedAt,
				DepartedAt: departedAt,
				Lat:        anchor.Lat,
				Lon:        anchor.Lon,
			})
			i = j
			continue
		}

		// Not a stop. Advance by one rather than to j: a cluster that was too
		// short starting here may still be long enough starting one sample
		// later, and skipping ahead would miss it.
		i++
	}

	return stops
}

// newestReceivedAt is the most recent time the server stored any of these
// samples, or the zero Time when none of them says.
//
// Deliberately takes every sample, including ones usableForStops rejects: the
// abandon horizon asks whether the device is in contact, not whether it is
// placeable. A zero ReceivedAt simply loses the max comparison, so a window
// where nothing carries the field returns zero and nothing is abandoned.
//
// Scoped to the window Detect was given, not the vehicle's whole history, which
// is why DERIVE_LOOKBACK_MS must be at least StopAbandonAfter. The true answer
// would need a max(received_at) query and an interface change for a case this
// does not reach. See ADR-013.
func newestReceivedAt(samples []store.Sample) time.Time {
	var newest time.Time
	for _, s := range samples {
		if s.ReceivedAt.After(newest) {
			newest = s.ReceivedAt
		}
	}
	return newest
}

// usableForStops drops samples too imprecise to take part in stop detection.
//
// A nil accuracy is kept. "The device did not report accuracy" is not evidence
// of a bad fix, and rejecting it would discard every sample from a platform
// that never reports the field — the same reasoning as the nil speed below, and
// the same as the device applies in detect.ts.
func usableForStops(samples []store.Sample, cfg Config) []store.Sample {
	out := make([]store.Sample, 0, len(samples))
	for _, s := range samples {
		if s.AccuracyM != nil && float64(*s.AccuracyM) > cfg.MaxAccuracyM {
			continue
		}
		out = append(out, s)
	}
	return out
}

// stationary reports whether a sample says the vehicle was not moving.
//
// A nil speed counts as stationary. That looks wrong next to the rule that a
// missing speed must never be stored as zero, but the two serve different ends:
// storage must not invent data, whereas here the radius test is what actually
// decides, and treating "unknown" as "moving" would stop a device that never
// reports speed from ever recording a stop. Mirrors isStationary in detect.ts.
func stationary(s store.Sample, cfg Config) bool {
	return s.SpeedMPS == nil || float64(*s.SpeedMPS) <= cfg.StillSpeedMps
}

// detectTrips treats the spans between stops as movement, splitting further
// wherever the sample gap exceeds TripGapDuration.
func detectTrips(vehicleID uuid.UUID, samples []store.Sample, stops []store.StopEvent, cfg Config) []store.Trip {
	trips := []store.Trip{}

	// A sample is "parked" if it falls inside any detected stop's span.
	parked := make([]bool, len(samples))
	for _, s := range stops {
		// An open stop has no departure, so it extends to the end of the data.
		end := samples[len(samples)-1].RecordedAt
		if s.DepartedAt != nil {
			end = *s.DepartedAt
		}
		for i := range samples {
			t := samples[i].RecordedAt
			if !t.Before(s.ArrivedAt) && !t.After(end) {
				parked[i] = true
			}
		}
	}

	var (
		current   []store.Sample
		flush     func()
		lastStamp time.Time
	)

	flush = func() {
		// Two samples minimum: one point is a location, not a journey.
		if len(current) < 2 {
			current = nil
			return
		}
		distance := 0.0
		for k := 1; k < len(current); k++ {
			distance += distanceM(current[k-1].Lat, current[k-1].Lon, current[k].Lat, current[k].Lon)
		}
		ended := current[len(current)-1].RecordedAt
		trips = append(trips, store.Trip{
			ID:        uuid.New(),
			VehicleID: vehicleID,
			Source:    store.SourceDerived,
			StartedAt: current[0].RecordedAt,
			EndedAt:   &ended,
			DistanceM: distance,
		})
		current = nil
	}

	for i, s := range samples {
		if parked[i] {
			flush()
			lastStamp = s.RecordedAt
			continue
		}
		if len(current) > 0 && s.RecordedAt.Sub(lastStamp) > cfg.TripGapDuration {
			// Coverage or power gap. End the trip here rather than drawing a
			// straight line across whatever happened in between.
			flush()
		}
		current = append(current, s)
		lastStamp = s.RecordedAt
	}
	flush()

	return trips
}

// distanceM is the great-circle distance in metres.
//
// Spherical, not ellipsoidal. The error is well under a metre at these
// distances, and GPS accuracy is several metres — precision beyond the sensor's
// is false precision.
func distanceM(lat1, lon1, lat2, lon2 float64) float64 {
	p1 := lat1 * math.Pi / 180
	p2 := lat2 * math.Pi / 180
	dPhi := p2 - p1
	dLambda := (lon2 - lon1) * math.Pi / 180

	h := math.Sin(dPhi/2)*math.Sin(dPhi/2) +
		math.Cos(p1)*math.Cos(p2)*math.Sin(dLambda/2)*math.Sin(dLambda/2)
	return 2 * earthRadiusM * math.Asin(math.Min(1, math.Sqrt(h)))
}
