import { useEffect, useRef } from 'react';
// Named imports: maplibre-gl 6 has no default export. `MapLibreMap` is the
// library's own alias for its Map class, used here so the built-in global Map
// is not shadowed inside this file.
import {
  GeoJSONSource,
  MapLibreMap,
  NavigationControl,
  ScaleControl,
  type StyleSpecification,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

import type { Position, StopEvent } from '../api/types';
import { boundsOf, toRouteLine } from './route';

/**
 * Raster tiles from OpenStreetMap, no API key.
 *
 * MapLibre ships no tiles of its own — unlike expo-maps on the phone, which
 * gets them from Google. A key would mean another secret to restrict and keep
 * out of the repo, and would tie these requests to an identified account. See
 * ADR-011 for that choice and for what the tile server can infer.
 *
 * `attribution` here is a licence requirement, not decoration. Declaring it on
 * the source makes MapLibre render the attribution control automatically, so
 * it cannot be lost by someone restyling the page.
 */
const OSM_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

const ROUTE_SOURCE = 'route';
const STOPS_SOURCE = 'stops';

/**
 * The route for one day, with its stops.
 *
 * This is the one component in /web that is not purely declarative, because
 * MapLibre owns its own canvas and is driven by method calls. The shape that
 * keeps that honest: one effect creates the map and returns a cleanup that
 * destroys it, and separate effects push data in when it changes. The map is
 * never recreated for a data change, which would flash and lose the viewport.
 *
 * The creation effect has an empty dependency array deliberately — it must run
 * once per mount, not once per render. React 19's StrictMode mounts, unmounts
 * and remounts in development to surface exactly this kind of bug; the
 * `map.remove()` in the cleanup is what makes that survivable rather than
 * leaving an orphaned WebGL context behind.
 */
export function RouteMap({
  positions,
  stops,
}: {
  positions: Position[];
  stops: StopEvent[];
}): React.JSX.Element {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap | null>(null);
  const loaded = useRef(false);

  // The creation effect runs once, but the map's own 'load' event fires some
  // time later — and by then these props may have changed. Reading them out of
  // a ref rather than out of the effect's closure is what stops the load
  // handler drawing the first render's empty arrays and never being corrected:
  // the data effect below has already run and skipped, because the map was not
  // loaded yet, so nothing would push again.
  const latest = useRef({ positions, stops });

  useEffect(() => {
    if (container.current === null) {
      return;
    }

    const instance = new MapLibreMap({
      container: container.current,
      style: OSM_STYLE,
      center: [-122.78, 49.06],
      zoom: 10,
      // The route is a historical record; spinning it would only make it
      // harder to compare with the list beside it.
      dragRotate: false,
    });
    instance.addControl(new NavigationControl({ showCompass: false }), 'top-right');
    instance.addControl(new ScaleControl({ unit: 'metric' }));

    instance.on('load', () => {
      instance.addSource(ROUTE_SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      instance.addLayer({
        id: 'route-line',
        type: 'line',
        source: ROUTE_SOURCE,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#2563eb', 'line-width': 3, 'line-opacity': 0.85 },
      });

      instance.addSource(STOPS_SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      instance.addLayer({
        id: 'stop-points',
        type: 'circle',
        source: STOPS_SOURCE,
        paint: {
          // Both detectors on one map, told apart by colour. Seeing a client
          // and a derived marker a short distance apart is the same 18 m
          // disagreement the reconciliation screen reports, as geometry.
          'circle-color': [
            'match',
            ['get', 'source'],
            'client',
            '#35c46b',
            'derived',
            '#d9a93a',
            '#8b97a6',
          ],
          'circle-radius': 6,
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });

      loaded.current = true;
      applyData(instance, latest.current.positions, latest.current.stops);
    });

    map.current = instance;
    return () => {
      loaded.current = false;
      map.current = null;
      instance.remove();
    };
  }, []);

  useEffect(() => {
    // Kept in an effect rather than assigned during render: mutating a ref
    // while rendering is unsafe under concurrent rendering, and React's lint
    // rules reject it. Effects run in declaration order, so on mount the map
    // is created first and this lands well before its async 'load' fires.
    latest.current = { positions, stops };

    const instance = map.current;
    if (instance !== null && loaded.current) {
      applyData(instance, positions, stops);
    }
  }, [positions, stops]);

  return <div className="map" ref={container} data-testid="route-map" />;
}

/**
 * Fire-and-report wrapper, so neither call site has to be async.
 *
 * A rejected setData means the route silently does not draw, which is exactly
 * the failure that gets mistaken for "no data for this day". Reporting it
 * costs nothing and `void` would hide it.
 */
function applyData(instance: MapLibreMap, positions: Position[], stops: StopEvent[]): void {
  update(instance, positions, stops).catch((err: unknown) => {
    console.error('route map: failed to update sources', err);
  });
}

/**
 * Pushes the day's data into the map's two sources and frames it.
 *
 * `setData` returns a promise in maplibre-gl 6 — it hands the data to a web
 * worker — so these are awaited rather than left floating.
 */
async function update(
  instance: MapLibreMap,
  positions: Position[],
  stops: StopEvent[],
): Promise<void> {
  const route = instance.getSource(ROUTE_SOURCE);
  if (route instanceof GeoJSONSource) {
    await route.setData(toRouteLine(positions));
  }

  const stopSource = instance.getSource(STOPS_SOURCE);
  if (stopSource instanceof GeoJSONSource) {
    await stopSource.setData({
      type: 'FeatureCollection',
      features: stops.map((s) => ({
        type: 'Feature',
        properties: { source: s.source, id: s.id },
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      })),
    });
  }

  const bounds = boundsOf(positions);
  if (bounds !== null) {
    // Padded so the outermost fix is not under the map's edge controls, and
    // maxZoom capped so a day with one stationary fix does not slam to
    // building level — which would also ask the tile server for the most
    // precise tiles available for that spot.
    instance.fitBounds(bounds, { padding: 48, maxZoom: 15, animate: false });
  }
}
