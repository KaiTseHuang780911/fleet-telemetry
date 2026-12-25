package store

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

// The backstop's judgment, ADR-014 §6, with no database in sight.
//
// These are the decisions worth getting right: which instant a close is stamped
// with, and whether a period is abandoned at all. The SQL that finds the
// candidates is tested separately; this is the part that decides what happens
// to a worker's paid hours.

var declared = time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)

func working(lastMoved, lastReported *time.Time) WorkingVehicle {
	return WorkingVehicle{
		VehicleID:      uuid.MustParse("d499c7b6-ecb3-44cb-8099-736204abbd04"),
		DeclaredAt:     declared,
		LastMovedAt:    lastMoved,
		LastReportedAt: lastReported,
	}
}

func at(h, m int) *time.Time {
	t := declared.Add(time.Duration(h)*time.Hour + time.Duration(m)*time.Minute)
	return &t
}

func TestLastEvidenceAnchorsOnMovementNotOnReporting(t *testing.T) {
	// The case ADR-014 §6 was rewritten for: a phone on a kitchen counter,
	// reporting continuously all evening, last actually moved at 10:00.
	w := working(at(2, 0), at(12, 0))

	got := w.LastEvidence()
	if !got.Equal(*at(2, 0)) {
		t.Errorf("last evidence = %v, want the last movement %v", got, *at(2, 0))
	}
	// Anchoring on the last report would close at 20:00 and post a twelve-hour
	// day — the same absurdity as the 232.6 h stop, reached from the opposite
	// direction. That is the entire reason the rule has two triggers.
	if got.Equal(*at(12, 0)) {
		t.Error("last evidence anchored on the last report")
	}
}

func TestLastEvidenceFallsBackToTheDeclaration(t *testing.T) {
	for _, tc := range []struct {
		name string
		w    WorkingVehicle
	}{
		{"never moved, never reported", working(nil, nil)},
		{"reported but never moved", working(nil, at(6, 0))},
		{
			// Should not happen — the query bounds movement at the declaration
			// — but a clock skew or a backfill could produce it, and a close
			// stamped before the period it closes would be read as a period
			// that ran backwards.
			"moved before it declared",
			working(func() *time.Time { t := declared.Add(-time.Hour); return &t }(), nil),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.w.LastEvidence(); !got.Equal(declared) {
				t.Errorf("last evidence = %v, want the declaration %v", got, declared)
			}
		})
	}
}

func TestAbandonedUsesOneHorizonForBothTriggers(t *testing.T) {
	after := DefaultAbandonAfter

	for _, tc := range []struct {
		name string
		w    WorkingVehicle
		now  time.Time
		want bool
	}{
		{
			// Working and driving. The common case, and the one a false
			// positive here would wreck.
			name: "moving recently is not abandoned",
			w:    working(at(7, 30), at(7, 59)),
			now:  declared.Add(8 * time.Hour),
			want: false,
		},
		{
			name: "silent for longer than the horizon is abandoned",
			w:    working(at(1, 0), at(1, 0)),
			now:  declared.Add(10 * time.Hour),
			want: true,
		},
		{
			// The trigger the first draft of the rule could not express. This
			// device has reported every 52 s all day and has not moved since
			// 09:00; "no location AND no movement" would never fire.
			name: "reporting but stationary for longer than the horizon is abandoned",
			w:    working(at(1, 0), at(10, 0)),
			now:  declared.Add(10 * time.Hour),
			want: true,
		},
		{
			// Exactly at the horizon. Stated as >= so the boundary is closed,
			// which makes a sweep on a round schedule deterministic rather than
			// dependent on which side of the second it runs.
			name: "exactly at the horizon is abandoned",
			w:    working(nil, nil),
			now:  declared.Add(after),
			want: true,
		},
		{
			name: "one second short of the horizon is not",
			w:    working(nil, nil),
			now:  declared.Add(after - time.Second),
			want: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.w.Abandoned(tc.now, after); got != tc.want {
				t.Errorf("abandoned = %v, want %v (idle for %v)", got, tc.want, tc.now.Sub(tc.w.LastEvidence()))
			}
		})
	}
}

func TestAbandonEventIsStampedAtLastEvidenceNotAtTheSweep(t *testing.T) {
	w := working(at(2, 0), at(12, 0))

	ev := w.AbandonEvent()

	if ev.Status != StatusOffShift {
		t.Errorf("status = %q, want %q", ev.Status, StatusOffShift)
	}
	// ADR-013's reasoning, reused: the system knows when it last saw the worker
	// and does not know when they stopped, so it records the former and invents
	// nothing. A close stamped at the sweep's own clock would silently pay for
	// every hour between.
	if !ev.RecordedAt.Equal(*at(2, 0)) {
		t.Errorf("recorded_at = %v, want the last evidence %v", ev.RecordedAt, *at(2, 0))
	}
	if ev.Source != SourceServer {
		t.Errorf("source = %q, want %q — a timesheet must not bill this as a claim", ev.Source, SourceServer)
	}
	// The server does not know where the worker was when they stopped working;
	// that is exactly what it failed to observe. Attaching the last fix's
	// coordinates would dress an inference as a sighting.
	if ev.Lat != nil || ev.Lon != nil {
		t.Errorf("position = (%v, %v), want none", ev.Lat, ev.Lon)
	}
}

func TestAbandonEventIDIsDeterministic(t *testing.T) {
	w := working(at(2, 0), at(12, 0))

	first, second := w.AbandonEvent(), w.AbandonEvent()
	if first.ID != second.ID {
		t.Fatalf("ids differ across two calls: %s vs %s", first.ID, second.ID)
	}
	// This is what makes the sweep safe to run twice and safe to run twice at
	// once: the second insert collides on the primary key and the existing
	// ON CONFLICT (id) DO NOTHING absorbs it. No lock, no leader election.
	// ADR-014 §6 expected to need one because it expected an UPDATE.

	// A different closing instant is a different event. Without this a sweep
	// could never correct itself after more evidence arrived late.
	later := working(at(3, 0), at(12, 0))
	if later.AbandonEvent().ID == first.ID {
		t.Error("two different closing instants produced the same id")
	}

	// And a different vehicle is a different event, which is the failure that
	// would be quietest of all: one worker's close silently swallowing
	// everyone else's.
	other := working(at(2, 0), at(12, 0))
	other.VehicleID = uuid.MustParse("11111111-1111-7111-8111-111111111111")
	if other.AbandonEvent().ID == first.ID {
		t.Error("two different vehicles produced the same id")
	}
}

// The movement horizon must exceed the backstop, or "has not moved in 8 hours"
// is unanswerable and the sweep closes every period it looks at. Deferred here
// from 7d, which could not yet name the backstop.
func TestMovementHorizonExceedsTheBackstop(t *testing.T) {
	if DefaultMovementHorizon <= DefaultAbandonAfter {
		t.Fatalf(
			"movement horizon %v does not exceed the backstop %v: the board could not "+
				"distinguish 'has not moved' from 'cannot see that far back'",
			DefaultMovementHorizon, DefaultAbandonAfter,
		)
	}
}

func TestSilentIsJudgedAgainstTheHorizon(t *testing.T) {
	now := declared.Add(12 * time.Hour)
	for _, tc := range []struct {
		name string
		w    WorkingVehicle
		want bool
	}{
		{"never reported", working(nil, nil), true},
		// The case the first version got wrong: it had reported, so it was
		// logged as if it still were.
		{"reported this morning, then died", working(at(1, 0), at(1, 0)), true},
		{"exactly a horizon ago", working(nil, at(4, 0)), true},
		{"reporting all along, not moving", working(at(1, 0), at(11, 59)), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.w.Silent(now, DefaultAbandonAfter); got != tc.want {
				t.Errorf("silent = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestReopenEventRestoresWorkingWhereTheCloseWas(t *testing.T) {
	w := working(at(2, 0), at(2, 0))
	closed := w.AbandonEvent()
	r := RefutedClose{VehicleID: w.VehicleID, ClosedAt: closed.RecordedAt, EvidenceAt: *at(3, 0)}

	ev := r.ReopenEvent()
	if ev.Status != StatusWorking || ev.Source != SourceServer || !ev.RecordedAt.Equal(closed.RecordedAt) {
		t.Errorf("got %s from %s at %v, want working from server at %v",
			ev.Status, ev.Source, ev.RecordedAt, closed.RecordedAt)
	}
	// Sharing the close's id would make ON CONFLICT DO NOTHING discard it.
	if ev.ID == closed.ID {
		t.Error("the reopen has the same id as the close it withdraws")
	}
	if ev.ID != r.ReopenEvent().ID {
		t.Error("the reopen id is not deterministic")
	}
}
