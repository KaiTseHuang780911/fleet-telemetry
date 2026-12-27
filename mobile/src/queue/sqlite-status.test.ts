/**
 * The local status log against a real SQLite, not a mock.
 *
 * Two things here cannot be seen by reading the SQL: that a phone already on
 * schema 3 upgrades without losing its rows, and which of two events with the
 * same timestamp wins. Node ships SQLite, so no dependency is needed.
 */

import * as SQLite from 'expo-sqlite';

import { SqliteOutbox } from './sqlite';

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));

/** The slice of node:sqlite used here. This project has no @types/node. */
interface NodeDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}
const { DatabaseSync } = jest.requireActual<{
  DatabaseSync: new (path: string) => NodeDatabase;
}>('node:sqlite');

/** Presents a Node database through the calls SqliteOutbox makes. */
function adapt(db: NodeDatabase): SQLite.SQLiteDatabase {
  const handle = {
    execAsync: async (sql: string) => db.exec(sql),
    runAsync: async (sql: string, params: unknown[] = []) => db.prepare(sql).run(...params),
    getFirstAsync: async (sql: string, params: unknown[] = []) =>
      db.prepare(sql).get(...params) ?? null,
    getAllAsync: async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    withExclusiveTransactionAsync: async (fn: (txn: unknown) => Promise<void>) => {
      db.exec('BEGIN');
      await fn(handle);
      db.exec('COMMIT');
    },
    closeAsync: async () => undefined,
  };
  return handle as unknown as SQLite.SQLiteDatabase;
}

async function open(db: NodeDatabase): Promise<SqliteOutbox> {
  jest.mocked(SQLite.openDatabaseAsync).mockResolvedValue(adapt(db));
  return SqliteOutbox.open();
}

const START = '2026-12-21T08:04:00.000Z';
const working = { eventId: 'w1', status: 'working', recordedAt: START };

describe('the local status log', () => {
  it('upgrades a phone on schema 3 and keeps its rows', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE status_local (
        event_id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL,
        recorded_at TEXT NOT NULL, lat REAL, lon REAL
      );
      INSERT INTO status_local VALUES ('w1', 'working', '${START}', 49.1, -122.8);
      PRAGMA user_version = 3;
    `);

    const store = await open(db);

    expect(await store.currentStatusLocal()).toEqual({
      ...working,
      lat: 49.1,
      lon: -122.8,
      source: 'worker',
    });
  });

  it('lets the server end a shift, and the worker start another', async () => {
    const store = await open(new DatabaseSync(':memory:'));
    await store.recordStatusLocal(working);

    await store.recordServerStatus({
      eventId: 's1',
      status: 'off_shift',
      recordedAt: '2026-12-21T17:02:00.000Z',
    });
    expect(await store.currentStatusLocal()).toMatchObject({ status: 'off_shift', source: 'server' });

    await store.recordStatusLocal({
      eventId: 'w2',
      status: 'working',
      recordedAt: '2026-12-22T08:00:00.000Z',
    });
    expect(await store.currentStatusLocal()).toMatchObject({ status: 'working', source: 'worker' });
  });

  // A worker who started and never moved is closed at the instant they started.
  // The ids are chosen so that ordering by id would pick the wrong one.
  it('prefers the later arrival when two events share a timestamp', async () => {
    const store = await open(new DatabaseSync(':memory:'));
    await store.recordStatusLocal({ ...working, eventId: 'zzz' });
    const close = { eventId: 'aaa', status: 'off_shift', recordedAt: START };

    await store.recordServerStatus(close);
    expect(await store.currentStatusLocal()).toMatchObject({ status: 'off_shift' });

    // Withdrawn, then the old close is repeated by a reply that was in flight.
    await store.recordServerStatus({ eventId: 'bbb', status: 'working', recordedAt: START });
    await store.recordServerStatus(close);
    expect(await store.currentStatusLocal()).toMatchObject({ status: 'working', source: 'server' });
  });

  // The answer decides whether the phone raises an alert, and every upload reply
  // repeats the same event.
  it('says whether a status from the server is new', async () => {
    const store = await open(new DatabaseSync(':memory:'));
    const close = { eventId: 's1', status: 'off_shift', recordedAt: START };

    expect(await store.recordServerStatus(close)).toBe(true);
    expect(await store.recordServerStatus(close)).toBe(false);

    const withdrawal = { eventId: 's2', status: 'working', recordedAt: START };
    expect(await store.recordServerStatus(withdrawal)).toBe(true);
    expect(await store.recordServerStatus(close)).toBe(false);
  });

  it('does not let an old close override a button pressed since', async () => {
    const store = await open(new DatabaseSync(':memory:'));
    await store.recordStatusLocal({ ...working, eventId: 'b1', status: 'on_break' });
    await store.recordServerStatus({
      eventId: 's1',
      status: 'off_shift',
      recordedAt: '2026-12-20T17:02:00.000Z',
    });
    expect(await store.currentStatusLocal()).toMatchObject({ status: 'on_break' });
  });
});
