import type { SqlDatabase } from './sql.js';
import { activityFromRow } from './file-activity.js';
import type { FileActivityRow } from '../domain/file-activity.js';

/**
 * The outbox of `file.added` events (wiki planned/files-drive Phase 3
 * "Automations"; features/project-files § Automations; src/domain/file-events.ts).
 *
 * `insertFileActivity` writes one row here, in the transaction that records a
 * version (or commit), when any of its changes is an add or a move: one row
 * per version whatever its size, so a commit of 100,000 files costs one insert
 * on the hot path, not 100,000. The drainer (src/platform/file-events.ts)
 * reads the version's additions back from `file_activity` by index
 * (`idx_file_activity_deletes`: projectId, op, at, id) a page at a time,
 * records the events some armed trigger watches, and deletes the row.
 *
 * Nothing here is a record of its own: a row lives seconds, and the events it
 * made live in `project_events` (30 days). Down: {@link FILE_EVENT_DOWN}.
 */

export const FILE_EVENT_TABLES = `
  CREATE TABLE IF NOT EXISTS file_event_outbox (
    projectId TEXT NOT NULL, place TEXT NOT NULL, version TEXT NOT NULL, at INTEGER NOT NULL,
    folded INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL,
    PRIMARY KEY (projectId, place, version)
  );
  CREATE INDEX IF NOT EXISTS idx_file_event_outbox_created ON file_event_outbox(createdAt);
`;

/** The migration's way back: the outbox dropped (its pending rows would only have started runs). */
export const FILE_EVENT_DOWN = `
  DROP INDEX IF EXISTS idx_file_event_outbox_created;
  DROP TABLE IF EXISTS file_event_outbox;
`;

export const FILE_EVENT_TABLE_NAMES = ['file_event_outbox'] as const;

/** One version whose additions are still to be told. */
export interface FileEventBatch { projectId: string; place: string; version: string; at: number; folded: boolean; createdAt: number }

type Row = Record<string, unknown>;

/** The write-time hook (in `insertFileActivity`'s transaction): decided from the ops, before any query. */
export async function enqueueFileEvents(db: SqlDatabase, batch: { projectId: string; place: string; version: string; at: number; folded?: boolean;
  changes: ReadonlyArray<{ op: string }> }, now = Date.now()): Promise<boolean> {
  if (!batch.changes.some((change) => change.op === 'add' || change.op === 'move')) return false;
  const result = await db.prepare(`INSERT INTO file_event_outbox (projectId, place, version, at, folded, createdAt) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (projectId, place, version) DO NOTHING`).run(batch.projectId, batch.place, batch.version, batch.at, batch.folded ? 1 : 0, now);
  return Number(result.changes ?? 0) > 0;
}

/** Oldest first. */
export async function pendingFileEventBatches(db: SqlDatabase, limit: number): Promise<FileEventBatch[]> {
  const rows = await db.prepare(`SELECT * FROM file_event_outbox ORDER BY createdAt, projectId, place, version LIMIT ?`)
    .all(Math.max(1, Math.min(1_000, Math.floor(limit)))) as Row[];
  return rows.map((row) => ({ projectId: String(row.projectId), place: String(row.place), version: String(row.version), at: Number(row.at),
    folded: Number(row.folded) === 1, createdAt: Number(row.createdAt) }));
}

/**
 * A page of one version's adds or moves (`op`), after the row id `after`, by
 * the (projectId, op, at, id) index: a version's rows share its moment, so the
 * walk stays inside it (another version of the same moment is filtered out).
 */
export async function fileEventRows(db: SqlDatabase, batch: Pick<FileEventBatch, 'projectId' | 'place' | 'version' | 'at'>, op: 'add' | 'move',
  after: string, limit: number): Promise<{ rows: FileActivityRow[]; last?: string }> {
  const rows = await db.prepare(`SELECT * FROM file_activity WHERE projectId = ? AND op = ? AND at = ? AND id > ? ORDER BY id LIMIT ?`)
    .all(batch.projectId, op, batch.at, after, limit) as Row[];
  return { rows: rows.map(activityFromRow).filter((row) => row.place === batch.place && row.version === batch.version),
    ...(rows.length === limit ? { last: String(rows.at(-1)!.id) } : {}) };
}

export async function finishFileEventBatch(db: SqlDatabase, batch: Pick<FileEventBatch, 'projectId' | 'place' | 'version'>): Promise<void> {
  await db.prepare('DELETE FROM file_event_outbox WHERE projectId = ? AND place = ? AND version = ?').run(batch.projectId, batch.place, batch.version);
}
