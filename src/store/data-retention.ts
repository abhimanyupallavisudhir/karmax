/**
 * Which data versions something can still need, shared by the retention that
 * runs (`Store.expiredResourceVersions`, `unreferencedCheckpointRevisions`)
 * and by its preview (`previewDataRetention`), so the preview follows the
 * rules that run. Nothing here deletes or writes (wiki features/managed-storage,
 * "Versions finished tasks still hold").
 *
 * A task's world holds versions through its data leases and its parks'
 * baselines (kv `resource-checkpoint:<world>:<attachment>`), and a sub-task's
 * last delivery is kept for its next one (kv `resource-delivered:<parent>:<attachment>:<child>`).
 * A world's end does not always release them, so a finished task can hold
 * versions for ever. The preview reports what releasing those would free.
 */
import type { ResourceRevision } from '../domain/types.js';

export type ReadQuery = (sql: string) => Promise<Array<Record<string, unknown>>>;

/** Something that keeps a version. `worldId`: what a finished task's world
 * still holds, the only kind the preview ever considers releasing. */
export interface VersionHolder {
  kind: 'current' | 'lease' | 'checkpoint' | 'baseline' | 'pull-request' | 'delivery';
  revisionId: string;
  taskId?: string;
  worldId?: string;
}

const parse = (value: unknown): any => { try { return JSON.parse(String(value)); } catch { return undefined; } };

/** Everything that can still read a version: an attachment's current version,
 * an unreleased lease, a retained world checkpoint, a park's baseline, the
 * data a pull request will publish, or a delivery waiting for its parent. */
export async function loadVersionHolders(query: ReadQuery): Promise<VersionHolder[]> {
  const holders: VersionHolder[] = [];
  const hold = (kind: VersionHolder['kind'], revisionId: unknown, owner: Pick<VersionHolder, 'taskId' | 'worldId'> = {}) => {
    if (revisionId) holders.push({ kind, revisionId: String(revisionId), ...owner });
  };
  for (const row of await query('SELECT currentRevisionId FROM resource_attachments WHERE currentRevisionId IS NOT NULL'))
    hold('current', row.currentRevisionId);
  for (const row of await query("SELECT revisionId, taskId, worldId FROM resource_leases WHERE state<>'released' AND revisionId IS NOT NULL"))
    hold('lease', row.revisionId, { taskId: String(row.taskId), worldId: String(row.worldId) });
  for (const row of await query(`SELECT manifest FROM world_checkpoints WHERE manifest LIKE '%"resources"%'`))
    for (const ref of (JSON.parse(String(row.manifest)).resources ?? []) as Array<{ revisionId: string }>) hold('checkpoint', ref.revisionId);
  for (const row of await query("SELECT k, v FROM kv WHERE k LIKE 'resource-checkpoint:%'")) {
    const worldId = String(row.k).split(':')[1]!;
    hold('baseline', parse(row.v)?.revisionId, { taskId: worldId, worldId });
  }
  for (const row of await query("SELECT v FROM kv WHERE k LIKE 'resource-pull-request:%'")) {
    const items = parse(row.v);
    if (Array.isArray(items)) for (const item of items) { hold('pull-request', item?.revisionId); hold('pull-request', item?.baseRevisionId); }
  }
  for (const row of await query("SELECT v FROM kv WHERE k LIKE 'resource-delivery:%'")) {
    const delivery = parse(row.v);
    hold('delivery', delivery?.revisionId); hold('delivery', delivery?.baseRevisionId);
  }
  return holders;
}

export interface VersionedRevision { revision: ResourceRevision; current: string; managed: boolean }

/**
 * Older versions whose replacement was saved before `replacedBefore`, oldest
 * first: never the current version, a park capture, one in an organization's
 * own bucket, one `kept`, or the published version a kept capture descends
 * from. `rows` are by attachment, then creation.
 */
export function expiredVersions(rows: VersionedRevision[], held: ReadonlySet<string>, replacedBefore: number): ResourceRevision[] {
  const kept = new Set(held);
  const byId = new Map(rows.map(({ revision }) => [revision.id, revision]));
  const byAttachment = new Map<string, VersionedRevision[]>();
  for (const row of rows) byAttachment.set(row.revision.attachmentId, [...byAttachment.get(row.revision.attachmentId) ?? [], row]);
  // A capture's copy starts from the published version its parents lead to.
  for (const id of kept) {
    const seen = new Set<string>();
    for (let revision = byId.get(id); revision?.metadata?.checkpoint && revision.parentRevisionId && !seen.has(revision.id);
      revision = byId.get(revision.parentRevisionId)) {
      seen.add(revision.id);
      kept.add(revision.parentRevisionId);
    }
  }
  const expired: ResourceRevision[] = [];
  for (const list of byAttachment.values()) {
    const current = byId.get(list[0]!.current);
    if (!current) continue;
    // Each version's replacement: the next later version that is not a park capture or a delivery.
    let replacement: ResourceRevision | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const { revision, managed } = list[i]!;
      if (revision.createdAt < current.createdAt && replacement && replacement.createdAt < replacedBefore
        && managed && !revision.metadata?.checkpoint && revision.id !== current.id && !kept.has(revision.id)) expired.push(revision);
      if (!revision.metadata?.checkpoint && !revision.metadata?.deliveredTo && revision.createdAt <= current.createdAt) replacement = revision;
    }
  }
  return expired.sort((a, b) => a.createdAt - b.createdAt);
}

export interface RetentionCounts { versions: number; captures: number }

export interface DataRetentionPreview {
  at: number;
  /** What the retention that runs would delete now. */
  today: RetentionCounts;
  /** Holders of tasks that ended before the cutoff and have nothing left to restore. */
  stale: { tasks: number; leases: number; baselines: number; deliveries: number };
  /** What it would delete besides, if those holders were released. */
  released: RetentionCounts;
  /** Per resource, largest first. `storedBytes`: all its data; `atMostBytes`:
   * roughly the most that could be freed, the data saved by the time of the
   * newest version listed. Versions share data, so less is usually freed. */
  resources: Array<RetentionCounts & { attachmentId: string; organizationId: string; projectId: string; storedBytes: number; atMostBytes: number }>;
}

/**
 * What releasing long-finished tasks' holds would let retention delete. A hold
 * is stale only if its task is done or cancelled, its status last changed (and
 * it last completed) before `finishedBefore`, and its world was released or
 * hibernated with no checkpoint left to restore; anything unknown is kept. A
 * delivery is stale only when both its tasks are. Reads only.
 */
export async function previewDataRetention(query: ReadQuery, revisionRow: (row: Record<string, unknown>) => ResourceRevision,
  cutoffs: { now: number; finishedBefore: number; replacedBefore: number; capturesBefore: number }): Promise<DataRetentionPreview> {
  const holders = await loadVersionHolders(query);
  const ended = new Set<string>();
  for (const row of await query(`SELECT id, json_extract(lastView, '$.status') AS status, completedAt, statusChangedAt FROM tasks`)) {
    const at = Math.max(Number(row.completedAt ?? 0), Number(row.statusChangedAt ?? 0));
    if ((row.status === 'done' || row.status === 'cancelled') && at > 0 && at < cutoffs.finishedBefore) ended.add(String(row.id));
  }
  const worlds = new Map<string, string>(); // each world's latest state
  for (const row of await query('SELECT worldId, state FROM world_instances ORDER BY worldId, generation')) worlds.set(String(row.worldId), String(row.state));
  for (const row of await query('SELECT DISTINCT worldId FROM world_checkpoints')) worlds.set(String(row.worldId), 'restorable');
  const staleTask = (taskId: string, worldId = taskId) => ended.has(taskId) && ['released', 'hibernated'].includes(worlds.get(worldId) ?? '');
  const stale = holders.filter((holder) => holder.taskId && holder.worldId && staleTask(holder.taskId, holder.worldId));
  const staleSet = new Set(stale);
  const deliveries = (await query("SELECT k, v FROM kv WHERE k LIKE 'resource-delivered:%'")).map((row) => {
    const [, parent = '', , child = ''] = String(row.k).split(':');
    return { revisionId: String(row.v), child, stale: staleTask(parent) && staleTask(child) };
  });

  const rows = (await query(`SELECT r.*, a.currentRevisionId AS currentId, a.organizationId AS organizationId, a.projectId AS projectId,
    l.kind AS locationKind FROM resource_revisions r JOIN resource_attachments a ON a.id=r.attachmentId
    LEFT JOIN storage_locations l ON l.id=r.storageLocationId ORDER BY r.attachmentId, r.createdAt`)).map((row) => {
    const revision = revisionRow(row);
    return { revision, current: String(row.currentId ?? ''), managed: !revision.storageLocationId || row.locationKind === 'managed',
      organizationId: String(row.organizationId), projectId: String(row.projectId) };
  });
  const deletable = (released: boolean) => {
    const held = new Set(holders.filter((holder) => !released || !staleSet.has(holder)).map((holder) => holder.revisionId));
    const captures = rows.filter(({ revision }) => revision.metadata?.checkpoint && revision.createdAt < cutoffs.capturesBefore
      && !held.has(revision.id)).map(({ revision }) => revision);
    for (const delivery of deliveries) if (!released || !delivery.stale) held.add(delivery.revisionId);
    // As a run does: the captures go first, and a version only a deleted
    // capture led to then goes too.
    const gone = new Set(captures.map((revision) => revision.id));
    return { versions: expiredVersions(rows.filter(({ revision }) => !gone.has(revision.id)), held, cutoffs.replacedBefore), captures };
  };
  const today = deletable(false), after = deletable(true);
  const already = new Set([...today.versions, ...today.captures].map((revision) => revision.id));
  const versions = after.versions.filter((revision) => !already.has(revision.id));
  const captures = after.captures.filter((revision) => !already.has(revision.id));

  const owners = new Map(rows.map((row) => [row.revision.attachmentId, row]));
  const entries = new Map<string, DataRetentionPreview['resources'][number] & { newest: number }>();
  const note = (revision: ResourceRevision, key: keyof RetentionCounts) => {
    const owner = owners.get(revision.attachmentId)!;
    let entry = entries.get(revision.attachmentId);
    if (!entry) entries.set(revision.attachmentId, entry = { attachmentId: revision.attachmentId, organizationId: owner.organizationId,
      projectId: owner.projectId, versions: 0, captures: 0, storedBytes: 0, atMostBytes: 0, newest: 0 });
    entry[key]++;
    entry.newest = Math.max(entry.newest, revision.createdAt);
  };
  for (const revision of versions) note(revision, 'versions');
  for (const revision of captures) note(revision, 'captures');
  if (entries.size) for (const row of await query("SELECT attachmentId, bytes, createdAt FROM resource_repository_files WHERE kind='data'")) {
    const entry = entries.get(String(row.attachmentId));
    if (!entry) continue;
    entry.storedBytes += Number(row.bytes);
    if (Number(row.createdAt) <= entry.newest) entry.atMostBytes += Number(row.bytes);
  }
  return {
    at: cutoffs.now,
    today: { versions: today.versions.length, captures: today.captures.length },
    stale: { tasks: new Set([...stale.map((holder) => holder.taskId!), ...deliveries.filter((delivery) => delivery.stale).map((delivery) => delivery.child)]).size,
      leases: stale.filter((holder) => holder.kind === 'lease').length, baselines: stale.filter((holder) => holder.kind === 'baseline').length,
      deliveries: deliveries.filter((delivery) => delivery.stale).length },
    released: { versions: versions.length, captures: captures.length },
    resources: [...entries.values()].map(({ newest: _newest, ...entry }) => entry).sort((a, b) => b.atMostBytes - a.atMostBytes),
  };
}
