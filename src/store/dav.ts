import crypto from 'node:crypto';
import type { SqlDatabase } from './sql.js';
import { pathHash } from '../domain/file-activity.js';

/**
 * WebDAV's own state (wiki features/project-files § WebDAV): the only two
 * things WebDAV keeps that Files does not have.
 *
 * - `dav_locks`: write locks (RFC 4918 class 2), by project and Files path.
 *   A lock binds WebDAV clients only: Files, agents and worlds write through
 *   it (stated). Expired locks are left out of every read and swept when a
 *   project's locks are taken.
 * - `dav_properties`: dead properties a client set with PROPPATCH (Windows'
 *   Win32 times, anything a client wants back), by project and Files path,
 *   each kept as the element the client sent. WebDAV's MOVE and COPY carry
 *   them, DELETE drops them; a change made outside WebDAV does not follow
 *   them (stated).
 *
 * Paths sit in indexes only hashed (PostgreSQL's B-tree row limit).
 * Down: `DAV_DOWN` drops both (nothing else reads them).
 */

export const DAV_TABLES = `
  CREATE TABLE IF NOT EXISTS dav_locks (
    token TEXT PRIMARY KEY, projectId TEXT NOT NULL, pathHash TEXT NOT NULL, path TEXT NOT NULL, depth TEXT NOT NULL,
    scope TEXT NOT NULL, owner TEXT, principal TEXT NOT NULL, timeoutSeconds INTEGER NOT NULL, expiresAt INTEGER NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_dav_locks_project ON dav_locks (projectId, expiresAt);
  CREATE TABLE IF NOT EXISTS dav_properties (
    projectId TEXT NOT NULL, pathHash TEXT NOT NULL, parentHash TEXT NOT NULL, path TEXT NOT NULL,
    ns TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, updatedAt INTEGER NOT NULL,
    PRIMARY KEY (projectId, pathHash, ns, name)
  );
  CREATE INDEX IF NOT EXISTS idx_dav_properties_parent ON dav_properties (projectId, parentHash);
`;

export const DAV_DOWN = `
  DROP TABLE IF EXISTS dav_locks;
  DROP TABLE IF EXISTS dav_properties;
`;

export const DAV_TABLE_NAMES = ['dav_locks', 'dav_properties'] as const;

type Row = Record<string, unknown>;

export interface DavLock {
  token: string;
  projectId: string;
  path: string;
  depth: '0' | 'infinity';
  scope: 'exclusive' | 'shared';
  owner?: string;
  principal: string;
  timeoutSeconds: number;
  expiresAt: number;
  createdAt: number;
}

const lockOf = (row: Row): DavLock => ({ token: String(row.token), projectId: String(row.projectId), path: String(row.path),
  depth: row.depth === 'infinity' ? 'infinity' : '0', scope: row.scope === 'shared' ? 'shared' : 'exclusive',
  ...(row.owner != null ? { owner: String(row.owner) } : {}), principal: String(row.principal), timeoutSeconds: Number(row.timeoutSeconds),
  expiresAt: Number(row.expiresAt), createdAt: Number(row.createdAt) });

const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
const inside = (path: string, folder: string) => folder === '' || path === folder || path.startsWith(`${folder}/`);

/** The paths a lock at one of them would cover `path` from: itself and every folder above it ('' = the project). */
function ancestry(path: string): string[] {
  const out = [path];
  for (let at = path; at; ) { at = parentOf(at); out.push(at); }
  return out;
}

/** The live locks covering `path`: on it, or depth-infinity on a folder above it. */
export async function locksCovering(db: SqlDatabase, projectId: string, path: string, now: number): Promise<DavLock[]> {
  const paths = ancestry(path);
  const rows = await db.prepare(`SELECT * FROM dav_locks WHERE projectId = ? AND pathHash IN (${paths.map(() => '?').join(', ')}) AND expiresAt > ?`)
    .all(projectId, ...paths.map(pathHash), now) as Row[];
  return rows.map(lockOf).filter((lock) => lock.path === path || lock.depth === 'infinity');
}

/** The live locks at `path` or anywhere below it. */
export async function locksWithin(db: SqlDatabase, projectId: string, path: string, now: number): Promise<DavLock[]> {
  const rows = await db.prepare('SELECT * FROM dav_locks WHERE projectId = ? AND expiresAt > ?').all(projectId, now) as Row[];
  return rows.map(lockOf).filter((lock) => inside(lock.path, path));
}

export async function getLock(db: SqlDatabase, token: string, now: number): Promise<DavLock | undefined> {
  const row = await db.prepare('SELECT * FROM dav_locks WHERE token = ? AND expiresAt > ?').get(token, now) as Row | undefined;
  return row ? lockOf(row) : undefined;
}

export class LockConflict extends Error { constructor(readonly path: string) { super('locked'); } }

/**
 * Take a lock, unless it conflicts: an exclusive lock with any lock covering
 * or inside what it covers, a shared one with an exclusive one. One project's
 * locks are taken one at a time (`dav-locks:<projectId>`), expired ones swept.
 */
export async function takeLock(db: SqlDatabase, request: Omit<DavLock, 'token' | 'expiresAt' | 'createdAt'>, now: number): Promise<DavLock> {
  return db.transaction(async () => {
    await db.lock(`dav-locks:${request.projectId}`);
    await db.prepare('DELETE FROM dav_locks WHERE projectId = ? AND expiresAt <= ?').run(request.projectId, now);
    const near = [...await locksCovering(db, request.projectId, request.path, now),
      ...(request.depth === 'infinity' ? await locksWithin(db, request.projectId, request.path, now) : [])];
    const clash = near.find((lock) => lock.scope === 'exclusive' || request.scope === 'exclusive');
    if (clash) throw new LockConflict(clash.path);
    const lock: DavLock = { ...request, token: `opaquelocktoken:${crypto.randomUUID()}`, expiresAt: now + request.timeoutSeconds * 1000, createdAt: now };
    await db.prepare(`INSERT INTO dav_locks (token, projectId, pathHash, path, depth, scope, owner, principal, timeoutSeconds, expiresAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(lock.token, lock.projectId, pathHash(lock.path), lock.path, lock.depth, lock.scope,
      lock.owner ?? null, lock.principal, lock.timeoutSeconds, lock.expiresAt, lock.createdAt);
    return lock;
  });
}

/** A lock refreshed for another `timeoutSeconds`; undefined when it is gone. */
export async function refreshLock(db: SqlDatabase, token: string, timeoutSeconds: number, now: number): Promise<DavLock | undefined> {
  await db.prepare('UPDATE dav_locks SET timeoutSeconds = ?, expiresAt = ? WHERE token = ? AND expiresAt > ?').run(timeoutSeconds, now + timeoutSeconds * 1000, token, now);
  return getLock(db, token, now);
}

export async function removeLock(db: SqlDatabase, token: string): Promise<boolean> {
  return Number((await db.prepare('DELETE FROM dav_locks WHERE token = ?').run(token)).changes ?? 0) > 0;
}

/** Locks at or below `path` end (what they locked was deleted or moved away). */
export async function removeLocksWithin(db: SqlDatabase, projectId: string, path: string, now: number): Promise<void> {
  for (const lock of await locksWithin(db, projectId, path, now)) await removeLock(db, lock.token);
}

// ── dead properties ──────────────────────────────────────────────────────

export interface DeadProperty { ns: string; name: string; value: string }

export async function propertiesOf(db: SqlDatabase, projectId: string, path: string): Promise<DeadProperty[]> {
  return (await db.prepare('SELECT ns, name, value FROM dav_properties WHERE projectId = ? AND pathHash = ? ORDER BY ns, name')
    .all(projectId, pathHash(path)) as Row[]).map((row) => ({ ns: String(row.ns), name: String(row.name), value: String(row.value) }));
}

/** Every dead property of a folder's children, by path (one indexed read for a whole depth-1 listing). */
export async function childProperties(db: SqlDatabase, projectId: string, folder: string): Promise<Map<string, DeadProperty[]>> {
  const out = new Map<string, DeadProperty[]>();
  for (const row of await db.prepare('SELECT path, ns, name, value FROM dav_properties WHERE projectId = ? AND parentHash = ?')
    .all(projectId, pathHash(folder)) as Row[]) {
    const list = out.get(String(row.path)) ?? out.set(String(row.path), []).get(String(row.path))!;
    list.push({ ns: String(row.ns), name: String(row.name), value: String(row.value) });
  }
  return out;
}

/** Apply a PROPPATCH's sets and removes, all or none. */
export async function patchProperties(db: SqlDatabase, projectId: string, path: string,
  changes: ReadonlyArray<{ op: 'set'; ns: string; name: string; value: string } | { op: 'remove'; ns: string; name: string }>, now: number): Promise<void> {
  await db.transaction(async () => {
    for (const change of changes) {
      await db.prepare('DELETE FROM dav_properties WHERE projectId = ? AND pathHash = ? AND ns = ? AND name = ?').run(projectId, pathHash(path), change.ns, change.name);
      if (change.op === 'set')
        await db.prepare('INSERT INTO dav_properties (projectId, pathHash, parentHash, path, ns, name, value, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(projectId, pathHash(path), pathHash(parentOf(path)), path, change.ns, change.name, change.value, now);
    }
  });
}

/** The project's dead properties at or below `path` (a move, copy or delete: rare, so one read of the project's few). */
async function propertiesWithin(db: SqlDatabase, projectId: string, path: string): Promise<Array<DeadProperty & { path: string }>> {
  return (await db.prepare('SELECT path, ns, name, value FROM dav_properties WHERE projectId = ?').all(projectId) as Row[])
    .map((row) => ({ path: String(row.path), ns: String(row.ns), name: String(row.name), value: String(row.value) }))
    .filter((row) => inside(row.path, path));
}

/** Dead properties follow a WebDAV move (`keep: false`) or are copied with it (`keep: true`); any at the destination go first. */
export async function carryProperties(db: SqlDatabase, projectId: string, from: string, to: string, keep: boolean, now: number): Promise<void> {
  await db.transaction(async () => {
    await dropProperties(db, projectId, to);
    for (const row of await propertiesWithin(db, projectId, from)) {
      const moved = to + row.path.slice(from.length);
      if (!keep) await db.prepare('DELETE FROM dav_properties WHERE projectId = ? AND pathHash = ? AND ns = ? AND name = ?').run(projectId, pathHash(row.path), row.ns, row.name);
      await db.prepare('INSERT INTO dav_properties (projectId, pathHash, parentHash, path, ns, name, value, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(projectId, pathHash(moved), pathHash(parentOf(moved)), moved, row.ns, row.name, row.value, now);
    }
  });
}

export async function dropProperties(db: SqlDatabase, projectId: string, path: string): Promise<void> {
  for (const row of await propertiesWithin(db, projectId, path))
    await db.prepare('DELETE FROM dav_properties WHERE projectId = ? AND pathHash = ? AND ns = ? AND name = ?').run(projectId, pathHash(row.path), row.ns, row.name);
}
