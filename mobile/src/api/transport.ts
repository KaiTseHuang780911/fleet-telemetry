/**
 * HTTP transport for the outbox.
 *
 * Owns the wire format and status-code interpretation, and nothing else. The
 * queue's decisions — backoff, quarantine, dropping — live in the policy layer,
 * so this file translates HTTP into a `SendOutcome` and stops there.
 */

import type { OutboxItem, SendOutcome, ServerStatus, Transport } from '../queue/types';
import { isWorkerStatus } from '../status/transitions';

/** Mirrors the server's wire.IngestResponse. */
interface IngestResponse {
  accepted: number;
  accepted_stops: number;
  accepted_status: number;
  rejected?: { id: string; reason: string }[];
  rejected_stops?: { id: string; reason: string }[];
  rejected_status?: { id: string; reason: string }[];
  /** `unknown`: checked by parseServerStatus rather than trusted. */
  server_status?: unknown;
}

export interface HttpTransportOptions {
  baseUrl: string;
  /** Guards against a stalled connection holding a drain open indefinitely. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpTransport implements Transport {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpTransportOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async send(deviceId: string, items: OutboxItem[], queueDepth?: number): Promise<SendOutcome> {
    const readings = items.filter((i) => i.kind === 'position').map((i) => i.payload);
    const stopEvents = items.filter((i) => i.kind === 'stop_event').map((i) => i.payload);
    const statusEvents = items.filter((i) => i.kind === 'status_event').map((i) => i.payload);

    const body = JSON.stringify({
      device_id: deviceId,
      // The device's clock at send time. The server compares it against its own
      // to derive a per-batch offset — which is what makes the device's
      // recorded_at values interpretable at all.
      sent_at: new Date().toISOString(),
      readings,
      stop_events: stopEvents,
      status_events: statusEvents,
      // How much is still queued on this device, including the batch being
      // sent. The server cannot infer it: a quiet device and a device with a
      // full outbox and no connectivity look identical from the outside, and
      // only one of them means a timesheet is incomplete. Omitted rather than
      // sent as 0 when the caller did not supply it, so "not reported" stays
      // distinguishable from "empty".
      queue_depth: queueDepth,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      // Offline, DNS failure, timeout, TLS error. All transient as far as the
      // queue is concerned: keep the data and try again later.
      return { kind: 'unavailable', reason: describeError(err) };
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 503) {
      return { kind: 'shed', retryAfterMs: parseRetryAfter(response.headers.get('Retry-After')) };
    }

    if (response.status === 202) {
      let parsed: IngestResponse;
      try {
        parsed = (await response.json()) as IngestResponse;
      } catch (err) {
        // The server accepted the batch but we could not read the reply, so we
        // do not know which items landed. Treating it as transient means a
        // resend, which the server's idempotency absorbs — the safe direction
        // to be wrong in.
        return { kind: 'unavailable', reason: `unreadable 202 body: ${describeError(err)}` };
      }

      const rejectedIds = [
        ...(parsed.rejected ?? []).map((r) => r.id),
        ...(parsed.rejected_stops ?? []).map((r) => r.id),
        ...(parsed.rejected_status ?? []).map((r) => r.id),
      ];
      const rejectedSet = new Set(rejectedIds);

      // The server names ids from the *payload* — reading_id, event_id — while
      // everything downstream of here works in outbox row ids. For positions
      // the two are the same value, but they are not the same thing, and a stop
      // event proves it: one stop is reported twice under a single event_id,
      // once on arrival and once on departure, so the two reports must be
      // separate outbox rows or the queue's INSERT OR IGNORE would silently
      // drop the departure and leave the stop open forever.
      //
      // So rejections are matched in wire-id space and translated back, rather
      // than compared against row ids that were never what the server saw.
      const rejectedItemIds = items.filter((i) => rejectedSet.has(wireIdOf(i))).map((i) => i.id);

      // The server reports counts and the ids it refused, not the ids it took.
      // Everything sent that was not refused was accepted, so acceptance is
      // derived here rather than requiring the server to echo every id back.
      const acceptedIds = items.filter((i) => !rejectedSet.has(wireIdOf(i))).map((i) => i.id);

      const serverStatus = parseServerStatus(parsed.server_status);
      return {
        kind: 'accepted',
        acceptedIds,
        rejectedIds: rejectedItemIds,
        ...(serverStatus ? { serverStatus } : {}),
      };
    }

    if (response.status >= 400 && response.status < 500) {
      // Our request was malformed. Retrying identical bytes cannot help, so the
      // policy layer burns attempts and quarantines rather than looping.
      return { kind: 'rejected', reason: `HTTP ${response.status}: ${await safeText(response)}` };
    }

    return { kind: 'unavailable', reason: `HTTP ${response.status}: ${await safeText(response)}` };
  }
}

/**
 * Reads `server_status`, or undefined if it is absent or not understood.
 *
 * Checked field by field because it changes what the worker sees about their
 * own shift, and a newer server may send a status this app has never heard of.
 *
 * The timestamp is rewritten, not copied. The local log is ordered by comparing
 * timestamps as text, and Go drops trailing zeros: "08:04:00Z" sorts after
 * "08:04:00.500Z" because "Z" comes after ".".
 */
function parseServerStatus(value: unknown): ServerStatus | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { event_id, status, recorded_at } = value as Record<string, unknown>;
  if (typeof event_id !== 'string' || !isWorkerStatus(status) || typeof recorded_at !== 'string') {
    return undefined;
  }
  const at = new Date(recorded_at);
  if (Number.isNaN(at.getTime())) return undefined;
  return { eventId: event_id, status, recordedAt: at.toISOString() };
}

/**
 * The id the server knows this item by.
 *
 * Distinct from `item.id`, which identifies the row in the local outbox. They
 * coincide for positions and deliberately do not for stop events, where two
 * rows report one event_id.
 */
function wireIdOf(item: OutboxItem): string {
  const payload = item.payload as { reading_id?: unknown; event_id?: unknown };
  if (typeof payload?.reading_id === 'string') return payload.reading_id;
  if (typeof payload?.event_id === 'string') return payload.event_id;
  // Nothing recognisable on the wire: fall back to the row id so the item is
  // still matchable rather than silently unrejectable.
  return item.id;
}

/**
 * Retry-After is seconds in the server's responses, though the header also
 * permits an HTTP date. Both are handled; anything unparseable falls back to a
 * sane default rather than retrying immediately.
 */
function parseRetryAfter(header: string | null): number {
  const fallback = 2_000;
  if (!header) return fallback;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());

  return fallback;
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    // AbortError is what a timeout looks like; the raw name is not useful in a
    // log a human reads.
    return err.name === 'AbortError' ? 'request timed out' : err.message;
  }
  return String(err);
}

async function safeText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 200);
  } catch {
    return '<unreadable body>';
  }
}
