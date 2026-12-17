import crypto from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqlDatabase, type SqlDatabase } from '../src/store/sql.js';
import {
  DAV_LIMITS, LockLimit, PropertyLimit, carryProperties, childLocks, dropProperties, getLock, locksCovering, locksWithin, migrateDav,
  patchProperties, propertiesOf, takeLock,
} from '../src/store/dav.js';
import { davSegments } from '../src/domain/dav.js';
import { pathHash } from '../src/domain/file-activity.js';
import { LISTING_PAGE_MAX, listingPageOf, pageListing } from '../src/world/project-files.js';
import { bodyDeadlineMs } from '../src/gateway/server.js';

/**
 * WebDAV's own state at size (wiki features/project-files § WebDAV): locks and
 * dead properties are read by a path's subtree through an index, never by
 * reading a project's rows; expired locks are swept when read; and a client
 * can't grow them without bound (a lock's owner, live locks per person, dead
 * properties per file). On SQLite and PostgreSQL.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
const backends = [{ name: 'SQLite', postgres: false }, ...(postgresUrl ? [{ name: 'PostgreSQL', postgres: true }] : [])];

async function database(postgres: boolean): Promise<SqlDatabase> {
  let target = ':memory:';
  if (postgres) {
    const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
    const admin = async (sql: string) => { const client = new pg.Client({ connectionString: postgresUrl }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };
    await admin(`CREATE SCHEMA ${schema}`);
    cleanups.push(() => admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
    const url = new URL(postgresUrl!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    target = url.toString();
  }
  const db = openSqlDatabase(target);
  cleanups.push(() => db.close());
  await migrateDav(db);
  return db;
}

const set = (name: string, value = '<x/>') => ({ op: 'set' as const, ns: 'urn:t', name, value });
const lockOf = (path: string, principal = 'user:a', depth: '0' | 'infinity' = '0') =>
  ({ projectId: 'p', path, depth, scope: 'exclusive' as const, principal, timeoutSeconds: 60 });

describe.each(backends)('WebDAV state ($name)', ({ postgres }) => {
  it('reads a path\'s subtree exactly: not a sibling sharing its prefix, also past the indexed key\'s length', async () => {
    const db = await database(postgres);
    const long = 'L'.repeat(450);
    const paths = ['a', 'a/b', 'a/b/c', 'a/bc', 'ab', 'a/b0', long, `${long}/y`, `${long}/y/z`, `${long}z`, `${long}z/y`];
    for (const path of paths) await patchProperties(db, 'p', path, [set('v', `<v>${path.length}</v>`)], 1);
    await patchProperties(db, 'other', 'a/b/c', [set('v')], 1);
    await carryProperties(db, 'p', 'a/b', 'm', false, 2);
    const has = async (path: string, project = 'p') => (await propertiesOf(db, project, path)).length > 0;
    expect([await has('a/b'), await has('a/b/c'), await has('m'), await has('m/c')]).toEqual([false, false, true, true]);
    expect([await has('a'), await has('a/bc'), await has('ab'), await has('a/b0'), await has('a/b/c', 'other')]).toEqual([true, true, true, true, true]);
    await carryProperties(db, 'p', long, 'k', true, 3);
    expect([await has('k'), await has('k/y'), await has('k/y/z'), await has('kz'), await has(`${long}/y`)]).toEqual([true, true, true, false, true]);
    await dropProperties(db, 'p', long);
    expect([await has(long), await has(`${long}/y/z`), await has(`${long}z`), await has(`${long}z/y`)]).toEqual([false, false, true, true]);

    for (const path of ['a', 'a/b', 'a/b/c', 'a/bc', `${long}/y`, `${long}z`]) await takeLock(db, lockOf(path, `user:${path.length}`), 10);
    const within = async (path: string) => (await locksWithin(db, 'p', path, 20)).map((lock) => lock.path).sort();
    expect(await within('a/b')).toEqual(['a/b', 'a/b/c']);
    expect(await within(long)).toEqual([`${long}/y`]);
    expect((await childLocks(db, 'p', 'a', 20)).map((lock) => lock.path).sort()).toEqual(['a/b', 'a/bc']);
  });

  it('sweeps expired locks when they are read, not only when one is taken', async () => {
    const db = await database(postgres);
    const lock = await takeLock(db, { ...lockOf('f/x'), timeoutSeconds: 1 }, 0);
    await takeLock(db, { ...lockOf('f/y'), timeoutSeconds: 1 }, 0);
    const rows = async () => Number(((await db.prepare('SELECT COUNT(*) AS n FROM dav_locks').get()) as { n: number }).n);
    expect(await rows()).toBe(2);
    expect(await locksCovering(db, 'p', 'f/x', 5_000)).toEqual([]);
    expect(await getLock(db, lock.token, 5_000)).toBeUndefined();
    expect(await locksWithin(db, 'p', 'f', 5_000)).toEqual([]);
    expect(await rows()).toBe(0);
  });

  it('caps live locks per person in a project, and dead properties per file (all or none)', async () => {
    const db = await database(postgres);
    for (let i = 0; i < 3; i++) await takeLock(db, { ...lockOf(`n/${i}`), timeoutSeconds: 1 }, 0, 3);
    await expect(takeLock(db, lockOf('n/3'), 0, 3)).rejects.toBeInstanceOf(LockLimit);
    await takeLock(db, lockOf('n/3', 'user:b'), 0, 3);
    await takeLock(db, { ...lockOf('other'), projectId: 'q' }, 0, 3);
    // Expired ones no longer count.
    await takeLock(db, lockOf('n/4'), 2_000, 3);
    expect(DAV_LIMITS.locksPerPrincipal).toBe(1_000);

    const many = Array.from({ length: DAV_LIMITS.propertiesPerPath }, (_, i) => set(`p${i}`));
    await patchProperties(db, 'p', 'f', many, 1);
    await patchProperties(db, 'p', 'f', [set('p0', '<changed/>')], 2);
    await expect(patchProperties(db, 'p', 'f', [{ op: 'remove', ns: 'urn:t', name: 'p1' }, set('new1'), set('new2')], 3)).rejects.toBeInstanceOf(PropertyLimit);
    const kept = await propertiesOf(db, 'p', 'f');
    expect(kept).toHaveLength(DAV_LIMITS.propertiesPerPath);
    expect(kept.some((prop) => prop.name === 'p1')).toBe(true);
    await patchProperties(db, 'p', 'f', [{ op: 'remove', ns: 'urn:t', name: 'p1' }, set('new1')], 4);
  });

  it('reads 100,000 properties\' worth of a project by index: a subtree and a folder\'s children', async () => {
    const db = await database(postgres);
    const rows = 100_000;
    // Win32 times on every file of 1,000 folders of 50 files (as Windows leaves them), in bulk.
    const insert = async (from: number, to: number) => {
      const values: unknown[] = [];
      const marks: string[] = [];
      for (let i = from; i < to; i++) {
        const file = Math.floor(i / 2);
        const path = `d${String(Math.floor(file / 50)).padStart(4, '0')}/f${file % 50}.txt`;
        marks.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
        values.push('p', pathHash(path), pathHash(path.slice(0, path.lastIndexOf('/'))), path, path, 'urn:schemas-microsoft-com:', `W${i % 2}`, '<x/>', 1);
      }
      await db.prepare(`INSERT INTO dav_properties (projectId, pathHash, parentHash, path, pathKey, ns, name, value, updatedAt) VALUES ${marks.join(', ')}`).run(...values);
    };
    for (let at = 0; at < rows; at += 2_000) await insert(at, Math.min(rows, at + 2_000));
    if (postgres) await db.exec('ANALYZE dav_properties; ANALYZE dav_locks');
    const plan = async (sql: string, ...params: unknown[]) => (await db.prepare(`${postgres ? 'EXPLAIN' : 'EXPLAIN QUERY PLAN'} ${sql}`).all(...params) as Array<Record<string, unknown>>)
      .map((row) => String(row['QUERY PLAN'] ?? row.detail ?? Object.values(row).join(' '))).join('\n');
    const subtree = await plan('SELECT path FROM dav_properties WHERE projectId = ? AND pathKey >= ? AND pathKey < ?', 'p', 'd0007/', 'd00070');
    expect(subtree).not.toMatch(/Seq Scan|SCAN dav_properties(?! USING)/);
    expect(subtree).toMatch(/Index|USING (?:COVERING )?INDEX/);
    const started = performance.now();
    await carryProperties(db, 'p', 'd0007', 'moved', false, 2);
    const moved = performance.now() - started;
    expect((await propertiesOf(db, 'p', 'moved/f3.txt')).length).toBe(2);
    expect((await propertiesOf(db, 'p', 'd0008/f3.txt')).length).toBe(2);
    expect(moved).toBeLessThan(2_000);
    // The read this replaced (every row of the project, then filtered), for comparison.
    const scanStarted = performance.now();
    await db.prepare('SELECT path, ns, name, value FROM dav_properties WHERE projectId = ?').all('p');
    const scan = performance.now() - scanStarted;
    const childrenStarted = performance.now();
    await childLocks(db, 'p', 'd0008', 3);
    const children = performance.now() - childrenStarted;
    const result = { backend: postgres ? 'PostgreSQL 16' : 'SQLite', rows, moveFolderMs: +moved.toFixed(1), childLocksMs: +children.toFixed(1),
      oldWholeProjectReadMs: +scan.toFixed(1), plan: subtree };
    console.log(`[webdav-limits] ${JSON.stringify(result)}`);
    if (process.env.KARMAX_DAV_BENCH_OUT) {
      const fs = await import('node:fs');
      const file = process.env.KARMAX_DAV_BENCH_OUT;
      const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { date: new Date().toISOString().slice(0, 10), runs: [] };
      all.runs.push(result);
      fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
    }
  }, 120_000);
});

describe('WebDAV limits (pure)', () => {
  it('names no path with a backslash (Files reads one as a folder separator)', () => {
    expect(davSegments('/dav/o/p/a%5Cb')).toBeUndefined();
    expect(davSegments('/dav/o/p/a\\b')).toBeUndefined();
    expect(davSegments('/dav/o/p/a b')).toEqual(['o', 'p', 'a b']);
  });

  it('pages a listing read after a name at most LISTING_PAGE_MAX at a time', () => {
    const page = listingPageOf(new URLSearchParams({ after: 'f' }));
    expect(page).toEqual({ after: 'f', limit: LISTING_PAGE_MAX });
    const entries = Array.from({ length: LISTING_PAGE_MAX + 5 }, (_, i) => ({ name: `f${String(i).padStart(6, '0')}`, kind: 'file' as const }));
    const listed = pageListing({ kind: 'directory', entries } as any, page as any);
    expect(listed.entries).toHaveLength(LISTING_PAGE_MAX);
    expect(listed.next).toBe(listed.entries!.at(-1)!.name);
  });

  it('limits a request body\'s whole time except where a large body may take long (WebDAV, Files\' uploads)', () => {
    expect(bodyDeadlineMs('/api/tasks')).toBe(5 * 60_000);
    expect(bodyDeadlineMs('/api/projects/p/files/changes')).toBe(5 * 60_000);
    expect(bodyDeadlineMs('/dav/acme/notes/big.iso')).toBeUndefined();
    expect(bodyDeadlineMs('/dav')).toBeUndefined();
    expect(bodyDeadlineMs('/api/projects/p/files/uploads')).toBeUndefined();
    expect(bodyDeadlineMs('/api/projects/p/files/uploads/up_1')).toBeUndefined();
    expect(bodyDeadlineMs('/davx')).toBe(5 * 60_000);
  });
});
