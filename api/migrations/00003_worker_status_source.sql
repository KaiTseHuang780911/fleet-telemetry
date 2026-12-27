-- +goose Up

-- Who authored this status event.
--
-- ADR-014 §6 has the server close a working period the worker forgot to end.
-- Without this column that inference is stored in the same shape as a button
-- press, and a timesheet would bill a guess as a claim -- which is the one
-- thing the whole ADR-002 / ADR-014 lineage exists to prevent. The schema has
-- solved this before: stop_events.source separates the device's detector from
-- the server's, and the measurement that made ADR-012 possible is only
-- possible because the two are distinguishable rows rather than one merged
-- opinion.
--
-- 'worker' and 'server', not 'client' and 'derived'. The parallel to
-- stop_events is real but the words would be wrong: a status event is not
-- derived from anything, it is either declared by a person or inferred by a
-- sweep, and naming the second 'derived' would invite reading it as evidence.
--
-- DEFAULT 'worker' backfills every row written by 7a through 7d, all of which
-- came from a device. The default stays afterwards so that the ingest path,
-- which carries no source on the wire, keeps writing worker events without the
-- wire format having to grow a field a device could lie about. The sweep names
-- its source explicitly.
ALTER TABLE worker_status_events
    ADD COLUMN source text NOT NULL DEFAULT 'worker';

ALTER TABLE worker_status_events
    ADD CONSTRAINT worker_status_events_source
        CHECK (source IN ('worker', 'server'));

-- The sweep's reads are "the newest status per vehicle" and "has this vehicle
-- already been closed at this instant", both of which the existing
-- (vehicle_id, recorded_at DESC) index serves. No index is added here: source
-- has two values across a table that holds a handful of rows per worker per
-- day, so an index on it would be read past rather than used.

-- A server-authored close is reproducible from the evidence that produced it,
-- so its id is a UUIDv5 over (vehicle_id, the closing instant) rather than a
-- fresh v7. Re-running the sweep therefore collides on the primary key and the
-- existing ON CONFLICT (id) DO NOTHING absorbs it.
--
-- This is why ADR-014 §6's concern about the sweep not being safely run twice
-- at once does not apply as written: §3 made this log append-only, so closing a
-- period is an INSERT and not the UPDATE the ADR assumed. See the amendment.

-- +goose Down

ALTER TABLE worker_status_events
    DROP CONSTRAINT IF EXISTS worker_status_events_source;

ALTER TABLE worker_status_events
    DROP COLUMN IF EXISTS source;
