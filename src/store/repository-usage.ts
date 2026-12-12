import type { SqlDatabase } from './sql.js';

// What each data resource's restic repositories store (wiki
// features/managed-storage, planned/files-drive D5): a running total per
// (resource, storage location), kept in the same transaction as the rows of
// `resource_repository_files` it sums, so the quota check on every upload, the
// Files usage meter and the storage page read a few rows instead of summing
// millions of file rows.
//
//   resource_repository_usage  bytes and files of every repository file but
//                              restic's locks (which never count), per
//                              attachment and location ('' = the managed
//                              store before locations had ids).
//
// Derived: never exported or imported; computed once from the file rows by the
// migration (`migration:resource-repository-usage:v1`), checked against them
// by the daily reconciliation, and dropped by the down migration. Until that
// check runs a total may be stale: it may show a wrong figure, but a quota never
// refuses on it — one about to refuse recounts that organization's totals first
// (Store.storageLocationUsageForQuota).

export const REPOSITORY_USAGE_TABLES = `
  CREATE TABLE IF NOT EXISTS resource_repository_usage (
    attachmentId TEXT NOT NULL, storageLocationId TEXT NOT NULL, organizationId TEXT NOT NULL,
    bytes INTEGER NOT NULL, files INTEGER NOT NULL,
    PRIMARY KEY (attachmentId, storageLocationId)
  );
  CREATE INDEX IF NOT EXISTS idx_resource_repository_usage_organization ON resource_repository_usage(organizationId);
`;
export const REPOSITORY_USAGE_TABLE_NAMES = ['resource_repository_usage'] as const;
export const REPOSITORY_USAGE_MARKER = 'migration:resource-repository-usage:v1';

/** The total's key for a file row's location: NULL (the managed store, as first recorded) is ''. */
const locationKey = (storageLocationId: string | null | undefined) => storageLocationId ?? '';

/** Add (or with `sign` -1, take away) one recorded repository file. Call inside
 * the transaction that inserted or deleted its row. */
export async function countRepositoryFile(db: SqlDatabase, file: { attachmentId: string; organizationId: string;
  storageLocationId?: string | null; kind: string; bytes: number }, sign: 1 | -1): Promise<void> {
  if (file.kind === 'locks') return;
  await db.prepare(`INSERT INTO resource_repository_usage (attachmentId, storageLocationId, organizationId, bytes, files)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (attachmentId, storageLocationId)
    DO UPDATE SET bytes = resource_repository_usage.bytes + excluded.bytes, files = resource_repository_usage.files + excluded.files`)
    .run(file.attachmentId, locationKey(file.storageLocationId), file.organizationId, sign * Number(file.bytes), sign);
}

/** The totals as the file rows give them, by a scan (of one organization's
 * rows, or all): the migration's starting point and the checks' reference. */
const summed = (organizationId?: string) => `SELECT attachmentId, COALESCE(storageLocationId, '') AS storageLocationId,
  MIN(organizationId) AS organizationId, COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS files
  FROM resource_repository_files WHERE kind <> 'locks'${organizationId === undefined ? '' : ' AND organizationId=?'}
  GROUP BY attachmentId, COALESCE(storageLocationId, '')`;

/** Up: compute every total once from the file rows (replacing any). */
export async function computeRepositoryUsage(db: SqlDatabase): Promise<void> {
  await db.prepare('DELETE FROM resource_repository_usage').run();
  await db.prepare(`INSERT INTO resource_repository_usage (attachmentId, storageLocationId, organizationId, bytes, files) ${summed()}`).run();
}

/** Down: the table goes (a release without it ignores it anyway); the next up computes it again. */
export async function dropRepositoryUsage(db: SqlDatabase): Promise<void> {
  await db.exec('DROP TABLE IF EXISTS resource_repository_usage');
}

export interface RepositoryUsageDrift { attachmentId: string; storageLocationId: string; recorded: number; actual: number;
  recordedFiles: number; actualFiles: number }

type UsageRow = { attachmentId: string; storageLocationId: string; organizationId: string; bytes: number; files: number };
const key = (row: Pick<UsageRow, 'attachmentId' | 'storageLocationId'>) => `${row.attachmentId}\u0000${row.storageLocationId}`;

/** Where a total disagrees with the rows it counts (a write by a release that
 * did not keep it — a rollback — or a bug): every organization's (the daily
 * check), or one's (a quota about to refuse on its totals: Store.recountRepositoryUsage).
 * With `repair`, each is recomputed under its row's lock, so a file recorded
 * meanwhile is counted exactly once: a writer holding the row is waited for
 * and then seen; one that has not reached it yet adds its bytes after the repair. */
export async function checkRepositoryUsage(db: SqlDatabase, options: { repair?: boolean; organizationId?: string } = {}): Promise<RepositoryUsageDrift[]> {
  const scope = options.organizationId === undefined ? [] : [options.organizationId];
  const actual = new Map(((await db.prepare(summed(options.organizationId)).all(...scope)) as UsageRow[]).map((row) => [key(row), row]));
  const recorded = new Map(((await db.prepare(`SELECT * FROM resource_repository_usage${scope.length ? ' WHERE organizationId=?' : ''}`)
    .all(...scope)) as UsageRow[]).map((row) => [key(row), row]));
  const drift: RepositoryUsageDrift[] = [];
  for (const id of new Set([...actual.keys(), ...recorded.keys()])) {
    const a = actual.get(id), r = recorded.get(id);
    const row = (a ?? r)!;
    if (Number(a?.bytes ?? 0) === Number(r?.bytes ?? 0) && Number(a?.files ?? 0) === Number(r?.files ?? 0)) continue;
    drift.push({ attachmentId: row.attachmentId, storageLocationId: row.storageLocationId,
      recorded: Number(r?.bytes ?? 0), actual: Number(a?.bytes ?? 0), recordedFiles: Number(r?.files ?? 0), actualFiles: Number(a?.files ?? 0) });
  }
  if (options.repair) for (const item of drift)
    await repairOne(db, item.attachmentId, item.storageLocationId, (actual.get(key(item)) ?? recorded.get(key(item)))!.organizationId);
  return drift;
}

async function repairOne(db: SqlDatabase, attachmentId: string, storageLocationId: string, organizationId: string): Promise<void> {
  // The row must exist to be locked: a writer's insert and ours then meet on it.
  await db.prepare(`INSERT INTO resource_repository_usage (attachmentId, storageLocationId, organizationId, bytes, files)
    VALUES (?, ?, ?, 0, 0) ON CONFLICT (attachmentId, storageLocationId) DO NOTHING`).run(attachmentId, storageLocationId, organizationId);
  await db.transaction(async () => {
    if (db.dialect === 'postgres') await db.prepare('SELECT 1 FROM resource_repository_usage WHERE attachmentId=? AND storageLocationId=? FOR UPDATE')
      .get(attachmentId, storageLocationId);
    const sum = (await db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS files FROM resource_repository_files
      WHERE attachmentId=? AND COALESCE(storageLocationId, '')=? AND kind <> 'locks'`).get(attachmentId, storageLocationId)) as { bytes: number; files: number };
    await db.prepare('UPDATE resource_repository_usage SET bytes=?, files=? WHERE attachmentId=? AND storageLocationId=?')
      .run(Number(sum.bytes), Number(sum.files), attachmentId, storageLocationId);
  });
}

/** Stored bytes in one location of an organization (the managed one also counts files recorded without a location). */
export async function locationRepositoryBytes(db: SqlDatabase, organizationId: string, locationId: string, managed: boolean): Promise<number> {
  return Number(((await db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_usage
    WHERE organizationId=? AND (storageLocationId=? OR (storageLocationId='' AND ?=1))`)
    .get(organizationId, locationId, managed ? 1 : 0)) as { bytes?: number } | undefined)?.bytes ?? 0);
}

/** Each resource's stored bytes in the organization's managed storage. */
export async function managedRepositoryBytesByAttachment(db: SqlDatabase, organizationId: string, managedLocationId: string | null): Promise<Map<string, number>> {
  const rows = (await db.prepare(`SELECT attachmentId, COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_usage
    WHERE organizationId=? AND (storageLocationId=? OR storageLocationId='') GROUP BY attachmentId`)
    .all(organizationId, managedLocationId ?? '')) as Array<{ attachmentId: string; bytes: number }>;
  return new Map(rows.map((row) => [String(row.attachmentId), Number(row.bytes)] as const));
}

/** Each project's stored data in the organization's managed storage (its
 * resources' repositories, every version deduplicated). Resources deleted
 * while their files remain are under no project. */
export async function managedRepositoryBytesByProject(db: SqlDatabase, organizationId: string, managedLocationId: string | null): Promise<Map<string, number>> {
  const rows = (await db.prepare(`SELECT a.projectId AS projectId, COALESCE(SUM(u.bytes), 0) AS bytes
    FROM resource_repository_usage u JOIN resource_attachments a ON a.id=u.attachmentId
    WHERE u.organizationId=? AND (u.storageLocationId=? OR u.storageLocationId='') GROUP BY a.projectId`)
    .all(organizationId, managedLocationId ?? '')) as Array<{ projectId: string; bytes: number }>;
  return new Map(rows.map((row) => [String(row.projectId), Number(row.bytes)] as const));
}

/** One resource's stored bytes, every location. */
export async function attachmentRepositoryBytes(db: SqlDatabase, attachmentId: string): Promise<number> {
  return Number(((await db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM resource_repository_usage WHERE attachmentId=?')
    .get(attachmentId)) as { bytes?: number } | undefined)?.bytes ?? 0);
}
