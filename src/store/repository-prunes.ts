import type { SqlDatabase } from './sql.js';

// When each restic repository of a data resource is next pruned (task #1677,
// wiki features/resource-storage § Prunes). A prune reads every tree of every
// snapshot and holds restic's exclusive lock throughout: on tavya.io ~25 min and
// ~11 GB read from R2 for a 163 GB resource. So garbage is recorded as it
// appears and a prune runs only when it is worth it (src/world/restic-prune-policy.ts).
//
//   resource_repository_prunes  one row per repository that has or had garbage:
//     markedAt        the first garbage since its last prune (NULL: none known)
//     lastMarkedAt    the latest
//     estimateBytes   what the snapshots forgotten since stored (restic's own
//                     `data_added_packed`), and what failed writes sent
//     unestimated     garbage without a figure of its own (a snapshot without a
//                     summary, a rewritten one, a failed save)
//     requestedAt     a person or the quota policy asked for its space now
//     startedAt       the last prune's start; after endedAt: it never finished
//     endedAt         the last prune that finished
//     interruptions   prunes in a row that never finished (a deploy, a failure)
//     outcome         the last finished prune's figures (JSON)
//
// Upkeep state, not the customer's data: never exported; a repository's row
// goes with it (or with the next run that finds it gone).

export const REPOSITORY_PRUNE_TABLES = `
  CREATE TABLE IF NOT EXISTS resource_repository_prunes (
    repository TEXT PRIMARY KEY,
    markedAt INTEGER, lastMarkedAt INTEGER,
    estimateBytes INTEGER NOT NULL DEFAULT 0, unestimated INTEGER NOT NULL DEFAULT 0,
    requestedAt INTEGER, startedAt INTEGER, endedAt INTEGER,
    interruptions INTEGER NOT NULL DEFAULT 0, outcome TEXT
  );
`;

export interface RepositoryPruneOutcome {
  /** What the repository stored before and after (our own file rows). */
  bytesBefore: number;
  bytesAfter: number;
  durationMs: number;
}

export interface RepositoryPruneState {
  repository: string;
  markedAt?: number;
  lastMarkedAt?: number;
  estimateBytes: number;
  unestimated: number;
  requestedAt?: number;
  startedAt?: number;
  endedAt?: number;
  interruptions: number;
  outcome?: RepositoryPruneOutcome;
}

/** What one prune started from: given back when it finishes, so garbage
 * recorded meanwhile is kept for the next. */
export interface PruneAttempt {
  repository: string;
  startedAt: number;
  estimateBytes: number;
  unestimated: number;
  /** The row as it was before, to put back when the prune did not run at all (the lock was held). */
  previous: { startedAt?: number; interruptions: number };
}

const optional = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));

function stateOf(row: Record<string, unknown>): RepositoryPruneState {
  let outcome: RepositoryPruneOutcome | undefined;
  try { outcome = row.outcome ? JSON.parse(String(row.outcome)) : undefined; } catch { outcome = undefined; }
  const state: RepositoryPruneState = { repository: String(row.repository), estimateBytes: Number(row.estimateBytes ?? 0),
    unestimated: Number(row.unestimated ?? 0), interruptions: Number(row.interruptions ?? 0) };
  for (const field of ['markedAt', 'lastMarkedAt', 'requestedAt', 'startedAt', 'endedAt'] as const) {
    const value = optional(row[field]);
    if (value !== undefined) state[field] = value;
  }
  if (outcome) state.outcome = outcome;
  return state;
}

/** Garbage appeared in `repository`: `bytes` of it known, `unestimated` pieces without a figure. Nothing is recorded for none. */
export async function markRepositoryGarbage(db: SqlDatabase, repository: string, garbage: { bytes?: number; unestimated?: number }, at: number): Promise<boolean> {
  const bytes = Math.max(0, Math.round(Number(garbage.bytes ?? 0)) || 0);
  const unestimated = Math.max(0, Math.round(Number(garbage.unestimated ?? 0)) || 0);
  if (!bytes && !unestimated) return false;
  await db.prepare(`INSERT INTO resource_repository_prunes (repository, markedAt, lastMarkedAt, estimateBytes, unestimated)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (repository) DO UPDATE SET
      markedAt = COALESCE(resource_repository_prunes.markedAt, excluded.markedAt),
      lastMarkedAt = CASE WHEN resource_repository_prunes.lastMarkedAt IS NULL OR resource_repository_prunes.lastMarkedAt < excluded.lastMarkedAt
        THEN excluded.lastMarkedAt ELSE resource_repository_prunes.lastMarkedAt END,
      estimateBytes = resource_repository_prunes.estimateBytes + excluded.estimateBytes,
      unestimated = resource_repository_prunes.unestimated + excluded.unestimated`)
    .run(repository, at, at, bytes, unestimated);
  return true;
}

/** A person or the quota policy wants `repository`'s garbage gone now (Delete
 * older versions, over quota). Only garbage already recorded is asked for: a
 * request finding none is no request (a later mark waits its turn). */
export async function requestRepositoryPrune(db: SqlDatabase, repository: string, at: number): Promise<boolean> {
  const result = (await db.prepare(`UPDATE resource_repository_prunes SET requestedAt = COALESCE(requestedAt, ?)
    WHERE repository=? AND markedAt IS NOT NULL`).run(at, repository)) as { changes?: number };
  return Number(result?.changes ?? 0) > 0;
}

export async function repositoryPruneStates(db: SqlDatabase, repositories?: readonly string[]): Promise<RepositoryPruneState[]> {
  if (repositories && !repositories.length) return [];
  const rows = (repositories
    ? await db.prepare(`SELECT * FROM resource_repository_prunes WHERE repository IN (${repositories.map(() => '?').join(', ')}) ORDER BY repository`).all(...repositories)
    : await db.prepare('SELECT * FROM resource_repository_prunes ORDER BY repository').all()) as Array<Record<string, unknown>>;
  return rows.map(stateOf);
}

/** A prune of `repository` starts now: recorded before restic runs, so one a
 * deploy kills is told apart from one that finished (it counts as an interruption). */
export async function startRepositoryPrune(db: SqlDatabase, repository: string, at: number): Promise<PruneAttempt> {
  return db.transaction(async () => {
    await db.prepare('INSERT INTO resource_repository_prunes (repository) VALUES (?) ON CONFLICT (repository) DO NOTHING').run(repository);
    const row = stateOf((await db.prepare('SELECT * FROM resource_repository_prunes WHERE repository=?').get(repository)) as Record<string, unknown>);
    const unfinished = row.startedAt !== undefined && (row.endedAt === undefined || row.startedAt > row.endedAt);
    await db.prepare('UPDATE resource_repository_prunes SET startedAt=?, interruptions=? WHERE repository=?')
      .run(at, unfinished ? row.interruptions + 1 : 0, repository);
    return { repository, startedAt: at, estimateBytes: row.estimateBytes, unestimated: row.unestimated,
      previous: { ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}), interruptions: row.interruptions } };
  });
}

/** The prune finished: the garbage it started from is gone (what was marked
 * while it ran stays for the next), and its figures are kept. */
export async function finishRepositoryPrune(db: SqlDatabase, attempt: PruneAttempt, outcome: RepositoryPruneOutcome, at: number): Promise<void> {
  await db.prepare(`UPDATE resource_repository_prunes SET
      estimateBytes = CASE WHEN estimateBytes > ? THEN estimateBytes - ? ELSE 0 END,
      unestimated = CASE WHEN unestimated > ? THEN unestimated - ? ELSE 0 END,
      markedAt = CASE WHEN lastMarkedAt IS NOT NULL AND lastMarkedAt > ? THEN lastMarkedAt ELSE NULL END,
      lastMarkedAt = CASE WHEN lastMarkedAt IS NOT NULL AND lastMarkedAt > ? THEN lastMarkedAt ELSE NULL END,
      requestedAt = CASE WHEN requestedAt IS NOT NULL AND requestedAt > ? THEN requestedAt ELSE NULL END,
      endedAt = ?, interruptions = 0, outcome = ?
    WHERE repository = ? AND startedAt = ?`)
    .run(attempt.estimateBytes, attempt.estimateBytes, attempt.unestimated, attempt.unestimated,
      attempt.startedAt, attempt.startedAt, attempt.startedAt, at, JSON.stringify(outcome), attempt.repository, attempt.startedAt);
}

/** The prune never ran (restic's lock was held): as if it had not started. */
export async function abandonRepositoryPrune(db: SqlDatabase, attempt: PruneAttempt): Promise<void> {
  await db.prepare('UPDATE resource_repository_prunes SET startedAt=?, interruptions=? WHERE repository=? AND startedAt=?')
    .run(attempt.previous.startedAt ?? null, attempt.previous.interruptions, attempt.repository, attempt.startedAt);
}

export async function deleteRepositoryPruneState(db: SqlDatabase, repository: string): Promise<void> {
  await db.prepare('DELETE FROM resource_repository_prunes WHERE repository=?').run(repository);
}

/** Bytes a repository stores (every file but locks), from the file rows' primary key. */
export async function repositoryStoredBytes(db: SqlDatabase, repository: string): Promise<number> {
  return Number(((await db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_files WHERE repository=? AND kind <> 'locks'`)
    .get(repository)) as { bytes?: number } | undefined)?.bytes ?? 0);
}

/** Data packs that reached `repository` since `since` (a failed save's: what a prune may have to delete). */
export async function repositoryPackBytesSince(db: SqlDatabase, repository: string, since: number): Promise<number> {
  return Number(((await db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_files WHERE repository=? AND kind='data' AND createdAt >= ?`)
    .get(repository, since)) as { bytes?: number } | undefined)?.bytes ?? 0);
}
