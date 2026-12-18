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
 * query), so nothing has to run for an expired one to stop working. A grant
 * or link whose file was deleted through Files is *ended* (`endedAt`, kept for
 * a Trash restore: `restoreFileShares`), never deleted; one whose file moved
 * through Files follows it (`holdFileShares` / `releaseFileShares`). Every read
 * leaves ended rows out, and one path holds at most one live grant per person
 * and one live link per kind. Paths are
 * never in an index, only `pathHash` (PostgreSQL's 2,704-byte B-tree limit).
 * The check made on every Files read by someone holding only grants is one
 * lookup of `idx_file_grants_grantee` (grantee, projectId): measured in
 * benchmarks/file-shares.ts.
 */

export const FILE_SHARE_TABLES = `
  CREATE TABLE IF NOT EXISTS file_grants (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, organizationId TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL,
    kind TEXT NOT NULL, grantee TEXT NOT NULL, access TEXT NOT NULL, data INTEGER NOT NULL,
    expiresAt INTEGER, createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    endedAt INTEGER, endedWhy TEXT, claimHash TEXT
  );
  CREATE TABLE IF NOT EXISTS file_links (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL, kind TEXT NOT NULL,
    nodeKind TEXT NOT NULL, pins TEXT, data INTEGER NOT NULL, expiresAt INTEGER, createdBy TEXT, createdAt INTEGER NOT NULL,
    endedAt INTEGER, endedWhy TEXT
  );
`;

/** Indexes, made once the columns they use exist (a table made by an earlier build gets them added first). */
export const FILE_SHARE_INDEXES = `
  DROP INDEX IF EXISTS idx_file_grants_path;
  DROP INDEX IF EXISTS idx_file_links_path;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_file_grants_live ON file_grants(projectId, pathHash, grantee) WHERE endedAt IS NULL;
  CREATE INDEX IF NOT EXISTS idx_file_grants_grantee ON file_grants(grantee, projectId);
  CREATE INDEX IF NOT EXISTS idx_file_grants_shared ON file_grants(grantee, createdAt, id);
  CREATE INDEX IF NOT EXISTS idx_file_grants_claim ON file_grants(claimHash) WHERE claimHash IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_file_links_live ON file_links(projectId, pathHash, kind) WHERE endedAt IS NULL;
  CREATE INDEX IF NOT EXISTS idx_file_links_project ON file_links(projectId, createdAt);
`;

export const FILE_SHARE_TABLE_NAMES = ['file_grants', 'file_links'] as const;

/** Grants one path holds (people it is shared with). */
export const FILE_GRANTS_PER_PATH_MAX = 200;

export type FileGrantAccess = 'read' | 'write';
export type FileLinkKind = 'latest' | 'snapshot' | 'upload';
export const FILE_LINK_KINDS: readonly FileLinkKind[] = ['latest', 'snapshot', 'upload'];
/** What a link is when its kind is not given: what is there now, as Drive's links (wiki features/project-files § Sharing). */
export const DEFAULT_FILE_LINK_KIND: FileLinkKind = 'latest';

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
  /** When its file or folder was deleted (or moved away) through Files: it opens nothing since. */
  endedAt?: number;
  endedWhy?: string;
}

/** What the permission engine needs of a grant: where, how, and until when. */
export type GrantRoot = Pick<FileGrant, 'id' | 'path' | 'kind' | 'access' | 'data' | 'expiresAt'> & {
  /** Who shared it: it opens only while they read what it shares (src/platform/file-share-creators.ts). */
  createdBy?: string };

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
  endedAt?: number;
  endedWhy?: string;
  /**
   * A Latest link's place in the file activity log (src/platform/file-link-follow.ts): its file was at `followPath`
   * as of `followAt`, and every logged change after that is still to be replayed. None: its path, as of its creation.
   */
  followPath?: string;
  followAt?: number;
}

type Row = Record<string, unknown>;
const optionalNumber = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));

function grantFromRow(row: Row): FileGrant {
  const expiresAt = optionalNumber(row.expiresAt);
  return { id: String(row.id), projectId: String(row.projectId), organizationId: String(row.organizationId), path: String(row.path),
    kind: row.kind === 'folder' ? 'folder' : 'file', grantee: String(row.grantee), access: row.access === 'write' ? 'write' : 'read',
    data: Number(row.data) === 1, ...(expiresAt !== undefined ? { expiresAt } : {}), createdBy: String(row.createdBy),
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), ...ended(row) };
}

function ended(row: Row): { endedAt?: number; endedWhy?: string } {
  const at = optionalNumber(row.endedAt);
  return at === undefined ? {} : { endedAt: at, ...(row.endedWhy ? { endedWhy: String(row.endedWhy) } : {}) };
}

function linkFromRow(row: Row): FileLink {
  const expiresAt = optionalNumber(row.expiresAt);
  return { id: String(row.id), projectId: String(row.projectId), path: String(row.path), kind: String(row.kind) as FileLinkKind,
    nodeKind: String(row.nodeKind), ...(row.pins ? { pins: JSON.parse(String(row.pins)) } : {}), data: Number(row.data) === 1,
    ...(expiresAt !== undefined ? { expiresAt } : {}), ...(row.createdBy ? { createdBy: String(row.createdBy) } : {}), createdAt: Number(row.createdAt), ...ended(row),
    ...(row.followPath !== null && row.followPath !== undefined ? { followPath: String(row.followPath) } : {}),
    ...(optionalNumber(row.followAt) !== undefined ? { followAt: optionalNumber(row.followAt)! } : {}) };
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
  const rows = await db.prepare('SELECT id, path, kind, access, data, expiresAt, createdBy FROM file_grants WHERE grantee = ? AND projectId = ? AND endedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?)')
    .all(grantee, projectId, now) as Row[];
  return rows.map((row) => {
    const expiresAt = optionalNumber(row.expiresAt);
    return { id: String(row.id), path: String(row.path), kind: row.kind === 'folder' ? 'folder' : 'file', access: row.access === 'write' ? 'write' : 'read',
      data: Number(row.data) === 1, ...(expiresAt !== undefined ? { expiresAt } : {}), createdBy: String(row.createdBy) } as GrantRoot;
  });
}

/** Share a path with someone, or change how (one grant per path and person). */
export async function putFileGrant(db: SqlDatabase, input: Omit<FileGrant, 'id' | 'createdAt' | 'updatedAt' | 'endedAt' | 'endedWhy'> & { at: number;
  /** An address's grant: the hash of the secret its invite carries (`claimFileGrantByLink`). */
  claimHash?: string })
  : Promise<{ grant: FileGrant; created: boolean }> {
  const grantee = granteeKey(input.grantee);
  const hash = pathHash(input.path);
  return db.transaction(async () => {
    const existing = await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? AND grantee = ? AND endedAt IS NULL').get(input.projectId, hash, grantee) as Row | undefined;
    if (existing && String(existing.path) === input.path) {
      await db.prepare('UPDATE file_grants SET access = ?, expiresAt = ?, data = ?, kind = ?, updatedAt = ? WHERE id = ?')
        .run(input.access, input.expiresAt ?? null, input.data ? 1 : 0, input.kind, input.at, String(existing.id));
      return { grant: grantFromRow((await db.prepare('SELECT * FROM file_grants WHERE id = ?').get(String(existing.id))) as Row), created: false };
    }
    const id = `fg_${crypto.randomBytes(12).toString('base64url')}`;
    await db.prepare(`INSERT INTO file_grants (id, projectId, organizationId, path, pathHash, kind, grantee, access, data, expiresAt, createdBy, createdAt, updatedAt, claimHash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.projectId, input.organizationId, input.path, hash, input.kind, grantee, input.access, input.data ? 1 : 0, input.expiresAt ?? null,
        input.createdBy, input.at, input.at, grantee.startsWith('email:') ? input.claimHash ?? null : null);
    return { grant: grantFromRow((await db.prepare('SELECT * FROM file_grants WHERE id = ?').get(id)) as Row), created: true };
  });
}

/** A grant by its id alone (Shared with me opens one). */
export async function fileGrantById(db: SqlDatabase, id: string): Promise<FileGrant | undefined> {
  const row = await db.prepare('SELECT * FROM file_grants WHERE id = ? AND endedAt IS NULL').get(id) as Row | undefined;
  return row ? grantFromRow(row) : undefined;
}

export async function fileGrant(db: SqlDatabase, projectId: string, id: string): Promise<FileGrant | undefined> {
  const row = await db.prepare('SELECT * FROM file_grants WHERE id = ? AND projectId = ? AND endedAt IS NULL').get(id, projectId) as Row | undefined;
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
  return (await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? AND endedAt IS NULL ORDER BY createdAt LIMIT ?')
    .all(projectId, pathHash(path), FILE_GRANTS_PER_PATH_MAX) as Row[]).map(grantFromRow).filter((grant) => grant.path === path);
}

/** Every grant of a project, newest first (a bounded page). */
export async function projectFileGrants(db: SqlDatabase, projectId: string, limit = 1_000): Promise<FileGrant[]> {
  return (await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND endedAt IS NULL ORDER BY createdAt DESC LIMIT ?').all(projectId, limit) as Row[]).map(grantFromRow);
}

/** How many grants share a path (the limit per path). */
export async function countFileGrantsAt(db: SqlDatabase, projectId: string, path: string): Promise<number> {
  return Number((await db.prepare('SELECT COUNT(*) AS n FROM file_grants WHERE projectId = ? AND pathHash = ? AND endedAt IS NULL').get(projectId, pathHash(path)) as { n: number }).n);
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
  const rows = await db.prepare(`SELECT * FROM file_grants WHERE grantee = ? AND endedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?)
      ${before ? 'AND createdAt <= ? AND (createdAt, id) < (?, ?)' : ''} ORDER BY createdAt DESC, id DESC LIMIT ?`)
    .all(grantee, now, ...(before ? [before.at, before.at, before.id] : []), limit + 1) as Row[];
  const grants = rows.slice(0, limit).map(grantFromRow);
  return { grants, ...(rows.length > limit ? { next: { at: grants.at(-1)!.createdAt, id: grants.at(-1)!.id } } : {}) };
}

/**
 * Someone proved they read `email` (a verified address, or its invite's
 * link): what was shared with that address becomes theirs (`user:<id>`). A path already shared with them keeps the wider of the
 * two (edit over view; the later expiry, none over any).
 */
export async function claimEmailGrants(db: SqlDatabase, email: string, userId: string, at: number): Promise<number> {
  const key = granteeKey(`email:${email}`);
  return db.transaction(async () => {
    const pending = (await db.prepare('SELECT * FROM file_grants WHERE grantee = ? AND endedAt IS NULL').all(key) as Row[]).map(grantFromRow);
    for (const grant of pending) {
      const mine = await db.prepare('SELECT * FROM file_grants WHERE projectId = ? AND pathHash = ? AND grantee = ? AND endedAt IS NULL')
        .get(grant.projectId, pathHash(grant.path), `user:${userId}`) as Row | undefined;
      if (!mine) { await db.prepare('UPDATE file_grants SET grantee = ?, claimHash = NULL, updatedAt = ? WHERE id = ?').run(`user:${userId}`, at, grant.id); continue; }
      const held = grantFromRow(mine);
      const access = held.access === 'write' || grant.access === 'write' ? 'write' : 'read';
      const expiresAt = held.expiresAt === undefined || grant.expiresAt === undefined ? null : Math.max(held.expiresAt, grant.expiresAt);
      await db.prepare('UPDATE file_grants SET access = ?, expiresAt = ?, updatedAt = ? WHERE id = ?').run(access, expiresAt, at, held.id);
      await db.prepare('DELETE FROM file_grants WHERE id = ?').run(grant.id);
    }
    return pending.length;
  });
}

/**
 * The invite's link was opened by someone signed in: the address it was sent
 * to is theirs (they read its mail), so everything shared with that address
 * becomes theirs. Returns the id the invited grant has now (it may have merged
 * into one they held), or nothing for a link already used or never made.
 */
export async function claimFileGrantByLink(db: SqlDatabase, claimHash: string, userId: string, at: number): Promise<{ id: string; email: string } | undefined> {
  return db.transaction(async () => {
    const row = await db.prepare('SELECT * FROM file_grants WHERE claimHash = ? AND endedAt IS NULL').get(claimHash) as Row | undefined;
    if (!row || !String(row.grantee).startsWith('email:')) return undefined;
    const invited = grantFromRow(row);
    const email = invited.grantee.slice(6);
    await claimEmailGrants(db, email, userId, at);
    const held = await db.prepare('SELECT id FROM file_grants WHERE projectId = ? AND pathHash = ? AND grantee = ? AND endedAt IS NULL')
      .get(invited.projectId, pathHash(invited.path), `user:${userId}`) as Row | undefined;
    return held ? { id: String(held.id), email } : undefined;
  });
}

// ── following what happens to a path through Files ───────────────────────────

const under = (path: string, root: string) => root === '' || path === root || path.startsWith(`${root}/`);
const moved = (path: string, from: string, to: string) => [to, path.slice(from.length).replace(/^\//, '')].filter(Boolean).join('/');

/** What a batch of changes did to paths, in order (Files paths). */
/** A move or delete made through Files; a delete names its Trash item (its file_activity row) when it has one. */
export type PathChange = { op: 'move'; from: string; to: string } | { op: 'delete'; path: string; trash?: string };

/**
 * Before a batch that moves or deletes `paths` through Files: every live grant
 * and Latest / Upload-only link at or under them stops opening anything
 * (ended, `hold:<id>`) until the batch's outcome is known. A crash in between
 * leaves them ended — closed, never shared at a path whose file left it.
 * Snapshot links are not held: they show what was there when made, and later
 * changes never reach them. A project's grants are read by its index prefix
 * (projectId), filtered by path: a move is rare, a project's shares bounded.
 */
export async function holdFileShares(db: SqlDatabase, projectId: string, paths: readonly string[], hold: string, at: number): Promise<number> {
  if (!paths.length) return 0;
  return db.transaction(async () => {
    let held = 0;
    for (const table of FILE_SHARE_TABLE_NAMES) {
      const rows = await db.prepare(`SELECT id, path FROM ${table} WHERE projectId = ? AND endedAt IS NULL${table === 'file_links' ? " AND kind <> 'snapshot'" : ''}`)
        .all(projectId) as Row[];
      for (const row of rows) if (paths.some((root) => under(String(row.path), root))) {
        await db.prepare(`UPDATE ${table} SET endedAt = ?, endedWhy = ? WHERE id = ?`).run(at, `hold:${hold}`, String(row.id));
        held++;
      }
    }
    return held;
  });
}

/**
 * The batch's outcome. Failed: what it held opens again as before. Applied:
 * each change in order — a move carries what was held at or under its source
 * to the destination (a live grant or link already there for the same person
 * or kind, left by a change made outside Files, ends: `replaced`); a delete
 * leaves it ended (`deleted`, for a Trash restore: `restoreFileShares`).
 */
export async function releaseFileShares(db: SqlDatabase, projectId: string, hold: string, outcome: readonly PathChange[] | 'failed', at: number): Promise<void> {
  await db.transaction(async () => {
    for (const table of FILE_SHARE_TABLE_NAMES) {
      const rows = await db.prepare(`SELECT * FROM ${table} WHERE projectId = ? AND endedWhy = ?`).all(projectId, `hold:${hold}`) as Row[];
      if (!rows.length) continue;
      const states = rows.map((row) => ({ id: String(row.id), path: String(row.path), key: table === 'file_grants' ? String(row.grantee) : String(row.kind),
        deleted: undefined as string | undefined }));
      if (outcome !== 'failed') for (const change of outcome) for (const state of states) {
        if (state.deleted !== undefined) continue;
        if (change.op === 'delete' && under(state.path, change.path)) state.deleted = change.trash ? `deleted:${change.trash}` : 'deleted';
        else if (change.op === 'move' && under(state.path, change.from)) state.path = moved(state.path, change.from, change.to);
      }
      const keyColumn = table === 'file_grants' ? 'grantee' : 'kind';
      const live = new Set<string>();
      for (const state of states) {
        if (state.deleted !== undefined) { await db.prepare(`UPDATE ${table} SET endedAt = ?, endedWhy = ? WHERE id = ?`).run(at, state.deleted, state.id); continue; }
        const hash = pathHash(state.path);
        // One live row per path and person (or kind): the first carried there wins.
        if (live.has(`${hash}\0${state.key}`)) { await db.prepare(`UPDATE ${table} SET endedAt = ?, endedWhy = 'replaced' WHERE id = ?`).run(at, state.id); continue; }
        live.add(`${hash}\0${state.key}`);
        await db.prepare(`UPDATE ${table} SET endedAt = ?, endedWhy = 'replaced' WHERE projectId = ? AND pathHash = ? AND ${keyColumn} = ? AND endedAt IS NULL`)
          .run(at, projectId, hash, state.key);
        await db.prepare(`UPDATE ${table} SET path = ?, pathHash = ?, endedAt = NULL, endedWhy = NULL WHERE id = ?`).run(state.path, hash, state.id);
        // Files knows where the file went: a link's replay of the log starts there, now (file-link-follow.ts).
        if (table === 'file_links' && outcome !== 'failed') await db.prepare('UPDATE file_links SET followPath = ?, followAt = ? WHERE id = ?').run(state.path, at, state.id);
      }
    }
  });
}

/**
 * A deleted file or folder came back from Trash: the grants and links that
 * delete ended (`deleted:<its Trash item>`) open again, at `to` when the
 * restore put it elsewhere ("name (restored)") — unless that path has been
 * shared with that person (or by that kind of link) since. Expiry stays as it
 * was (checked when read: one that passed stays expired). Again: nothing.
 */
export async function restoreFileShares(db: SqlDatabase, projectId: string, trash: string, from: string, to: string, at: number): Promise<number> {
  return db.transaction(async () => {
    let restored = 0;
    for (const table of FILE_SHARE_TABLE_NAMES) {
      const keyColumn = table === 'file_grants' ? 'grantee' : 'kind';
      const rows = await db.prepare(`SELECT * FROM ${table} WHERE projectId = ? AND endedWhy = ?`).all(projectId, `deleted:${trash}`) as Row[];
      for (const row of rows) {
        const path = from !== to && under(String(row.path), from) ? moved(String(row.path), from, to) : String(row.path);
        const hash = pathHash(path);
        const taken = await db.prepare(`SELECT 1 AS found FROM ${table} WHERE projectId = ? AND pathHash = ? AND ${keyColumn} = ? AND endedAt IS NULL`)
          .get(projectId, hash, String(row[keyColumn])) as Row | undefined;
        if (taken) { await db.prepare(`UPDATE ${table} SET endedAt = ?, endedWhy = 'replaced' WHERE id = ?`).run(at, String(row.id)); continue; }
        await db.prepare(`UPDATE ${table} SET path = ?, pathHash = ?, endedAt = NULL, endedWhy = NULL WHERE id = ?`).run(path, hash, String(row.id));
        // The same file, back: a link's replay of the log starts after its delete and this restore.
        if (table === 'file_links') await db.prepare('UPDATE file_links SET followPath = ?, followAt = ? WHERE id = ?').run(path, at, String(row.id));
        restored++;
      }
    }
    return restored;
  });
}

/** The Trash item of a delete just made through Files: the newest deletion at that place and path (its index: idx_file_activity_file). */
export async function latestDeletion(db: SqlDatabase, projectId: string, place: string, path: string): Promise<string | undefined> {
  const row = await db.prepare(`SELECT id FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND op = 'delete' ORDER BY at DESC, id DESC LIMIT 1`)
    .get(projectId, place, pathHash(path)) as Row | undefined;
  return row ? String(row.id) : undefined;
}

// ── links ────────────────────────────────────────────────────────────────────

export async function fileLinkById(db: SqlDatabase, id: string): Promise<FileLink | undefined> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return undefined;
  const row = await db.prepare('SELECT * FROM file_links WHERE id = ? AND endedAt IS NULL').get(id) as Row | undefined;
  return row ? linkFromRow(row) : undefined;
}

export async function fileLinkAt(db: SqlDatabase, projectId: string, path: string, kind: FileLinkKind): Promise<FileLink | undefined> {
  const row = await db.prepare('SELECT * FROM file_links WHERE projectId = ? AND pathHash = ? AND kind = ? AND endedAt IS NULL').get(projectId, pathHash(path), kind) as Row | undefined;
  return row && String(row.path) === path ? linkFromRow(row) : undefined;
}

/** A path's links, one per kind. */
export async function fileLinksAt(db: SqlDatabase, projectId: string, path: string): Promise<FileLink[]> {
  return (await db.prepare('SELECT * FROM file_links WHERE projectId = ? AND pathHash = ? AND endedAt IS NULL').all(projectId, pathHash(path)) as Row[])
    .map(linkFromRow).filter((link) => link.path === path).sort((a, b) => FILE_LINK_KINDS.indexOf(a.kind) - FILE_LINK_KINDS.indexOf(b.kind));
}

/** Every link of a project, newest first. */
export async function projectFileLinks(db: SqlDatabase, projectId: string, limit = 1_000): Promise<FileLink[]> {
  return (await db.prepare('SELECT * FROM file_links WHERE projectId = ? AND endedAt IS NULL ORDER BY createdAt DESC LIMIT ?').all(projectId, limit) as Row[]).map(linkFromRow);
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
/** The link ids a rollback gave back to the previous release (`revertFileShares`). */
const EXPORTED = 'migration:file-links:exported';

/** Columns added since the tables were first made (an earlier build of them). */
const ADDED_COLUMNS: Record<(typeof FILE_SHARE_TABLE_NAMES)[number], string[]> = {
  file_grants: ['endedAt INTEGER', 'endedWhy TEXT', 'claimHash TEXT'],
  file_links: ['endedAt INTEGER', 'endedWhy TEXT', 'followPath TEXT', 'followAt INTEGER'],
};

/**
 * Up: the tables, and every public link (a snapshot, until now kept in
 * `file-share:<id>` / `file-share-index:<project>:<path>`) moved into
 * `file_links` with its id, so each URL keeps working. Runs once — and again
 * after a rollback (`revertFileShares`), when it also settles what happened
 * meanwhile: a link the previous release stopped stays stopped, links it made
 * come in, and what was shared of a project deleted or moved to another
 * organization meanwhile ends with it.
 */
export async function migrateFileShares(db: SqlDatabase, kv: Kv): Promise<void> {
  await db.exec(FILE_SHARE_TABLES);
  for (const table of FILE_SHARE_TABLE_NAMES) {
    const columns = new Set((await db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name.toLowerCase()));
    for (const column of ADDED_COLUMNS[table]) if (!columns.has(column.split(' ')[0]!.toLowerCase())) {
      await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      // Links there before links followed their file: each starts from where it is now (Files kept its path), as of now.
      if (column.startsWith('followAt')) await db.prepare("UPDATE file_links SET followPath = path, followAt = ? WHERE followAt IS NULL AND kind = 'latest'").run(Date.now());
    }
  }
  await db.exec(FILE_SHARE_INDEXES);
  if (await kv.kvGet(MIGRATED)) return;
  const exported = new Set<string>(JSON.parse((await kv.kvGet(EXPORTED)) ?? '[]'));
  const present = new Set<string>();
  for (const entry of await kv.kvEntries('file-share-index:')) {
    if (!entry.key.startsWith('file-share-index:')) continue;
    const raw = await kv.kvGet(`file-share:${entry.value}`);
    if (raw) {
      const share = JSON.parse(raw) as LegacyFileShare;
      present.add(share.id);
      if (!(await fileLinkById(db, share.id))) {
        // Made by the previous release where a link of ours (one with an expiry, not given back) still is: the newer one wins.
        const there = await fileLinkAt(db, share.projectId, share.path, 'snapshot');
        if (there) await db.prepare("UPDATE file_links SET endedAt = ?, endedWhy = 'replaced' WHERE id = ?").run(share.createdAt, there.id);
        await createFileLink(db, { id: share.id, projectId: share.projectId, path: share.path, kind: 'snapshot', nodeKind: share.kind, pins: share.pins,
          data: true, createdAt: share.createdAt, ...(share.createdBy ? { createdBy: share.createdBy } : {}) });
      }
      await kv.kvDelete(`file-share:${entry.value}`);
    }
    await kv.kvDelete(entry.key);
  }
  if (exported.size) {
    // Back after a rollback: a link given back and stopped meanwhile stays stopped.
    for (const id of exported) if (!present.has(id)) await db.prepare('DELETE FROM file_links WHERE id = ?').run(id);
    // A project deleted, or moved to another organization, while the previous release ran: what was shared of it ends.
    for (const table of FILE_SHARE_TABLE_NAMES)
      await db.prepare(`DELETE FROM ${table} WHERE projectId NOT IN (SELECT id FROM projects)`).run();
    await db.prepare(`DELETE FROM file_grants WHERE organizationId <> COALESCE((SELECT organizationId FROM projects WHERE projects.id = file_grants.projectId), file_grants.organizationId)`).run();
    await kv.kvDelete(EXPORTED);
  }
  await kv.kvSet(MIGRATED, '1');
}

/**
 * Down: the snapshot links that never expire back into the key/value records
 * the previous release reads (same ids, so their URLs keep working). Nothing
 * is dropped: the previous release ignores the tables, and going up again
 * (`migrateFileShares`) brings back people's shares and every link as they
 * were. Meanwhile what the previous release cannot represent does not work:
 * people's shares, Latest and Upload-only links, and any link with an expiry
 * (the old records have none, so it would never end).
 */
export async function revertFileShares(db: SqlDatabase, kv: Kv): Promise<void> {
  if (!(await fileLinksTableExists(db))) return;
  // The owner's links made Latest at cut-over go back as the snapshots they were first, so the previous release gets them too.
  await revertLinksToLatest(db, kv);
  const links = (await db.prepare("SELECT * FROM file_links WHERE kind = 'snapshot' AND expiresAt IS NULL AND endedAt IS NULL").all() as Row[]).map(linkFromRow);
  for (const link of links) {
    const share: LegacyFileShare = { id: link.id, projectId: link.projectId, path: link.path, kind: link.nodeKind, pins: link.pins ?? { repositories: {}, data: {} },
      createdAt: link.createdAt, ...(link.createdBy ? { createdBy: link.createdBy } : {}) };
    await kv.kvSet(`file-share:${link.id}`, JSON.stringify(share));
    await kv.kvSet(`file-share-index:${link.projectId}:${link.path}`, link.id);
  }
  await kv.kvSet(EXPORTED, JSON.stringify(links.map((link) => link.id)));
  await kv.kvDelete(MIGRATED);
}

/** Whether this database has `file_links` yet (a release before it has only the key/value records). */
export async function fileLinksTableExists(db: SqlDatabase): Promise<boolean> {
  return !!(await db.prepare(db.dialect === 'postgres'
    ? "SELECT 1 AS found FROM information_schema.tables WHERE table_name = 'file_links' AND table_schema = current_schema()"
    : "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'file_links'").get());
}

/** The public links the key/value records of a release before `file_links` hold (`file-share-index:` → `file-share:<id>`), read only. */
export async function legacyFileLinks(kv: Pick<Kv, 'kvEntries' | 'kvGet'>): Promise<Array<Pick<FileLink, 'id' | 'projectId' | 'path' | 'nodeKind' | 'createdBy' | 'createdAt'>>> {
  const links = [];
  for (const entry of await kv.kvEntries('file-share-index:')) {
    if (!entry.key.startsWith('file-share-index:')) continue;
    const raw = await kv.kvGet(`file-share:${entry.value}`);
    if (!raw) continue;
    const share = JSON.parse(raw) as LegacyFileShare;
    links.push({ id: share.id, projectId: share.projectId, path: share.path, nodeKind: share.kind, createdAt: share.createdAt, ...(share.createdBy ? { createdBy: share.createdBy } : {}) });
  }
  return links;
}

// ── snapshot links made Latest ───────────────────────────────────────────────

/** The one-time conversion of the owner's links (src/platform/file-links-latest.ts): set once it has run to the end. */
export const LINKS_TO_LATEST_MARKER = 'migration:file-links-owner-latest';
/**
 * The ids of the live snapshot links at its first run, recorded once (a JSON
 * array): every later run converts only those. Never removed, also not by the
 * undo, so going up again after a rollback converts the same links and never
 * one made since. Outside the marker's prefix on purpose.
 */
export const LINKS_TO_LATEST_FIRST_RUN = 'migration:file-links-owner-set';
/**
 * The ids still to decide (a JSON array): the first run's set at first, then
 * after each run only the links it couldn't read. A link it found missing, or
 * kept a snapshot for any other reason, is decided and never looked at again,
 * so something arriving at its path later never makes it Latest (CEO's
 * re-review of #1368, item 5). The undo adds back the links it puts back, so
 * going up again converts those. Absent with the first run's set present: a
 * run of a release before this key, which retried the whole set.
 */
export const LINKS_TO_LATEST_UNDECIDED = 'migration:file-links-owner-undecided';
/** Its undo records, one per link it changed: `<prefix><link id>` → the row as it was (`LinkBeforeLatest`). */
const LINKS_TO_LATEST_UNDO = 'migration:file-links-owner-latest:undo:';

interface LinkBeforeLatest { id: string; projectId: string; path: string; kind: FileLinkKind; pins?: FileLinkPins }

/**
 * One snapshot link made Latest, keeping its id (its URL): pins cleared, so it
 * shows what is at its path now. A path that already has a live Latest link
 * keeps both as they are (`latest-there`: one live link per path and kind, and
 * no URL is ended). The row as it was is saved first (`revertLinksToLatest`
 * puts it back), so a crash between the two leaves an undo record of an
 * unchanged row: harmless. Anything but a live snapshot is left alone.
 */
export async function convertLinkToLatest(db: SqlDatabase, kv: Kv, id: string): Promise<'converted' | 'latest-there' | undefined> {
  const link = await fileLinkById(db, id);
  if (!link || link.kind !== 'snapshot') return undefined;
  if (await fileLinkAt(db, link.projectId, link.path, 'latest')) return 'latest-there';
  const before: LinkBeforeLatest = { id, projectId: link.projectId, path: link.path, kind: link.kind, ...(link.pins ? { pins: link.pins } : {}) };
  await kv.kvSet(`${LINKS_TO_LATEST_UNDO}${id}`, JSON.stringify(before));
  // A Latest link made at that path in between wins: this one stays the snapshot it was.
  // Its cursor starts now: the version it pinned was what it showed until now, so what the log says before must not end it.
  const changed = await db.prepare(`UPDATE file_links SET kind = 'latest', pins = NULL, followPath = path, followAt = ? WHERE id = ? AND kind = 'snapshot' AND endedAt IS NULL
    AND NOT EXISTS (SELECT 1 FROM file_links other WHERE other.projectId = file_links.projectId AND other.pathHash = file_links.pathHash
      AND other.kind = 'latest' AND other.endedAt IS NULL)`).run(Date.now(), id);
  return Number(changed.changes) > 0 ? 'converted' : 'latest-there';
}

/**
 * Undo of the conversion: each link it made Latest is the snapshot it was
 * again — its kind, pins and path, open again — unless it was stopped since
 * (deleted: it stays gone) or the path has a live snapshot made since (the
 * newer one wins, as `migrateFileShares` decides; this one ends, `replaced`).
 * The marker goes too, so the conversion runs again on the next boot of a
 * release that has it. Again: nothing.
 */
export async function revertLinksToLatest(db: SqlDatabase, kv: Kv): Promise<number> {
  let restored = 0;
  const back = new Set<string>();
  for (const entry of await kv.kvEntries(LINKS_TO_LATEST_UNDO)) {
    if (!entry.key.startsWith(LINKS_TO_LATEST_UNDO)) continue;
    const before = JSON.parse(entry.value) as LinkBeforeLatest;
    await db.transaction(async () => {
      const row = await db.prepare('SELECT kind FROM file_links WHERE id = ?').get(before.id) as Row | undefined;
      // Gone, or untouched (a crash after its record was saved): as it is.
      if (row?.kind !== 'latest') return;
      const taken = await fileLinkAt(db, before.projectId, before.path, 'snapshot');
      await db.prepare('UPDATE file_links SET kind = ?, pins = ?, path = ?, pathHash = ?, endedAt = ?, endedWhy = ?, followPath = NULL, followAt = NULL WHERE id = ?')
        .run(before.kind, before.pins ? JSON.stringify(before.pins) : null, before.path, pathHash(before.path),
          taken ? Date.now() : null, taken ? 'replaced' : null, before.id);
      if (!taken) restored++;
    });
    await kv.kvDelete(entry.key);
    back.add(before.id);
  }
  // Going up again decides again the links put back (and any still undecided), never those decided to stay snapshots.
  if (back.size) {
    const undecided = await kv.kvGet(LINKS_TO_LATEST_UNDECIDED);
    for (const id of undecided ? JSON.parse(undecided) as string[] : []) back.add(id);
    await kv.kvSet(LINKS_TO_LATEST_UNDECIDED, JSON.stringify([...back]));
  }
  await kv.kvDelete(LINKS_TO_LATEST_MARKER);
  return restored;
}
