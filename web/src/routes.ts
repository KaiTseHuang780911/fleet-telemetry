/**
 * Hash routing, hand-rolled.
 *
 * Three screens did not justify a router dependency, but they did justify real
 * URLs: "look at this vehicle on October 20th" is a thing worth sending to
 * someone, and the browser's back button has to work once there is drill-down
 * from the fleet board into a vehicle.
 *
 * Hash rather than History API deliberately. A path-based route like
 * /vehicle/abc only works if the server returns index.html for a URL that is
 * not a file — trivial under Vite's dev server, another thing to get right
 * wherever this is eventually hosted. The hash never reaches the server at all,
 * so this works unchanged from a dev server, a static bucket, or the Go binary.
 * See ADR-010.
 */

import { useMemo, useSyncExternalStore } from 'react';

/**
 * A discriminated union — the TypeScript equivalent of a sealed record
 * hierarchy in C#. The `name` field is the discriminant, and `switch`ing on it
 * narrows the type in each branch, so `route.vehicleId` only compiles inside
 * the 'vehicle' case. Add a member and every exhaustive switch stops compiling,
 * which is the point.
 */
export type Route =
  | { name: 'fleet' }
  | { name: 'reconciliation' }
  | { name: 'vehicle'; vehicleId: string; day: string | null };

/**
 * Reads a route out of a location hash.
 *
 * Pure and exported so it can be tested without a DOM. An unrecognised hash
 * falls back to the fleet board rather than rendering an error page: a
 * dashboard with three screens has no use for a 404, and a stale bookmark
 * landing on something useful beats landing on an apology.
 */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const [path = '', query = ''] = raw.split('?', 2);
  const segments = path.split('/').filter((segment) => segment !== '');

  // noUncheckedIndexedAccess is on, so these are `string | undefined` and the
  // compiler forces the empty-hash case to be handled rather than assumed.
  const [head, second] = segments;

  if (head === undefined) {
    return { name: 'fleet' };
  }

  if (head === 'reconciliation' && segments.length === 1) {
    return { name: 'reconciliation' };
  }

  if (head === 'vehicle' && second !== undefined && segments.length === 2) {
    return {
      name: 'vehicle',
      vehicleId: decodeURIComponent(second),
      // URLSearchParams.get returns null for an absent key, which is exactly
      // the "no day chosen yet, show the most recent" state.
      day: new URLSearchParams(query).get('day'),
    };
  }

  return { name: 'fleet' };
}

/** The href an anchor needs to reach a route. Inverse of parseHash. */
export function hrefFor(route: Route): string {
  switch (route.name) {
    case 'fleet':
      return '#/';
    case 'reconciliation':
      return '#/reconciliation';
    case 'vehicle': {
      const base = `#/vehicle/${encodeURIComponent(route.vehicleId)}`;
      return route.day === null ? base : `${base}?day=${encodeURIComponent(route.day)}`;
    }
  }
}

function subscribe(onStoreChange: () => void): () => void {
  window.addEventListener('hashchange', onStoreChange);
  return () => {
    window.removeEventListener('hashchange', onStoreChange);
  };
}

function getSnapshot(): string {
  return window.location.hash;
}

/**
 * The current route, re-rendering on navigation.
 *
 * useSyncExternalStore rather than useState + useEffect: it is React 18's
 * purpose-built hook for subscribing to something outside React, and it reads
 * the value during render instead of one effect later. The practical difference
 * is that useState would paint the old route for a frame after a hash change.
 *
 * The snapshot must be the hash **string**, not a parsed Route. React compares
 * snapshots with Object.is to decide whether to re-render, so returning a fresh
 * object on every call would compare unequal every time and loop forever. The
 * parse is memoised on the string instead.
 */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, getSnapshot);
  return useMemo(() => parseHash(hash), [hash]);
}
