import type { Store } from '../store/db.js';
import { holdKey, previewDataRetention, type DataRetentionPreview, type FinishedHold } from '../store/data-retention.js';
import { resourceRevisionRow } from '../store/db.js';
import type { ObjectStore } from '../store/objects.js';
import type { StorageReconciliation } from '../store/object-reconciliation.js';
import type { ProjectResourceService } from './resources.js';
import type { ResourceRevision } from '../domain/types.js';

const DAY = 24 * 60 * 60 * 1000;

/** Managed-storage lifecycle policy (hosted tavya; the leak repairs also run
 * on private installations). Shown to customers on the storage page. */
export const STORAGE_POLICY = Object.freeze({
  /** Saved workspaces of done or cancelled tasks: their committed work is on
   * the task branch, so the uncommitted leftovers expire after this. */
  finishedTaskCheckpointMs: 30 * DAY,
  /** Older versions of data in managed storage are deleted this long after a
   * newer version replaced them, unless a task still uses them. */
  olderVersionMs: 30 * DAY,
  /** A park's capture of a task's private data copy that nothing references
   * any more is deleted once it is this old (in-flight parks are younger). */
  unreferencedCheckpointRevisionMs: DAY,
  /** A finished task with nothing left to restore releases its data holds
   * (leases, park baselines, delivery records) this long after it ended, once
   * its own end-of-task work is surely over. */
  finishedTaskHoldMs: DAY,
  /** An organization over its quota is read-only for new data; after this its
   * managed data is deleted, older versions first, until it fits. */
  overQuotaDeletionMs: 365 * DAY,
  /** Notices before deletion, besides the one when it first goes over. */
  noticeLeadMs: Object.freeze({ '30d': 30 * DAY, '7d': 7 * DAY }),
});

/** Finished tasks' holds that existed when releasing them first ran: only an
 * approved run releases these (wiki features/managed-storage). */
export const EARLIER_HOLDS_KEY = 'storage-retention:earlier-finished-holds';
interface EarlierHolds { at: number; holds: string[] }

export interface ApprovedReleaseResult {
  /** Approved holds still there to release, and how many were released. */
  holds: number;
  released: number;
  /** Versions the release would also free that were not approved: the run was refused. */
  unapproved: string[];
  refused: boolean;
  deleted: string[];
  /** Approved but not deleted: protected again, or already gone. */
  skipped: string[];
  /** The deleted versions' logical size: at most what is freed. */
  deletedBytes: number;
}

/** `resolved`: back within the quota; withdraw the notice (no email). */
export type StorageNoticeStage = 'over' | '30d' | '7d' | 'deleted' | 'resolved';

export interface StorageNotice {
  organizationId: string;
  stage: StorageNoticeStage;
  retainedBytes: number;
  quotaBytes: number;
  overSince: number;
  deleteAt: number;
}

export interface StorageOverQuotaView { since: number; deleteAt: number }

export interface StorageContentsView {
  retainedBytes: number;
  quotaBytes?: number;
  /** Deleted data the store still holds until its delayed delete (counted
   * nowhere): from the last reconciliation of the bucket. */
  pendingDeletion?: { bytes: number; until?: number; measuredAt: number };
  overQuota?: StorageOverQuotaView;
  policy: { finishedTaskCheckpointDays: number; overQuotaDeletionDays: number;
    /** Hosted only: a private installation keeps every version. */
    olderVersionDays?: number };
  projects: Array<{
    projectId: string;
    name: string;
    /** Stored bytes, as the quota counts them: the projects add up to
     * `retainedBytes` less `otherBytes`. */
    bytes: number;
    /** `bytes`: everything the resource keeps, every version deduplicated;
     * `currentBytes`: the size of its current version alone. */
    resources: Array<{ id: string; name: string; bytes: number; currentBytes: number; olderVersions: number; taskCopies: number }>;
    artifacts: { count: number; bytes: number; nextExpiry?: number };
    checkpoints: { count: number; bytes: number; finishedCount: number; finishedBytes: number };
  }>;
  /** Stored bytes no project accounts for (data saved before resources had
   * their own repositories), so the parts always add up to the total. */
  otherBytes: number;
}

/** Retention, the over-quota policy and the customer's view of what managed
 * storage holds. Runs hourly; every step is bounded and idempotent. */
export class ManagedStorageService {
  /** Aborted by {@link stop}: a running prune ends (restic deletes its lock) and none starts. */
  private readonly stopping = new AbortController();

  constructor(private deps: {
    store: Store;
    resources: ProjectResourceService;
    /** Deletes queued checkpoint objects and rows (the world lifecycle also runs it). */
    checkpoints?: { collectGarbage(): Promise<void> };
    /** The managed object store, for artifact objects. */
    objects?: ObjectStore;
    notify?: (notice: StorageNotice) => Promise<void>;
    /** Settles unrecorded uploads and compares the bucket with the database
     * (store/object-reconciliation.ts). */
    reconciler?: { run(now?: number): Promise<unknown>; report(): Promise<StorageReconciliation | undefined> };
  }) {}

  /** A shutdown or deploy drain: stop the prune running now, if any, cleanly. */
  stop(): void { this.stopping.abort(new Error('the app is stopping')); }

  async run(now = Date.now()): Promise<{ expiredCheckpoints: number; releasedHolds: number; deletedRevisions: number; expiredVersions: number; notices: number }> {
    const { store } = this.deps;
    const expiredCheckpoints = (await store.expireFinishedWorldCheckpoints(now - STORAGE_POLICY.finishedTaskCheckpointMs));
    if (expiredCheckpoints) await this.deps.checkpoints?.collectGarbage();
    const releasedHolds = (await this.releaseFinishedHolds(now));
    let deletedRevisions = 0;
    for (const revision of (await store.unreferencedCheckpointRevisions(now - STORAGE_POLICY.unreferencedCheckpointRevisionMs)))
      if ((await this.deps.resources.deleteRevision(revision.id))) deletedRevisions++;
    // Hosted policy: a private installation keeps every version.
    let expiredVersions = 0;
    if (store.hosted) for (const revision of (await store.expiredResourceVersions(now - STORAGE_POLICY.olderVersionMs)))
      if ((await this.deps.resources.deleteRevision(revision.id))) expiredVersions++;
    // Forget unused restic snapshots, prune what is worth it, and convert
    // pre-restic versions, before usage is measured against quotas.
    await this.deps.resources.maintainRepositories(now, { signal: this.stopping.signal });
    // A failure to list the bucket must not hold up the quota policy.
    await this.deps.reconciler?.run(now)
      .catch((error) => console.warn(`[storage] reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
    let notices = 0;
    if (store.hosted) for (const organization of (await store.listOrganizations()))
      notices += (await this.enforceQuota(organization.id, now));
    // Insights' storage over time (wiki features/insights): today's figure, by kind and project.
    const { recordStorageDay } = await import('../platform/insights-usage.js');
    for (const organization of (await store.listOrganizations()))
      await recordStorageDay(store, organization.id, now)
        .catch((error) => console.warn(`[storage] could not record ${organization.id}'s storage for today: ${error instanceof Error ? error.message : String(error)}`));
    return { expiredCheckpoints, releasedHolds, deletedRevisions, expiredVersions, notices };
  }

  /**
   * End the holds of finished tasks that nothing can need any more. Holds
   * that already existed when this rule first ran are left alone (the
   * retention would otherwise delete what they kept with no one having seen
   * it): they are recorded once, in kv {@link EARLIER_HOLDS_KEY}, and only an
   * approved run ({@link releaseApproved}) releases them.
   */
  async releaseFinishedHolds(now = Date.now()): Promise<number> {
    const { store } = this.deps;
    const endedBefore = now - STORAGE_POLICY.finishedTaskHoldMs;
    const holds = (await store.finishedTaskHolds(endedBefore));
    const earlier = (await this.earlierHolds());
    if (!earlier) {
      (await store.kvSet(EARLIER_HOLDS_KEY, JSON.stringify({ at: now, holds: holds.map(holdKey) } satisfies EarlierHolds)));
      return 0;
    }
    const held = new Set(earlier.holds);
    return (await store.releaseFinishedHolds(holds.filter((hold) => !held.has(holdKey(hold))), endedBefore, 'system:storage-retention')).length;
  }

  /** What releasing the earlier holds would let the retention delete: every
   * item with its size and the tasks whose holds keep it. Reads only. */
  async previewEarlierHolds(now = Date.now(), keep: string[] = []): Promise<DataRetentionPreview & { recordedAt?: number }> {
    const earlier = (await this.earlierHolds());
    // Before the first run, every finished hold is an earlier one.
    const held = earlier ? new Set(earlier.holds) : undefined;
    return { ...(await this.preview(now, (hold) => !held || held.has(holdKey(hold)), keep)), ...(earlier ? { recordedAt: earlier.at } : {}) };
  }

  /**
   * The owner's approved run: release exactly the `holds` approved (keys from
   * {@link holdKey}) and delete exactly the approved `revisions`, a few at a
   * time. Refused, changing nothing, if releasing those holds would now let
   * the retention delete anything not approved. Each version is rechecked
   * immediately before it is deleted: still selected by the retention's own
   * rules, and nothing referencing it (under its attachment's lock, by
   * `deleteRevision`). `dryRun` only checks. Deleted data is gone from tavya
   * at once; its bytes leave the bucket at the next prune plus the delayed delete.
   */
  async releaseApproved(approved: { holds: string[]; revisions: string[] }, options: { now?: number; batch?: number; dryRun?: boolean } = {})
    : Promise<ApprovedReleaseResult> {
    const { store } = this.deps;
    const now = options.now ?? Date.now();
    const batch = Math.max(1, Math.min(options.batch ?? 10, 100));
    const holdKeys = new Set(approved.holds), revisions = new Set(approved.revisions);
    const preview = (await this.preview(now, (hold) => holdKeys.has(holdKey(hold))));
    const unapproved = preview.items.filter((item) => !revisions.has(item.revisionId)).map((item) => item.revisionId);
    const base = { holds: preview.holds.length, unapproved, released: 0, deleted: [] as string[], skipped: [] as string[], deletedBytes: 0 };
    if (unapproved.length || options.dryRun) return { ...base, refused: unapproved.length > 0 };
    const endedBefore = now - STORAGE_POLICY.finishedTaskHoldMs;
    const released = (await store.releaseFinishedHolds(preview.holds, endedBefore, 'system:storage-retention:approved'));
    const earlier = (await this.earlierHolds());
    if (earlier) {
      const gone = new Set(released.map(holdKey));
      (await store.kvSet(EARLIER_HOLDS_KEY, JSON.stringify({ ...earlier, holds: earlier.holds.filter((key) => !gone.has(key)) })));
    }
    // Captures first, as a run does: a version can be a kept capture's fork point until then.
    const order = [...preview.items].sort((a, b) => Number(a.kind === 'version') - Number(b.kind === 'version') || a.createdAt - b.createdAt);
    const result = { ...base, released: released.length, refused: false };
    for (let i = 0; i < order.length; i += batch) {
      for (const item of order.slice(i, i + batch)) {
        const selected = item.kind === 'capture'
          ? (await store.unreferencedCheckpointRevisions(now - STORAGE_POLICY.unreferencedCheckpointRevisionMs, Infinity))
          : store.hosted ? (await store.expiredResourceVersions(now - STORAGE_POLICY.olderVersionMs, Infinity)) : [];
        const deleted = selected.some((revision) => revision.id === item.revisionId)
          ? (await this.deps.resources.deleteRevision(item.revisionId)) : undefined;
        if (deleted) { result.deleted.push(item.revisionId); result.deletedBytes += item.bytes; }
        else result.skipped.push(item.revisionId);
      }
    }
    return result;
  }

  private async preview(now: number, release: (hold: FinishedHold) => boolean, keep: string[] = []): Promise<DataRetentionPreview> {
    return previewDataRetention(async (sql) => (await this.deps.store.db.prepare(sql).all()) as Array<Record<string, unknown>>,
      resourceRevisionRow, { now, endedBefore: now - STORAGE_POLICY.finishedTaskHoldMs, replacedBefore: now - STORAGE_POLICY.olderVersionMs,
        capturesBefore: now - STORAGE_POLICY.unreferencedCheckpointRevisionMs }, { release, keep });
  }

  private async earlierHolds(): Promise<EarlierHolds | undefined> {
    const value = (await this.deps.store.kvGet(EARLIER_HOLDS_KEY));
    if (value === undefined) return undefined;
    const parsed = JSON.parse(value) as EarlierHolds;
    return { at: Number(parsed.at), holds: Array.isArray(parsed.holds) ? parsed.holds.map(String) : [] };
  }

  /** The over-quota policy for one organization: record when it went over,
   * send each notice once, and at the deadline delete until it fits. */
  async enforceQuota(organizationId: string, now = Date.now()): Promise<number> {
    const { store } = this.deps;
    // Exact before it starts the clock, sends a notice or deletes anything.
    const usage = (await this.managedUsage(organizationId, true));
    let state = (await store.storageOverQuota(organizationId));
    if (!usage || usage.quotaBytes == null || usage.retainedBytes <= usage.quotaBytes) {
      if (!state) return 0;
      (await store.setStorageOverQuota(organizationId, undefined));
      await this.deps.notify?.({ organizationId, stage: 'resolved', retainedBytes: usage?.retainedBytes ?? 0,
        quotaBytes: usage?.quotaBytes ?? 0, overSince: state.since, deleteAt: state.since + STORAGE_POLICY.overQuotaDeletionMs });
      return 0;
    }
    state ??= { since: now, notices: [] };
    const deleteAt = state.since + STORAGE_POLICY.overQuotaDeletionMs;
    let stage: StorageNoticeStage | undefined;
    let { retainedBytes } = usage;
    if (now >= deleteAt) {
      retainedBytes = (await this.reduceToQuota(organizationId, usage.quotaBytes, now));
      stage = 'deleted';
    } else if (now >= deleteAt - STORAGE_POLICY.noticeLeadMs['7d']) stage = '7d';
    else if (now >= deleteAt - STORAGE_POLICY.noticeLeadMs['30d']) stage = '30d';
    else stage = 'over';
    const fresh = !state.notices.includes(stage);
    if (retainedBytes <= usage.quotaBytes) (await store.setStorageOverQuota(organizationId, undefined));
    else (await store.setStorageOverQuota(organizationId, { since: state.since, notices: fresh ? [...state.notices, stage] : state.notices }));
    if (!fresh) return 0;
    await this.deps.notify?.({ organizationId, stage, retainedBytes, quotaBytes: usage.quotaBytes, overSince: state.since, deleteAt });
    return 1;
  }

  /** Delete managed data, least valuable first, until the organization fits:
   * finished tasks' saved workspaces, older data versions, review artifacts,
   * then current data versions oldest first. Data an active task is using is
   * never deleted. Returns the retained bytes afterwards. */
  async reduceToQuota(organizationId: string, quotaBytes: number, now = Date.now(), limit = 200): Promise<number> {
    const { store, resources } = this.deps;
    const { signal } = this.stopping;
    const retained = async () => (await this.managedUsage(organizationId))?.retainedBytes ?? 0;
    if ((await store.expireFinishedWorldCheckpoints(now, { limit: 10_000, organizationId }))) await this.deps.checkpoints?.collectGarbage();
    let left = (await retained());
    if (left <= quotaBytes) return left;
    const managed = (await this.managedLocationId(organizationId));
    const contents = (await store.organizationStorageContents(organizationId));
    // Garbage first: what the organization's repositories hold and no version
    // needs is pruned now, whatever its size or the last prune's time, before
    // anything a person kept is deleted. While a prune of it has not finished
    // (a save holds the repository, a failure waits for its retry) or the app
    // is stopping, nothing is deleted: the next run looks again.
    const resourceIds = contents.attachments.map((attachment) => attachment.id);
    await resources.pruneResources(resourceIds, { signal });
    if (signal.aborted) return (await retained());
    left = (await retained());
    if (left <= quotaBytes || await resources.prunesPending(resourceIds)) return left;
    const inManaged = (locationId?: string) => !locationId || locationId === managed;
    const current = new Set(contents.attachments.map((attachment) => attachment.currentRevisionId).filter(Boolean));
    const older = contents.revisions.filter((revision) => inManaged(revision.storageLocationId) && !current.has(revision.id));
    const latest = contents.revisions.filter((revision) => inManaged(revision.storageLocationId) && current.has(revision.id));
    const steps: Array<{ run: () => Promise<ResourceRevision | undefined | void>; attachmentId?: string }> = [
      ...older.map((revision) => ({ run: () => resources.deleteRevision(revision.id), attachmentId: revision.attachmentId })),
      ...contents.artifacts.map((artifact) => ({ run: () => this.deleteArtifact(artifact.id, artifact.objectKey) })),
      ...latest.map((revision) => ({ run: () => resources.deleteRevision(revision.id, { allowCurrent: true }), attachmentId: revision.attachmentId })),
    ];
    for (const step of steps.slice(0, limit)) {
      if (signal.aborted) break;
      const deleted = await step.run();
      // A deleted restic version frees its data once its repository is pruned: now, over quota.
      if (deleted) await resources.pruneRevisions([deleted], { signal });
      left = (await retained());
      if (left <= quotaBytes) break;
      // Its space not freed yet (the prune waits or was stopped): no more deletions until it is.
      if (step.attachmentId && (signal.aborted || await resources.prunesPending([step.attachmentId]))) break;
    }
    return left;
  }

  /** What the organization stores, grouped by project, plus its quota state. */
  async contents(organizationId: string, now = Date.now()): Promise<StorageContentsView> {
    const { store } = this.deps;
    const usage = (await this.managedUsage(organizationId));
    const state = usage?.quotaBytes != null && usage.retainedBytes > usage.quotaBytes
      ? (await store.storageOverQuota(organizationId)) ?? { since: now, notices: [] } : undefined;
    const contents = (await store.organizationStorageContents(organizationId));
    const names = new Map<string, string>();
    for (const project of (await store.listProjects()).filter((project) => project.organizationId === organizationId))
      names.set(project.id, project.name);
    const projects = new Map<string, StorageContentsView['projects'][number]>();
    const project = (projectId: string) => {
      let entry = projects.get(projectId);
      if (!entry) projects.set(projectId, entry = { projectId, name: names.get(projectId) ?? projectId, bytes: 0, resources: [],
        artifacts: { count: 0, bytes: 0 }, checkpoints: { count: 0, bytes: 0, finishedCount: 0, finishedBytes: 0 } });
      return entry;
    };
    const byAttachment = new Map<string, typeof contents.revisions>();
    for (const revision of contents.revisions) byAttachment.set(revision.attachmentId, [...(byAttachment.get(revision.attachmentId) ?? []), revision]);
    // Revision sizes are logical (each counts every file it holds), so they
    // are never summed: twelve versions of a 9 GB dataset that differ by a few
    // files are about 9 GB stored, not 108 GB. What a resource stores is its
    // repository's deduplicated size, which is what the quota counts.
    for (const attachment of contents.attachments) {
      const bytes = contents.repositoryBytes.get(attachment.id) ?? 0;
      if (!bytes) continue;
      const revisions = byAttachment.get(attachment.id) ?? [];
      const currentBytes = revisions.find((revision) => revision.id === attachment.currentRevisionId)?.bytes ?? 0;
      const others = revisions.filter((revision) => revision.id !== attachment.currentRevisionId);
      const entry = project(attachment.projectId);
      entry.resources.push({ id: attachment.id, name: attachment.name, bytes, currentBytes,
        olderVersions: others.filter((revision) => !revision.checkpoint).length,
        taskCopies: others.filter((revision) => revision.checkpoint).length });
      entry.bytes += bytes;
    }
    for (const artifact of contents.artifacts) {
      const entry = project(artifact.projectId);
      entry.artifacts.count++; entry.artifacts.bytes += artifact.bytes; entry.bytes += artifact.bytes;
      if (artifact.expiresAt && (!entry.artifacts.nextExpiry || artifact.expiresAt < entry.artifacts.nextExpiry))
        entry.artifacts.nextExpiry = artifact.expiresAt;
    }
    for (const checkpoint of contents.checkpoints) {
      const entry = project(checkpoint.projectId);
      entry.checkpoints.count++; entry.checkpoints.bytes += checkpoint.bytes; entry.bytes += checkpoint.bytes;
      if (checkpoint.taskStatus === 'done' || checkpoint.taskStatus === 'cancelled') {
        entry.checkpoints.finishedCount++; entry.checkpoints.finishedBytes += checkpoint.bytes;
      }
    }
    for (const entry of projects.values()) entry.resources.sort((a, b) => b.bytes - a.bytes);
    const reconciled = await this.deps.reconciler?.report().catch(() => undefined);
    const held = reconciled?.organizations[organizationId];
    const retainedBytes = usage?.retainedBytes ?? 0;
    const counted = [...projects.values()].reduce((total, entry) => total + entry.bytes, 0);
    return {
      retainedBytes,
      otherBytes: Math.max(0, retainedBytes - counted),
      ...(usage?.quotaBytes != null ? { quotaBytes: usage.quotaBytes } : {}),
      ...(held?.pendingDelete ? { pendingDeletion: { bytes: held.pendingDelete,
        ...(held.pendingDeleteUntil ? { until: held.pendingDeleteUntil } : {}), measuredAt: reconciled!.at } } : {}),
      ...(state ? { overQuota: { since: state.since, deleteAt: state.since + STORAGE_POLICY.overQuotaDeletionMs } } : {}),
      policy: { finishedTaskCheckpointDays: STORAGE_POLICY.finishedTaskCheckpointMs / DAY,
        overQuotaDeletionDays: STORAGE_POLICY.overQuotaDeletionMs / DAY,
        ...(store.hosted ? { olderVersionDays: STORAGE_POLICY.olderVersionMs / DAY } : {}) },
      projects: [...projects.values()].sort((a, b) => b.bytes - a.bytes),
    };
  }

  /** Delete a data resource's older versions, keeping the current one and any
   * a task is still using. */
  async deleteOlderVersions(attachmentId: string): Promise<{ deleted: number; bytes: number }> {
    const attachment = (await this.deps.store.getResourceAttachment(attachmentId));
    if (!attachment) throw new Error('resource attachment not found');
    const before = (await this.deps.store.resourceStoredBytes(attachmentId));
    const deleted: ResourceRevision[] = [];
    for (const revision of (await this.deps.store.listResourceRevisions(attachmentId))) {
      if (revision.id === attachment.currentRevisionId) continue;
      const gone = await this.deps.resources.deleteRevision(revision.id);
      if (gone) deleted.push(gone);
    }
    // Asked for by a person: pruned now, not at the next scheduled prune (stopping: at the next run).
    await this.deps.resources.pruneRevisions(deleted, { signal: this.stopping.signal });
    // What was freed: only data no remaining version shares.
    return { deleted: deleted.length, bytes: Math.max(0, before - (await this.deps.store.resourceStoredBytes(attachmentId))) };
  }

  /** Delete the saved workspaces of a project's done and cancelled tasks now,
   * instead of after the retention period. */
  async deleteFinishedWorkspaces(organizationId: string, projectId: string, now = Date.now()): Promise<{ queued: number }> {
    const project = (await this.deps.store.getProject(projectId));
    if (!project || project.organizationId !== organizationId) throw new Error('project not found');
    const queued = (await this.deps.store.expireFinishedWorldCheckpoints(now + 1, { limit: 10_000, organizationId, projectId }));
    if (queued) await this.deps.checkpoints?.collectGarbage();
    return { queued };
  }

  private async deleteArtifact(id: string, objectKey: string): Promise<void> {
    if (!(await this.deps.store.deletePromotedArtifact(id))) return;
    await this.deps.objects?.delete(objectKey).catch(() => undefined);
  }

  private async managedLocationId(organizationId: string): Promise<string | undefined> {
    return (await this.deps.store.listStorageLocations(organizationId)).find((location) => location.kind === 'managed')?.id;
  }

  /** `exactWhenOver`: recount stale totals before reporting it over (Store.storageLocationUsageForQuota). */
  private async managedUsage(organizationId: string, exactWhenOver = false) {
    const id = (await this.managedLocationId(organizationId));
    if (!id) return undefined;
    return exactWhenOver
      ? this.deps.store.storageLocationUsageForQuota(id, (usage) => usage.quotaBytes != null && usage.retainedBytes > usage.quotaBytes)
      : this.deps.store.storageLocationUsage(id);
  }
}
