import crypto from 'node:crypto';
import type { SqlDatabase } from './sql.js';
import { pathHash } from '../domain/file-activity.js';
import { parentOf, pathKeyOf, subtreeRange, within } from '../domain/file-search.js';

/**
 * WebDAV's own state (wiki features/project-files § WebDAV): the only two
 * things WebDAV keeps that Files does not have.
 *
 * - `dav_locks`: write locks (RFC 4918 class 2), by project and Files path.
 *   A lock binds WebDAV clients only: Files, agents and worlds write through
 *   it (stated). Expired locks are left out of every read and swept when read
 *   or taken. At most {@link DAV_LIMITS.locksPerPrincipal} live ones per
 *   person in a project.
 * - `dav_properties`: dead properties a client set with PROPPATCH (Windows'
 *   Win32 times, anything a client wants back), by project and Files path,
 *   each kept as the element the client sent; at most
 *   {@link DAV_LIMITS.propertiesPerPath} a path. WebDAV's MOVE and COPY carry
 *   them, DELETE drops them; a change made outside WebDAV does not follow
 *   them (stated).
 *
 * Every read is by index, never of a project's rows (Windows sets properties
 * on every file it writes: a project of a million files has millions): one
 * path by its hash; a folder's children by their parent's hash; a subtree by
 * a range of `pathKey` (the path's first 400 characters: PATH_KEY_MAX,
 * byte-ordered: COLLATE "C" on PostgreSQL, BINARY on SQLite), each row then
 * checked by its full path. Paths sit in indexes only hashed or cut
 * (PostgreSQL's B-tree row limit).
 * Down: `DAV_DOWN` drops both (nothing else reads them).
 */

/** What a client can make WebDAV keep (wiki features/project-files § WebDAV). */
export const DAV_LIMITS = {
  /** Live locks one person holds in one project. */
  locksPerPrincipal: 1_000,
  /** A lock's owner (as sent) above this is not kept: it is repeated in every lockdiscovery the lock covers. */
  ownerBytes: 1_024,
  /** One dead property, as kept (its element, name and namespace included). */
  propertyBytes: 4_096,
  /** Dead properties on one path. */
  propertiesPerPath: 64,
} as const;

/** Make (or keep) the tables. New with WebDAV (task #1458): nothing to carry over. */
export async function migrateDav(db: SqlDatabase): Promise<void> {
  const c = db.dialect === 'postgres' ? ' COLLATE "C"' : '';
  await db.exec(`
    CREATE TABLE IF NOT EXISTS dav_locks (
      token TEXT PRIMARY KEY, projectId TEXT NOT NULL, pathHash TEXT NOT NULL, parentHash TEXT NOT NULL, path TEXT NOT NULL, pathKey TEXT${c} NOT NULL,
      depth TEXT NOT NULL, scope TEXT NOT NULL, owner TEXT, principal TEXT NOT NULL, timeoutSeconds INTEGER NOT NULL, expiresAt INTEGER NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dav_locks_path ON dav_locks (projectId, pathHash);
    CREATE INDEX IF NOT EXISTS idx_dav_locks_parent ON dav_locks (projectId, parentHash);
    CREATE INDEX IF NOT EXISTS idx_dav_locks_tree ON dav_locks (projectId, pathKey);
    CREATE INDEX IF NOT EXISTS idx_dav_locks_principal ON dav_locks (projectId, principal, expiresAt);
    CREATE INDEX IF NOT EXISTS idx_dav_locks_expiry ON dav_locks (projectId, expiresAt);
    CREATE TABLE IF NOT EXISTS dav_properties (
      projectId TEXT NOT NULL, pathHash TEXT NOT NULL, parentHash TEXT NOT NULL, path TEXT NOT NULL, pathKey TEXT${c} NOT NULL,
      ns TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, updatedAt INTEGER NOT NULL,
      PRIMARY KEY (projectId, pathHash, ns, name)
    );
    CREATE INDEX IF NOT EXISTS idx_dav_properties_parent ON dav_properties (projectId, parentHash);
    CREATE INDEX IF NOT EXISTS idx_dav_properties_tree ON dav_properties (projectId, pathKey);
  `);
}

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

/** The paths a lock at one of them would cover `path` from: itself and every folder above it ('' = the project). */
function ancestry(path: string): string[] {
  const out = [path];
  for (let at = path; at; ) { at = parentOf(at); out.push(at); }
  return out;
}

/**
 * Rows of `table` at `path` or below it, by index: the path itself by its
 * hash, what is below by a range of `pathKey` (or, past the key's length, its
 * cut key), each checked by its full path. '' is the whole project.
 */
async function rowsWithin(db: SqlDatabase, table: 'dav_locks' | 'dav_properties', columns: string, projectId: string, path: string): Promise<Row[]> {
  if (path === '') return await db.prepare(`SELECT ${columns} FROM ${table} WHERE projectId = ?`).all(projectId) as Row[];
  const range = subtreeRange(path)!;
  const [own, below] = await Promise.all([
    db.prepare(`SELECT ${columns} FROM ${table} WHERE projectId = ? AND pathHash = ?`).all(projectId, pathHash(path)) as Promise<Row[]>,
    ('equal' in range
      ? db.prepare(`SELECT ${columns} FROM ${table} WHERE projectId = ? AND pathKey = ?`).all(projectId, range.equal)
      : db.prepare(`SELECT ${columns} FROM ${table} WHERE projectId = ? AND pathKey >= ? AND pathKey < ?`).all(projectId, range.from, range.to)) as Promise<Row[]>,
  ]);
  return [...own.filter((row) => String(row.path) === path), ...below.filter((row) => within(String(row.path), path) && String(row.path) !== path)];
}

/** Live locks of `rows`; expired ones are swept as they are seen. */
async function live(db: SqlDatabase, rows: Row[], now: number): Promise<DavLock[]> {
  const locks = rows.map(lockOf);
  const expired = locks.filter((lock) => lock.expiresAt <= now);
  for (const lock of expired) await db.prepare('DELETE FROM dav_locks WHERE token = ? AND expiresAt <= ?').run(lock.token, now);
  return locks.filter((lock) => lock.expiresAt > now);
}

/** The live locks covering `path`: on it, or depth-infinity on a folder above it. */
export async function locksCovering(db: SqlDatabase, projectId: string, path: string, now: number): Promise<DavLock[]> {
  const paths = ancestry(path);
  const rows = await db.prepare(`SELECT * FROM dav_locks WHERE projectId = ? AND pathHash IN (${paths.map(() => '?').join(', ')})`)
    .all(projectId, ...paths.map(pathHash)) as Row[];
  return (await live(db, rows, now)).filter((lock) => paths.includes(lock.path) && (lock.path === path || lock.depth === 'infinity'));
}

/** The live locks at `path` or anywhere below it. */
export async function locksWithin(db: SqlDatabase, projectId: string, path: string, now: number): Promise<DavLock[]> {
  return live(db, await rowsWithin(db, 'dav_locks', '*', projectId, path), now);
}

/** The live locks on `folder`'s children themselves (a depth-1 listing's). */
export async function childLocks(db: SqlDatabase, projectId: string, folder: string, now: number): Promise<DavLock[]> {
  const rows = await db.prepare('SELECT * FROM dav_locks WHERE projectId = ? AND parentHash = ?').all(projectId, pathHash(folder)) as Row[];
  return (await live(db, rows, now)).filter((lock) => lock.path !== folder && parentOf(lock.path) === folder);
}

export async function getLock(db: SqlDatabase, token: string, now: number): Promise<DavLock | undefined> {
  const row = await db.prepare('SELECT * FROM dav_locks WHERE token = ?').get(token) as Row | undefined;
  return row ? (await live(db, [row], now))[0] : undefined;
}

export class LockConflict extends Error { constructor(readonly path: string) { super('locked'); } }
/** The person already holds {@link DAV_LIMITS.locksPerPrincipal} live locks in the project. */
export class LockLimit extends Error { constructor(readonly limit: number) { super(`At most ${limit} locks at once`); } }

/**
 * Take a lock, unless it conflicts: an exclusive lock with any lock covering
 * or inside what it covers, a shared one with an exclusive one; or the person
 * holds `limit` live locks in the project already. One project's locks are
 * taken one at a time (`dav-locks:<projectId>`), expired ones swept.
 */
export async function takeLock(db: SqlDatabase, request: Omit<DavLock, 'token' | 'expiresAt' | 'createdAt'>, now: number,
  limit: number = DAV_LIMITS.locksPerPrincipal): Promise<DavLock> {
  return db.transaction(async () => {
    await db.lock(`dav-locks:${request.projectId}`);
    await db.prepare('DELETE FROM dav_locks WHERE projectId = ? AND expiresAt <= ?').run(request.projectId, now);
    const held = Number((await db.prepare('SELECT COUNT(*) AS n FROM dav_locks WHERE projectId = ? AND principal = ? AND expiresAt > ?')
      .get(request.projectId, request.principal, now) as { n: number }).n);
    if (held >= limit) throw new LockLimit(limit);
    const near = [...await locksCovering(db, request.projectId, request.path, now),
      ...(request.depth === 'infinity' ? await locksWithin(db, request.projectId, request.path, now) : [])];
    const clash = near.find((lock) => lock.scope === 'exclusive' || request.scope === 'exclusive');
    if (clash) throw new LockConflict(clash.path);
    const lock: DavLock = { ...request, token: `opaquelocktoken:${crypto.randomUUID()}`, expiresAt: now + request.timeoutSeconds * 1000, createdAt: now };
    await db.prepare(`INSERT INTO dav_locks (token, projectId, pathHash, parentHash, path, pathKey, depth, scope, owner, principal, timeoutSeconds, expiresAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(lock.token, lock.projectId, pathHash(lock.path), pathHash(parentOf(lock.path)), lock.path,
      pathKeyOf(lock.path), lock.depth, lock.scope, lock.owner ?? null, lock.principal, lock.timeoutSeconds, lock.expiresAt, lock.createdAt);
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

/** A PROPPATCH would leave more than {@link DAV_LIMITS.propertiesPerPath} on its path. */
export class PropertyLimit extends Error { constructor(readonly limit: number) { super(`At most ${limit} properties on one item`); } }

export async function propertiesOf(db: SqlDatabase, projectId: string, path: string): Promise<DeadProperty[]> {
  return (await db.prepare('SELECT path, ns, name, value FROM dav_properties WHERE projectId = ? AND pathHash = ? ORDER BY ns, name')
    .all(projectId, pathHash(path)) as Row[]).filter((row) => String(row.path) === path)
    .map((row) => ({ ns: String(row.ns), name: String(row.name), value: String(row.value) }));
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

const insertProperty = (db: SqlDatabase, projectId: string, path: string, ns: string, name: string, value: string, now: number) =>
  db.prepare('INSERT INTO dav_properties (projectId, pathHash, parentHash, path, pathKey, ns, name, value, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(projectId, pathHash(path), pathHash(parentOf(path)), path, pathKeyOf(path), ns, name, value, now);

/** Apply a PROPPATCH's sets and removes, all or none; none when it would leave more than `limit` on the path. */
export async function patchProperties(db: SqlDatabase, projectId: string, path: string,
  changes: ReadonlyArray<{ op: 'set'; ns: string; name: string; value: string } | { op: 'remove'; ns: string; name: string }>, now: number,
  limit: number = DAV_LIMITS.propertiesPerPath): Promise<void> {
  await db.transaction(async () => {
    for (const change of changes) {
      await db.prepare('DELETE FROM dav_properties WHERE projectId = ? AND pathHash = ? AND ns = ? AND name = ?').run(projectId, pathHash(path), change.ns, change.name);
      if (change.op === 'set') await insertProperty(db, projectId, path, change.ns, change.name, change.value, now);
    }
    const count = Number((await db.prepare('SELECT COUNT(*) AS n FROM dav_properties WHERE projectId = ? AND pathHash = ?').get(projectId, pathHash(path)) as { n: number }).n);
    if (count > limit) throw new PropertyLimit(limit);
  });
}

/** The project's dead properties at or below `path` (a move, copy or delete), by index. */
async function propertiesWithin(db: SqlDatabase, projectId: string, path: string): Promise<Array<DeadProperty & { path: string }>> {
  return (await rowsWithin(db, 'dav_properties', 'path, ns, name, value', projectId, path))
    .map((row) => ({ path: String(row.path), ns: String(row.ns), name: String(row.name), value: String(row.value) }));
}

/** Dead properties follow a WebDAV move (`keep: false`) or are copied with it (`keep: true`); any at the destination go first. */
export async function carryProperties(db: SqlDatabase, projectId: string, from: string, to: string, keep: boolean, now: number): Promise<void> {
  await db.transaction(async () => {
    await dropProperties(db, projectId, to);
    for (const row of await propertiesWithin(db, projectId, from)) {
      const moved = to + row.path.slice(from.length);
      if (!keep) await db.prepare('DELETE FROM dav_properties WHERE projectId = ? AND pathHash = ? AND ns = ? AND name = ?').run(projectId, pathHash(row.path), row.ns, row.name);
      await insertProperty(db, projectId, moved, row.ns, row.name, row.value, now);
    }
  });
}

export async function dropProperties(db: SqlDatabase, projectId: string, path: string): Promise<void> {
  for (const row of await propertiesWithin(db, projectId, path))
    await db.prepare('DELETE FROM dav_properties WHERE projectId = ? AND pathHash = ? AND ns = ? AND name = ?').run(projectId, pathHash(row.path), row.ns, row.name);
}
