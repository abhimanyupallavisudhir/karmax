/**
 * Which data versions something can still need, shared by the retention that
 * runs (`Store.expiredResourceVersions`, `unreferencedCheckpointRevisions`,
 * `ManagedStorageService.releaseFinishedHolds`) and by its preview
 * (`previewDataRetention`), so the preview follows the rules that run. Nothing
 * here deletes or writes (wiki features/managed-storage, "Versions finished
 * tasks still hold").
 *
 * A task's world holds versions through its data leases and its parks'
 * baselines (kv `resource-checkpoint:<world>:<attachment>`), and a sub-task's
 * last delivery is kept for its next one (kv `resource-delivered:<parent>:<attachment>:<child>`).
 * Once a task is finished and nothing is left to restore, those holds are
 * stale: {@link loadFinishedHolds} names them.
 */
import type { ResourceRevision } from '../domain/types.js';

export type ReadQuery = (sql: string) => Promise<Array<Record<string, unknown>>>;

/** Something that keeps a version. `id`: the lease's id or the kv key, for
 * the holds a finished task can release. */
export interface VersionHolder {
  kind: 'current' | 'lease' | 'checkpoint' | 'baseline' | 'pull-request' | 'delivery' | 'link';
  revisionId: string;
  id?: string;
}

const parse = (value: unknown): any => { try { return JSON.parse(String(value)); } catch { return undefined; } };

/** Everything that can still read a version: an attachment's current version,
 * an unreleased lease, a retained world checkpoint, a park's baseline, the
 * data a pull request will publish, a delivery waiting for its parent, or a
 * Snapshot link (Share this version) that pinned it, until the link is
 * deleted or expires (`now`). */
export async function loadVersionHolders(query: ReadQuery, now = Date.now()): Promise<VersionHolder[]> {
  const holders: VersionHolder[] = [];
  const hold = (kind: VersionHolder['kind'], revisionId: unknown, id?: string) => {
    if (revisionId) holders.push({ kind, revisionId: String(revisionId), ...(id ? { id } : {}) });
  };
  for (const row of await query('SELECT currentRevisionId FROM resource_attachments WHERE currentRevisionId IS NOT NULL'))
    hold('current', row.currentRevisionId);
  for (const row of await query("SELECT id, revisionId FROM resource_leases WHERE state<>'released' AND revisionId IS NOT NULL"))
    hold('lease', row.revisionId, String(row.id));
  for (const row of await query(`SELECT manifest FROM world_checkpoints WHERE manifest LIKE '%"resources"%'`))
    for (const ref of (JSON.parse(String(row.manifest)).resources ?? []) as Array<{ revisionId: string }>) hold('checkpoint', ref.revisionId);
  for (const row of await query("SELECT k, v FROM kv WHERE k LIKE 'resource-checkpoint:%'"))
    hold('baseline', parse(row.v)?.revisionId, String(row.k));
  for (const row of await query("SELECT v FROM kv WHERE k LIKE 'resource-pull-request:%'")) {
    const items = parse(row.v);
    if (Array.isArray(items)) for (const item of items) { hold('pull-request', item?.revisionId); hold('pull-request', item?.baseRevisionId); }
  }
  for (const row of await query("SELECT v FROM kv WHERE k LIKE 'resource-delivery:%'")) {
    const delivery = parse(row.v);
    hold('delivery', delivery?.revisionId); hold('delivery', delivery?.baseRevisionId);
  }
  // A whole number of milliseconds, inlined: the read takes no parameters.
  for (const row of await query(`SELECT id, pins FROM file_links WHERE kind = 'snapshot' AND endedAt IS NULL AND pins IS NOT NULL
      AND (expiresAt IS NULL OR expiresAt > ${Math.floor(now)})`))
    for (const revisionId of Object.values((parse(row.pins)?.data ?? {}) as Record<string, unknown>)) hold('link', revisionId, String(row.id));
  return holders;
}

/** Delivered versions a sub-task's next delivery builds on (kv `resource-delivered:`):
 * they keep a version, never a capture. */
export async function loadDelivered(query: ReadQuery): Promise<Array<{ key: string; revisionId: string }>> {
  return (await query("SELECT k, v FROM kv WHERE k LIKE 'resource-delivered:%'"))
    .map((row) => ({ key: String(row.k), revisionId: String(row.v) }));
}

type Linked = Pick<ResourceRevision, 'id' | 'parentRevisionId' | 'metadata'>;

/**
 * `held`, with what each held capture needs: a world's copy starts from the
 * published version its parent captures lead to (a restored world's fork
 * point), so every capture on that chain is kept too. Deleting one would cut
 * the chain, and the fork point would then go in the same run.
 */
export function withForkPoints(revisions: Iterable<Linked>, held: Iterable<string>): Set<string> {
  const byId = new Map<string, Linked>();
  for (const revision of revisions) byId.set(revision.id, revision);
  const kept = new Set(held);
  for (const id of kept) { // including ones added here: their chains are walked too
    const seen = new Set<string>();
    for (let revision = byId.get(id); revision?.metadata?.checkpoint && revision.parentRevisionId && !seen.has(revision.id);
      revision = byId.get(revision.parentRevisionId)) {
      seen.add(revision.id);
      kept.add(revision.parentRevisionId);
    }
  }
  return kept;
}

/** Park captures created before `createdBefore` that nothing keeps, oldest first. */
export function unreferencedCaptures(revisions: ResourceRevision[], held: Iterable<string>, createdBefore: number): ResourceRevision[] {
  const kept = withForkPoints(revisions, held);
  return revisions.filter((revision) => revision.metadata?.checkpoint && revision.createdAt < createdBefore && !kept.has(revision.id))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export interface VersionedRevision { revision: ResourceRevision; current: string; managed: boolean }

/**
 * Older versions whose replacement was saved before `replacedBefore`, oldest
 * first: never the current version, a park capture, one in an organization's
 * own bucket, one `kept`, or the published version a kept capture descends
 * from. `rows` are by attachment, then creation.
 */
export function expiredVersions(rows: VersionedRevision[], held: ReadonlySet<string>, replacedBefore: number): ResourceRevision[] {
  const kept = withForkPoints(rows.map(({ revision }) => revision), held);
  const byId = new Map(rows.map(({ revision }) => [revision.id, revision]));
  const byAttachment = new Map<string, VersionedRevision[]>();
  for (const row of rows) byAttachment.set(row.revision.attachmentId, [...byAttachment.get(row.revision.attachmentId) ?? [], row]);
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

/** A finished task's hold on a version, which nothing can need any more. */
export interface FinishedHold {
  kind: 'lease' | 'baseline' | 'delivery';
  /** The lease's id, or the kv key of a baseline or delivery record. */
  id: string;
  /** What it holds ('' for a lease of data with no version, e.g. a secret). */
  revisionId: string;
  /** Whose hold it is (a delivery record's: the sub-task that delivered it). */
  taskId: string;
  /** A baseline's or delivery record's value: it is released only if unchanged. */
  value?: string;
}

/** One hold, as approved and as remembered: a hold that changed is another one. */
export const holdKey = (hold: Pick<FinishedHold, 'kind' | 'id' | 'revisionId'>) => `${hold.kind}:${hold.id}:${hold.revisionId}`;

/** Done or cancelled before `endedBefore`. A failed task keeps its
 * workspace for recovery; a task with no recorded end is kept. */
export function taskEnded(task: { status?: unknown; completedAt?: unknown; statusChangedAt?: unknown }, endedBefore: number): boolean {
  const at = Math.max(Number(task.completedAt ?? 0), Number(task.statusChangedAt ?? 0));
  return (task.status === 'done' || task.status === 'cancelled') && at > 0 && at < endedBefore;
}

/** A world gone (released, or hibernated) with no saved workspace left: no
 * restore, resume or fork can start from it. An unknown world is kept. */
export function nothingToRestore(latestState: string | undefined, hasCheckpoint: boolean): boolean {
  return !hasCheckpoint && ['released', 'hibernated'].includes(latestState ?? '');
}

/**
 * The holds of tasks nothing can need data from any more: done or cancelled
 * (by `endedBefore`), whose world was released or hibernated with no saved
 * workspace left to restore (a fork's pin keeps one; a failed task keeps its
 * own). A delivery record is released only when the sub-task and its parent
 * are both finished. Anything unknown (no date, no world) is kept. What a
 * pending pull request or a waiting delivery names is held by those records,
 * which are never released here.
 */
export async function loadFinishedHolds(query: ReadQuery, endedBefore: number): Promise<FinishedHold[]> {
  const ended = new Set<string>();
  for (const row of await query(`SELECT id, json_extract(lastView, '$.status') AS status, completedAt, statusChangedAt FROM tasks`))
    if (taskEnded(row, endedBefore)) ended.add(String(row.id));
  const worlds = new Map<string, string>(); // each world's latest state
  for (const row of await query('SELECT worldId, state FROM world_instances ORDER BY worldId, generation')) worlds.set(String(row.worldId), String(row.state));
  const restorable = new Set((await query('SELECT DISTINCT worldId FROM world_checkpoints')).map((row) => String(row.worldId)));
  const finished = (taskId: string, worldId = taskId) => ended.has(taskId) && nothingToRestore(worlds.get(worldId), restorable.has(worldId));

  const holds: FinishedHold[] = [];
  for (const row of await query("SELECT id, revisionId, taskId, worldId FROM resource_leases WHERE state<>'released'"))
    if (finished(String(row.taskId), String(row.worldId)))
      holds.push({ kind: 'lease', id: String(row.id), revisionId: String(row.revisionId ?? ''), taskId: String(row.taskId) });
  for (const row of await query("SELECT k, v FROM kv WHERE k LIKE 'resource-checkpoint:%'")) {
    const worldId = String(row.k).split(':')[1]!;
    const revisionId = parse(row.v)?.revisionId;
    if (typeof revisionId === 'string' && finished(worldId))
      holds.push({ kind: 'baseline', id: String(row.k), revisionId, taskId: worldId, value: String(row.v) });
  }
  for (const { key, revisionId } of await loadDelivered(query)) {
    const [, parent = '', , child = ''] = key.split(':');
    if (finished(parent) && finished(child)) holds.push({ kind: 'delivery', id: key, revisionId, taskId: child, value: revisionId });
  }
  return holds;
}

export interface RetentionCounts { versions: number; captures: number }

/** One version or task data copy that releasing finished tasks' holds frees. */
export interface RetentionItem {
  revisionId: string;
  kind: 'version' | 'capture';
  attachmentId: string;
  resource: string;
  organizationId: string;
  projectId: string;
  project: string;
  createdAt: number;
  /** Its logical size: the files it holds. Versions share data, so deleting
   * it frees this at most, usually much less. */
  bytes: number;
  /** The tasks whose holds keep it. */
  tasks: string[];
}

export interface DataRetentionPreview {
  at: number;
  /** What the retention that runs would delete now. */
  today: RetentionCounts;
  /** The finished tasks' holds considered released. */
  holds: FinishedHold[];
  stale: { tasks: number; leases: number; baselines: number; deliveries: number };
  /** What it would delete besides, if those holds were released. */
  released: RetentionCounts;
  /** Each of those, oldest first. */
  items: RetentionItem[];
  /** The tasks named by `items` and `holds`. */
  tasks: Record<string, { title: string; num?: number; projectId: string; status?: string; endedAt?: number }>;
  /** Per resource, largest first. `storedBytes`: all its recorded data;
   * `estimatedBytes`: the recorded data saved by the time of the newest item
   * listed. An estimate from the database alone, not a bound: versions share
   * data, so usually less is freed, but data files saved before the
   * repository recorded its files are not counted (the LegiBench ledger: 0 B
   * estimated, 7.6 MB freed). Only restic, with the keys, gives the figure. */
  resources: Array<RetentionCounts & { attachmentId: string; resource: string; organizationId: string; projectId: string; project: string;
    storedBytes: number; estimatedBytes: number; logicalBytes: number }>;
}

/**
 * What releasing finished tasks' holds would let the retention that runs
 * delete. `release` picks which of those holds count as released (all, by
 * default): the approved run asks it about exactly the holds it was approved
 * to release. A hold that keeps a version in `keep` (a production test
 * fixture, say) is never counted as released. Reads only.
 */
export async function previewDataRetention(query: ReadQuery, revisionRow: (row: Record<string, unknown>) => ResourceRevision,
  cutoffs: { now: number; endedBefore: number; replacedBefore: number; capturesBefore: number },
  options: { release?: (hold: FinishedHold) => boolean; keep?: Iterable<string> } = {}): Promise<DataRetentionPreview> {
  const holders = await loadVersionHolders(query, cutoffs.now);
  const delivered = await loadDelivered(query);

  const rows = (await query(`SELECT r.*, a.currentRevisionId AS currentId, a.organizationId AS organizationId, a.projectId AS projectId,
    a.name AS resourceName, p.name AS projectName, l.kind AS locationKind FROM resource_revisions r
    JOIN resource_attachments a ON a.id=r.attachmentId LEFT JOIN projects p ON p.id=a.projectId
    LEFT JOIN storage_locations l ON l.id=r.storageLocationId ORDER BY r.attachmentId, r.createdAt`)).map((row) => {
    const revision = revisionRow(row);
    return { revision, current: String(row.currentId ?? ''), managed: !revision.storageLocationId || row.locationKind === 'managed',
      organizationId: String(row.organizationId), projectId: String(row.projectId), resource: String(row.resourceName ?? ''),
      project: String(row.projectName ?? '') };
  });
  const revisions = rows.map(({ revision }) => revision);
  // A hold whose version, or the chain it starts from, reaches a version to keep stays.
  const keep = new Set(options.keep ?? []);
  const holds = (await loadFinishedHolds(query, cutoffs.endedBefore)).filter((hold) => (options.release?.(hold) ?? true)
    && !(keep.size && hold.revisionId && [...withForkPoints(revisions, [hold.revisionId])].some((id) => keep.has(id))));
  const released = new Set(holds.map((hold) => `${hold.kind}:${hold.id}`));
  const deletable = (releasing: boolean) => {
    const live = (holder: { kind: string; id?: string }) => !releasing || !released.has(`${holder.kind}:${holder.id}`);
    const held = new Set(holders.filter(live).map((holder) => holder.revisionId));
    const captures = unreferencedCaptures(revisions, held, cutoffs.capturesBefore);
    for (const record of delivered) if (live({ kind: 'delivery', id: record.key })) held.add(record.revisionId);
    // As a run does: the captures go first, and a version only a deleted
    // capture led to then goes too.
    const gone = new Set(captures.map((revision) => revision.id));
    return { versions: expiredVersions(rows.filter(({ revision }) => !gone.has(revision.id)), held, cutoffs.replacedBefore), captures };
  };
  const today = deletable(false), after = deletable(true);
  const already = new Set([...today.versions, ...today.captures].map((revision) => revision.id));
  const freed = [...after.versions.map((revision) => ({ revision, kind: 'version' as const })),
    ...after.captures.map((revision) => ({ revision, kind: 'capture' as const }))]
    .filter(({ revision }) => !already.has(revision.id)).sort((a, b) => a.revision.createdAt - b.revision.createdAt);

  // Whose holds keep each item: those whose version, or the chain it starts from, includes it.
  const keptBy = new Map<string, Set<string>>();
  for (const hold of holds) if (hold.revisionId)
    for (const id of withForkPoints(revisions, [hold.revisionId])) keptBy.set(id, (keptBy.get(id) ?? new Set()).add(hold.taskId));
  const owners = new Map(rows.map((row) => [row.revision.attachmentId, row]));
  const items: RetentionItem[] = freed.map(({ revision, kind }) => {
    const owner = owners.get(revision.attachmentId)!;
    return { revisionId: revision.id, kind, attachmentId: revision.attachmentId, resource: owner.resource, organizationId: owner.organizationId,
      projectId: owner.projectId, project: owner.project, createdAt: revision.createdAt, bytes: Number(revision.bytes ?? 0),
      tasks: [...keptBy.get(revision.id) ?? []].sort() };
  });

  const entries = new Map<string, DataRetentionPreview['resources'][number] & { newest: number }>();
  for (const item of items) {
    let entry = entries.get(item.attachmentId);
    if (!entry) entries.set(item.attachmentId, entry = { attachmentId: item.attachmentId, resource: item.resource, organizationId: item.organizationId,
      projectId: item.projectId, project: item.project, versions: 0, captures: 0, storedBytes: 0, estimatedBytes: 0, logicalBytes: 0, newest: 0 });
    entry[item.kind === 'version' ? 'versions' : 'captures']++;
    entry.logicalBytes += item.bytes;
    entry.newest = Math.max(entry.newest, item.createdAt);
  }
  if (entries.size) for (const row of await query("SELECT attachmentId, bytes, createdAt FROM resource_repository_files WHERE kind='data'")) {
    const entry = entries.get(String(row.attachmentId));
    if (!entry) continue;
    entry.storedBytes += Number(row.bytes);
    if (Number(row.createdAt) <= entry.newest) entry.estimatedBytes += Number(row.bytes);
  }

  const named = new Set([...holds.map((hold) => hold.taskId), ...items.flatMap((item) => item.tasks)]);
  const tasks: DataRetentionPreview['tasks'] = {};
  if (named.size) for (const row of await query(`SELECT id, num, title, projectId, json_extract(lastView, '$.status') AS status,
    completedAt, statusChangedAt FROM tasks`)) {
    if (!named.has(String(row.id))) continue;
    const endedAt = Math.max(Number(row.completedAt ?? 0), Number(row.statusChangedAt ?? 0));
    tasks[String(row.id)] = { title: String(row.title), projectId: String(row.projectId), ...(row.num == null ? {} : { num: Number(row.num) }),
      ...(row.status ? { status: String(row.status) } : {}), ...(endedAt ? { endedAt } : {}) };
  }
  return {
    at: cutoffs.now,
    today: { versions: today.versions.length, captures: today.captures.length },
    holds,
    stale: { tasks: new Set(holds.map((hold) => hold.taskId)).size, leases: holds.filter((hold) => hold.kind === 'lease' && hold.revisionId).length,
      baselines: holds.filter((hold) => hold.kind === 'baseline').length, deliveries: holds.filter((hold) => hold.kind === 'delivery').length },
    released: { versions: items.filter((item) => item.kind === 'version').length, captures: items.filter((item) => item.kind === 'capture').length },
    items,
    tasks,
    resources: [...entries.values()].map(({ newest: _newest, ...entry }) => entry).sort((a, b) => b.estimatedBytes - a.estimatedBytes),
  };
}
