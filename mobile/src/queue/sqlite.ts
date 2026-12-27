/**
 * SQLite-backed outbox. This is the durability the queue's guarantees rest on.
 *
 * Uses the async expo-sqlite API (SDK 57): `openDatabaseAsync`, `runAsync`,
 * `getAllAsync`, `withExclusiveTransactionAsync`. The older callback-based
 * `transaction()` API is gone.
 */

import * as SQLite from 'expo-sqlite';

import type { OutboxItem, OutboxStore, ServerStatus } from './types';

/** One fix as held in local history. Mirrors what the map needs, nothing more. */
export interface LocalFix {
  readingId: string;
  /** ISO 8601, device clock at capture. */
  recordedAt: string;
  lat: number;
  lon: number;
  speedMps?: number;
  accuracyM?: number;
  batteryPct?: number;
  motionState?: string;
}

/** One worker-status event as held locally. */
export interface LocalStatus {
  eventId: string;
  status: string;
  /** ISO 8601 UTC, device clock at declaration. */
  recordedAt: string;
  lat?: number;
  lon?: number;
  /** Who wrote it. Absent means the worker. See ADR-016. */
  source?: 'worker' | 'server';
}

const DB_NAME = 'fleet-outbox.db';

/**
 * Schema version, tracked in SQLite's own `user_version` pragma.
 *
 * A hand-rolled migration counter rather than a migration library: there is one
 * table and the app is the only writer. If this grows past a handful of steps,
 * that is the moment to reach for something with rollback support.
 */
const SCHEMA_VERSION = 4;

interface OutboxRow {
  id: string;
  kind: string;
  recorded_at: string;
  payload: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
}

export class SqliteOutbox implements OutboxStore {
  private closed = false;

  private constructor(private readonly db: SQLite.SQLiteDatabase) {}

  /**
   * Guards every method against use after close.
   *
   * Without this, calling into a closed handle surfaces as
   * "NativeDatabase.prepareAsync has been rejected -> NullPointerException",
   * which says nothing about what actually went wrong. The null pointer is the
   * released native database; the real fault is upstream, in whatever kept a
   * reference to a store it had already closed.
   */
  private assertOpen(): void {
    if (this.closed) {
      throw new Error('SqliteOutbox has been closed; this handle can no longer be used');
    }
  }

  /**
   * Opens the outbox.
   *
   * `isolated` asks expo-sqlite for an independent native connection rather
   * than the cached one it hands out by default for a given database name.
   *
   * That default is shared state with no reference counting, and it caused a
   * real failure: the background location task opened a store per delivery and
   * closed it in a `finally`, believing it held its own handle. It did not — it
   * held the UI's, and closing it released the native database out from under
   * the running screen. Every subsequent call failed with
   * "NativeDatabase.prepareAsync has been rejected -> NullPointerException",
   * and status polling stopped for the rest of the session. The `closed` flag
   * on this class could not catch it, because the handle that was closed was a
   * different SqliteOutbox instance than the one that broke.
   *
   * Two connections to one file are safe here: WAL allows a reader alongside a
   * writer, and `busy_timeout` makes the loser of a write race wait instead of
   * failing.
   */
  static async open(
    name: string = DB_NAME,
    { isolated = false }: { isolated?: boolean } = {},
  ): Promise<SqliteOutbox> {
    const db = await SQLite.openDatabaseAsync(name, { useNewConnection: isolated });

    // WAL lets a read proceed while a write is in flight. The app records
    // positions on a timer while a drain may be reading the queue, and the
    // default rollback journal would make those two block each other.
    //
    // busy_timeout matters once background location is running: the headless
    // task and the UI are separate writers on the same file, and WAL still
    // serialises writers. Without a timeout the loser fails immediately with
    // SQLITE_BUSY rather than waiting its turn — which would drop a location
    // fix purely because the user happened to tap a button at that moment.
    //
    // foreign_keys is off by default in SQLite and has to be asked for
    // per-connection, which is a common silent source of orphaned rows.
    await db.execAsync(
      'PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;',
    );

    await SqliteOutbox.migrate(db);
    return new SqliteOutbox(db);
  }

  private static async migrate(db: SQLite.SQLiteDatabase): Promise<void> {
    const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    const current = row?.user_version ?? 0;
    if (current >= SCHEMA_VERSION) return;

    await db.withExclusiveTransactionAsync(async (txn) => {
      if (current < 1) {
        await txn.execAsync(`
          CREATE TABLE IF NOT EXISTS outbox (
            id          TEXT PRIMARY KEY NOT NULL,
            kind        TEXT NOT NULL,
            recorded_at TEXT NOT NULL,
            payload     TEXT NOT NULL,
            attempts    INTEGER NOT NULL DEFAULT 0,
            last_error  TEXT,
            created_at  TEXT NOT NULL
          );

          -- Every read is "oldest first", so this index is the queue's whole
          -- access pattern rather than an optimisation.
          CREATE INDEX IF NOT EXISTS outbox_created_idx ON outbox (created_at, id);

          -- Small key/value table for things that must persist but are not
          -- queue items: the device id, chiefly. Kept in the same database so
          -- there is one file to reason about and one transaction boundary.
          CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
          );

          -- Quarantined items. Kept rather than deleted so a device that keeps
          -- failing can be inspected instead of silently losing the data.
          CREATE TABLE IF NOT EXISTS outbox_dead (
            id            TEXT PRIMARY KEY NOT NULL,
            kind          TEXT NOT NULL,
            recorded_at   TEXT NOT NULL,
            payload       TEXT NOT NULL,
            attempts      INTEGER NOT NULL,
            reason        TEXT NOT NULL,
            created_at    TEXT NOT NULL,
            quarantined_at TEXT NOT NULL
          );
        `);
      }
      if (current < 2) {
        // Local history, separate from the queue.
        //
        // The outbox is a queue: a row is deleted the moment the server
        // confirms it, which is exactly right for delivery and useless for
        // drawing a map. Reading the route from the outbox would show it
        // emptying as sync succeeded — the better the upload worked, the less
        // there would be to see.
        //
        // So fixes are written twice: once to the queue for delivery, once
        // here to be looked at. Duplicated on purpose; the two have different
        // lifetimes and conflating them is what made the map need a network
        // round trip to show data the device had just captured itself.
        await txn.execAsync(`
          CREATE TABLE IF NOT EXISTS positions_local (
            reading_id   TEXT PRIMARY KEY NOT NULL,
            recorded_at  TEXT NOT NULL,
            lat          REAL NOT NULL,
            lon          REAL NOT NULL,
            speed_mps    REAL,
            accuracy_m   REAL,
            battery_pct  INTEGER,
            motion_state TEXT
          );

          -- Every read is "the last N hours, oldest first".
          CREATE INDEX IF NOT EXISTS positions_local_time_idx
            ON positions_local (recorded_at);
        `);
      }
      if (current < 3) {
        // Declared status, kept locally for the same reason positions_local
        // exists: the outbox deletes a row the moment the server confirms it,
        // so the queue cannot answer "what am I right now, and since when".
        // The better sync worked, the less the screen would know.
        //
        // Append-only, like the server's worker_status_events. A correction is
        // a new row, never an UPDATE — which is what lets a late-draining
        // outbox amend the past without this table and the server's disagreeing
        // about what was declared.
        await txn.execAsync(`
          CREATE TABLE IF NOT EXISTS status_local (
            event_id    TEXT PRIMARY KEY NOT NULL,
            status      TEXT NOT NULL,
            recorded_at TEXT NOT NULL,
            lat         REAL,
            lon         REAL
          );

          -- Every read is "the newest one", and occasionally "today's".
          CREATE INDEX IF NOT EXISTS status_local_time_idx
            ON status_local (recorded_at);
        `);
      }
      if (current < 4) {
        // Who wrote each event, the same column the server's table has. Every
        // row already here was a button press, which is what the default says.
        await txn.execAsync(
          `ALTER TABLE status_local ADD COLUMN source TEXT NOT NULL DEFAULT 'worker'`,
        );
      }
      await txn.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  async enqueue(items: OutboxItem[]): Promise<void> {
    if (items.length === 0) return;
    this.assertOpen();

    await this.db.withExclusiveTransactionAsync(async (txn) => {
      for (const item of items) {
        // INSERT OR IGNORE, not REPLACE. Re-enqueueing an id already present
        // must not reset its attempt count, or an item that keeps being
        // re-recorded could never reach the quarantine threshold.
        await txn.runAsync(
          `INSERT OR IGNORE INTO outbox
             (id, kind, recorded_at, payload, attempts, last_error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            item.id,
            item.kind,
            item.recordedAt,
            JSON.stringify(item.payload),
            item.attempts,
            item.lastError,
            item.createdAt,
          ],
        );
      }
    });
  }

  async peek(limit: number): Promise<OutboxItem[]> {
    this.assertOpen();
    const rows = await this.db.getAllAsync<OutboxRow>(
      `SELECT id, kind, recorded_at, payload, attempts, last_error, created_at
         FROM outbox
        ORDER BY created_at, id
        LIMIT ?`,
      [limit],
    );
    return rows.map(toItem);
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    this.assertOpen();
    await this.db.runAsync(
      `DELETE FROM outbox WHERE id IN (${placeholders(ids.length)})`,
      ids,
    );
  }

  async recordFailure(ids: string[], error: string): Promise<void> {
    if (ids.length === 0) return;
    this.assertOpen();
    await this.db.runAsync(
      `UPDATE outbox
          SET attempts = attempts + 1, last_error = ?
        WHERE id IN (${placeholders(ids.length)})`,
      [error, ...ids],
    );
  }

  async quarantine(ids: string[], reason: string): Promise<void> {
    if (ids.length === 0) return;
    this.assertOpen();

    // Copy then delete, in one transaction. Doing it in two statements outside
    // a transaction risks a crash between them, which would either lose the
    // item or leave it in both tables.
    await this.db.withExclusiveTransactionAsync(async (txn) => {
      await txn.runAsync(
        `INSERT OR REPLACE INTO outbox_dead
           (id, kind, recorded_at, payload, attempts, reason, created_at, quarantined_at)
         SELECT id, kind, recorded_at, payload, attempts, ?, created_at, ?
           FROM outbox
          WHERE id IN (${placeholders(ids.length)})`,
        [reason, new Date().toISOString(), ...ids],
      );
      await txn.runAsync(
        `DELETE FROM outbox WHERE id IN (${placeholders(ids.length)})`,
        ids,
      );
    });
  }

  async count(): Promise<number> {
    this.assertOpen();
    const row = await this.db.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM outbox');
    return row?.n ?? 0;
  }

  async deadCount(): Promise<number> {
    this.assertOpen();
    const row = await this.db.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM outbox_dead');
    return row?.n ?? 0;
  }

  async trimToCap(cap: number): Promise<number> {
    this.assertOpen();
    const total = await this.count();
    const excess = total - cap;
    if (excess <= 0) return 0;

    // Delete by subquery rather than reading ids into JS first: it is one
    // statement, and it cannot race an insert happening between the read and
    // the delete.
    const result = await this.db.runAsync(
      `DELETE FROM outbox WHERE id IN (
         SELECT id FROM outbox ORDER BY created_at, id LIMIT ?
       )`,
      [excess],
    );
    return result.changes;
  }

  async getSetting(key: string): Promise<string | null> {
    this.assertOpen();
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM settings WHERE key = ?',
      [key],
    );
    return row?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    this.assertOpen();
    await this.db.runAsync(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, value],
    );
  }

  /** Quarantined items, newest first, for the debug screen. */
  async deadItems(limit = 20): Promise<{ id: string; reason: string; attempts: number }[]> {
    return this.db.getAllAsync<{ id: string; reason: string; attempts: number }>(
      'SELECT id, reason, attempts FROM outbox_dead ORDER BY quarantined_at DESC LIMIT ?',
      [limit],
    );
  }

  /** Test and debug support. */
  async clear(): Promise<void> {
    await this.db.execAsync('DELETE FROM outbox; DELETE FROM outbox_dead;');
  }

  /**
   * Records fixes to local history, for the map to read without a network.
   *
   * INSERT OR IGNORE on the same client id the server deduplicates on, so a
   * re-record is a no-op for the same reason a resend is.
   */
  async recordLocal(fixes: LocalFix[]): Promise<void> {
    if (fixes.length === 0) return;
    this.assertOpen();

    await this.db.withExclusiveTransactionAsync(async (txn) => {
      for (const f of fixes) {
        await txn.runAsync(
          `INSERT OR IGNORE INTO positions_local
             (reading_id, recorded_at, lat, lon, speed_mps, accuracy_m, battery_pct, motion_state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            f.readingId,
            f.recordedAt,
            f.lat,
            f.lon,
            f.speedMps ?? null,
            f.accuracyM ?? null,
            f.batteryPct ?? null,
            f.motionState ?? null,
          ],
        );
      }
    });
  }

  /** Local history within a window, oldest first. */
  async localSince(fromIso: string, limit = 5000): Promise<LocalFix[]> {
    this.assertOpen();
    const rows = await this.db.getAllAsync<{
      reading_id: string;
      recorded_at: string;
      lat: number;
      lon: number;
      speed_mps: number | null;
      accuracy_m: number | null;
      battery_pct: number | null;
      motion_state: string | null;
    }>(
      `SELECT reading_id, recorded_at, lat, lon, speed_mps, accuracy_m, battery_pct, motion_state
         FROM positions_local
        WHERE recorded_at >= ?
        ORDER BY recorded_at
        LIMIT ?`,
      [fromIso, limit],
    );

    return rows.map((r) => ({
      readingId: r.reading_id,
      recordedAt: r.recorded_at,
      lat: r.lat,
      lon: r.lon,
      speedMps: r.speed_mps ?? undefined,
      accuracyM: r.accuracy_m ?? undefined,
      batteryPct: r.battery_pct ?? undefined,
      motionState: r.motion_state ?? undefined,
    }));
  }

  /**
   * Records a status declaration locally.
   *
   * INSERT OR IGNORE on the same id the server deduplicates on, so a re-record
   * is a no-op for the same reason a resend is.
   */
  async recordStatusLocal(event: LocalStatus): Promise<void> {
    this.assertOpen();
    await this.db.runAsync(
      `INSERT OR IGNORE INTO status_local (event_id, status, recorded_at, lat, lon)
       VALUES (?, ?, ?, ?, ?)`,
      [event.eventId, event.status, event.recordedAt, event.lat ?? null, event.lon ?? null],
    );
  }

  /**
   * Keeps a status the server wrote, beside the worker's own.
   *
   * INSERT OR IGNORE, because every upload reply repeats it until the worker
   * declares something newer. True only when the row was new.
   */
  async recordServerStatus(status: ServerStatus): Promise<boolean> {
    this.assertOpen();
    const result = await this.db.runAsync(
      `INSERT OR IGNORE INTO status_local (event_id, status, recorded_at, source)
       VALUES (?, ?, ?, 'server')`,
      [status.eventId, status.status, status.recordedAt],
    );
    return result.changes > 0;
  }

  /**
   * The newest status event, or null on a device that has never had one.
   *
   * Ordered by `recorded_at`, never by insertion order alone. The distinction is the
   * whole reason this is an event log: a queue that drains hours late delivers
   * declarations out of order relative to when they were written, and ordering
   * by arrival would let a stale transition win by landing second.
   *
   * Arrival breaks a tie, as `received_at` does on the server. A worker who
   * started a shift and never moved is closed at the instant they started, so
   * the two events share a timestamp. `rowid` is SQLite's own insertion counter.
   */
  async currentStatusLocal(): Promise<LocalStatus | null> {
    this.assertOpen();
    const row = await this.db.getFirstAsync<{
      event_id: string;
      status: string;
      recorded_at: string;
      lat: number | null;
      lon: number | null;
      source: string;
    }>(
      `SELECT event_id, status, recorded_at, lat, lon, source
         FROM status_local
        ORDER BY recorded_at DESC, rowid DESC
        LIMIT 1`,
    );
    if (!row) return null;
    return {
      eventId: row.event_id,
      status: row.status,
      recordedAt: row.recorded_at,
      lat: row.lat ?? undefined,
      lon: row.lon ?? undefined,
      source: row.source === 'server' ? 'server' : 'worker',
    };
  }

  /**
   * How many status declarations are still waiting to be sent.
   *
   * Counted from the outbox rather than tracked separately, so it cannot drift:
   * a row is in the queue exactly until the server confirms it.
   */
  async pendingStatusCount(): Promise<number> {
    this.assertOpen();
    const row = await this.db.getFirstAsync<{ n: number }>(
      `SELECT count(*) AS n FROM outbox WHERE kind = 'status_event'`,
    );
    return row?.n ?? 0;
  }

  /**
   * Drops local history older than the cutoff, and reports how many went.
   *
   * Unbounded local history would grow for the life of the install — roughly
   * 8,600 rows a day at the active tier. This is a cache for the map, not a
   * second source of truth; the server holds the archive.
   */
  async pruneLocal(beforeIso: string): Promise<number> {
    this.assertOpen();
    const result = await this.db.runAsync(
      `DELETE FROM positions_local WHERE recorded_at < ?`,
      [beforeIso],
    );
    return result.changes ?? 0;
  }

  async close(): Promise<void> {
    // Idempotent: closing twice is a no-op rather than an error, because
    // cleanup paths are exactly where double-calls happen.
    if (this.closed) return;
    this.closed = true;
    await this.db.closeAsync();
  }
}

function toItem(row: OutboxRow): OutboxItem {
  return {
    id: row.id,
    kind: row.kind as OutboxItem['kind'],
    recordedAt: row.recorded_at,
    payload: JSON.parse(row.payload),
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

/**
 * Builds `?, ?, ?` for an IN clause.
 *
 * Batch sizes here are in the hundreds, well under SQLite's variable limit
 * (32766 on modern builds, 999 on older ones). The batch size cap in
 * SyncConfig is what keeps that true.
 */
function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}
