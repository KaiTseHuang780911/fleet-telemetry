-- +goose Up

-- The first thing in this schema a human *says* rather than a sensor measures.
--
-- Everything before this is device-authored fact: a position is what the GPS
-- reported, a client stop is what the device's detector concluded. Neither can
-- be wrong on purpose. A shift button can, and the hours it produces are a
-- payroll artifact, so a claim is stored as a claim and compared against the
-- evidence rather than trusted. See ADR-014.
CREATE TABLE worker_status_events (
    -- Client-generated UUIDv7, same reasoning as positions.reading_id: it makes
    -- replay a no-op. Unlike stop_events these rows are immutable once written
    -- -- a transition does not later "complete" the way an open stop does -- so
    -- ingestion is ON CONFLICT DO NOTHING rather than an upsert.
    id          uuid PRIMARY KEY,
    vehicle_id  uuid NOT NULL REFERENCES vehicles(id),

    -- 'privacy' is a status rather than a separate flag on purpose. A worker in
    -- privacy mode is not working, and modelling it as a parallel boolean
    -- admits incoherent combinations (working AND private) that this cannot
    -- represent. The cost is that "who is off shift" must ask for
    -- ('off_shift', 'privacy'); that is the better wart.
    --
    -- ADR-014 requires privacy to be entered only from off_shift. That is a UI
    -- constraint, NOT a constraint here: the log records what the device
    -- reported, and an illegal transition is something to flag for a human, not
    -- to refuse at the door. Refusing it would discard the only evidence that
    -- the device misbehaved.
    status      text NOT NULL,

    -- Two clocks, the same split as positions and for the same reason.
    -- recorded_at is the worker's own device clock -- the one they can set
    -- backwards to buy paid hours. received_at is ours.
    --
    -- Nothing here can recover the truth from a forged clock; a per-device
    -- token does not help either, because the forger holds the token. What the
    -- pair affords is detection: an event claiming 08:00 that arrived at 14:00
    -- either sat in the outbox for six hours or is a lie, and while one event
    -- cannot distinguish those, a week of them can. Stated as detection, not
    -- prevention. See ADR-014.
    recorded_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),

    -- Where the worker was when they pressed the button, when the device had a
    -- fix to offer. A snapshot rather than a join to the nearest position: the
    -- join is a window function on every read, and the fix at press time is the
    -- evidence actually wanted. NULL when the device had no fix -- a button
    -- press with GPS still warming up is normal, not an error.
    lat         double precision,
    lon         double precision,

    CONSTRAINT worker_status_events_status
        CHECK (status IN ('working', 'on_break', 'off_shift', 'privacy')),

    -- Half a coordinate is not a location. Allowing one without the other would
    -- put a row in the table that no consumer can use and every consumer has to
    -- branch on.
    CONSTRAINT worker_status_events_position_complete
        CHECK ((lat IS NULL) = (lon IS NULL)),

    CONSTRAINT worker_status_events_lat_range CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
    CONSTRAINT worker_status_events_lon_range CHECK (lon IS NULL OR lon BETWEEN -180 AND 180)
);

-- Both reads this table serves are "for this vehicle, newest first": the
-- current status is LIMIT 1 off the front, and a timesheet is a range scan.
-- Ordered by recorded_at, not received_at, because a late-draining outbox
-- amends the past -- an event delivered four hours late belongs where the
-- worker put it, not where it arrived.
CREATE INDEX worker_status_events_vehicle_recorded_idx
    ON worker_status_events (vehicle_id, recorded_at DESC);

-- How many items the device still had queued when it last spoke to us.
--
-- A timesheet read from an offline-first system is provisional: the outbox
-- amends history by design, and the server can never know a device's queue is
-- empty. This does not fix that -- nothing can -- but it turns an unanswerable
-- question into a reported one. "0 pending as of 14:32" is a settled day;
-- "214 pending as of 09:10" is not, and saying so beats hedging on every row
-- forever.
--
-- Honest about its limits: the depth is true at send time only, so a device
-- that is switched off reports nothing and the figure ages. It is a lower bound
-- on staleness, not proof of completeness. queue_depth_at is what makes that
-- legible -- a depth with no asof is a number that lies with confidence.
--
-- Columns on vehicles rather than a side table. This makes a table whose own
-- comment calls it low-volume take one UPDATE per batch, roughly every 30 s per
-- device: ~2,900 a day each, HOT-updatable because neither column is indexed.
-- At fleet sizes this project will see that is noise. Move it to its own table
-- if vehicles ever acquires an index that these updates would churn.
ALTER TABLE vehicles
    ADD COLUMN queue_depth    integer,
    ADD COLUMN queue_depth_at timestamptz;

ALTER TABLE vehicles
    ADD CONSTRAINT vehicles_queue_depth_non_negative
        CHECK (queue_depth IS NULL OR queue_depth >= 0);

-- A depth without the time it was true is uninterpretable, so the pair is
-- all-or-nothing in the same way lat/lon above is.
ALTER TABLE vehicles
    ADD CONSTRAINT vehicles_queue_depth_complete
        CHECK ((queue_depth IS NULL) = (queue_depth_at IS NULL));

-- +goose Down

ALTER TABLE vehicles
    DROP CONSTRAINT IF EXISTS vehicles_queue_depth_complete,
    DROP CONSTRAINT IF EXISTS vehicles_queue_depth_non_negative;

ALTER TABLE vehicles
    DROP COLUMN IF EXISTS queue_depth_at,
    DROP COLUMN IF EXISTS queue_depth;

DROP TABLE IF EXISTS worker_status_events;
