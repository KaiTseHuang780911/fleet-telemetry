# ADR-010: Hand-rolled hash routing for the dashboard

- **Status:** accepted
- **Date:** 2026-11-10

## Context

Slice 3a shipped one screen, so `App.tsx` rendered the fleet board directly and
there was nothing to route. Slices 3b and 3c add two more — reconciliation, and
a per-vehicle route map with a day picker — and that forces a navigation
decision.

Two things make it more than a formality:

- **The vehicle screen's state belongs in a URL.** "Look at this vehicle on
  October 20th" is a thing worth sending to someone, and a day picker whose
  selection lives only in React state cannot be linked to, bookmarked, or
  reloaded onto the same view.
- **Drill-down needs a back button.** The fleet board links into a vehicle. If
  navigation is a `useState` view switch, the browser's back button leaves the
  app entirely instead of going back one screen, which is the single most
  surprising thing a web page can do.

## Decision

Hand-rolled hash routing, in `web/src/routes.ts`, about 40 lines.

A `Route` discriminated union, a pure `parseHash` and its inverse `hrefFor`,
and a `useRoute` hook built on `useSyncExternalStore` subscribed to
`hashchange`. Navigation is plain `<a href="#/...">` anchors — no click
handlers, no `navigate()`.

The grammar is small on purpose:

```
#/                              fleet board
#/reconciliation                reconciliation
#/vehicle/<id>?day=YYYY-MM-DD   one vehicle, optionally one day
```

An unrecognised hash falls back to the fleet board rather than rendering a 404.
A dashboard with three screens has no use for a not-found page, and a stale
bookmark landing on something useful beats landing on an apology.

## Alternatives considered

**`react-router`.** The obvious answer, and it would work. It lost on
proportion: a dependency, its own API to learn, and a bundle cost, in exchange
for nested routes, loaders and route-level code splitting that three static
screens will never use. CLAUDE.md asks that every package be justifiable, and
"three screens" does not justify this one. If the dashboard grows nested or
parameterised routes, this reverses cheaply — `parseHash` is the only thing
that would be thrown away.

**`useState` view switching.** Five lines instead of forty. Rejected because it
gives up both things that made this a decision at all: no shareable URL for a
vehicle-and-day, and a back button that exits the app. The saving is not worth
either.

**History API routing (`/vehicle/abc`) instead of the hash.** Prettier URLs,
and the thing most production SPAs do. Rejected because a path-based route only
works if the server returns `index.html` for a URL that is not a file. Vite's
dev server does that for free, which is exactly what makes it a trap: it works
locally and breaks on the first static host that is not configured for it. The
hash never reaches the server, so this routing works unchanged from the dev
server, a static bucket, or the Go binary serving the SPA itself. ADR-009 left
the production hosting question open; this keeps it open rather than quietly
constraining it.

## Consequences

**What it buys.** URLs that can be pasted and bookmarked, including the vehicle
day picker in 3c. A working back button. No dependency, and no hosting
requirement beyond serving static files.

**What it costs.**

- `#/vehicle/abc` is uglier than `/vehicle/abc`, and the fragment is not sent
  to the server, so server-side rendering and per-route server logging are off
  the table. Neither is wanted here.
- Hand-rolled means hand-tested. `routes.test.ts` covers the round-trip
  property — `parseHash(hrefFor(r)) === r` — because a link built by one and
  misread by the other fails silently by landing on the fleet board.
- Two sharp edges are the author's problem rather than a library's, and both
  are commented in the code: the `useSyncExternalStore` snapshot must be the
  hash *string*, since returning a freshly parsed object would compare unequal
  on every call and loop forever; and the `Route` union must stay exhaustively
  switched, which TypeScript enforces as long as nobody adds a `default`.

**What would make us revisit.** Nested routes, route-level code splitting, or
a screen that needs data loaded before it renders. Any of those is the point
where a real router stops being overhead and starts being the simpler option.
