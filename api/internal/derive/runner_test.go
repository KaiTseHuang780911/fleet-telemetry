package derive

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// fakeDeriveStore satisfies the Store interface the runner declares, so the
// pass can be exercised without Postgres.
//
// The interface is declared in the consumer (runner.go) rather than beside the
// implementation — a Go habit worth knowing if you are coming from C#, where
// the interface would usually live next to the concrete class. Declaring it
// where it is used means a test double only has to implement the five methods
// this one caller needs, not everything the real store can do.
type fakeDeriveStore struct {
	vehicle uuid.UUID
	samples []store.Sample

	// Captured from ReplaceDerived: what the pass decided to persist.
	derivedTrips []store.Trip
	derivedStops []store.StopEvent
}

func (f *fakeDeriveStore) VehiclesWithPositionsIn(context.Context, time.Time, time.Time) ([]uuid.UUID, error) {
	return []uuid.UUID{f.vehicle}, nil
}

func (f *fakeDeriveStore) SamplesForDerivation(context.Context, uuid.UUID, time.Time, time.Time) ([]store.Sample, error) {
	return f.samples, nil
}

func (f *fakeDeriveStore) ListStopEvents(context.Context, uuid.UUID, time.Time, time.Time, string) ([]store.StopEvent, error) {
	return nil, nil
}

func (f *fakeDeriveStore) ReplaceDerived(_ context.Context, _ uuid.UUID, _, _ time.Time, trips []store.Trip, stops []store.StopEvent) error {
	f.derivedTrips = trips
	f.derivedStops = stops
	return nil
}

func (f *fakeDeriveStore) ReplaceStopEventMatches(context.Context, uuid.UUID, time.Time, time.Time, []store.StopEventMatch) error {
	return nil
}

// ADR-013 point 4, through the real pass rather than through Detect directly.
//
// The freshness rule only does anything in production if the runner actually
// tells the detector where the window ends, and nothing else checks that. A
// refactor that drops WithWindowEnd from runVehicle leaves every stale stop
// open again and no unit test of Detect would notice.
func TestRunnerTellsTheDetectorWhereTheWindowEnds(t *testing.T) {
	// Parked from base to base+5m, then silence to the end of the window.
	samples := gatedSamples(parkedSpecs(0, 300*time.Second, 30*time.Second, 0)...)

	tests := []struct {
		name      string
		windowEnd time.Duration // offset from base
		want      []wantStop
	}{
		{
			name:      "evidence still fresh when the window closes, so the stop stays open",
			windowEnd: 300*time.Second + 2*time.Minute,
			want:      []wantStop{{0, nil}},
		},
		{
			// The live case: a derivation pass whose window ends now, over a
			// vehicle last seen a day ago.
			name:      "evidence a day old when the window closes, so the stop is closed at it",
			windowEnd: 24 * time.Hour,
			want:      []wantStop{{0, dur(300 * time.Second)}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fs := &fakeDeriveStore{vehicle: testVehicle, samples: samples}
			r := NewRunner(fs, DefaultConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)))

			sum, err := r.Run(context.Background(), base, base.Add(tt.windowEnd))
			if err != nil {
				t.Fatalf("Run: %v", err)
			}
			if sum.Vehicles != 1 {
				t.Fatalf("summary covered %d vehicles, want 1", sum.Vehicles)
			}

			assertStops(t, fs.derivedStops, tt.want)
		})
	}
}
