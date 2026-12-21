import type { SqlDatabase } from './sql.js';

/**
 * The trigger scheduler's poll (`undispatchedProjectEvents`) reads only events
 * not yet offered to armed tasks, and those that came again since. Without
 * this partial index each poll walked every event ever received (#1666: on
 * tavya.io 164,804 rows, 141,802 buffers — 1.1 GB — and 137 ms per poll).
 */
export const UNDISPATCHED_EVENTS_INDEX = 'idx_project_events_undispatched';
const DEFINITION = `${UNDISPATCHED_EVENTS_INDEX} ON project_events(receivedAt, id) WHERE dispatchedAt IS NULL OR count > dispatchedCount`;

/**
 * Make the index if it is missing. On SQLite at once (Store.create; instant at
 * any size). On PostgreSQL CONCURRENTLY, beside the boot (src/main.ts): a plain
 * CREATE INDEX holds back every insert into the table while it builds, and the
 * previous release keeps writing during a deploy drain; a concurrent build
 * blocks no reads or writes, and the poll works without the index meanwhile,
 * only slower. A concurrent build that failed (a crash, a cancel) leaves an
 * INVALID index, which is dropped and built again; one another process is
 * building now is left to it.
 */
export async function ensureUndispatchedEventsIndex(db: SqlDatabase): Promise<'present' | 'built' | 'building elsewhere'> {
  if (db.dialect !== 'postgres') {
    await db.exec(`CREATE INDEX IF NOT EXISTS ${DEFINITION}`);
    return 'present';
  }
  const existing = await db.prepare(`SELECT i.indisvalid AS valid,
      EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = c.oid) AS building
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = ? AND c.relnamespace = current_schema()::regnamespace`).get(UNDISPATCHED_EVENTS_INDEX) as
    { valid: boolean; building: boolean } | undefined;
  if (existing?.valid) return 'present';
  if (existing?.building) return 'building elsewhere';
  if (existing) await db.exec(`DROP INDEX CONCURRENTLY IF EXISTS ${UNDISPATCHED_EVENTS_INDEX}`);
  await db.exec(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${DEFINITION}`);
  return 'built';
}
