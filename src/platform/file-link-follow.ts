import type { SqlDatabase } from '../store/sql.js';
import { pathHash } from '../domain/file-activity.js';
import { fromPathHashDone } from '../store/file-activity.js';
import type { FileLink } from '../store/file-shares.js';
import type { PlaceInfo } from './files-activity.js';

/**
 * A Latest link follows its file, not its path (review of #1368, item 4b; wiki
 * features/project-files § Sharing, "Latest links follow their file"). Through
 * Files a link already moves with its file and ends at its delete
 * (holdFileShares / releaseFileShares); this follows what changed outside
 * Files — a task's landing, a merge on GitHub, a data publication — from the
 * file activity log, and answers as an unknown link rather than show another
 * file at the path.
 *
 * A link keeps a cursor: its file was at `followPath` as of `followAt` (its
 * creation, a conversion to Latest, or the last move Files made). Each serve
 * replays the log after the cursor, version by version (rows of one `at`), for
 * the link's path and each folder above it, in its place:
 *
 * - a move whose old path is the path or a folder above it: followed (the
 *   rest of that version is the move's own: its new folders, the old path
 *   reused);
 * - a `change` of the path itself: an edit — the same file (a version that
 *   keeps a path keeps its file, as the log tells changes: changesFromDiff);
 * - a delete of the path, or something arriving at it (`add`, `move`): it is
 *   gone (an arrival where the file still was means the log missed its
 *   leaving); a folder moved onto a folder above it: gone;
 * - a folder above it changed, deleted or added as a whole — what a version
 *   past 20,000 rows is folded into, which does not say which files — is
 *   decided by looking: is the file in that version (`presentAt`)?
 *
 * Gone, the link ends (`endedWhy: left`), as a delete through Files ends one,
 * so its path can be shared anew. Every read is one of two indexed lookups
 * (`idx_file_activity_file`, `idx_file_activity_from`) with nothing new in the
 * steady state; the cursor moves forward by compare-and-set, so concurrent
 * serves never move it back or fork it. A replay that cannot finish within its
 * bound, a version it cannot read, or a log whose old moves are still being
 * hashed (backfillFromPathHash) answers as unknown: never the file at a path
 * the link may have left.
 */

/** Rows read per lookup; versions replayed per serve (each one or two lookups). */
export const FOLLOW_ROWS = 256;
export const FOLLOW_ROUNDS = 64;

export interface FollowDeps {
  db: SqlDatabase;
  kv: { kvGet(key: string): Promise<string | undefined> };
  /** A Files path's place and its path inside it (FilesActivity.locate). */
  locate(projectId: string, filesPath: string): Promise<{ info: PlaceInfo; inside: string } | undefined>;
  /** Whether the place held `nodeKind` at `filesPath` in `version` (a data revision, a commit). */
  presentAt(projectId: string, info: PlaceInfo, filesPath: string, version: string, nodeKind: string): Promise<'there' | 'missing' | 'unknown'>;
  now?: () => number;
}

type Row = { id: string; path: string; fromPath: string | null; op: string; kind: string; version: string; at: number };

/** The folders above `inside` and itself ('' alone for a place's own path). */
function lineage(inside: string): string[] {
  const segments = inside.split('/').filter(Boolean);
  return segments.length ? segments.map((_, i) => segments.slice(0, i + 1).join('/')) : [''];
}
const within = (path: string, folder: string) => folder === '' || path === folder || path.startsWith(`${folder}/`);

/**
 * Where a Latest link's file is now (its Files path), or nothing: gone (the
 * link is ended), or not known now (answer as an unknown link). Other kinds,
 * and paths outside every repository and data, are where they are. Throws
 * when the project's layout can't be read now (publicFileLink: 503).
 */
export async function followLink(deps: FollowDeps, link: FileLink): Promise<string | undefined> {
  if (link.kind !== 'latest') return link.path;
  const { db } = deps;
  const startPath = link.followPath ?? link.path;
  const startAt = link.followAt ?? link.createdAt;
  // A layout that can't be read now throws (the caller answers 503, try again): guessing "outside every place" here would
  // serve whatever is at its old path, which may be another file (CEO's re-review of #1368, item 4).
  const located = await deps.locate(link.projectId, startPath);
  // Outside every place (the project's root, a folder of repositories): there is no log to follow there.
  if (!located) return link.path;
  // Moves logged before their old path was hashed may not be found yet: nothing is served until they are.
  if (!(await fromPathHashDone(db, deps.kv))) return undefined;
  const { info } = located;
  const filesPath = (inside: string) => [...info.segments, ...inside.split('/').filter(Boolean)].join('/');
  let inside = located.inside;
  let cursor = startAt;
  let gone = false;
  let caughtUp = false;
  for (let round = 0; round < FOLLOW_ROUNDS && !gone && !caughtUp; round++) {
    const paths = lineage(inside);
    const hashes = paths.map(pathHash);
    const marks = hashes.map(() => '?').join(', ');
    const columns = 'id, path, fromPath, op, kind, version, at';
    // SQLite without statistics would rather walk the project's rows after the cursor (idx_file_activity_project): named.
    const by = (index: string) => db.dialect === 'postgres' ? '' : ` INDEXED BY ${index}`;
    const [arriving, leaving] = await Promise.all([
      db.prepare(`SELECT ${columns} FROM file_activity${by('idx_file_activity_file')} WHERE projectId = ? AND place = ? AND pathHash IN (${marks}) AND at > ? ORDER BY at, id LIMIT ?`)
        .all(link.projectId, info.place, ...hashes, cursor, FOLLOW_ROWS) as Promise<Row[]>,
      db.prepare(`SELECT ${columns} FROM file_activity${by('idx_file_activity_from')} WHERE projectId = ? AND place = ? AND fromPathHash IN (${marks}) AND fromPathHash IS NOT NULL AND at > ? ORDER BY at, id LIMIT ?`)
        .all(link.projectId, info.place, ...hashes, cursor, FOLLOW_ROWS) as Promise<Row[]>,
    ]);
    // Paths are only hashed in the index: each row is checked against the path it stands for.
    const here = arriving.filter((row) => paths.includes(String(row.path)));
    const away = leaving.filter((row) => row.fromPath !== null && within(inside, String(row.fromPath)));
    // A full lookup may have more rows after its last: only versions before that one are complete.
    const full = [arriving, leaving].filter((rows) => rows.length === FOLLOW_ROWS).map((rows) => Number(rows.at(-1)!.at));
    const horizon = full.length ? Math.min(...full) : Infinity;
    const versions = [...new Set([...here, ...away].map((row) => Number(row.at)))].filter((at) => at < horizon).sort((a, b) => a - b);
    if (!versions.length) {
      if (horizon === Infinity) { caughtUp = true; break; }
      // One version alone fills a lookup: it cannot be read whole within the bound.
      return undefined;
    }
    let moved = false;
    for (const at of versions) {
      const departure = away.find((row) => Number(row.at) === at);
      if (departure) {
        // Followed. The rest of this version is the move's own (its new folders, the old path reused): not this file.
        inside = [departure.path, inside.slice(String(departure.fromPath).length).replace(/^\//, '')].filter(Boolean).join('/');
        cursor = at;
        moved = true;
        break;
      }
      for (const row of here.filter((candidate) => Number(candidate.at) === at)) {
        if (row.path === inside) {
          if (row.op === 'change') continue; // an edit: the same file
          gone = true; // deleted, or something else arrived where it was
        } else if (row.op === 'move') gone = true; // a folder moved onto a folder above it
        else {
          // A folder above it changed as a whole (a folded version): look.
          const there = await deps.presentAt(link.projectId, info, filesPath(inside), String(row.version), link.nodeKind).catch(() => 'unknown' as const);
          if (there === 'unknown') return await advance(link, startAt, filesPath(inside), cursor, deps).then(() => undefined);
          if (there === 'missing') gone = true;
        }
        if (gone) break;
      }
      if (gone) break;
      cursor = at;
    }
    if (!moved && !gone && horizon === Infinity) caughtUp = true;
  }
  if (gone) {
    // Its file left this path (outside Files): the link ends, as a delete through Files ends one, so the path can be shared anew.
    await db.prepare(`UPDATE file_links SET endedAt = ?, endedWhy = 'left' WHERE id = ? AND endedAt IS NULL AND ${link.followAt === undefined ? 'followAt IS NULL' : 'followAt = ?'}`)
      .run(deps.now?.() ?? Date.now(), link.id, ...(link.followAt === undefined ? [] : [link.followAt]));
    return undefined;
  }
  await advance(link, startAt, filesPath(inside), cursor, deps);
  // Not caught up within the bound: what it replayed is kept for the next serve, and this one shows nothing.
  return caughtUp ? filesPath(inside) : undefined;
}

/**
 * Keep how far a link's replay got: by compare-and-set on the cursor it read,
 * so a concurrent serve's own advance stands and none goes back. Its path
 * moves with its file when that path has no Latest link of its own.
 */
async function advance(link: FileLink, startAt: number, path: string, at: number, deps: FollowDeps): Promise<void> {
  if (at === startAt && path === (link.followPath ?? link.path)) return;
  const { db } = deps;
  const read = link.followAt === undefined ? 'followAt IS NULL' : 'followAt = ?';
  const changed = await db.prepare(`UPDATE file_links SET followPath = ?, followAt = ? WHERE id = ? AND endedAt IS NULL AND ${read}`)
    .run(path, at, link.id, ...(link.followAt === undefined ? [] : [link.followAt]));
  if (Number(changed.changes) === 0 || path === link.path) return;
  // The share dialog finds a link by its path: it shows the link where its file is now.
  await db.prepare(`UPDATE file_links SET path = ?, pathHash = ? WHERE id = ? AND endedAt IS NULL AND NOT EXISTS (SELECT 1 FROM file_links other
    WHERE other.projectId = file_links.projectId AND other.pathHash = ? AND other.kind = file_links.kind AND other.endedAt IS NULL AND other.id <> file_links.id)`)
    .run(path, pathHash(path), link.id, pathHash(path)).catch(() => undefined);
}
