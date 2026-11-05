import type { ErrorBody } from './types';

/**
 * Every request goes through this prefix, and it is deliberately relative.
 *
 * In development Vite's proxy forwards /api to the Go service and strips the
 * prefix. In production the same relative path works behind a reverse proxy, or
 * if the SPA is ever served from the Go binary itself. An absolute
 * http://localhost:8080 here would make all three of those different problems.
 */
const BASE = '/api/v1';

/**
 * A failed request, carrying the status so callers can distinguish "you asked
 * wrongly" from "the server is broken".
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    // Subclassing Error needs this to survive transpilation to ES5 targets;
    // harmless at ES2022 and cheap insurance if the target ever moves.
    this.name = 'ApiError';
  }
}

/**
 * Pulls the server's own message out of an error response.
 *
 * Wrapped in try/catch because this runs on the error path, where the body is
 * least trustworthy: a proxy returning an HTML 502, or a dropped connection
 * mid-body, both make `res.json()` throw. Letting that escape replaces a clear
 * "503 ingest buffer full" with a JSON parse error and loses the status — which
 * is the failure that makes an outage look like a client bug.
 */
async function messageFor(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as Partial<ErrorBody>;
    if (typeof body.error === 'string' && body.error !== '') {
      return body.error;
    }
  } catch {
    // Fall through to the status line.
  }
  return res.statusText !== '' ? res.statusText : `HTTP ${res.status}`;
}

/** Query parameters, with undefined values dropped rather than sent as "undefined". */
export type QueryParams = Record<string, string | number | undefined>;

export function buildUrl(path: string, params: QueryParams = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs === '' ? `${BASE}${path}` : `${BASE}${path}?${qs}`;
}

/** GET a JSON endpoint, or throw ApiError. */
export async function apiGet<T>(path: string, params: QueryParams = {}): Promise<T> {
  const res = await fetch(buildUrl(path, params), {
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new ApiError(res.status, await messageFor(res));
  }
  return (await res.json()) as T;
}

/** A closed time range, as every windowed endpoint expects it. */
export interface TimeWindow {
  from: Date;
  to: Date;
}

/**
 * Formats a window for the API's ?from= and ?to=.
 *
 * `toISOString()` is always UTC with a Z suffix and milliseconds, which Go's
 * time.RFC3339 parser accepts. The server rejects a malformed timestamp with a
 * 400 rather than falling back to its default window, so a formatting mistake
 * here surfaces immediately instead of silently returning the wrong 24 hours.
 */
export function windowParams(window: TimeWindow): QueryParams {
  return { from: window.from.toISOString(), to: window.to.toISOString() };
}

/** The last `hours` hours, ending now. */
export function lastHours(hours: number): TimeWindow {
  const to = new Date();
  return { from: new Date(to.getTime() - hours * 60 * 60 * 1000), to };
}
