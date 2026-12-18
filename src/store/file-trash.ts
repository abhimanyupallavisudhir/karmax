import type { SqlDatabase } from './sql.js';
import { activityFromRow } from './file-activity.js';
import { pathHash } from '../domain/file-activity.js';
import type { FileActivityRow } from '../domain/file-activity.js';

/**
 * Trash and Versions at the store (wiki planned/files-drive D3, D4;
 * features/project-files § Versions and Trash). No new storage: Trash is the
 * file activity log's deletions (`file_activity`, op `delete`) whose previous
 * version still exists, Versions a file's rows whose version does. Two small
 * tables record what took an item out of Trash, so nothing is ever rewritten:
 *
 * - `file_trash_exits`: one row per deletion that left Trash — restored (with
 *   the version that restored it, written in that version's transaction) or
 *   deleted forever (its bytes stay until their 30 days end; removing the row
 *   puts it back: the undo).
 * - `file_trash_emptied`: Empty trash, one row per place: deletions up to
 *   `upTo` are out of Trash. O(places), whatever Trash holds; `previousUpTo`
 *   is what an undo puts back.
 *
 * Every read walks `idx_file_activity_deletes (projectId, op, at, id)` newest first and
 * stops at its page; whether a version still exists is a primary-key look-up
 * in `resource_revisions` (data) — never a repository opened.
 */

export const FILE_TRASH_TABLES = `
  CREATE TABLE IF NOT EXISTS file_trash_exits (
    activityId TEXT PRIMARY KEY, projectId TEXT NOT NULL, place TEXT NOT NULL, how TEXT NOT NULL,
    version TEXT, path TEXT, at INTEGER NOT NULL, actor TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS file_trash_emptied (
    projectId TEXT NOT NULL, place TEXT NOT NULL, upTo INTEGER NOT NULL, previousUpTo INTEGER,
    at INTEGER NOT NULL, actor TEXT NOT NULL,
    PRIMARY KEY (projectId, place)
  );
`;

/** The migration's way back: both tables dropped (Trash then shows every deletion whose version still exists). */
export const FILE_TRASH_DOWN = `
  DROP TABLE IF EXISTS file_trash_exits;
  DROP TABLE IF EXISTS file_trash_emptied;
`;

export const FILE_TRASH_TABLE_NAMES = ['file_trash_exits', 'file_trash_emptied'] as const;

/** Trash lists what was deleted in the last 30 days (whose previous version still exists). */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;
/** A Trash page holds at most this many items: past ~500, PostgreSQL leaves the index walk for a scan and sort of the
 * project's every deletion (0.55 s at 100,000 among 1M rows; benchmarks/files-versions-trash.ts). Pages go on by cursor. */
export const TRASH_PAGE_MAX = 100;

type Row = Record<string, unknown>;

/** Where a Trash page ends: the last row's moment and id (one version's deletions share a moment). */
export interface TrashCursor { at: number; id: string }

/** The places a reader may see, by kind: data (its versions must still exist) and repositories (Git keeps its history). */
export interface TrashPlaces { data: readonly string[]; git: readonly string[] }

const placeholders = (values: readonly unknown[]) => values.map(() => '?').join(', ');

/**
 * A project's Trash, newest first: deletions in `places` since `since`, not
 * restored, deleted forever or emptied, whose previous version still exists
 * (data) — Git's are kept by the repository's history.
 */
export async function trashRows(db: SqlDatabase, projectId: string, options: { places: TrashPlaces; since: number; after?: TrashCursor; limit: number })
  : Promise<{ rows: FileActivityRow[]; next?: TrashCursor }> {
  const limit = Math.max(1, Math.min(TRASH_PAGE_MAX, Math.floor(options.limit)));
  const data = [...new Set(options.places.data)], git = [...new Set(options.places.git)];
  if (!data.length && !git.length) return { rows: [] };
  // Below every place's Empty there is nothing to see: the walk starts above the lowest.
  const floor = Math.max(options.since, await emptiedFloor(db, projectId, [...data, ...git]));
  const after = options.after;
  const params: unknown[] = [projectId, floor];
  let cursor = '';
  // A row value, so both databases walk the index from the cursor (an OR of the two would scan from the top).
  if (after) { cursor = 'AND (fa.at, fa.id) < (?, ?)'; params.push(after.at, after.id); }
  const kept: string[] = [];
  if (git.length) { kept.push(`fa.place IN (${placeholders(git)})`); params.push(...git); }
  if (data.length) {
    kept.push(`(fa.place IN (${placeholders(data)}) AND EXISTS (SELECT 1 FROM resource_revisions r WHERE r.id = fa.previousVersion AND r.attachmentId = fa.place))`);
    params.push(...data);
  }
  params.push(limit + 1);
  const rows = (await db.prepare(`SELECT fa.* FROM file_activity fa
    LEFT JOIN file_trash_emptied e ON e.projectId = fa.projectId AND e.place = fa.place
    WHERE fa.projectId = ? AND fa.op = 'delete' AND fa.at > ? ${cursor}
      AND (e.upTo IS NULL OR fa.at > e.upTo)
      AND NOT EXISTS (SELECT 1 FROM file_trash_exits x WHERE x.activityId = fa.id)
      AND (${kept.join(' OR ')})
    ORDER BY fa.at DESC, fa.id DESC LIMIT ?`).all(...params) as Row[]).map(activityFromRow);
  if (rows.length <= limit) return { rows };
  const shown = rows.slice(0, limit);
  return { rows: shown, next: { at: shown.at(-1)!.at, id: shown.at(-1)!.id } };
}

/** The lowest Empty of `places` (0 when one of them was never emptied). */
async function emptiedFloor(db: SqlDatabase, projectId: string, places: readonly string[]): Promise<number> {
  if (!places.length) return 0;
  const rows = await db.prepare(`SELECT upTo FROM file_trash_emptied WHERE projectId = ? AND place IN (${placeholders(places)})`)
    .all(projectId, ...places) as Array<{ upTo: number }>;
  return rows.length < places.length ? 0 : Math.min(...rows.map((row) => Number(row.upTo)));
}

/** Deletions by id, with whether each is still in Trash (by its exits and Empty; the version's existence is the caller's to judge). */
export async function trashCandidates(db: SqlDatabase, projectId: string, ids: readonly string[])
  : Promise<Array<{ row: FileActivityRow; out?: 'restored' | 'deleted' | 'emptied' }>> {
  const unique = [...new Set(ids)].slice(0, 1_000);
  if (!unique.length) return [];
  // By primary key; the project and op are checked on what it finds (a planner may otherwise walk the project's deletions).
  const rows = (await db.prepare(`SELECT fa.*, x.how AS exitHow, e.upTo AS emptiedUpTo FROM file_activity fa
    LEFT JOIN file_trash_exits x ON x.activityId = fa.id
    LEFT JOIN file_trash_emptied e ON e.projectId = fa.projectId AND e.place = fa.place
    WHERE fa.id IN (${placeholders(unique)})`).all(...unique) as Row[]).filter((raw) => String(raw.projectId) === projectId && raw.op === 'delete');
  return rows.map((raw) => {
    const row = activityFromRow(raw);
    const how = raw.exitHow === 'restored' || raw.exitHow === 'deleted' ? raw.exitHow : undefined;
    const emptied = raw.emptiedUpTo !== null && raw.emptiedUpTo !== undefined && row.at <= Number(raw.emptiedUpTo);
    return { row, ...(how ? { out: how } : emptied ? { out: 'emptied' as const } : {}) };
  });
}

/** `version` and `path`: a restored item's version (or commit) and where it landed inside its place. */
export interface TrashExit { activityId: string; projectId: string; place: string; how: 'restored' | 'deleted'; version?: string; path?: string; at: number; actor: string }

/** Take deletions out of Trash; one already out stays as it was. Returns how many left now. */
export async function leaveTrash(db: SqlDatabase, exits: readonly TrashExit[]): Promise<number> {
  let written = 0;
  for (let at = 0; at < exits.length; at += 500) {
    const slice = exits.slice(at, at + 500);
    const result = await db.prepare(`INSERT INTO file_trash_exits (activityId, projectId, place, how, version, path, at, actor)
      VALUES ${slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')} ON CONFLICT (activityId) DO NOTHING`)
      .run(...slice.flatMap((exit) => [exit.activityId, exit.projectId, exit.place, exit.how, exit.version ?? null, exit.path ?? null, exit.at, exit.actor]));
    written += Number(result.changes ?? 0);
  }
  return written;
}

/** What took these deletions out of Trash, by id (a restore asked twice answers with the first one's landing). */
export async function trashExits(db: SqlDatabase, activityIds: readonly string[]): Promise<Map<string, { how: 'restored' | 'deleted'; version?: string; path?: string }>> {
  const unique = [...new Set(activityIds)].slice(0, 1_000);
  const out = new Map<string, { how: 'restored' | 'deleted'; version?: string; path?: string }>();
  if (!unique.length) return out;
  for (const row of await db.prepare(`SELECT activityId, how, version, path FROM file_trash_exits WHERE activityId IN (${placeholders(unique)})`).all(...unique) as Row[])
    out.set(String(row.activityId), { how: row.how === 'restored' ? 'restored' : 'deleted', ...(row.version ? { version: String(row.version) } : {}),
      ...(row.path !== null && row.path !== undefined ? { path: String(row.path) } : {}) });
  return out;
}

/** Undo Delete forever: those deletions are back in Trash (a restored one stays restored). Returns how many came back. */
export async function returnToTrash(db: SqlDatabase, projectId: string, activityIds: readonly string[]): Promise<number> {
  const unique = [...new Set(activityIds)].slice(0, 1_000);
  if (!unique.length) return 0;
  const result = await db.prepare(`DELETE FROM file_trash_exits WHERE projectId = ? AND how = 'deleted' AND activityId IN (${placeholders(unique)})`)
    .run(projectId, ...unique);
  return Number(result.changes ?? 0);
}

/** Empty trash for `places`: every deletion up to `upTo` leaves it. Returns what each place was emptied up to before (the undo). */
export async function emptyTrash(db: SqlDatabase, projectId: string, places: readonly string[], upTo: number, actor: string, at: number)
  : Promise<Array<{ place: string; upTo: number }>> {
  return db.transaction(async () => {
    const out: Array<{ place: string; upTo: number }> = [];
    for (const place of new Set(places)) {
      await db.prepare(`INSERT INTO file_trash_emptied (projectId, place, upTo, previousUpTo, at, actor) VALUES (?, ?, ?, NULL, ?, ?)
        ON CONFLICT (projectId, place) DO UPDATE SET previousUpTo = file_trash_emptied.upTo, upTo = excluded.upTo, at = excluded.at, actor = excluded.actor
        WHERE file_trash_emptied.upTo < excluded.upTo`).run(projectId, place, upTo, at, actor);
      out.push({ place, upTo });
    }
    return out;
  });
}

/** Undo an Empty: each place emptied up to exactly `upTo` goes back to what it was before. Returns how many places did. */
export async function undoEmptyTrash(db: SqlDatabase, projectId: string, emptied: ReadonlyArray<{ place: string; upTo: number }>): Promise<number> {
  return db.transaction(async () => {
    let undone = 0;
    for (const { place, upTo } of emptied) {
      const row = await db.prepare('SELECT previousUpTo FROM file_trash_emptied WHERE projectId = ? AND place = ? AND upTo = ?').get(projectId, place, upTo) as Row | undefined;
      if (!row) continue;
      if (row.previousUpTo === null || row.previousUpTo === undefined) await db.prepare('DELETE FROM file_trash_emptied WHERE projectId = ? AND place = ?').run(projectId, place);
      else await db.prepare('UPDATE file_trash_emptied SET upTo = previousUpTo, previousUpTo = NULL WHERE projectId = ? AND place = ?').run(projectId, place);
      undone++;
    }
    return undone;
  });
}

/** Which of these data versions still exist (their revision rows: retention deletes a version's row with it). */
export async function existingRevisions(db: SqlDatabase, ids: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const found = new Set<string>();
  for (let at = 0; at < unique.length; at += 500) {
    const slice = unique.slice(at, at + 500);
    for (const row of await db.prepare(`SELECT id FROM resource_revisions WHERE id IN (${placeholders(slice)})`).all(...slice) as Row[]) found.add(String(row.id));
  }
  return found;
}

/** One row of the log by id (a Trash item, a version's row). */
export async function activityRow(db: SqlDatabase, projectId: string, id: string): Promise<FileActivityRow | undefined> {
  const row = await db.prepare('SELECT * FROM file_activity WHERE id = ? AND projectId = ?').get(id, projectId) as Row | undefined;
  return row ? activityFromRow(row) : undefined;
}

/** Everything about one place (a data resource deleted): its Trash records go with its history. */
export async function deletePlaceTrashRows(db: SqlDatabase, projectId: string, place: string): Promise<void> {
  for (const table of FILE_TRASH_TABLE_NAMES) await db.prepare(`DELETE FROM ${table} WHERE projectId = ? AND place = ?`).run(projectId, place);
}

/**
 * A file's rows below a cursor, newest first by (at, id) (Versions, C1): two
 * versions of one moment are never split between pages. Walks
 * `idx_file_activity_file` (projectId, place, pathHash, at); a moment's ties are
 * ordered by id. `id` absent: every row of that moment is below it.
 */
export async function fileHistoryAfter(db: SqlDatabase, projectId: string, place: string, path: string, below: { at: number; id?: string }, limit: number)
  : Promise<FileActivityRow[]> {
  const tie = below.id === undefined ? 'at < ?' : 'at <= ? AND (at < ? OR id < ?)';
  const params = below.id === undefined ? [below.at] : [below.at, below.at, below.id];
  const rows = await db.prepare(`SELECT * FROM file_activity WHERE projectId = ? AND place = ? AND pathHash = ? AND ${tie}
    ORDER BY at DESC, id DESC LIMIT ?`).all(projectId, place, pathHash(path), ...params, Math.max(1, Math.min(500, limit))) as Row[];
  // The hash names the path; the path itself is checked too.
  return rows.map(activityFromRow).filter((row) => row.path === path);
}
