import type { SqlDatabase } from './sql.js';
import { indexFileChanges } from './file-search.js';
import { enqueueActivityDerivations } from './derivatives.js';
import { enqueueFileEvents } from './file-events.js';
import {
  fileActivityId, pathHash, type FileActivityKind, type FileActivityOp, type FileActivityRow, type FileActivityVia,
} from '../domain/file-activity.js';

/**
 * The file activity log, opened files and file bookmarks (wiki
 * planned/files-drive D2, D7, D8; features/project-files § Activity, Recent,
 * Bookmarks). Three tables:
 *
 * - `file_activity`: one row per file change, written in the transaction that
 *   records the change (a data revision, a Files commit, a landing).
 * - `file_opens`: one row per (person, file) a person opened in Files, kept to
 *   each person's newest {@link OPENS_PER_PERSON} at write time.
 * - `file_bookmarks`: files and folders someone bookmarked, shared with the
 *   project (as messages' bookmarks are).
 *
 * Paths are never in an index: each index holds `pathHash` (PostgreSQL's
 * B-tree refuses a key over 2,704 bytes; wiki incidents/lessons). Nothing
 * here scans: every read walks one index in order and stops at its limit.
 */

export const FILE_ACTIVITY_TABLES = `
  CREATE TABLE IF NOT EXISTS file_activity (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, place TEXT NOT NULL, path TEXT NOT NULL, pathHash TEXT NOT NULL,
    op TEXT NOT NULL, fromPath TEXT, kind TEXT NOT NULL, version TEXT NOT NULL, previousVersion TEXT,
    contentId TEXT, size INTEGER, at INTEGER NOT NULL, actor TEXT NOT NULL, via TEXT NOT NULL, seq INTEGER, fromPathHash TEXT
  );
  -- One row per logged version (or commit): its seq orders the log as it was committed, for readers going forward from a
  -- cursor (sync clients, planned/files-drive P4-2). Handed out as events' are (karmax_seq on PostgreSQL: Store.fileActivityFeed
  -- reads only below the watermark, so a version still committing is never passed).
  CREATE TABLE IF NOT EXISTS file_activity_batches (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL, place TEXT NOT NULL, version TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_file_activity_batches_version ON file_activity_batches(projectId, place, version);
  CREATE INDEX IF NOT EXISTS idx_file_activity_file ON file_activity(projectId, place, pathHash, at);
  CREATE INDEX IF NOT EXISTS idx_file_activity_actor ON file_activity(actor, at);
  -- Trash (C1) pages newest first by (at, id): one moment can hold thousands of deletions. Replaces (projectId, op, at),
  -- which never shipped: it left PostgreSQL to bitmap-scan and sort a project's every deletion (benchmarks/files-versions-trash.ts).
  DROP INDEX IF EXISTS idx_file_activity_op;
  CREATE INDEX IF NOT EXISTS idx_file_activity_deletes ON file_activity(projectId, op, at, id);
  CREATE INDEX IF NOT EXISTS idx_file_activity_project ON file_activity(projectId, at);
  CREATE TABLE IF NOT EXISTS file_opens (
    personId TEXT NOT NULL, projectId TEXT NOT NULL, place TEXT NOT NULL, pathHash TEXT NOT NULL, path TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (personId, projectId, place, pathHash)
  );
  CREATE INDEX IF NOT EXISTS idx_file_opens_person ON file_opens(personId, at);
  CREATE TABLE IF NOT EXISTS file_bookmarks (
    projectId TEXT NOT NULL, place TEXT NOT NULL, pathHash TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
    createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY (projectId, place, pathHash)
  );
`;

/** The migration's way back: everything {@link FILE_ACTIVITY_TABLES} made, dropped. */
export const FILE_ACTIVITY_DOWN = `
  DROP INDEX IF EXISTS idx_file_activity_seq;
  DROP INDEX IF EXISTS idx_file_activity_batches_version;
  DROP TABLE IF EXISTS file_activity_batches;
  DROP INDEX IF EXISTS idx_file_activity_file;
  DROP INDEX IF EXISTS idx_file_activity_actor;
  DROP INDEX IF EXISTS idx_file_activity_op;
  DROP INDEX IF EXISTS idx_file_activity_deletes;
  DROP INDEX IF EXISTS idx_file_activity_project;
  DROP INDEX IF EXISTS idx_file_activity_from;
  DROP INDEX IF EXISTS idx_file_opens_person;
  DROP TABLE IF EXISTS file_activity;
  DROP TABLE IF EXISTS file_opens;
  DROP TABLE IF EXISTS file_bookmarks;
`;

export const FILE_ACTIVITY_TABLE_NAMES = ['file_activity', 'file_opens', 'file_bookmarks', 'file_activity_batches'] as const;

/**
 * Up: the tables, and `seq` on a log made before it (B2's), with its index.
 * Rows logged before have none: a sync client starts from a listing, never
 * from them. Down: FILE_ACTIVITY_DOWN.
 */
export async function migrateFileActivity(db: SqlDatabase, kv?: Kv): Promise<void> {
  await db.exec(FILE_ACTIVITY_TABLES);
  const columns = await db.prepare('PRAGMA table_info(file_activity)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name.toLowerCase() === 'seq')) await db.exec('ALTER TABLE file_activity ADD COLUMN seq INTEGER');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_file_activity_seq ON file_activity(projectId, seq, id)');
  // A move's old path, hashed (Latest links follow their file: src/platform/file-link-follow.ts). Added here (no table
  // rewrite on either database); rows logged before get it, and its index is made, by backfillFromPathHash, off start-up.
  if (!columns.some((column) => column.name.toLowerCase() === 'frompathhash')) await db.exec('ALTER TABLE file_activity ADD COLUMN fromPathHash TEXT');
  // A log with no rows yet (a new installation) has nothing to backfill: its index is made now, at no cost.
  if (kv && !(await kv.kvGet(FROM_PATH_HASH_DONE)) && !(await db.prepare('SELECT 1 AS found FROM file_activity LIMIT 1').get()))
    await backfillFromPathHash(db, kv, { concurrently: false });
}

/** Set once every move logged before `fromPathHash` has it and its index is made: `{ at, rows, ms }`. */
export const FROM_PATH_HASH_DONE = 'migration:file-activity-from-hash';
/** Databases whose backfill is known done (it is never undone but by revertFromPathHash): no kv read per serve. */
const fromPathHashReady = new WeakSet<SqlDatabase>();

/** Whether every logged move has its old path hashed and indexed (backfillFromPathHash has run to the end). */
export async function fromPathHashDone(db: SqlDatabase, kv: { kvGet(key: string): Promise<string | undefined> }): Promise<boolean> {
  if (fromPathHashReady.has(db)) return true;
  if (!(await kv.kvGet(FROM_PATH_HASH_DONE))) return false;
  fromPathHashReady.add(db);
  return true;
}

/** Where the backfill has read to (a row id), so a restart goes on from there. */
const FROM_PATH_HASH_CURSOR = 'migration:file-activity-from-hash:cursor';

type Kv = { kvGet(key: string): Promise<string | undefined>; kvSet(key: string, value: string): Promise<void>; kvDelete(key: string): Promise<void> };

/**
 * The backfill of `fromPathHash` and its index, run in the background after
 * start-up (src/main.ts): the partial index is made first (CONCURRENTLY on
 * PostgreSQL: writes go on), then the log is read in id order, `batch` rows at
 * a time, each batch its own short statement, and each move's old path hashed.
 * Idempotent and resumable (a kv cursor); done once (`FROM_PATH_HASH_DONE`).
 * Until it is done, Latest links answer as unknown links rather than serve a
 * path whose file may have moved (file-link-follow.ts). Undone by
 * {@link revertFromPathHash}.
 */
export async function backfillFromPathHash(db: SqlDatabase, kv: Kv, options: { batch?: number; pauseMs?: number;
  /** Build the index without blocking writes (PostgreSQL; not inside a transaction). Default: yes. */
  concurrently?: boolean } = {}): Promise<{ rows: number; moves: number; ms: number } | undefined> {
  if (await kv.kvGet(FROM_PATH_HASH_DONE)) return undefined;
  const started = Date.now();
  const index = 'idx_file_activity_from ON file_activity(projectId, place, fromPathHash, at) WHERE fromPathHash IS NOT NULL';
  if (db.dialect === 'postgres' && options.concurrently !== false) {
    // A concurrent build left invalid by a crash is dropped and made again.
    const invalid = await db.prepare(`SELECT 1 AS found FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = 'idx_file_activity_from' AND NOT i.indisvalid`).get();
    if (invalid) await db.exec('DROP INDEX CONCURRENTLY IF EXISTS idx_file_activity_from');
    await db.exec(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index}`);
  } else await db.exec(`CREATE INDEX IF NOT EXISTS ${index}`);
  const batch = Math.max(100, options.batch ?? 5_000);
  let after = (await kv.kvGet(FROM_PATH_HASH_CURSOR)) ?? '';
  let rows = 0, moves = 0;
  for (;;) {
    const page = await db.prepare('SELECT id, fromPath, fromPathHash FROM file_activity WHERE id > ? ORDER BY id LIMIT ?').all(after, batch) as Row[];
    if (!page.length) break;
    rows += page.length;
    const missing = page.filter((row) => row.fromPath !== null && row.fromPath !== undefined && !row.fromPathHash);
    if (missing.length) await db.transaction(async () => {
      for (const row of missing) await db.prepare('UPDATE file_activity SET fromPathHash = ? WHERE id = ? AND fromPathHash IS NULL').run(pathHash(String(row.fromPath)), String(row.id));
    });
    moves += missing.length;
    after = String(page.at(-1)!.id);
    await kv.kvSet(FROM_PATH_HASH_CURSOR, after);
    if (page.length < batch) break;
    if (options.pauseMs) await new Promise((resolve) => setTimeout(resolve, options.pauseMs));
  }
  const ms = Date.now() - started;
  await kv.kvSet(FROM_PATH_HASH_DONE, JSON.stringify({ at: Date.now(), rows, moves, ms }));
  await kv.kvDelete(FROM_PATH_HASH_CURSOR);
  return { rows, moves, ms };
}

/**
 * Down of Latest links following their file: the index and `fromPathHash`
 * gone, the links' cursors (`file_links.followPath`, `followAt`) too, and the
 * backfill's records (going up again — Store.create's migrations, then the
 * backfill — makes them anew; a link then starts again from its path and
 * creation).
 */
export async function revertFromPathHash(db: SqlDatabase, kv: Kv): Promise<void> {
  fromPathHashReady.delete(db);
  await db.exec('DROP INDEX IF EXISTS idx_file_activity_from');
  const columns = await db.prepare('PRAGMA table_info(file_activity)').all() as Array<{ name: string }>;
  if (columns.some((column) => column.name.toLowerCase() === 'frompathhash')) await db.exec('ALTER TABLE file_activity DROP COLUMN fromPathHash');
  const links = (await db.prepare('PRAGMA table_info(file_links)').all() as Array<{ name: string }>).map((column) => column.name.toLowerCase());
  for (const column of ['followPath', 'followAt']) if (links.includes(column.toLowerCase())) await db.exec(`ALTER TABLE file_links DROP COLUMN ${column}`);
  await kv.kvDelete(FROM_PATH_HASH_DONE);
  await kv.kvDelete(FROM_PATH_HASH_CURSOR);
}

/** Where a forward read of the log stands: after the row (`seq`, `id`); no `id` = after all of `seq`. */
export interface FeedCursor { seq: number; id?: string }

/** The log's rows after `cursor`, oldest first (a version's rows by id), at most `limit`, none past `final` (the seq
 * watermark: every seq at or below it is committed). `next`: where the next read starts; `more`: rows may remain. */
export async function activityFeed(db: SqlDatabase, projectId: string, cursor: FeedCursor, limit: number, final: number)
  : Promise<{ rows: Array<FileActivityRow & { seq: number }>; next: FeedCursor; more: boolean }> {
  const bound = Math.max(1, Math.min(5_000, Math.floor(limit)));
  const after = cursor.id === undefined ? 'seq > ?' : '(seq, id) > (?, ?)';
  const rows = (await db.prepare(`SELECT * FROM file_activity WHERE projectId = ? AND ${after} AND seq <= ? ORDER BY seq, id LIMIT ?`)
    .all(projectId, cursor.seq, ...(cursor.id === undefined ? [] : [cursor.id]), final, bound) as Row[]).map((row) => ({ ...activityFromRow(row), seq: Number(row.seq) }));
  if (rows.length === bound) return { rows, next: { seq: rows.at(-1)!.seq, id: rows.at(-1)!.id }, more: true };
  // Caught up: every row at or below `final` is read, so the cursor moves to the newest committed batch (of any project).
  const head = Math.max(await activityHead(db, final), rows.at(-1)?.seq ?? 0);
  return { rows, next: head > cursor.seq || (head === cursor.seq && cursor.id !== undefined) ? { seq: head } : cursor, more: false };
}

/** The most rows {@link changedUnder} reads; past them, it answers "changed" (a sync client reads the log just before). */
export const CHANGED_UNDER_SCAN = 10_000;

/**
 * Whether the log holds a change of `place` at or under `path` (inside the place; '' is all of it) after `seq`: a sync
 * client deletes a folder only as it saw it, having read the log to `seq` (wiki planned/files-drive P4-2). A folder row
 * above `path` counts too (its changes were folded into it); a move out of it does not (nothing it holds is lost).
 * Reads only rows after `seq`, by the log's (projectId, seq) index, at most {@link CHANGED_UNDER_SCAN} of them: more
 * than that answers true.
 */
export async function changedUnder(db: SqlDatabase, projectId: string, place: string, path: string, seq: number, scan = CHANGED_UNDER_SCAN): Promise<boolean> {
  const rows = await db.prepare('SELECT place, path, kind, op FROM file_activity WHERE projectId = ? AND seq > ? ORDER BY seq, id LIMIT ?')
    .all(projectId, seq, scan + 1) as Array<{ place: string; path: string; kind: string; op: string }>;
  if (rows.length > scan) return true;
  const within = (inner: string, outer: string) => outer === '' || inner === outer || inner.startsWith(`${outer}/`);
  return rows.some((row) => row.place === place
    && (within(row.path, path) || (row.kind === 'folder' && row.op !== 'delete' && within(path, row.path))));
}

/** Where a version's rows sit in the log (their seq), if it logged any. */
export async function versionSeq(db: SqlDatabase, projectId: string, place: string, version: string): Promise<number | undefined> {
  const row = await db.prepare('SELECT seq FROM file_activity_batches WHERE projectId = ? AND place = ? AND version = ?').get(projectId, place, version) as { seq: number } | undefined;
  return row ? Number(row.seq) : undefined;
}

/** The newest batch at or below `final` (0: none yet). */
export async function activityHead(db: SqlDatabase, final: number): Promise<number> {
  const row = await db.prepare('SELECT MAX(seq) AS seq FROM file_activity_batches WHERE seq <= ?').get(final) as { seq: number | null } | undefined;
  return Number(row?.seq ?? 0);
}

/** Which of `versions` of a place the log holds (a version made without rows: a client re-lists that place). */
export async function loggedVersions(db: SqlDatabase, projectId: string, place: string, versions: readonly string[]): Promise<Set<string>> {
  if (!versions.length) return new Set();
  const rows = await db.prepare(`SELECT DISTINCT version FROM file_activity_batches WHERE projectId = ? AND place = ? AND version IN (${versions.map(() => '?').join(', ')})`)
    .all(projectId, place, ...versions) as Array<{ version: string }>;
  return new Set(rows.map((row) => String(row.version)));
}

/** Each person's opened files kept for Recent. */
export const OPENS_PER_PERSON = 500;
/** Bookmarked files and folders one project keeps (a list to come back to, not a second tree). */
export const FILE_BOOKMARKS_PER_PROJECT_MAX = 1_000;

type Row = Record<string, unknown>;
const text = (value: unknown) => (value === null || value === undefined ? undefined : String(value));
const num = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));

export function activityFromRow(row: Row): FileActivityRow {
  return {
    id: String(row.id), projectId: String(row.projectId), place: String(row.place), path: String(row.path),
    op: String(row.op) as FileActivityOp, ...(text(row.fromPath) !== undefined ? { fromPath: text(row.fromPath)! } : {}),
    kind: String(row.kind) as FileActivityKind, version: String(row.version),
    ...(text(row.previousVersion) !== undefined ? { previousVersion: text(row.previousVersion)! } : {}),
    ...(text(row.contentId) !== undefined ? { contentId: text(row.contentId)! } : {}),
    ...(num(row.size) !== undefined ? { size: num(row.size)! } : {}),
    at: Number(row.at), actor: String(row.actor), via: String(row.via) as FileActivityVia,
  };
}

/** What one new version (or commit) changed, for {@link insertFileActivity}. */
export interface ActivityBatch {
  projectId: string;
  place: string;
  version: string;
  previousVersion?: string;
  at: number;
  actor: string;
  via: FileActivityVia;
  /** A Git commit's branch (none for data): the name index follows only the branch Files shows. */
  branch?: string;
  /** Its changes were folded into their folders (past FILE_ACTIVITY_ROWS_MAX): the name index catches up from the tree instead. */
  folded?: boolean;
  changes: ReadonlyArray<{ path: string; op: FileActivityOp; fromPath?: string; kind?: FileActivityKind; contentId?: string; size?: number }>;
}

const INSERT_COLUMNS = '(id, projectId, place, path, pathHash, op, fromPath, fromPathHash, kind, version, previousVersion, contentId, size, at, actor, via, seq)';
const CHUNK = 500;

/** Record a batch's rows; a row recorded already (same place, version and path) is left as it is. Returns how many were new. */
export async function insertFileActivity(db: SqlDatabase, batch: ActivityBatch): Promise<number> {
  // One transaction with the name index (the caller's, when it has one: a version's rows commit with it).
  return db.transaction(async () => {
    let written = 0;
    // The batch's place in the log's order (activityFeed).
    const { seq } = await db.prepare('INSERT INTO file_activity_batches (projectId, place, version, at) VALUES (?, ?, ?, ?) RETURNING seq')
      .get(batch.projectId, batch.place, batch.version, batch.at) as { seq: number };
    for (let at = 0; at < batch.changes.length; at += CHUNK) {
      const slice = batch.changes.slice(at, at + CHUNK);
      const params: unknown[] = [];
      for (const change of slice) {
        params.push(fileActivityId(batch.projectId, batch.place, batch.version, change.path), batch.projectId, batch.place, change.path,
          pathHash(change.path), change.op, change.fromPath ?? null, change.fromPath !== undefined ? pathHash(change.fromPath) : null,
          change.kind ?? 'file', batch.version, batch.previousVersion ?? null,
          // A deletion keeps what was deleted's size (Trash shows it), never a content id: nothing is there now.
          change.op === 'delete' ? null : change.contentId ?? null, change.size ?? null,
          batch.at, batch.actor, batch.via, Number(seq));
      }
      const values = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const result = await db.prepare(`INSERT INTO file_activity ${INSERT_COLUMNS} VALUES ${values} ON CONFLICT (id) DO NOTHING`).run(...params);
      written += Number(result.changes ?? 0);
    }
    // Search's name index (and the texts it queues), in the same transaction (src/store/file-search.ts).
    await indexFileChanges(db, batch);
    // Thumbnails, previews and what else is derived from these files: queued with the change (src/store/derivatives.ts).
    await enqueueActivityDerivations(db, batch);
    // `file.added` for automations: one outbox row for the version, told off the hot path (src/store/file-events.ts).
    await enqueueFileEvents(db, batch);
    return written;
  });
}

/** Newest first, from `before` (exclusive; a row's `at`) down. Each walks one index. */
export interface Page { before?: number; limit: number }
const pageOf = (page: Page) => ({ before: page.before ?? Number.MAX_SAFE_INTEGER, limit: Math.max(1, Math.min(500, Math.floor(page.limit))) });

/** A file's (or folder's own) history: its rows, newest first. */
export async function fileHistory(db: SqlDatabase, projectId: string, place: string, path: string, page: Page): Promise<FileActivityRow[]> {
  const { before, limit } = pageOf(page);
  const rows = await db.prepare(`SELECT * FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND at < ?
    ORDER BY at DESC LIMIT ?`).all(projectId, place, pathHash(path), before, limit) as Row[];
  // The hash names the path; the path itself is checked too (no collision ever answers for another file).
  return rows.map(activityFromRow).filter((row) => row.path === path);
}

/**
 * A project's rows, newest first; within `place` and under `folder` when
 * given (the folder's own rows, everything inside it, and what moved out of
 * it). Walks (projectId, at): a folder's rows are found among the project's,
 * at most `scan` of them per call — `next` says where to go on from when the
 * scan ended before the page filled.
 */
export async function projectActivity(db: SqlDatabase, projectId: string, page: Page & { place?: string; folder?: string; scan?: number })
  : Promise<{ rows: FileActivityRow[]; next?: number }> {
  const { before, limit } = pageOf(page);
  if (page.place === undefined) {
    const rows = (await db.prepare('SELECT * FROM file_activity WHERE projectId = ? AND at < ? ORDER BY at DESC LIMIT ?')
      .all(projectId, before, limit) as Row[]).map(activityFromRow);
    if (rows.length < limit) return { rows: byTime(rows) };
    // A page ends between moments, never inside one: a version's rows share its moment.
    const last = rows.at(-1)!.at;
    const tied = (await db.prepare('SELECT * FROM file_activity WHERE projectId = ? AND at = ?').all(projectId, last) as Row[]).map(activityFromRow);
    const all = new Map([...rows, ...tied].map((row) => [row.id, row]));
    return { rows: byTime([...all.values()]), next: last };
  }
  const folder = page.folder ?? '';
  const inside = (value: string | undefined) => value !== undefined && (folder === '' || value === folder || value.startsWith(`${folder}/`));
  const matches = (row: FileActivityRow) => row.place === page.place && (inside(row.path) || inside(row.fromPath));
  const scan = Math.max(limit, page.scan ?? 20_000);
  const out: FileActivityRow[] = [];
  let cursor = before, seen = 0;
  while (seen < scan) {
    const chunk = Math.min(1_000, scan - seen);
    const rows = (await db.prepare('SELECT * FROM file_activity WHERE projectId = ? AND at < ? ORDER BY at DESC LIMIT ?')
      .all(projectId, cursor, chunk) as Row[]).map(activityFromRow);
    seen += rows.length;
    out.push(...rows.filter(matches));
    if (rows.length < chunk) return cutAtMoment(byTime(out), limit);
    // Rows of one moment are never split between two reads.
    const last = rows.at(-1)!.at;
    const known = new Set(rows.map((row) => row.id));
    out.push(...(await db.prepare('SELECT * FROM file_activity WHERE projectId = ? AND at = ?').all(projectId, last) as Row[])
      .map(activityFromRow).filter((row) => !known.has(row.id) && matches(row)));
    cursor = last;
    if (out.length >= limit) return cutAtMoment(byTime(out), limit, cursor);
  }
  return { rows: byTime(out), next: cursor };
}

/** The first `limit` rows and the rest of the last one's moment; `next` where to go on (`more`: there is more past these rows). */
function cutAtMoment(rows: FileActivityRow[], limit: number, more?: number): { rows: FileActivityRow[]; next?: number } {
  if (rows.length <= limit) return { rows, ...(more !== undefined ? { next: more } : {}) };
  const edge = rows[limit - 1]!.at;
  let end = limit;
  while (end < rows.length && rows[end]!.at === edge) end++;
  return { rows: rows.slice(0, end), next: edge };
}

/** Newest first; one moment's rows (a version's) by path. */
function byTime(rows: FileActivityRow[]): FileActivityRow[] {
  return rows.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Deletions in a project, newest first (Trash, C1). */
export async function projectDeletions(db: SqlDatabase, projectId: string, page: Page): Promise<FileActivityRow[]> {
  const { before, limit } = pageOf(page);
  return (await db.prepare(`SELECT * FROM file_activity WHERE projectId = ? AND op = 'delete' AND at < ? ORDER BY at DESC LIMIT ?`)
    .all(projectId, before, limit) as Row[]).map(activityFromRow);
}

/** The newest row of a file (its last change): who and when, or that it went. */
export async function lastChange(db: SqlDatabase, projectId: string, place: string, path: string): Promise<FileActivityRow | undefined> {
  return (await fileHistory(db, projectId, place, path, { limit: 1 }))[0];
}

// ── opened files ─────────────────────────────────────────────────────────────

/** `personId` opened a file: its row says so now; then only their newest {@link OPENS_PER_PERSON} stay. */
export async function recordOpen(db: SqlDatabase, open: { personId: string; projectId: string; place: string; path: string; at: number }): Promise<void> {
  await db.transaction(async () => {
    await db.prepare(`INSERT INTO file_opens (personId, projectId, place, pathHash, path, at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (personId, projectId, place, pathHash) DO UPDATE SET at = excluded.at, path = excluded.path`)
      .run(open.personId, open.projectId, open.place, pathHash(open.path), open.path, open.at);
    const edge = await db.prepare('SELECT at FROM file_opens WHERE personId = ? ORDER BY at DESC LIMIT 1 OFFSET ?')
      .get(open.personId, OPENS_PER_PERSON - 1) as { at: number } | undefined;
    if (edge) await db.prepare('DELETE FROM file_opens WHERE personId = ? AND at < ?').run(open.personId, Number(edge.at));
  });
}

export interface OpenRow { personId: string; projectId: string; place: string; path: string; at: number }

// ── Recent ───────────────────────────────────────────────────────────────────

/** One file of someone's Recent: the newest time they opened or changed it. */
export interface RecentRow {
  projectId: string;
  place: string;
  path: string;
  at: number;
  /** What they last did to it. */
  did: 'opened' | 'changed';
  /** Its last change by anyone (when it has one in the log). */
  last?: Pick<FileActivityRow, 'actor' | 'at' | 'op' | 'version' | 'size' | 'contentId' | 'kind' | 'via'>;
}

/** Where a Recent page ends: the last row's time and file (several files share one time: a batch's). */
export interface RecentCursor { at: number; key: string }
export const recentKey = (row: { projectId: string; place: string; path: string }) => `${row.projectId}\n${row.place}\n${row.path}`;
/** Recent's order: newest first, then by file (any fixed order will do; ties are a batch's files). */
const recentOrder = (a: { at: number; key: string }, b: { at: number; key: string }) => b.at - a.at || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);

/**
 * Someone's Recent: the files they opened or changed, newest first, each
 * once, within `projects` (those they may read). From `file_opens` by
 * (personId, at) and `file_activity` by (actor, at), merged; a file is shown
 * at its newest touch only (an older touch has a newer one, so it was shown
 * already or is not shown), and not at all once its last change deleted it.
 * `readable` drops places the reader may not see (data without
 * project:settings:read; a repository or resource no longer there).
 * At most about `scan` rows are read per call; `next` continues from there.
 */
export async function recentFiles(db: SqlDatabase, actor: string, options: {
  projects: readonly string[]; after?: RecentCursor; limit: number; scan?: number;
  readable?: (projectId: string, place: string, path: string) => boolean | Promise<boolean>;
}): Promise<{ rows: RecentRow[]; next?: RecentCursor }> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  if (!options.projects.length) return { rows: [] };
  const projects = [...new Set(options.projects)].slice(0, 1_000);
  const inProjects = `projectId IN (${projects.map(() => '?').join(', ')})`;
  const scan = Math.max(limit * 4, options.scan ?? 2_000);
  const chunk = Math.min(200, Math.max(limit * 2, 20));
  type Candidate = { projectId: string; place: string; path: string; at: number; key: string; change?: FileActivityRow };
  const after = options.after;
  const beyond = (row: { at: number; key: string }) => !after || row.at < after.at || (row.at === after.at && row.key < after.key);
  // One source read newest first, a chunk at a time; every row of the chunk's
  // last millisecond comes with it, so a cursor never splits a batch.
  const source = (read: (op: '<' | '<=' | '=', at: number, limit?: number) => Promise<Candidate[]>) => {
    let edge = after?.at ?? Number.MAX_SAFE_INTEGER, op: '<' | '<=' = after ? '<=' : '<', done = false;
    const buffer: Candidate[] = [];
    return {
      async head(): Promise<Candidate | undefined> {
        while (!buffer.length && !done) {
          const rows = await read(op, edge, chunk);
          if (rows.length < chunk) done = true;
          if (rows.length) {
            const last = rows.at(-1)!.at;
            const tied = rows.length === chunk ? await read('=', last) : [];
            const all = new Map<string, Candidate>();
            for (const row of [...rows, ...tied]) all.set(row.change ? row.change.id : row.key, row);
            buffer.push(...[...all.values()].filter(beyond).sort(recentOrder));
            read_ += all.size;
            edge = last; op = '<';
          }
        }
        return buffer[0];
      },
      shift: () => buffer.shift(),
    };
  };
  let read_ = 0;
  const opens = source(async (op, at, max) => (await db.prepare(`SELECT projectId, place, path, at FROM file_opens WHERE personId = ? AND at ${op} ? AND ${inProjects}
    ORDER BY at DESC${max ? ' LIMIT ?' : ''}`).all(actor, at, ...projects, ...(max ? [max] : [])) as Row[])
    .map((row) => { const c = { projectId: String(row.projectId), place: String(row.place), path: String(row.path), at: Number(row.at) }; return { ...c, key: recentKey(c) }; }));
  const changes = source(async (op, at, max) => (await db.prepare(`SELECT * FROM file_activity WHERE actor = ? AND at ${op} ? AND ${inProjects}
    ORDER BY at DESC${max ? ' LIMIT ?' : ''}`).all(actor, at, ...projects, ...(max ? [max] : [])) as Row[])
    .map(activityFromRow).map((change) => ({ projectId: change.projectId, place: change.place, path: change.path, at: change.at, key: recentKey(change), change })));
  const out: RecentRow[] = [];
  const shown = new Set<string>();
  let last: RecentCursor | undefined;
  while (out.length < limit) {
    if (read_ >= scan) return { rows: out, ...(last ? { next: last } : {}) };
    const open = await opens.head(), change = await changes.head();
    if (!open && !change) return { rows: out };
    // The first in Recent's order; an open before a change of the same file at the same time.
    const takeOpen = !!open && (!change || recentOrder(open, change) <= 0);
    const candidate = (takeOpen ? opens.shift() : changes.shift())!;
    last = { at: candidate.at, key: candidate.key };
    if (candidate.change && (candidate.change.op === 'delete' || candidate.change.kind === 'folder')) continue;
    if (shown.has(candidate.key)) continue;
    // A newer touch of the same file by the same person: it is (or was) shown there.
    if (await newerTouch(db, actor, candidate)) continue;
    shown.add(candidate.key);
    if (options.readable && !(await options.readable(candidate.projectId, candidate.place, candidate.path))) continue;
    const latest = await lastChange(db, candidate.projectId, candidate.place, candidate.path);
    if (latest?.op === 'delete') continue;
    out.push({ projectId: candidate.projectId, place: candidate.place, path: candidate.path, at: candidate.at, did: candidate.change ? 'changed' : 'opened',
      ...(latest ? { last: { actor: latest.actor, at: latest.at, op: latest.op, version: latest.version, kind: latest.kind, via: latest.via,
        ...(latest.size !== undefined ? { size: latest.size } : {}), ...(latest.contentId ? { contentId: latest.contentId } : {}) } } : {}) });
  }
  return { rows: out, ...(last ? { next: last } : {}) };
}

async function newerTouch(db: SqlDatabase, actor: string, row: { projectId: string; place: string; path: string; at: number }): Promise<boolean> {
  const hash = pathHash(row.path);
  const opened = await db.prepare('SELECT at FROM file_opens WHERE personId = ? AND projectId = ? AND place = ? AND pathHash = ?')
    .get(actor, row.projectId, row.place, hash) as { at: number } | undefined;
  if (opened && Number(opened.at) > row.at) return true;
  return Boolean(await db.prepare('SELECT 1 AS found FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND at > ? AND actor = ? LIMIT 1')
    .get(row.projectId, row.place, hash, row.at, actor));
}

// ── bookmarks ────────────────────────────────────────────────────────────────

export interface FileBookmarkRow { projectId: string; place: string; path: string; kind: 'file' | 'folder'; createdBy: string; createdAt: number }

function bookmarkFromRow(row: Row): FileBookmarkRow {
  return { projectId: String(row.projectId), place: String(row.place), path: String(row.path), kind: row.kind === 'folder' ? 'folder' : 'file',
    createdBy: String(row.createdBy), createdAt: Number(row.createdAt) };
}

/** A project's bookmarked files and folders, newest first. */
export async function fileBookmarks(db: SqlDatabase, projectId: string, limit = FILE_BOOKMARKS_PER_PROJECT_MAX): Promise<FileBookmarkRow[]> {
  return (await db.prepare('SELECT * FROM file_bookmarks WHERE projectId = ? ORDER BY createdAt DESC LIMIT ?').all(projectId, limit) as Row[]).map(bookmarkFromRow);
}

export async function fileBookmark(db: SqlDatabase, projectId: string, place: string, path: string): Promise<FileBookmarkRow | undefined> {
  const row = await db.prepare('SELECT * FROM file_bookmarks WHERE projectId = ? AND place = ? AND pathHash = ?').get(projectId, place, pathHash(path)) as Row | undefined;
  return row && String(row.path) === path ? bookmarkFromRow(row) : undefined;
}

export class FileBookmarkLimitError extends Error {
  /** As the platform's ConflictError: the gateway answers 409. */
  code = 'conflict';
  status = 409;
  constructor(readonly max: number) { super(`A project keeps at most ${max} bookmarked files: remove one first.`); this.name = 'FileBookmarkLimitError'; }
}

/** Bookmark it unless it is already (then that one stands); at most `max` per project. */
export async function addFileBookmark(db: SqlDatabase, row: FileBookmarkRow, max = FILE_BOOKMARKS_PER_PROJECT_MAX): Promise<{ row: FileBookmarkRow; created: boolean }> {
  return db.transaction(async () => {
    await db.lock(`file-bookmarks:${row.projectId}`);
    const existing = await fileBookmark(db, row.projectId, row.place, row.path);
    if (existing) return { row: existing, created: false };
    const count = Number((await db.prepare('SELECT COUNT(*) AS n FROM file_bookmarks WHERE projectId = ?').get(row.projectId) as { n: number }).n);
    if (count >= max) throw new FileBookmarkLimitError(max);
    await db.prepare('INSERT INTO file_bookmarks (projectId, place, pathHash, path, kind, createdBy, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.projectId, row.place, pathHash(row.path), row.path, row.kind, row.createdBy, row.createdAt);
    return { row, created: true };
  });
}

export async function removeFileBookmark(db: SqlDatabase, projectId: string, place: string, path: string): Promise<FileBookmarkRow | undefined> {
  return db.transaction(async () => {
    await db.lock(`file-bookmarks:${projectId}`);
    const existing = await fileBookmark(db, projectId, place, path);
    if (!existing) return undefined;
    await db.prepare('DELETE FROM file_bookmarks WHERE projectId = ? AND place = ? AND pathHash = ?').run(projectId, place, pathHash(path));
    return existing;
  });
}

/**
 * A file or folder moved through Files: its bookmarks, and those of what is
 * inside it, follow it (`from` and `to`: a place and the path inside it). One
 * already at a destination stands. A project keeps a bounded few bookmarks,
 * so they are read whole and filtered.
 */
export async function moveFileBookmarks(db: SqlDatabase, projectId: string, from: { place: string; path: string }, to: { place: string; path: string }): Promise<number> {
  return db.transaction(async () => {
    await db.lock(`file-bookmarks:${projectId}`);
    let moved = 0;
    for (const row of (await db.prepare('SELECT * FROM file_bookmarks WHERE projectId = ? AND place = ?').all(projectId, from.place) as Row[]).map(bookmarkFromRow)) {
      if (!(from.path === '' || row.path === from.path || row.path.startsWith(`${from.path}/`))) continue;
      const path = [to.path, row.path.slice(from.path.length).replace(/^\//, '')].filter(Boolean).join('/');
      if (await fileBookmark(db, projectId, to.place, path)) continue;
      await db.prepare('UPDATE file_bookmarks SET place = ?, path = ?, pathHash = ? WHERE projectId = ? AND place = ? AND pathHash = ?')
        .run(to.place, path, pathHash(path), projectId, from.place, pathHash(row.path));
      moved++;
    }
    return moved;
  });
}

/** Everything of a project (its deletion). */
export async function deleteProjectFileRows(db: SqlDatabase, projectIds: readonly string[]): Promise<void> {
  for (const projectId of projectIds)
    for (const table of FILE_ACTIVITY_TABLE_NAMES) await db.prepare(`DELETE FROM ${table} WHERE projectId = ?`).run(projectId);
}

/** Everything about one place (a data resource deleted): its history, opens and bookmarks. */
export async function deletePlaceFileRows(db: SqlDatabase, projectId: string, place: string): Promise<void> {
  for (const table of FILE_ACTIVITY_TABLE_NAMES) await db.prepare(`DELETE FROM ${table} WHERE projectId = ? AND place = ?`).run(projectId, place);
}
