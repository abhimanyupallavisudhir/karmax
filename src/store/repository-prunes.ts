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
//     attempt         the running prune's start (JSON PruneStart) until its
//                     record is written: still set at the next start, the
//                     process running it ended first (a deploy's SIGKILL, a crash)
//
// Upkeep state, not the customer's data: never exported; a repository's row
// goes with it (or with the next run that finds it gone).
//
// The row keeps only the last prune. Each prune also leaves one record in
// audit_log (task #1845), the way the runtime's lifecycle is kept: action
// PRUNE_RECORD_ACTION, principal system:upkeep, scopeKey
// `resource-repository:<repository>`, detail a PruneRecord. It is written as
// the prune finishes or fails, or, for one killed outright, when the next prune
// of that repository starts. Kept as the audit log is (365 days,
// Store.retentionSweep), also after the repository is deleted; read with
// GET /api/diagnostics/prunes (repositoryPruneRecords).

export const REPOSITORY_PRUNE_TABLES = `
  CREATE TABLE IF NOT EXISTS resource_repository_prunes (
    repository TEXT PRIMARY KEY,
    markedAt INTEGER, lastMarkedAt INTEGER,
    estimateBytes INTEGER NOT NULL DEFAULT 0, unestimated INTEGER NOT NULL DEFAULT 0,
    requestedAt INTEGER, startedAt INTEGER, endedAt INTEGER,
    interruptions INTEGER NOT NULL DEFAULT 0, outcome TEXT, attempt TEXT
  );
`;

/** Columns added after the table shipped: `attempt` (task #1845). */
export async function migrateRepositoryPrunes(db: SqlDatabase): Promise<void> {
  const columns = (await db.prepare('PRAGMA table_info(resource_repository_prunes)').all()) as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'attempt')) await db.exec('ALTER TABLE resource_repository_prunes ADD COLUMN attempt TEXT');
}

/** Each prune's record in audit_log (see above). */
export const PRUNE_RECORD_ACTION = 'resource.repository.pruned';
const PRUNE_RECORD_PRINCIPAL = 'system:upkeep';
const recordScope = (repository: string) => `resource-repository:${repository}`;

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

/** Why a prune runs, as its caller decided (src/world/restic-prune-policy.ts). */
export interface PruneCause {
  /** The rule that made it due: asked for (Delete older versions, over quota),
   * the estimate reached the threshold, or the oldest garbage is a week old. */
  rule: 'requested' | 'threshold' | 'week';
  /** The estimate that makes a prune worth it (`worthBytes` of what the repository stored). */
  thresholdBytes: number;
  /** What the repository stored as it started (our own file rows). */
  bytesBefore: number;
}

/** What a prune's record keeps of its start (the row's `attempt` while it runs). */
export interface PruneStart extends PruneCause {
  /** The estimate it was decided on. */
  estimateBytes: number;
  unestimated: number;
  /** The oldest garbage it set out to remove (the week's rule counts from it). */
  markedAt?: number;
}

/** One prune, as kept in audit_log. Sizes in bytes, times in epoch ms. */
export interface PruneRecord extends PruneStart {
  repository: string;
  /** The data resource (attachment) the repository belongs to. */
  resourceId: string;
  startedAt: number;
  /** Unknown for one whose process ended first (`cause: 'lost'`). */
  endedAt?: number;
  durationMs?: number;
  /** A finished prune's only. */
  bytesAfter?: number;
  freedBytes?: number;
  interrupted: boolean;
  /** Why an interrupted one did not finish: stopped (a shutdown), failed (restic or its storage), lost (the process ended first). */
  cause?: 'stopped' | 'failed' | 'lost';
  error?: string;
}

/** What one prune started from: given back when it finishes, so garbage
 * recorded meanwhile is kept for the next. */
export interface PruneAttempt {
  repository: string;
  startedAt: number;
  estimateBytes: number;
  unestimated: number;
  /** Why it runs and what it set out from: its record's start. */
  start: PruneStart;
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

async function writePruneRecord(db: SqlDatabase, record: PruneRecord, at: number): Promise<void> {
  await db.prepare('INSERT INTO audit_log (ts, principalId, action, scopeKey, detail) VALUES (?, ?, ?, ?, ?)')
    .run(at, PRUNE_RECORD_PRINCIPAL, PRUNE_RECORD_ACTION, recordScope(record.repository), JSON.stringify(record));
}

const recordOf = (repository: string, startedAt: number, start: PruneStart): PruneRecord =>
  ({ repository, resourceId: repository.split('@')[0]!, startedAt, ...start, interrupted: false });

function startOf(value: unknown): PruneStart | undefined {
  if (!value) return undefined;
  try { return JSON.parse(String(value)) as PruneStart; } catch { return undefined; }
}

/** A prune of `repository` starts now: recorded before restic runs, so one a
 * deploy kills is told apart from one that finished (it counts as an
 * interruption, and its record is written now: lost). */
export async function startRepositoryPrune(db: SqlDatabase, repository: string, at: number, cause: PruneCause): Promise<PruneAttempt> {
  return db.transaction(async () => {
    await db.prepare('INSERT INTO resource_repository_prunes (repository) VALUES (?) ON CONFLICT (repository) DO NOTHING').run(repository);
    const raw = (await db.prepare('SELECT * FROM resource_repository_prunes WHERE repository=?').get(repository)) as Record<string, unknown>;
    const row = stateOf(raw);
    const unfinished = row.startedAt !== undefined && (row.endedAt === undefined || row.startedAt > row.endedAt);
    const lost = unfinished ? startOf(raw.attempt) : undefined;
    if (lost) await writePruneRecord(db, { ...recordOf(repository, row.startedAt!, lost), interrupted: true, cause: 'lost' }, at);
    const start: PruneStart = { ...cause, estimateBytes: row.estimateBytes, unestimated: row.unestimated,
      ...(row.markedAt !== undefined ? { markedAt: row.markedAt } : {}) };
    await db.prepare('UPDATE resource_repository_prunes SET startedAt=?, interruptions=?, attempt=? WHERE repository=?')
      .run(at, unfinished ? row.interruptions + 1 : 0, JSON.stringify(start), repository);
    return { repository, startedAt: at, estimateBytes: row.estimateBytes, unestimated: row.unestimated, start,
      previous: { ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}), interruptions: row.interruptions } };
  });
}

/** The prune finished: the garbage it started from is gone (what was marked
 * while it ran stays for the next), and its figures and record are kept. */
export async function finishRepositoryPrune(db: SqlDatabase, attempt: PruneAttempt, outcome: RepositoryPruneOutcome, at: number): Promise<void> {
  await db.transaction(async () => {
    await writePruneRecord(db, { ...recordOf(attempt.repository, attempt.startedAt, attempt.start), endedAt: at,
      durationMs: outcome.durationMs, bytesBefore: outcome.bytesBefore, bytesAfter: outcome.bytesAfter,
      freedBytes: Math.max(0, outcome.bytesBefore - outcome.bytesAfter) }, at);
    await db.prepare(`UPDATE resource_repository_prunes SET
      estimateBytes = CASE WHEN estimateBytes > ? THEN estimateBytes - ? ELSE 0 END,
      unestimated = CASE WHEN unestimated > ? THEN unestimated - ? ELSE 0 END,
      markedAt = CASE WHEN lastMarkedAt IS NOT NULL AND lastMarkedAt > ? THEN lastMarkedAt ELSE NULL END,
      lastMarkedAt = CASE WHEN lastMarkedAt IS NOT NULL AND lastMarkedAt > ? THEN lastMarkedAt ELSE NULL END,
      requestedAt = CASE WHEN requestedAt IS NOT NULL AND requestedAt > ? THEN requestedAt ELSE NULL END,
      endedAt = ?, interruptions = 0, outcome = ?, attempt = NULL
    WHERE repository = ? AND startedAt = ?`)
      .run(attempt.estimateBytes, attempt.estimateBytes, attempt.unestimated, attempt.unestimated,
        attempt.startedAt, attempt.startedAt, attempt.startedAt, at, JSON.stringify(outcome), attempt.repository, attempt.startedAt);
  });
}

/** The prune ended unfinished (a shutdown stopped it, restic or its storage
 * failed): its record is written now; the row still shows it unfinished, so it
 * is tried again after its backoff (restic-prune-policy.ts). */
export async function interruptRepositoryPrune(db: SqlDatabase, attempt: PruneAttempt, at: number,
  how: { cause: 'stopped' | 'failed'; error?: string }): Promise<void> {
  await db.transaction(async () => {
    await writePruneRecord(db, { ...recordOf(attempt.repository, attempt.startedAt, attempt.start), endedAt: at,
      durationMs: Math.max(0, at - attempt.startedAt), interrupted: true, cause: how.cause,
      ...(how.error ? { error: how.error.slice(0, 500) } : {}) }, at);
    await db.prepare('UPDATE resource_repository_prunes SET attempt=NULL WHERE repository=? AND startedAt=?').run(attempt.repository, attempt.startedAt);
  });
}

/** The prune never ran (restic's lock was held): as if it had not started; no record. */
export async function abandonRepositoryPrune(db: SqlDatabase, attempt: PruneAttempt): Promise<void> {
  await db.prepare('UPDATE resource_repository_prunes SET startedAt=?, interruptions=?, attempt=NULL WHERE repository=? AND startedAt=?')
    .run(attempt.previous.startedAt ?? null, attempt.previous.interruptions, attempt.repository, attempt.startedAt);
}

/** The prunes recorded from `since` to `until` (newest first), of one repository or every one. */
export async function repositoryPruneRecords(db: SqlDatabase, options: { since: number; until?: number; repository?: string; limit?: number })
  : Promise<Array<PruneRecord & { at: number }>> {
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 200), 2000));
  // The time range leads, so idx_audit_ts bounds the scan.
  const rows = (await db.prepare(`SELECT ts, detail FROM audit_log WHERE ts >= ? AND ts <= ? AND action = ?${options.repository ? ' AND scopeKey = ?' : ''}
      ORDER BY ts DESC, seq DESC LIMIT ?`)
    .all(options.since, options.until ?? Number.MAX_SAFE_INTEGER, PRUNE_RECORD_ACTION,
      ...(options.repository ? [recordScope(options.repository)] : []), limit)) as Array<{ ts: number | string; detail: string }>;
  return rows.map((row) => ({ at: Number(row.ts), ...(JSON.parse(row.detail) as PruneRecord) }));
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
