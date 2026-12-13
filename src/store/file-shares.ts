import crypto from 'node:crypto';
import type { SqlDatabase } from './sql.js';
import { pathHash } from '../domain/file-activity.js';

/**
 * Sharing a project's files (wiki planned/files-drive D11; features/project-files
 * § Sharing). Two tables:
 *
 * - `file_grants`: a file or folder shared with one person, Can view (`read`)
 *   or Can edit (`write`), with an optional expiry. A grant is the permission
 *   engine's (rule `file-share`, src/platform/authz/rules/file-shares.ts): it
 *   opens that path and everything under it, through the same routes members
 *   use. `grantee` is `user:<id>`, or `email:<address>` for someone without an
 *   account yet, claimed into `user:<id>` when they sign in with that address.
 * - `file_links`: public links of three kinds — `latest` (what is there now),
 *   `snapshot` (what was there when it was made: pinned versions), `upload`
 *   (a drop box: adds files to a folder, shows nothing) — each optionally
 *   expiring. One link per (path, kind).
 *
 * Expiry is decided where a grant or link is read (`expiresAt > now` in the
 * query), so nothing has to run for an expired one to stop working. Paths are
 * never in an index, only `pathHash` (PostgreSQL's 2,704-byte B-tree limit).
 * The check made on every Files read by someone holding only grants is one
 * lookup of `idx_file_grants_grantee` (grantee, projectId): measured in
 * benchmarks/file-shares.ts.
 */

export const FILE_SHARE_TABLES = `
  CREATE TABLE IF NOT EXISTS file_grants (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, organizationId TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL,
    kind TEXT NOT NULL, grantee TEXT NOT NULL, access TEXT NOT NULL, data INTEGER NOT NULL,
    expiresAt INTEGER, createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_file_grants_path ON file_grants(projectId, pathHash, grantee);
  CREATE INDEX IF NOT EXISTS idx_file_grants_grantee ON file_grants(grantee, projectId);
  CREATE INDEX IF NOT EXISTS idx_file_grants_shared ON file_grants(grantee, createdAt, id);
  CREATE TABLE IF NOT EXISTS file_links (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL, kind TEXT NOT NULL,
    nodeKind TEXT NOT NULL, pins TEXT, data INTEGER NOT NULL, expiresAt INTEGER, createdBy TEXT, createdAt INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_file_links_path ON file_links(projectId, pathHash, kind);
  CREATE INDEX IF NOT EXISTS idx_file_links_project ON file_links(projectId, createdAt);
`;

export const FILE_SHARE_TABLE_NAMES = ['file_grants', 'file_links'] as const;

/** Grants one path holds (people it is shared with). */
export const FILE_GRANTS_PER_PATH_MAX = 200;

export type FileGrantAccess = 'read' | 'write';
export type FileLinkKind = 'latest' | 'snapshot' | 'upload';
export const FILE_LINK_KINDS: readonly FileLinkKind[] = ['latest', 'snapshot', 'upload'];

export interface FileGrant {
  id: string;
  projectId: string;
  organizationId: string;
  /** Its Files path (the place's folder and the path inside it); '' is the whole project's Files. */
  path: string;
  kind: 'file' | 'folder';
  /** `user:<id>`, or `email:<address>` until they sign in. */
  grantee: string;
  access: FileGrantAccess;
  /** Whether data mounted inside it is shared too (the sharer could read the project's data). */
  data: boolean;
  expiresAt?: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** What the permission engine needs of a grant: where, how, and until when. */
export type GrantRoot = Pick<FileGrant, 'id' | 'path' | 'kind' | 'access' | 'data' | 'expiresAt'>;

export interface FileLinkPins { repositories: Record<string, string>; data: Record<string, string | null> }

export interface FileLink {
  /** The secret in its URL (/share/files/<id>): 43 base64url characters. */
  id: string;
  projectId: string;
  path: string;
  kind: FileLinkKind;
  /** What the path held when the link was made. */
  nodeKind: string;
  /** A snapshot's versions. */
  pins?: FileLinkPins;
  /** Whether data mounted inside it is shown (the maker could read the project's data). */
  data: boolean;
  expiresAt?: number;
  createdBy?: string;
  createdAt: number;
}

type Row = Record<string, unknown>;
const optionalNumber = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));

function grantFromRow(row: Row): FileGrant {
  const expiresAt = optionalNumber(row.expiresAt);
  return { id: String(row.id), projectId: String(row.projectId), organizationId: String(row.organizationId), path: String(row.path),
    kind: row.kind === 'folder' ? 'folder' : 'file', grantee: String(row.grantee), access: row.access === 'write' ? 'write' : 'read',
    data: Number(row.data) === 1, ...(expiresAt !== undefined ? { expiresAt } : {}), createdBy: String(row.createdBy),
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt) };
}

function linkFromRow(row: Row): FileLink {
  const expiresAt = optionalNumber(row.expiresAt);
  return { id: String(row.id), projectId: String(row.projectId), path: String(row.path), kind: String(row.kind) as FileLinkKind,
    nodeKind: String(row.nodeKind), ...(row.pins ? { pins: JSON.parse(String(row.pins)) } : {}), data: Number(row.data) === 1,
    ...(expiresAt !== undefined ? { expiresAt } : {}), ...(row.createdBy ? { createdBy: String(row.createdBy) } : {}), createdAt: Number(row.createdAt) };
}

/** A grantee as stored: `user:<id>` as given, an email lower-cased. */
export function granteeKey(grantee: string): string {
  return grantee.startsWith('email:') ? `email:${grantee.slice(6).trim().toLowerCase()}` : grantee;
}

// ── grants ───────────────────────────────────────────────────────────────────

/**
 * The hot path: every unexpired grant `grantee` holds in one project. One
 * index lookup (`idx_file_grants_grantee`); a person holds a handful per project.
 */
export async function granteeProjectGrants(db: SqlDatabase, grantee: string, projectId: string, now: number): Promise<GrantRoot[]> {
  const rows = await db.prepare('SELECT id, path, kind, access, data, expiresAt FROM file_grants WHERE grantee = ? AND projectId = ? AND (expiresAt IS NULL OR expiresAt > ?)')
    .all(grantee, projectId, now) as Row[];
  return rows.map((row) => {
    const expiresAt = optionalNumber(row.expiresAt);
    return { id: String(row.id), path: String(row.path), kind: row.kind === 'folder' ? 'folder' : 'file', access: row.access === 'write' ? 'write' : 'read',
      data: Number(row.data) === 1, ...(expiresAt !== undefined ? { expiresAt } : {}) } as GrantRoot;
  });
}

/** Share a path with someone, or change how (one grant per path and person). */
export async function putFileGrant(db: SqlDatabase, input: Omit<FileGrant, 'id' | 'createdAt' | 'updatedAt'> & { at: number })
  : Promise<{ grant: FileGrant; created: boolean }> {
  const grantee = granteeKey(input.grantee);
  const hash = pathHash(input.path);
  return db.transaction(async () => {
    const existing = await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? AND grantee = ?').get(input.projectId, hash, grantee) as Row | undefined;
    if (existing && String(existing.path) === input.path) {
      await db.prepare('UPDATE file_grants SET access = ?, expiresAt = ?, data = ?, kind = ?, updatedAt = ? WHERE id = ?')
        .run(input.access, input.expiresAt ?? null, input.data ? 1 : 0, input.kind, input.at, String(existing.id));
      return { grant: grantFromRow((await db.prepare('SELECT * FROM file_grants WHERE id = ?').get(String(existing.id))) as Row), created: false };
    }
    const id = `fg_${crypto.randomBytes(12).toString('base64url')}`;
    await db.prepare(`INSERT INTO file_grants (id, projectId, organizationId, path, pathHash, kind, grantee, access, data, expiresAt, createdBy, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.projectId, input.organizationId, input.path, hash, input.kind, grantee, input.access, input.data ? 1 : 0, input.expiresAt ?? null,
        input.createdBy, input.at, input.at);
    return { grant: grantFromRow((await db.prepare('SELECT * FROM file_grants WHERE id = ?').get(id)) as Row), created: true };
  });
}

/** A grant by its id alone (Shared with me opens one). */
export async function fileGrantById(db: SqlDatabase, id: string): Promise<FileGrant | undefined> {
  const row = await db.prepare('SELECT * FROM file_grants WHERE id = ?').get(id) as Row | undefined;
  return row ? grantFromRow(row) : undefined;
}

export async function fileGrant(db: SqlDatabase, projectId: string, id: string): Promise<FileGrant | undefined> {
  const row = await db.prepare('SELECT * FROM file_grants WHERE id = ? AND projectId = ?').get(id, projectId) as Row | undefined;
  return row ? grantFromRow(row) : undefined;
}

export async function updateFileGrant(db: SqlDatabase, projectId: string, id: string, patch: { access?: FileGrantAccess; expiresAt?: number | null }, at: number)
  : Promise<FileGrant | undefined> {
  const current = await fileGrant(db, projectId, id);
  if (!current) return undefined;
  const access = patch.access ?? current.access;
  const expiresAt = patch.expiresAt === undefined ? current.expiresAt ?? null : patch.expiresAt;
  await db.prepare('UPDATE file_grants SET access = ?, expiresAt = ?, updatedAt = ? WHERE id = ? AND projectId = ?').run(access, expiresAt, at, id, projectId);
  return fileGrant(db, projectId, id);
}

export async function deleteFileGrant(db: SqlDatabase, projectId: string, id: string): Promise<FileGrant | undefined> {
  const current = await fileGrant(db, projectId, id);
  if (current) await db.prepare('DELETE FROM file_grants WHERE id = ? AND projectId = ?').run(id, projectId);
  return current;
}

/** Who a path is shared with (expired grants too: the dialog says so), oldest first. */
export async function fileGrantsAt(db: SqlDatabase, projectId: string, path: string): Promise<FileGrant[]> {
  return (await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? ORDER BY createdAt LIMIT ?')
    .all(projectId, pathHash(path), FILE_GRANTS_PER_PATH_MAX) as Row[]).map(grantFromRow).filter((grant) => grant.path === path);
}

/** Every grant of a project, newest first (a bounded page). */
export async function projectFileGrants(db: SqlDatabase, projectId: string, limit = 1_000): Promise<FileGrant[]> {
  return (await db.prepare('SELECT * FROM file_grants WHERE projectId = ? ORDER BY createdAt DESC LIMIT ?').all(projectId, limit) as Row[]).map(grantFromRow);
}

/** How many grants share a path (the limit per path). */
export async function countFileGrantsAt(db: SqlDatabase, projectId: string, path: string): Promise<number> {
  return Number((await db.prepare('SELECT COUNT(*) AS n FROM file_grants WHERE projectId = ? AND pathHash = ?').get(projectId, pathHash(path)) as { n: number }).n);
}

/**
 * Shared with me: what is shared with `grantee`, newest first, from any
 * organization. Walks `idx_file_grants_shared` (grantee, createdAt) and stops
 * at the page: a write-time row per share, never a scan. Expired ones are left out.
 * The redundant `createdAt <= ?` lets PostgreSQL estimate the cursor from its
 * histogram (a row-value comparison gets a default guess, and with it the planner
 * chose a bitmap scan and a sort over the whole remainder instead of the index).
 */
export async function sharedWith(db: SqlDatabase, grantee: string, now: number, options: { before?: { at: number; id: string }; limit?: number } = {})
  : Promise<{ grants: FileGrant[]; next?: { at: number; id: string } }> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const before = options.before;
  const rows = await db.prepare(`SELECT * FROM file_grants WHERE grantee = ? AND (expiresAt IS NULL OR expiresAt > ?)
      ${before ? 'AND createdAt <= ? AND (createdAt, id) < (?, ?)' : ''} ORDER BY createdAt DESC, id DESC LIMIT ?`)
    .all(grantee, now, ...(before ? [before.at, before.at, before.id] : []), limit + 1) as Row[];
  const grants = rows.slice(0, limit).map(grantFromRow);
  return { grants, ...(rows.length > limit ? { next: { at: grants.at(-1)!.createdAt, id: grants.at(-1)!.id } } : {}) };
}

/**
 * Someone signed in with `email`: what was shared with that address becomes
 * theirs (`user:<id>`). A path already shared with them keeps the wider of the
 * two (edit over view; the later expiry, none over any).
 */
export async function claimEmailGrants(db: SqlDatabase, email: string, userId: string, at: number): Promise<number> {
  const key = granteeKey(`email:${email}`);
  return db.transaction(async () => {
    const pending = (await db.prepare('SELECT * FROM file_grants WHERE grantee = ?').all(key) as Row[]).map(grantFromRow);
    for (const grant of pending) {
      const mine = await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? AND grantee = ?')
        .get(grant.projectId, pathHash(grant.path), `user:${userId}`) as Row | undefined;
      if (!mine) { await db.prepare('UPDATE file_grants SET grantee = ?, updatedAt = ? WHERE id = ?').run(`user:${userId}`, at, grant.id); continue; }
      const held = grantFromRow(mine);
      const access = held.access === 'write' || grant.access === 'write' ? 'write' : 'read';
      const expiresAt = held.expiresAt === undefined || grant.expiresAt === undefined ? null : Math.max(held.expiresAt, grant.expiresAt);
      await db.prepare('UPDATE file_grants SET access = ?, expiresAt = ?, updatedAt = ? WHERE id = ?').run(access, expiresAt, at, held.id);
      await db.prepare('DELETE FROM file_grants WHERE id = ?').run(grant.id);
    }
    return pending.length;
  });
}

// ── links ────────────────────────────────────────────────────────────────────

export async function fileLinkById(db: SqlDatabase, id: string): Promise<FileLink | undefined> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return undefined;
  const row = await db.prepare('SELECT * FROM file_links WHERE id = ?').get(id) as Row | undefined;
  return row ? linkFromRow(row) : undefined;
}

export async function fileLinkAt(db: SqlDatabase, projectId: string, path: string, kind: FileLinkKind): Promise<FileLink | undefined> {
  const row = await db.prepare('SELECT * FROM file_links WHERE projectId = ? AND pathHash = ? AND kind = ?').get(projectId, pathHash(path), kind) as Row | undefined;
  return row && String(row.path) === path ? linkFromRow(row) : undefined;
}

/** A path's links, one per kind. */
export async function fileLinksAt(db: SqlDatabase, projectId: string, path: string): Promise<FileLink[]> {
  return (await db.prepare('SELECT * FROM file_links WHERE projectId = ? AND pathHash = ?').all(projectId, pathHash(path)) as Row[])
    .map(linkFromRow).filter((link) => link.path === path).sort((a, b) => FILE_LINK_KINDS.indexOf(a.kind) - FILE_LINK_KINDS.indexOf(b.kind));
}

/** Every link of a project, newest first. */
export async function projectFileLinks(db: SqlDatabase, projectId: string, limit = 1_000): Promise<FileLink[]> {
  return (await db.prepare('SELECT * FROM file_links WHERE projectId = ? ORDER BY createdAt DESC LIMIT ?').all(projectId, limit) as Row[]).map(linkFromRow);
}

/** The path's link of this kind: the one there, else `link` (made now). */
export async function createFileLink(db: SqlDatabase, link: Omit<FileLink, 'id'> & { id?: string }): Promise<{ link: FileLink; created: boolean }> {
  return db.transaction(async () => {
    const existing = await fileLinkAt(db, link.projectId, link.path, link.kind);
    if (existing) return { link: existing, created: false };
    const id = link.id ?? crypto.randomBytes(32).toString('base64url');
    const result = await db.prepare(`INSERT INTO file_links (id, projectId, path, pathHash, kind, nodeKind, pins, data, expiresAt, createdBy, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(id, link.projectId, link.path, pathHash(link.path), link.kind, link.nodeKind, link.pins ? JSON.stringify(link.pins) : null, link.data ? 1 : 0,
        link.expiresAt ?? null, link.createdBy ?? null, link.createdAt);
    if (Number(result.changes) === 0) return { link: (await fileLinkAt(db, link.projectId, link.path, link.kind))!, created: false };
    return { link: (await fileLinkById(db, id))!, created: true };
  });
}

export async function updateFileLink(db: SqlDatabase, projectId: string, path: string, kind: FileLinkKind, patch: { expiresAt: number | null })
  : Promise<FileLink | undefined> {
  const link = await fileLinkAt(db, projectId, path, kind);
  if (!link) return undefined;
  await db.prepare('UPDATE file_links SET expiresAt = ? WHERE id = ?').run(patch.expiresAt, link.id);
  return fileLinkById(db, link.id);
}

export async function deleteFileLink(db: SqlDatabase, projectId: string, path: string, kind: FileLinkKind): Promise<FileLink | undefined> {
  const link = await fileLinkAt(db, projectId, path, kind);
  if (link) await db.prepare('DELETE FROM file_links WHERE id = ?').run(link.id);
  return link;
}

/** Everything shared of a project: gone with the project, or when it moves to another organization. */
export async function deleteProjectFileShares(db: SqlDatabase, projectIds: readonly string[]): Promise<void> {
  for (const projectId of projectIds) for (const table of FILE_SHARE_TABLE_NAMES)
    await db.prepare(`DELETE FROM ${table} WHERE projectId = ?`).run(projectId);
}

// ── the migration ────────────────────────────────────────────────────────────

/** The key/value records public links lived in before this table (kept as the way back). */
interface LegacyFileShare { id: string; projectId: string; path: string; kind: string; pins: FileLinkPins; createdAt: number; createdBy?: string }

type Kv = {
  kvEntries(prefix: string): Promise<Array<{ key: string; value: string }>>;
  kvGet(key: string): Promise<string | undefined>;
  kvSet(key: string, value: string): Promise<void>;
  kvDelete(key: string): Promise<void>;
};

const MIGRATED = 'migration:file-links';

/**
 * Up: the tables, and every public link (a snapshot, until now kept in
 * `file-share:<id>` / `file-share-index:<project>:<path>`) moved into
 * `file_links` with its id, so each URL keeps working. Runs once.
 */
export async function migrateFileShares(db: SqlDatabase, kv: Kv): Promise<void> {
  await db.exec(FILE_SHARE_TABLES);
  if (await kv.kvGet(MIGRATED)) return;
  for (const entry of await kv.kvEntries('file-share-index:')) {
    if (!entry.key.startsWith('file-share-index:')) continue;
    const raw = await kv.kvGet(`file-share:${entry.value}`);
    if (raw) {
      const share = JSON.parse(raw) as LegacyFileShare;
      await createFileLink(db, { id: share.id, projectId: share.projectId, path: share.path, kind: 'snapshot', nodeKind: share.kind, pins: share.pins,
        data: true, createdAt: share.createdAt, ...(share.createdBy ? { createdBy: share.createdBy } : {}) });
      await kv.kvDelete(`file-share:${entry.value}`);
    }
    await kv.kvDelete(entry.key);
  }
  await kv.kvSet(MIGRATED, '1');
}

/**
 * Down: snapshot links back into the key/value records the previous release
 * reads (same ids, so their URLs keep working), then the tables dropped.
 * What the previous release cannot represent ends: people's grants, Latest
 * and Upload-only links, and expiry (a snapshot link that had one is kept
 * only if it has not expired).
 */
export async function revertFileShares(db: SqlDatabase, kv: Kv, now = Date.now()): Promise<void> {
  const tables = await db.prepare(db.dialect === 'postgres'
    ? "SELECT 1 AS found FROM information_schema.tables WHERE table_name = 'file_links'"
    : "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'file_links'").get();
  if (tables) {
    const links = (await db.prepare("SELECT * FROM file_links WHERE kind = 'snapshot'").all() as Row[]).map(linkFromRow);
    for (const link of links) {
      if (link.expiresAt !== undefined && link.expiresAt <= now) continue;
      const share: LegacyFileShare = { id: link.id, projectId: link.projectId, path: link.path, kind: link.nodeKind, pins: link.pins ?? { repositories: {}, data: {} },
        createdAt: link.createdAt, ...(link.createdBy ? { createdBy: link.createdBy } : {}) };
      await kv.kvSet(`file-share:${link.id}`, JSON.stringify(share));
      await kv.kvSet(`file-share-index:${link.projectId}:${link.path}`, link.id);
    }
  }
  await db.exec(`
    DROP INDEX IF EXISTS idx_file_grants_path;
    DROP INDEX IF EXISTS idx_file_grants_grantee;
    DROP INDEX IF EXISTS idx_file_grants_shared;
    DROP INDEX IF EXISTS idx_file_links_path;
    DROP INDEX IF EXISTS idx_file_links_project;
    DROP TABLE IF EXISTS file_grants;
    DROP TABLE IF EXISTS file_links;
  `);
  await kv.kvDelete(MIGRATED);
}
