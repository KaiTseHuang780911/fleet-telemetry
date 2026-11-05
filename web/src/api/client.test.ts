import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, apiGet, buildUrl, lastHours, windowParams } from './client';

/**
 * The fetch wrapper's job is small, and the two things it must not get wrong
 * are both on the error path: losing the server's message, and losing the
 * status because parsing the body threw. A 503 reported as "Unexpected token <"
 * is an outage that reads as a client bug.
 */

// A Response stand-in. Narrower than the real thing but exactly what apiGet
// touches, which keeps the fake from drifting into a second implementation.
function fakeResponse(init: {
  ok: boolean;
  status: number;
  statusText?: string;
  json: () => Promise<unknown>;
}): Response {
  return {
    ok: init.ok,
    status: init.status,
    statusText: init.statusText ?? '',
    json: init.json,
  } as Response;
}

function stubFetch(res: Response): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(res));
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('buildUrl', () => {
  it('keeps the path relative so the dev proxy and a reverse proxy both work', () => {
    expect(buildUrl('/fleet/latest')).toBe('/api/v1/fleet/latest');
    // An absolute URL here would defeat the proxy entirely — ADR-009.
    expect(buildUrl('/fleet/latest').startsWith('http')).toBe(false);
  });

  it('omits the query string entirely when there are no parameters', () => {
    expect(buildUrl('/vehicles')).toBe('/api/v1/vehicles');
  });

  it('drops undefined parameters rather than sending the string "undefined"', () => {
    // The server parses ?limit= as an integer and 400s on anything else, so a
    // stringified undefined would turn an omitted option into a failed request.
    expect(buildUrl('/vehicles/abc/positions', { limit: undefined })).toBe(
      '/api/v1/vehicles/abc/positions',
    );
  });

  it('encodes values that would otherwise break the query string', () => {
    const url = buildUrl('/vehicles/abc/days', { tz: 'America/Vancouver' });
    expect(url).toBe('/api/v1/vehicles/abc/days?tz=America%2FVancouver');
  });

  it('accepts numbers without the caller stringifying them', () => {
    expect(buildUrl('/vehicles/abc/positions', { limit: 500 })).toBe(
      '/api/v1/vehicles/abc/positions?limit=500',
    );
  });
});

describe('windowParams', () => {
  it('formats as UTC with a Z suffix, which is what Go parses as RFC 3339', () => {
    const params = windowParams({
      from: new Date('2026-11-01T00:00:00.000Z'),
      to: new Date('2026-11-02T00:00:00.000Z'),
    });
    expect(params).toEqual({
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-11-02T00:00:00.000Z',
    });
  });

  it('normalises a non-UTC date rather than sending a local offset', () => {
    // Constructed from an offset timestamp: the API must receive the UTC
    // instant, not the wall-clock reading it was written as.
    const params = windowParams({
      from: new Date('2026-11-01T00:00:00-07:00'),
      to: new Date('2026-11-01T01:00:00-07:00'),
    });
    expect(params.from).toBe('2026-11-01T07:00:00.000Z');
    expect(params.to).toBe('2026-11-01T08:00:00.000Z');
  });
});

describe('lastHours', () => {
  it('produces a window of the requested length with from before to', () => {
    const w = lastHours(24);
    expect(w.to.getTime() - w.from.getTime()).toBe(24 * 60 * 60 * 1000);
    // The server rejects from >= to with a 400, so this ordering is a contract.
    expect(w.from.getTime()).toBeLessThan(w.to.getTime());
  });
});

describe('apiGet', () => {
  it('returns the parsed body on success', async () => {
    stubFetch(fakeResponse({ ok: true, status: 200, json: () => Promise.resolve([{ id: 'v1' }]) }));

    const got = await apiGet<Array<{ id: string }>>('/vehicles');
    expect(got).toEqual([{ id: 'v1' }]);
  });

  it('asks for JSON explicitly', async () => {
    const spy = stubFetch(
      fakeResponse({ ok: true, status: 200, json: () => Promise.resolve([]) }),
    );

    await apiGet('/vehicles');
    expect(spy).toHaveBeenCalledWith('/api/v1/vehicles', {
      headers: { Accept: 'application/json' },
    });
  });

  it("surfaces the server's own error message", async () => {
    stubFetch(
      fakeResponse({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: () => Promise.resolve({ error: 'vehicle id must be a UUID' }),
      }),
    );

    await expect(apiGet('/vehicles/nope/trips')).rejects.toThrow('vehicle id must be a UUID');
  });

  it('carries the status so callers can tell a bad request from an outage', async () => {
    stubFetch(
      fakeResponse({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: () => Promise.resolve({ error: 'ingest buffer full, retry shortly' }),
      }),
    );

    const err = await apiGet('/vehicles').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(503);
  });

  it('keeps the status when the error body is not JSON at all', async () => {
    // A proxy returning an HTML 502 is the real case here. Before this was
    // handled, res.json() threw and the ApiError never got built, replacing a
    // legible 502 with a parse error from somewhere unrelated.
    stubFetch(
      fakeResponse({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      }),
    );

    const err = await apiGet('/vehicles').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).message).toBe('Bad Gateway');
  });

  it('falls back to the status code when there is no message and no status text', async () => {
    stubFetch(
      fakeResponse({
        ok: false,
        status: 500,
        statusText: '',
        json: () => Promise.resolve({}),
      }),
    );

    await expect(apiGet('/vehicles')).rejects.toThrow('HTTP 500');
  });

  it('ignores an empty error string rather than throwing a blank message', async () => {
    stubFetch(
      fakeResponse({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: () => Promise.resolve({ error: '' }),
      }),
    );

    await expect(apiGet('/vehicles')).rejects.toThrow('Internal Server Error');
  });
});
