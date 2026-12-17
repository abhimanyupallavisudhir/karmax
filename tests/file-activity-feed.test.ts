import crypto from 'node:crypto';
import pg from 'pg';
import { describe, expect, it, onTestFinished } from 'vitest';
import { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';
import { FILE_ACTIVITY_DOWN, insertFileActivity, migrateFileActivity } from '../src/store/file-activity.js';

/**
 * The file activity log read forward from a cursor (wiki planned/files-drive
 * § Phase 4 design, P4-2: a sync client never re-lists to find changes). Each
 * logged version is a batch with a `seq` handed out as events' are; a reader
 * never passes a seq whose transaction may still commit (PostgreSQL's
 * watermark), so nothing is skipped. On SQLite and PostgreSQL.
 */

const change = (path: string, op: 'add' | 'change' | 'delete' | 'move' = 'add', fromPath?: string) =>
  ({ path, op, ...(fromPath ? { fromPath } : {}), contentId: `c-${path}`, size: path.length });

describe.each(storeBackends)('file activity feed ($name)', ({ name, open }) => {
  it('hands each logged version a seq and reads rows after a cursor, in order, in pages that may split a version', async () => {
    const store = await open();
    const head0 = await store.fileActivityHead();
    expect(head0).toBe(0);
    await insertFileActivity(store.db, { projectId: 'p', place: 'd1', version: 'v1', at: 5, actor: 'user:a', via: 'sync',
      changes: [change('b.txt'), change('a.txt'), change('c.txt')] });
    await insertFileActivity(store.db, { projectId: 'other', place: 'x', version: 'w1', at: 6, actor: 'user:a', via: 'files', changes: [change('z')] });
    // An older `at` logged later (a task's version promoted after it was made) still comes after: order is the log's, not the clock's.
    await insertFileActivity(store.db, { projectId: 'p', place: 'd2', version: 'v2', at: 1, actor: 'task:t', via: 'task',
      changes: [change('m.txt', 'move', 'old/m.txt'), change('gone.txt', 'delete')] });
    const head = await store.fileActivityHead();
    expect(head).toBeGreaterThan(0);

    const all = await store.fileActivityFeed('p', { seq: 0 }, 100);
    // Versions in the log's order; one version's rows by id (stable, not meaningful).
    expect(all.rows.map((row) => row.place)).toEqual(['d1', 'd1', 'd1', 'd2', 'd2']);
    expect(all.rows.map((row) => row.path).slice(0, 3).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(all.rows.map((row) => row.path).slice(3).sort()).toEqual(['gone.txt', 'm.txt']);
    expect(all.rows[0]!.seq).toBeLessThan(all.rows[3]!.seq);
    expect(new Set(all.rows.slice(0, 3).map((row) => row.seq)).size).toBe(1);
    expect(all.rows.find((row) => row.path === 'm.txt')).toMatchObject({ op: 'move', fromPath: 'old/m.txt', version: 'v2', actor: 'task:t', via: 'task' });
    expect(all.more).toBe(false);
    expect(all.next.seq).toBe(head);

    // Pages of two: the first splits v1 (the cursor names the row), and the pages join up exactly.
    const seen: string[] = [];
    let cursor = { seq: 0 } as { seq: number; id?: string };
    for (let pages = 0; pages < 10; pages++) {
      const page = await store.fileActivityFeed('p', cursor, 2);
      seen.push(...page.rows.map((row) => row.path));
      cursor = page.next;
      if (!page.more) break;
    }
    expect(seen).toEqual(all.rows.map((row) => row.path));
    expect(cursor.seq).toBe(head);
    // Nothing new: an empty page, the cursor where it was.
    expect(await store.fileActivityFeed('p', cursor, 2)).toEqual({ rows: [], next: cursor, more: false });
    // A retried write (same rows) logs nothing twice.
    await insertFileActivity(store.db, { projectId: 'p', place: 'd1', version: 'v1', at: 5, actor: 'user:a', via: 'sync', changes: [change('a.txt')] });
    expect((await store.fileActivityFeed('p', cursor, 10)).rows).toEqual([]);
    // Which versions the log holds for a place (a version made without rows is a gap a client re-lists).
    expect(await store.fileActivityLogged('p', 'd1', ['v1', 'v9'])).toEqual(new Set(['v1']));
    await store.close();
  });

  it('adds the seq to a log made before it, and goes down and up again', async () => {
    const store = await open();
    const db = store.db;
    await db.exec(FILE_ACTIVITY_DOWN);
    // The log as B2 made it: no seq, no batches.
    await db.exec(`CREATE TABLE file_activity (
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL, place TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL,
      op TEXT NOT NULL, fromPath TEXT, kind TEXT NOT NULL, version TEXT NOT NULL, previousVersion TEXT,
      contentId TEXT, size INTEGER, at INTEGER NOT NULL, actor TEXT NOT NULL, via TEXT NOT NULL)`);
    await db.prepare(`INSERT INTO file_activity (id, projectId, place, path, pathHash, op, kind, version, at, actor, via)
      VALUES ('old', 'p', 'd', 'before.txt', 'h', 'add', 'file', 'v0', 1, 'user:a', 'files')`).run();
    await migrateFileActivity(db);
    await insertFileActivity(db, { projectId: 'p', place: 'd', version: 'v1', at: 2, actor: 'user:a', via: 'files', changes: [change('after.txt')] });
    // Rows from before the feed have no seq: a client starts from a listing, never from them.
    expect((await store.fileActivityFeed('p', { seq: 0 }, 10)).rows.map((row) => row.path)).toEqual(['after.txt']);
    await db.exec(FILE_ACTIVITY_DOWN);
    await migrateFileActivity(db);
    await insertFileActivity(db, { projectId: 'p', place: 'd', version: 'v2', at: 3, actor: 'user:a', via: 'files', changes: [change('x.txt')] });
    expect((await store.fileActivityFeed('p', { seq: 0 }, 10)).rows.map((row) => row.path)).toEqual(['x.txt']);
    void name;
    await store.close();
  });
});

// PostgreSQL hands out a seq at insert, not at commit: a version whose
// transaction commits after a later one must not be passed by a reader.
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
(postgresUrl ? it : it.skip)('never reads past a version still being committed (PostgreSQL)', async () => {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  onTestFinished(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const url = new URL(postgresUrl!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const store = await Store.create(url.toString());
  onTestFinished(() => store.close());
  // Two writers on their own connections, as two gateway processes are.
  const slow = new pg.Client({ connectionString: url.toString() }), fast = new pg.Client({ connectionString: url.toString() });
  await Promise.all([slow.connect(), fast.connect()]);
  onTestFinished(async () => { await Promise.all([slow.end(), fast.end()]); });
  const write = async (client: pg.Client, version: string, file: string) => {
    const { rows } = await client.query(`INSERT INTO file_activity_batches ("projectId", place, version, at) VALUES ('p', 'd', $1, 1) RETURNING seq`, [version]);
    await client.query(`INSERT INTO file_activity (id, "projectId", place, path, "pathHash", op, kind, version, at, actor, via, seq)
      VALUES ($1, 'p', 'd', $2, $1, 'add', 'file', $3, 1, 'user:a', 'sync', $4)`, [`id-${file}`, file, version, rows[0].seq]);
  };
  await slow.query('BEGIN');
  await write(slow, 'v-late', 'late.txt');   // lower seq, not committed yet
  await write(fast, 'v-early', 'early.txt'); // higher seq, committed
  const before = await store.fileActivityFeed('p', { seq: 0 }, 10);
  expect(before.rows).toEqual([]);
  expect(before.next.seq).toBe(0);
  await slow.query('COMMIT');
  const after = await store.fileActivityFeed('p', before.next, 10);
  expect(after.rows.map((row) => row.path)).toEqual(['late.txt', 'early.txt']);
});
