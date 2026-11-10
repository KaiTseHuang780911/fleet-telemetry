# ADR-011: OpenStreetMap raster tiles, no API key

- **Status:** accepted
- **Date:** 2026-11-10

## Context

Slice 3c draws a vehicle's route on a map. The fixed stack names MapLibre GL,
and MapLibre is a renderer that **ships no tiles of its own** — unlike
`expo-maps` on the phone, which gets them from Google. So choosing MapLibre
does not choose a basemap; that is a separate decision with a key, a bill and a
privacy consequence attached.

The data makes it more than cosmetic. This map draws weeks of one person's real
movement history, and `/web` has no authentication by design (ADR-009).

## Decision

Raster tiles from `tile.openstreetmap.org`, declared as an inline style
specification in `web/src/vehicle/RouteMap.tsx`. No API key, no account, no new
secret in `.env`.

Attribution is declared on the **source** rather than written into the page, so
MapLibre renders the attribution control itself and it cannot be lost by
someone restyling the layout. Verified present in the rendered DOM, not just in
the source.

`fitBounds` caps at `maxZoom: 15`. A day with one stationary fix would
otherwise slam to building level, which is both useless and the most precise
tile request we could possibly make for that spot.

## Alternatives considered

**MapTiler, Protomaps, or another keyed vector provider.** Crisper at every
zoom, themeable to match the dark dashboard, and the normal production answer.
Rejected for now on two grounds. It repeats the mobile key dance — `.env`,
`.env.example`, gitignored, restricted — except that a *browser* key is public
by construction and can only be fenced by HTTP referrer, which is weaker than
the certificate pinning the Android key gets. And it makes the privacy position
worse, not better: the same tile requests would then be tied to an identified,
billable account.

**`demotiles.maplibre.org`.** No key, no policy concerns, and useless here —
country outlines only, so a street-level route would be drawn over nothing.

**Self-hosted tiles.** The only option that removes the leak described below.
Rejected as wildly disproportionate: a tile server, a planet extract and a
rendering pipeline, for one dashboard with one vehicle on it.

**A CSS filter to invert the tiles into a dark basemap.** Tempting, since a
light map in a dark dashboard is visually jarring. Rejected because inverting
recolours the map itself — water, parks and roads stop meaning what OSM's
colours mean. A map that looks light is better than a map that lies quietly.

## Consequences

**The tile server learns which areas are being viewed.** Coordinates are never
sent — tiles are requested as `/{z}/{x}/{y}.png` — but the browser requests
only tiles covering the viewport, so at the zooms where a route is legible the
request pattern outlines the viewed area to roughly 150 m at z16 and 40 m at
z18. Since the only areas viewed are ones the routes cover, that is a coarse
echo of the route itself, alongside the viewer's IP and a `Referer`.

This is honest to state and worth stating: **every hosted tile provider has
this property**, and OSM's is the least-identifying of them because no account
is attached. It is also less than the mobile app already does — slice 2e sends
a precise map camera position to Google under a key tied to a named account.
It is not nothing, and it does not get fixed by paying someone.

**Attribution is a licence obligation, not a nicety.** It must stay rendered.

**Usage policy.** The OSMF raster policy is permissive and explicitly welcomes
creative uses, but asks heavy users to run their own tile servers, and
enforcement is real — blocked applications and 403s requiring a `Referer`. A
single-user local dashboard sits comfortably inside acceptable use. Re-read the
policy before any public demo; it can change at any time, and this decision
should be revisited if this is ever deployed anywhere with real traffic.

**Bundle cost, which is MapLibre's and not the tiles'.** MapLibre is about
1 MB raw and 290 kB gzipped, by far the largest thing in `/web`. Imported
statically it took the initial bundle from 82 kB gzipped to 374 kB — paid by
every visitor to the fleet board and the reconciliation screen, neither of
which has a map. It is therefore loaded with `React.lazy` from
`Vehicle.tsx`, which returns the initial bundle to about 84 kB and fetches the
map when a vehicle is actually opened.

**What would make us revisit.** Deploying this anywhere public, wanting a dark
basemap that is honestly dark rather than inverted, or wanting the map to work
offline. Any of those points at a keyed vector provider or at self-hosting, and
the style specification is the only thing that changes.
