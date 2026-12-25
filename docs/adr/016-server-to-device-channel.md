# ADR-016: The server answers the device in the upload reply

- **Status:** accepted
- **Date:** 2026-12-24

## Context

Until now data has only gone up. ADR-014's backstop broke that assumption: `api
sweep` closes a shift the worker forgot to end, and the phone is never told. A
worker forgets to end Monday, the server closes it, and on Tuesday the phone
still says `working`. The state machine offers no Start work button from
`working`, so nothing is declared and the server reads the whole of Tuesday as
off shift. The worker sees a screen telling them they are on the clock.

Phase 9 needs a downstream channel too, for jobs. This is the smaller case and
arrives first.

## Decision

**The device always starts the exchange.** No push, no socket.

**A small piece of state rides on the reply to `POST /v1/telemetry`.** The reply
gains `server_status`: event id, status and `recorded_at`. It is present only
when the newest status event for that vehicle was written by the server. The
normal reply is unchanged, and an old app ignores the field.

**The device stores it as an event, not as a command.** It goes into the phone's
own append-only status log with `source = 'server'`, and the newest event by
`recorded_at` is the current status, as on the server. So a button the worker
pressed later always wins, whatever order things arrive in, and hearing the same
answer on every upload is a no-op because the id is the same.

**The server says nothing while it might be wrong.** Two cases:

- *The device is catching up.* If the oldest reading in the batch is more than
  5 minutes older than the batch's own `sent_at`, this is a backlog. Positions
  are written about a second after the reply (ADR-003), so evidence that
  disproves the close may be in the very batch being answered. Both times come
  from the device's clock, so a wrong clock cancels out.
- *The close is already disproved.* The sweep withdraws it on its next run
  (ADR-014, 2026-12-23), and until then the reply leaves it out.

A failed lookup is logged and left out. It must not fail an upload that has
already been accepted.

## Alternatives considered

**Push (FCM).** Reaches a phone that is not uploading. It also adds a Google
dependency, a token to register and refresh, and a delivery that is allowed to
fail, so the reply would still be needed underneath it.

**The phone polls `GET /v1/vehicles/{id}/status`.** The endpoint exists. It costs
a second request and radio wake-up for something that changes a few times a
month, the phone does not know its vehicle id, and the background task would need
its own schedule. Phase 9 will still want a poll for jobs, which are larger than a
reply should carry.

**The phone decides alone, with its own 8-hour rule.** Works offline, but it is a
second detector of the same thing with its own thresholds. ADR-012 is the record
of what two of those cost.

**Close on the server and reopen the next day automatically.** The server would be
declaring that somebody started work. It has never been allowed to do that: it
withdraws its own mistakes, and people make claims.

## Consequences

- The Tuesday phone says "Off shift", explains why, and offers Start work.
- **Only a worker who opens the app sees it.** Nothing buzzes. The permanent
  tracking notification could carry the message, and is the obvious next step.
- **A phone in privacy mode hears nothing**, because it uploads nothing. That is
  harmless: privacy is only reachable once the shift has ended.
- Every upload now costs one more indexed read, about one per device per 30 s.
- **Anyone who knows a device id can read this.** They can already read more from
  `GET /v1/vehicles/{id}/status`. Phase 8 (ADR-015) closes both, and has to come
  before jobs travel this way.
- Not in effect until an APK ships.

**Revisit when:** phase 9 needs to send something larger than a status, or
something must reach a phone that is not uploading.
