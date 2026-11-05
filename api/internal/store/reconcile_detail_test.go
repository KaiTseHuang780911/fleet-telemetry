package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

// DetailReconciliation is the per-pair view behind the aggregate. Its most
// important property is not any individual field but that its counts agree
// with SummariseReconciliation over the same window — a detail table that
// contradicts the headline beside it is worse than no detail table.

func newV7(t *testing.T) uuid.UUID {
	t.Helper()

	id, err := uuid.NewV7()
	if err != nil {
		t.Fatalf("uuid: %v", err)
	}
	return id
}

// stopAt builds a stop event at a time, departing 10 minutes later.
func stopAt(t *testing.T, vehicleID uuid.UUID, at time.Time, lat, lon float64) StopEvent {
	t.Helper()

	arrived := at.UTC().Truncate(time.Millisecond)
	departed := arrived.Add(10 * time.Minute)
	return StopEvent{
		ID:         newV7(t),
		VehicleID:  vehicleID,
		ArrivedAt:  arrived,
		DepartedAt: &departed,
		Lat:        lat,
		Lon:        lon,
	}
}

// reconcileFixture builds one matched pair, one client-only stop and one
// derived-only stop, all inside [from, to), and returns them.
func reconcileFixture(t *testing.T) (
	s *Store, ctx context.Context, from, to time.Time,
	matchedClient, matchedDerived, clientOnly, derivedOnly StopEvent,
) {
	t.Helper()

	s = testStore(t)
	ctx = context.Background()
	v := vehicleNamed(t, s, ctx, "device-reconcile")

	now := time.Now().UTC().Truncate(time.Millisecond)
	from = now.Add(-6 * time.Hour)
	to = now.Add(time.Hour)

	matchedClient = stopAt(t, v, now.Add(-5*time.Hour), 49.2000, -123.1000)
	clientOnly = stopAt(t, v, now.Add(-4*time.Hour), 49.3000, -123.2000)

	// The derived half of the pair sits 20 s and a few metres off, which is the
	// kind of disagreement reconciliation exists to measure.
	matchedDerived = stopAt(t, v, matchedClient.ArrivedAt.Add(20*time.Second), 49.2002, -123.1000)
	derivedOnly = stopAt(t, v, now.Add(-3*time.Hour), 49.4000, -123.3000)

	if _, err := s.InsertClientStopEvents(ctx, []StopEvent{matchedClient, clientOnly}); err != nil {
		t.Fatalf("insert client stops: %v", err)
	}
	if err := s.ReplaceDerived(ctx, v, from, to, nil, []StopEvent{matchedDerived, derivedOnly}); err != nil {
		t.Fatalf("replace derived: %v", err)
	}
	if err := s.ReplaceStopEventMatches(ctx, v, from, to, []StopEventMatch{{
		ClientEventID:  matchedClient.ID,
		DerivedEventID: matchedDerived.ID,
		DeltaSeconds:   20,
		DeltaMeters:    22.3,
	}}); err != nil {
		t.Fatalf("replace matches: %v", err)
	}

	return s, ctx, from, to, matchedClient, matchedDerived, clientOnly, derivedOnly
}

func TestDetailReconciliationReturnsBothSidesOfAPair(t *testing.T) {
	s, ctx, from, to, matchedClient, matchedDerived, _, _ := reconcileFixture(t)

	detail, err := s.DetailReconciliation(ctx, from, to, 0)
	if err != nil {
		t.Fatalf("detail reconciliation: %v", err)
	}
	if len(detail.Matched) != 1 {
		t.Fatalf("got %d matched pairs, want 1", len(detail.Matched))
	}

	p := detail.Matched[0]
	if p.Client.ID != matchedClient.ID {
		t.Errorf("client id = %s, want %s", p.Client.ID, matchedClient.ID)
	}
	if p.Derived.ID != matchedDerived.ID {
		t.Errorf("derived id = %s, want %s", p.Derived.ID, matchedDerived.ID)
	}
	// The deltas alone were all StopEventMatch carried; the point of this
	// endpoint is that the two stops come with them.
	if p.DeltaSeconds != 20 {
		t.Errorf("delta_seconds = %d, want 20", p.DeltaSeconds)
	}
	if p.DeltaMeters != 22.3 {
		t.Errorf("delta_meters = %v, want 22.3", p.DeltaMeters)
	}
	if p.Client.Source != SourceClient {
		t.Errorf("client side source = %q, want %q", p.Client.Source, SourceClient)
	}
	if p.Derived.Source != SourceDerived {
		t.Errorf("derived side source = %q, want %q", p.Derived.Source, SourceDerived)
	}
	if p.Client.DepartedAt == nil || !p.Client.DepartedAt.Equal(*matchedClient.DepartedAt) {
		t.Errorf("client departed_at = %v, want %v", p.Client.DepartedAt, matchedClient.DepartedAt)
	}
}

func TestDetailReconciliationSeparatesTheUnmatchedSides(t *testing.T) {
	s, ctx, from, to, _, _, clientOnly, derivedOnly := reconcileFixture(t)

	detail, err := s.DetailReconciliation(ctx, from, to, 0)
	if err != nil {
		t.Fatalf("detail reconciliation: %v", err)
	}

	if len(detail.ClientOnly) != 1 {
		t.Fatalf("got %d client-only stops, want 1", len(detail.ClientOnly))
	}
	if detail.ClientOnly[0].ID != clientOnly.ID {
		t.Errorf("client-only id = %s, want %s", detail.ClientOnly[0].ID, clientOnly.ID)
	}

	if len(detail.DerivedOnly) != 1 {
		t.Fatalf("got %d derived-only stops, want 1", len(detail.DerivedOnly))
	}
	if detail.DerivedOnly[0].ID != derivedOnly.ID {
		t.Errorf("derived-only id = %s, want %s", detail.DerivedOnly[0].ID, derivedOnly.ID)
	}
	if detail.Truncated {
		t.Error("truncated = true on a three-row fixture under the default cap")
	}
}

// The regression this guards: an earlier plan had the detail view windowing
// differently from the summary, which would have shown a table of 3 pairs
// under a headline claiming 4.
func TestDetailReconciliationCountsAgreeWithTheSummary(t *testing.T) {
	s, ctx, from, to, _, _, _, _ := reconcileFixture(t)

	detail, err := s.DetailReconciliation(ctx, from, to, 0)
	if err != nil {
		t.Fatalf("detail reconciliation: %v", err)
	}
	summary, err := s.SummariseReconciliation(ctx, from, to)
	if err != nil {
		t.Fatalf("summarise reconciliation: %v", err)
	}

	for _, tc := range []struct {
		name   string
		detail int
		aggr   int
	}{
		{"matched", len(detail.Matched), summary.Matched},
		{"client_only", len(detail.ClientOnly), summary.ClientOnly},
		{"derived_only", len(detail.DerivedOnly), summary.DerivedOnly},
	} {
		if tc.detail != tc.aggr {
			t.Errorf("%s: detail has %d, summary says %d", tc.name, tc.detail, tc.aggr)
		}
	}
}

func TestDetailReconciliationWindowsOnArrivedAt(t *testing.T) {
	s, ctx, _, _, matchedClient, _, clientOnly, derivedOnly := reconcileFixture(t)

	// Each window is built around one event's arrival, so what falls inside is
	// unambiguous. The pair is included when its *client* event is in range —
	// the asymmetry DetailReconciliation inherits from the summary.
	for _, tc := range []struct {
		name           string
		from           time.Time
		to             time.Time
		matched        int
		wantClientOnly int
		wantDerived    int
	}{
		{
			name:           "only the arrival of the pair's client side",
			from:           matchedClient.ArrivedAt.Add(-time.Minute),
			to:             matchedClient.ArrivedAt.Add(time.Minute),
			matched:        1,
			wantClientOnly: 0,
			wantDerived:    0,
		},
		{
			name:           "only the client-only stop",
			from:           clientOnly.ArrivedAt.Add(-time.Minute),
			to:             clientOnly.ArrivedAt.Add(time.Minute),
			matched:        0,
			wantClientOnly: 1,
			wantDerived:    0,
		},
		{
			name:           "only the derived-only stop",
			from:           derivedOnly.ArrivedAt.Add(-time.Minute),
			to:             derivedOnly.ArrivedAt.Add(time.Minute),
			matched:        0,
			wantClientOnly: 0,
			wantDerived:    1,
		},
		{
			name:           "a window before everything",
			from:           matchedClient.ArrivedAt.Add(-48 * time.Hour),
			to:             matchedClient.ArrivedAt.Add(-24 * time.Hour),
			matched:        0,
			wantClientOnly: 0,
			wantDerived:    0,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			detail, err := s.DetailReconciliation(ctx, tc.from, tc.to, 0)
			if err != nil {
				t.Fatalf("detail reconciliation: %v", err)
			}
			if len(detail.Matched) != tc.matched {
				t.Errorf("matched = %d, want %d", len(detail.Matched), tc.matched)
			}
			if len(detail.ClientOnly) != tc.wantClientOnly {
				t.Errorf("client_only = %d, want %d", len(detail.ClientOnly), tc.wantClientOnly)
			}
			if len(detail.DerivedOnly) != tc.wantDerived {
				t.Errorf("derived_only = %d, want %d", len(detail.DerivedOnly), tc.wantDerived)
			}
		})
	}
}

func TestDetailReconciliationReportsTruncationRatherThanShorteningSilently(t *testing.T) {
	s, ctx, from, to, matchedClient, matchedDerived, _, derivedOnly := reconcileFixture(t)

	// Two client stops exist in the fixture, one matched and one not. A limit
	// of 1 therefore cannot be met by the client-only list without cutting.
	detail, err := s.DetailReconciliation(ctx, from, to, 1)
	if err != nil {
		t.Fatalf("detail reconciliation: %v", err)
	}
	if len(detail.Matched) > 1 || len(detail.ClientOnly) > 1 || len(detail.DerivedOnly) > 1 {
		t.Errorf("a limit of 1 returned %d/%d/%d rows",
			len(detail.Matched), len(detail.ClientOnly), len(detail.DerivedOnly))
	}

	// Add a second pair so the matched list itself has to be cut.
	v := vehicleNamed(t, s, ctx, "device-reconcile")
	extraClient := stopAt(t, v, from.Add(30*time.Minute), 49.5, -123.5)
	extraDerived := stopAt(t, v, from.Add(30*time.Minute).Add(5*time.Second), 49.5, -123.5)
	if _, err := s.InsertClientStopEvents(ctx, []StopEvent{extraClient}); err != nil {
		t.Fatalf("insert extra client stop: %v", err)
	}
	// ReplaceDerived clears the window before inserting, so the fixture's own
	// derived rows have to be handed back or this call would delete them —
	// which is the behaviour ADR-004 relies on for idempotency, and a trap in
	// a test that only means to add one row.
	if err := s.ReplaceDerived(ctx, v, from, to, nil,
		[]StopEvent{matchedDerived, derivedOnly, extraDerived}); err != nil {
		t.Fatalf("replace derived: %v", err)
	}
	// Likewise: the match delete is scoped by the client side, so the fixture's
	// pair has to be reasserted alongside the new one.
	if err := s.ReplaceStopEventMatches(ctx, v, from, to, []StopEventMatch{
		{
			ClientEventID:  matchedClient.ID,
			DerivedEventID: matchedDerived.ID,
			DeltaSeconds:   20,
			DeltaMeters:    22.3,
		},
		{
			ClientEventID:  extraClient.ID,
			DerivedEventID: extraDerived.ID,
			DeltaSeconds:   5,
			DeltaMeters:    1.0,
		},
	}); err != nil {
		t.Fatalf("replace matches: %v", err)
	}

	detail, err = s.DetailReconciliation(ctx, from, to, 1)
	if err != nil {
		t.Fatalf("detail reconciliation: %v", err)
	}
	if len(detail.Matched) != 1 {
		t.Fatalf("matched = %d under limit 1, want 1", len(detail.Matched))
	}
	if !detail.Truncated {
		t.Error("truncated = false although two pairs exist under a limit of 1")
	}
}

func TestDetailReconciliationOnAnEmptyWindowReturnsEmptySlicesNotNil(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	now := time.Now().UTC()
	detail, err := s.DetailReconciliation(ctx, now.Add(-time.Hour), now, 0)
	if err != nil {
		t.Fatalf("detail reconciliation: %v", err)
	}
	if detail.Matched == nil || detail.ClientOnly == nil || detail.DerivedOnly == nil {
		t.Errorf("got nil slice(s): matched=%v client_only=%v derived_only=%v",
			detail.Matched == nil, detail.ClientOnly == nil, detail.DerivedOnly == nil)
	}
}

func TestDetailReconciliationRejectsAnUnknownSource(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	now := time.Now().UTC()
	// Not reachable through the handler, which validates first — this pins the
	// store's own contract so a future caller cannot silently get no rows.
	if _, _, err := s.unmatchedStops(ctx, "guessed", now.Add(-time.Hour), now, 10); err == nil {
		t.Error("unmatchedStops accepted an unknown source without error")
	}
}
