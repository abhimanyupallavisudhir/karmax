import crypto from 'node:crypto';
import type { SqlDatabase } from './sql.js';
import type { ImportPause, ImportProvider, ImportState } from '../domain/file-imports.js';

/**
 * Imports into Files from Google Drive and Dropbox (wiki features/project-files
 * § Imports; planned/files-drive Phase 3). Four tables, all of them the
 * import's durable state, so a crash or a deploy at any moment continues
 * where it stopped:
 *
 * - `file_imports`: one row per import: where from (account, folder), where
 *   to (the data resource and the folder in it), its state and counters, and
 *   the lease of the server running it (`claimToken`, `claimedUntil`).
 * - `file_import_folders`: the walk: every source folder found, with the page
 *   token its listing reached, so a listing resumes at its page.
 * - `file_import_items`: every file found, its revision, size and modified
 *   time, where it goes (`target`, chosen and recorded before it is written,
 *   with what was there then: `prior`), its state, and the resumable upload
 *   a big one is streaming into (`uploadId`).
 * - `file_import_seen`: what an import put at a path of a data resource (the
 *   provider's file id, its revision, the content written), so a later import
 *   of the same source skips what is already there.
 *
 * Nothing scans: reads go by id, by (state, runAfter), by (importId, state,
 * seq), by (importId, targetHash) or by (attachmentId, pathHash).
 */

export const FILE_IMPORT_TABLES = `
  CREATE TABLE IF NOT EXISTS file_imports (
    id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, projectId TEXT NOT NULL, principal TEXT NOT NULL, actor TEXT,
    connectionId TEXT NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL, sourceId TEXT NOT NULL, sourceName TEXT NOT NULL,
    destination TEXT NOT NULL, attachmentId TEXT NOT NULL, inside TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, message TEXT, walking INTEGER NOT NULL,
    filesFound INTEGER NOT NULL, bytesFound INTEGER NOT NULL, filesDone INTEGER NOT NULL, bytesDone INTEGER NOT NULL,
    filesSkipped INTEGER NOT NULL, filesFailed INTEGER NOT NULL, foldersFailed INTEGER NOT NULL DEFAULT 0,
    runAfter INTEGER NOT NULL, claimToken TEXT, claimedUntil INTEGER, claimedAt INTEGER, unavailableSince INTEGER,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, finishedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_file_imports_due ON file_imports(state, runAfter);
  CREATE INDEX IF NOT EXISTS idx_file_imports_project ON file_imports(projectId, createdAt);
  CREATE INDEX IF NOT EXISTS idx_file_imports_principal ON file_imports(principal, state);
  CREATE INDEX IF NOT EXISTS idx_file_imports_claimed ON file_imports(claimedUntil);
  CREATE INDEX IF NOT EXISTS idx_file_imports_turns ON file_imports(organizationId, claimedAt);
  CREATE TABLE IF NOT EXISTS file_import_folders (
    importId TEXT NOT NULL, seq INTEGER NOT NULL, sourceId TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL,
    page TEXT, done INTEGER NOT NULL, found INTEGER NOT NULL,
    PRIMARY KEY (importId, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_file_import_folders_next ON file_import_folders(importId, done, seq);
  CREATE INDEX IF NOT EXISTS idx_file_import_folders_path ON file_import_folders(importId, pathHash);
  CREATE TABLE IF NOT EXISTS file_import_items (
    importId TEXT NOT NULL, seq INTEGER NOT NULL, folder TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
    sourceId TEXT NOT NULL, revision TEXT NOT NULL, size INTEGER, mtime INTEGER, exportMime TEXT, exportExtension TEXT,
    state TEXT NOT NULL, target TEXT, targetHash TEXT, prior TEXT, contentId TEXT, error TEXT, uploadId TEXT,
    PRIMARY KEY (importId, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_file_import_items_next ON file_import_items(importId, state, seq);
  CREATE INDEX IF NOT EXISTS idx_file_import_items_target ON file_import_items(importId, targetHash);
  CREATE TABLE IF NOT EXISTS file_import_seen (
    attachmentId TEXT NOT NULL, pathHash TEXT NOT NULL, path TEXT NOT NULL, provider TEXT NOT NULL, sourceId TEXT NOT NULL,
    revision TEXT NOT NULL, contentId TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (attachmentId, pathHash)
  );
`;

/** The migration's way back: everything {@link FILE_IMPORT_TABLES} made, dropped (imports in progress stop; what they wrote stays in Files). */
export const FILE_IMPORT_DOWN = `
  DROP INDEX IF EXISTS idx_file_imports_due;
  DROP INDEX IF EXISTS idx_file_imports_project;
  DROP INDEX IF EXISTS idx_file_imports_principal;
  DROP INDEX IF EXISTS idx_file_imports_claimed;
  DROP INDEX IF EXISTS idx_file_imports_turns;
  DROP INDEX IF EXISTS idx_file_import_folders_next;
  DROP INDEX IF EXISTS idx_file_import_folders_path;
  DROP INDEX IF EXISTS idx_file_import_items_next;
  DROP INDEX IF EXISTS idx_file_import_items_target;
  DROP TABLE IF EXISTS file_imports;
  DROP TABLE IF EXISTS file_import_folders;
  DROP TABLE IF EXISTS file_import_items;
  DROP TABLE IF EXISTS file_import_seen;
`;

/** A path's key in an index (paths may be longer than PostgreSQL's B-tree allows). */
export const pathHash = (value: string) => crypto.createHash('sha256').update(value).digest('base64url').slice(0, 32);

export interface FileImportRow {
  id: string;
  organizationId: string;
  projectId: string;
  /** Who started it: user:<id> | task:<id> (whose authority it runs with, judged anew as it runs). */
  principal: string;
  /** The file activity log's actor for what it writes. */
  actor?: string;
  connectionId: string;
  provider: ImportProvider;
  account: string;
  sourceId: string;
  sourceName: string;
  /** The Files folder it lands in. */
  destination: string;
  attachmentId: string;
  /** That folder's path inside the data resource. */
  inside: string;
  state: ImportState;
  reason?: ImportPause;
  message?: string;
  walking: boolean;
  filesFound: number; bytesFound: number; filesDone: number; bytesDone: number; filesSkipped: number; filesFailed: number; foldersFailed: number;
  /** Since when it has been paused for its connection service not answering, without a step done since (it fails after a day of it). */
  unavailableSince?: number;
  runAfter: number;
  claimToken?: string;
  claimedUntil?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export type ImportItemState = 'pending' | 'planned' | 'done' | 'skipped' | 'failed';
export interface FileImportItem {
  importId: string;
  seq: number;
  /** Its folder's path, relative to the import's destination ('' at its top). */
  folder: string;
  name: string;
  /** `folder`: an empty folder, made as it is. */
  kind: 'file' | 'folder';
  sourceId: string;
  revision: string;
  size?: number;
  mtime?: number;
  export?: { mime: string; extension: string };
  state: ImportItemState;
  /** Where it goes inside the data resource, chosen before it is written, and the content that was there then ('' none). */
  target?: string;
  prior?: string;
  contentId?: string;
  error?: string;
  uploadId?: string;
}

type Row = Record<string, unknown>;
const opt = (value: unknown) => (value === null || value === undefined ? undefined : value);

function importFromRow(row: Row): FileImportRow {
  return {
    id: String(row.id), organizationId: String(row.organizationId), projectId: String(row.projectId), principal: String(row.principal),
    ...(row.actor ? { actor: String(row.actor) } : {}),
    connectionId: String(row.connectionId), provider: String(row.provider) as ImportProvider, account: String(row.account),
    sourceId: String(row.sourceId), sourceName: String(row.sourceName), destination: String(row.destination),
    attachmentId: String(row.attachmentId), inside: String(row.inside), state: String(row.state) as ImportState,
    ...(row.reason ? { reason: String(row.reason) as ImportPause } : {}), ...(row.message ? { message: String(row.message) } : {}),
    walking: Number(row.walking) === 1,
    filesFound: Number(row.filesFound), bytesFound: Number(row.bytesFound), filesDone: Number(row.filesDone), bytesDone: Number(row.bytesDone),
    filesSkipped: Number(row.filesSkipped), filesFailed: Number(row.filesFailed), foldersFailed: Number(row.foldersFailed ?? 0), runAfter: Number(row.runAfter),
    ...(row.unavailableSince !== null && row.unavailableSince !== undefined ? { unavailableSince: Number(row.unavailableSince) } : {}),
    ...(row.claimToken ? { claimToken: String(row.claimToken) } : {}), ...(opt(row.claimedUntil) !== undefined ? { claimedUntil: Number(row.claimedUntil) } : {}),
    createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), ...(opt(row.finishedAt) !== undefined ? { finishedAt: Number(row.finishedAt) } : {}),
  };
}

function itemFromRow(row: Row): FileImportItem {
  return {
    importId: String(row.importId), seq: Number(row.seq), folder: String(row.folder), name: String(row.name), kind: String(row.kind) as 'file' | 'folder',
    sourceId: String(row.sourceId), revision: String(row.revision),
    ...(opt(row.size) !== undefined ? { size: Number(row.size) } : {}), ...(opt(row.mtime) !== undefined ? { mtime: Number(row.mtime) } : {}),
    ...(row.exportMime ? { export: { mime: String(row.exportMime), extension: String(row.exportExtension ?? '') } } : {}),
    state: String(row.state) as ImportItemState,
    ...(opt(row.target) !== undefined ? { target: String(row.target) } : {}), ...(opt(row.prior) !== undefined ? { prior: String(row.prior) } : {}),
    ...(row.contentId ? { contentId: String(row.contentId) } : {}), ...(row.error ? { error: String(row.error) } : {}),
    ...(row.uploadId ? { uploadId: String(row.uploadId) } : {}),
  };
}

export async function insertFileImport(db: SqlDatabase, row: Pick<FileImportRow, 'id' | 'organizationId' | 'projectId' | 'principal' | 'actor' | 'connectionId'
  | 'provider' | 'account' | 'sourceId' | 'sourceName' | 'destination' | 'attachmentId' | 'inside'>, now: number): Promise<FileImportRow> {
  await db.transaction(async () => {
    await db.prepare(`INSERT INTO file_imports (id, organizationId, projectId, principal, actor, connectionId, provider, account, sourceId, sourceName,
      destination, attachmentId, inside, state, reason, message, walking, filesFound, bytesFound, filesDone, bytesDone, filesSkipped, filesFailed,
      runAfter, claimToken, claimedUntil, createdAt, updatedAt, finishedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, 1, 0, 0, 0, 0, 0, 0, ?, NULL, NULL, ?, ?, NULL)`).run(
      row.id, row.organizationId, row.projectId, row.principal, row.actor ?? null, row.connectionId, row.provider, row.account, row.sourceId, row.sourceName,
      row.destination, row.attachmentId, row.inside, now, now, now);
    // The walk starts at the source folder itself: the destination's top.
    await db.prepare(`INSERT INTO file_import_folders (importId, seq, sourceId, path, pathHash, page, done, found) VALUES (?, 0, ?, '', ?, NULL, 0, 0)`)
      .run(row.id, row.sourceId, pathHash(''));
  });
  return (await getFileImport(db, row.id))!;
}

export async function getFileImport(db: SqlDatabase, id: string): Promise<FileImportRow | undefined> {
  const row = await db.prepare('SELECT * FROM file_imports WHERE id = ?').get(id) as Row | undefined;
  return row ? importFromRow(row) : undefined;
}

/** A project's imports, newest first (`active`: only those not finished). */
export async function listFileImports(db: SqlDatabase, projectId: string, options: { limit?: number; active?: boolean } = {}): Promise<FileImportRow[]> {
  const rows = await db.prepare(`SELECT * FROM file_imports WHERE projectId = ?${options.active ? " AND state IN ('queued', 'running', 'paused')" : ''}
    ORDER BY createdAt DESC LIMIT ?`).all(projectId, options.limit ?? 20) as Row[];
  return rows.map(importFromRow);
}

/** Imports one person (or task) has going in a project. */
export async function countActiveImports(db: SqlDatabase, principal: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM file_imports WHERE principal = ? AND state IN ('queued', 'running', 'paused')`).get(principal) as Row | undefined;
  return Number(row?.n ?? 0);
}

/**
 * The next import due (queued, running or paused with its `runAfter` come)
 * whose lease is free or lapsed, claimed for `leaseMs`. Claims are
 * compare-and-swap on the row, so several servers can run imports at once.
 */
export async function claimFileImport(db: SqlDatabase, now: number, leaseMs: number, except: readonly string[] = [], perOrganization = Infinity)
  : Promise<FileImportRow | undefined> {
  // Organizations take turns: the one whose last turn is oldest (never: first), then its import waiting longest, of an
  // organization running fewer than `perOrganization` (on any server). So 40 imports of one organization don't all run
  // before another's one. Only imports still going are looked at (a few rows; idx_file_imports_due). Two servers
  // claiming at once may let an organization run one more for a slice: tolerated (fairness, not a billed limit).
  const busy = Number.isFinite(perOrganization) ? `AND i.organizationId NOT IN (SELECT organizationId FROM file_imports
      WHERE claimedUntil >= ? AND state IN ('queued', 'running', 'paused') GROUP BY organizationId HAVING COUNT(*) >= ?)` : '';
  // An organization's last turn counts its imports since finished too (one that just ended does not go first again):
  // a MAX per organization due, read from idx_file_imports_turns.
  const rows = await db.prepare(`SELECT i.id, i.state,
        COALESCE((SELECT MAX(t.claimedAt) FROM file_imports t WHERE t.organizationId = i.organizationId), 0) AS lastTurn FROM file_imports i
      WHERE i.state IN ('queued', 'running', 'paused') AND i.runAfter <= ? AND (i.claimedUntil IS NULL OR i.claimedUntil < ?) ${busy}
      ORDER BY lastTurn, i.runAfter, i.createdAt LIMIT 16`)
    .all(now, now, ...(busy ? [now, perOrganization] : [])) as Row[];
  for (const row of rows) {
    const id = String(row.id);
    if (except.includes(id)) continue;
    const token = crypto.randomBytes(9).toString('base64url');
    const result = await db.prepare(`UPDATE file_imports SET claimToken = ?, claimedUntil = ?, claimedAt = ? WHERE id = ? AND state = ? AND (claimedUntil IS NULL OR claimedUntil < ?)`)
      .run(token, now + leaseMs, now, id, String(row.state), now);
    if (Number(result.changes ?? 0) === 1) return getFileImport(db, id);
  }
  return undefined;
}

/** Keep the lease while it runs; false when it was lost (taken over, or the import ended: cancelled). */
export async function renewFileImportClaim(db: SqlDatabase, id: string, token: string, until: number): Promise<boolean> {
  const result = await db.prepare(`UPDATE file_imports SET claimedUntil = ? WHERE id = ? AND claimToken = ? AND state IN ('queued', 'running', 'paused')`)
    .run(until, id, token);
  return Number(result.changes ?? 0) === 1;
}

export async function releaseFileImportClaim(db: SqlDatabase, id: string, token: string): Promise<void> {
  await db.prepare('UPDATE file_imports SET claimToken = NULL, claimedUntil = NULL WHERE id = ? AND claimToken = ?').run(id, token);
}

/**
 * Change an import's state (and why), only while `token` holds it (when
 * given) and it has not ended; `runAfter` is when it is next looked at.
 */
export async function setFileImportState(db: SqlDatabase, id: string, change: { state: ImportState; reason?: ImportPause | null; message?: string | null;
  runAfter?: number; walking?: boolean; finishedAt?: number; unavailableSince?: number | null }, now: number, token?: string): Promise<boolean> {
  const sets = ['state = ?', 'reason = ?', 'message = ?', 'updatedAt = ?'];
  const values: unknown[] = [change.state, change.reason ?? null, change.message ?? null, now];
  if (change.runAfter !== undefined) { sets.push('runAfter = ?'); values.push(change.runAfter); }
  if (change.walking !== undefined) { sets.push('walking = ?'); values.push(change.walking ? 1 : 0); }
  if (change.finishedAt !== undefined) { sets.push('finishedAt = ?'); values.push(change.finishedAt); }
  if (change.unavailableSince !== undefined) { sets.push('unavailableSince = ?'); values.push(change.unavailableSince); }
  const result = await db.prepare(`UPDATE file_imports SET ${sets.join(', ')} WHERE id = ? AND state IN ('queued', 'running', 'paused')${token ? ' AND claimToken = ?' : ''}`)
    .run(...values, id, ...(token ? [token] : []));
  return Number(result.changes ?? 0) === 1;
}

// ── the walk ──

export interface ImportFolder { seq: number; sourceId: string; path: string; page?: string; found: number }

/** The next folder still being listed (folders first found, first listed). */
export async function nextImportFolder(db: SqlDatabase, importId: string): Promise<ImportFolder | undefined> {
  const row = await db.prepare('SELECT * FROM file_import_folders WHERE importId = ? AND done = 0 ORDER BY seq LIMIT 1').get(importId) as Row | undefined;
  return row ? { seq: Number(row.seq), sourceId: String(row.sourceId), path: String(row.path), ...(row.page ? { page: String(row.page) } : {}), found: Number(row.found) } : undefined;
}

/** Whether a folder path is taken already among this import's folders. */
export async function importFolderTaken(db: SqlDatabase, importId: string, path: string): Promise<boolean> {
  const rows = await db.prepare('SELECT path FROM file_import_folders WHERE importId = ? AND pathHash = ?').all(importId, pathHash(path)) as Row[];
  return rows.some((row) => String(row.path) === path);
}

export type NewImportItem = Omit<FileImportItem, 'importId' | 'seq' | 'state' | 'target' | 'prior' | 'contentId' | 'uploadId'> & { state?: 'pending' | 'failed' };

/**
 * One page of a folder's listing recorded at once: its files (each a pending
 * item, or failed with why: not importable), its subfolders (to list later),
 * the page reached (`next`, or the folder done), and the import's counters.
 * Only while `token` holds the import; false otherwise (nothing recorded).
 */
export async function recordImportPage(db: SqlDatabase, importId: string, token: string, folder: ImportFolder,
  page: { items: NewImportItem[]; folders: Array<{ sourceId: string; path: string }>; next?: string; emptyFolder?: boolean }, now: number): Promise<boolean> {
  return db.transaction(async () => {
    const held = await db.prepare(`SELECT id FROM file_imports WHERE id = ? AND claimToken = ? AND state IN ('queued', 'running', 'paused')`).get(importId, token);
    if (!held) return false;
    const current = await db.prepare('SELECT page, done FROM file_import_folders WHERE importId = ? AND seq = ?').get(importId, folder.seq) as Row | undefined;
    // Recorded already (the same page twice: a lease lost and taken back): nothing again.
    if (!current || Number(current.done) === 1 || (current.page ?? null) !== (folder.page ?? null)) return true;
    const last = await db.prepare('SELECT MAX(seq) AS seq FROM file_import_items WHERE importId = ?').get(importId) as Row | undefined;
    let seq = last?.seq === null || last?.seq === undefined ? 0 : Number(last.seq) + 1;
    let files = 0, bytes = 0, failed = 0, foldersFailed = 0;
    const items = page.emptyFolder && !folder.found && !page.items.length && !page.folders.length && folder.path
      ? [{ folder: folder.path, name: '', kind: 'folder' as const, sourceId: folder.sourceId, revision: '' }] : page.items;
    for (const item of items) {
      await db.prepare(`INSERT INTO file_import_items (importId, seq, folder, name, kind, sourceId, revision, size, mtime, exportMime, exportExtension,
        state, target, targetHash, prior, contentId, error, uploadId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL)`).run(
        importId, seq++, item.folder, item.name, item.kind, item.sourceId, item.revision, item.size ?? null, item.mtime ?? null,
        item.export?.mime ?? null, item.export?.extension ?? null, item.state ?? 'pending', item.error ?? null);
      if (item.kind === 'file') { files++; bytes += item.size ?? 0; if (item.state === 'failed') failed++; }
      else if (item.state === 'failed') foldersFailed++;
    }
    const lastFolder = await db.prepare('SELECT MAX(seq) AS seq FROM file_import_folders WHERE importId = ?').get(importId) as Row | undefined;
    let folderSeq = Number(lastFolder?.seq ?? 0) + 1;
    for (const sub of page.folders)
      await db.prepare(`INSERT INTO file_import_folders (importId, seq, sourceId, path, pathHash, page, done, found) VALUES (?, ?, ?, ?, ?, NULL, 0, 0)`)
        .run(importId, folderSeq++, sub.sourceId, sub.path, pathHash(sub.path));
    await db.prepare('UPDATE file_import_folders SET page = ?, done = ?, found = found + ? WHERE importId = ? AND seq = ?')
      .run(page.next ?? null, page.next ? 0 : 1, page.items.length + page.folders.length, importId, folder.seq);
    await db.prepare(`UPDATE file_imports SET filesFound = filesFound + ?, bytesFound = bytesFound + ?, filesFailed = filesFailed + ?, foldersFailed = foldersFailed + ?,
      updatedAt = ? WHERE id = ?`).run(files, bytes, failed, foldersFailed, now, importId);
    return true;
  });
}

// ── the items ──

/** The next items to bring over: those planned (resumed) first, then pending, in the order found. */
export async function nextImportItems(db: SqlDatabase, importId: string, limit: number): Promise<FileImportItem[]> {
  const planned = await db.prepare(`SELECT * FROM file_import_items WHERE importId = ? AND state = 'planned' ORDER BY seq LIMIT ?`).all(importId, limit) as Row[];
  const rest = planned.length < limit
    ? await db.prepare(`SELECT * FROM file_import_items WHERE importId = ? AND state = 'pending' ORDER BY seq LIMIT ?`).all(importId, limit - planned.length) as Row[] : [];
  return [...planned, ...rest].map(itemFromRow);
}

/** Whether another item of this import already chose `target`. */
export async function importTargetTaken(db: SqlDatabase, importId: string, target: string, except: number): Promise<boolean> {
  const rows = await db.prepare(`SELECT seq, target FROM file_import_items WHERE importId = ? AND targetHash = ?`).all(importId, pathHash(target)) as Row[];
  return rows.some((row) => String(row.target) === target && Number(row.seq) !== except);
}

/** Record where items go and what was there (before any byte of theirs is written). */
export async function planImportItems(db: SqlDatabase, importId: string, plans: ReadonlyArray<{ seq: number; target: string; prior: string; uploadId?: string | null }>): Promise<void> {
  if (!plans.length) return;
  await db.transaction(async () => {
    for (const plan of plans)
      await db.prepare(`UPDATE file_import_items SET state = 'planned', target = ?, targetHash = ?, prior = ?${plan.uploadId !== undefined ? ', uploadId = ?' : ''}
        WHERE importId = ? AND seq = ?`).run(plan.target, pathHash(plan.target), plan.prior, ...(plan.uploadId !== undefined ? [plan.uploadId] : []), importId, plan.seq);
  });
}

export async function setImportItemUpload(db: SqlDatabase, importId: string, seq: number, uploadId: string | null): Promise<void> {
  await db.prepare('UPDATE file_import_items SET uploadId = ? WHERE importId = ? AND seq = ?').run(uploadId, importId, seq);
}

/**
 * Items settled, at once: written (`done`, with the content now at the
 * target; recorded as seen there, for a later import of the same source),
 * already there (`skipped`), or left out (`failed`, with why); the import's
 * counters with them.
 */
export async function settleImportItems(db: SqlDatabase, row: Pick<FileImportRow, 'id' | 'attachmentId' | 'provider'>,
  settled: ReadonlyArray<{ item: FileImportItem; state: 'done' | 'skipped' | 'failed'; contentId?: string; error?: string }>, now: number): Promise<void> {
  if (!settled.length) return;
  await db.transaction(async () => {
    // What it put where is remembered only while that data resource is there: a write still in flight when it was deleted
    // must not bring its rows back (PostgreSQL: wait for a deletion holding the row; SQLite: one writer at a time).
    const placeLives = !!(await db.prepare(`SELECT 1 AS one FROM resource_attachments WHERE id = ?${db.dialect === 'postgres' ? ' FOR KEY SHARE' : ''}`).get(row.attachmentId));
    let done = 0, bytes = 0, skipped = 0, failed = 0;
    for (const { item, state, contentId, error } of settled) {
      const result = await db.prepare(`UPDATE file_import_items SET state = ?, contentId = ?, error = ?, uploadId = NULL
        WHERE importId = ? AND seq = ? AND state IN ('pending', 'planned')`).run(state, contentId ?? null, error?.slice(0, 500) ?? null, row.id, item.seq);
      if (Number(result.changes ?? 0) !== 1) continue;
      if (item.kind === 'file') {
        if (state === 'failed') failed++;
        else { if (state === 'done') done++; else skipped++; bytes += item.size ?? 0; }
      }
      if (placeLives && state !== 'failed' && item.kind === 'file' && item.target !== undefined && contentId)
        await db.prepare(`INSERT INTO file_import_seen (attachmentId, pathHash, path, provider, sourceId, revision, contentId, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (attachmentId, pathHash) DO UPDATE SET path = excluded.path, provider = excluded.provider, sourceId = excluded.sourceId,
          revision = excluded.revision, contentId = excluded.contentId, at = excluded.at`)
          .run(row.attachmentId, pathHash(item.target), item.target, row.provider, item.sourceId, item.revision, contentId, now);
    }
    await db.prepare(`UPDATE file_imports SET filesDone = filesDone + ?, bytesDone = bytesDone + ?, filesSkipped = filesSkipped + ?, filesFailed = filesFailed + ?,
      updatedAt = ? WHERE id = ?`).run(done + skipped, bytes, skipped, failed, now, row.id);
  });
}

/** What an import put at `path` of a data resource, if it was this one source file. */
export async function seenImport(db: SqlDatabase, attachmentId: string, path: string): Promise<{ provider: string; sourceId: string; revision: string; contentId: string } | undefined> {
  const row = await db.prepare('SELECT * FROM file_import_seen WHERE attachmentId = ? AND pathHash = ?').get(attachmentId, pathHash(path)) as Row | undefined;
  return row && String(row.path) === path
    ? { provider: String(row.provider), sourceId: String(row.sourceId), revision: String(row.revision), contentId: String(row.contentId) } : undefined;
}

/** The files an import left out, and why (at most `limit`). */
export async function failedImportItems(db: SqlDatabase, importId: string, limit = 100): Promise<Array<{ path: string; error: string }>> {
  const rows = await db.prepare(`SELECT folder, name, error FROM file_import_items WHERE importId = ? AND state = 'failed' ORDER BY seq LIMIT ?`).all(importId, limit) as Row[];
  return rows.map((row) => ({ path: [String(row.folder), String(row.name)].filter(Boolean).join('/'), error: String(row.error ?? 'Not imported') }));
}

/** Whether items remain to bring over. */
export async function importItemsLeft(db: SqlDatabase, importId: string): Promise<boolean> {
  return Boolean(await db.prepare(`SELECT 1 AS one FROM file_import_items WHERE importId = ? AND state IN ('pending', 'planned') LIMIT 1`).get(importId));
}

/** An ended import's walk and items (its row and what it saw stay). */
export async function pruneFileImport(db: SqlDatabase, importId: string): Promise<void> {
  await db.transaction(async () => {
    await db.prepare('DELETE FROM file_import_folders WHERE importId = ?').run(importId);
    await db.prepare(`DELETE FROM file_import_items WHERE importId = ? AND state <> 'failed'`).run(importId);
  });
}

/** A project deleted: its imports go (what they wrote went with the project's data). */
export async function deleteProjectFileImports(db: SqlDatabase, projectId: string): Promise<void> {
  // Run inside the project's deletion (its transaction).
  const ids = (await db.prepare('SELECT id, attachmentId FROM file_imports WHERE projectId = ?').all(projectId) as Row[]);
  for (const row of ids) {
    await db.prepare('DELETE FROM file_import_folders WHERE importId = ?').run(row.id);
    await db.prepare('DELETE FROM file_import_items WHERE importId = ?').run(row.id);
    await db.prepare('DELETE FROM file_import_seen WHERE attachmentId = ?').run(row.attachmentId);
  }
  await db.prepare('DELETE FROM file_imports WHERE projectId = ?').run(projectId);
}

/** A data resource deleted: what imports remember having put there goes with it (a later import brings it over again). */
export async function deletePlaceImportRows(db: SqlDatabase, attachmentId: string): Promise<void> {
  await db.prepare('DELETE FROM file_import_seen WHERE attachmentId = ?').run(attachmentId);
}
