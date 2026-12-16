import * as __asyncCollections from '../util/async-collections.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ReviewInfo, TaskView } from '../domain/types.js';
import { worldWorkingRelativePath, type World } from '../world/types.js';
import { readWorldFilePrefix } from '../world/file-prefix.js';
import type { Store } from './db.js';
import type { ObjectStore } from './objects.js';
import { ARTIFACT_MIME } from './artifact-mime.js';
import { savedMediaBytes } from './mp4-faststart.js';

export const MAX_REVIEW_ARTIFACT_BYTES = 100 * 1024 * 1024;
const indexKey = (taskId: string) => `review-artifacts:${taskId}`;
const hash = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
/** A target's key in its task's index of saved copies (`review-artifacts:<task>`). */
export const reviewTargetKey = (target: string) => hash(target);

export async function savedReviewArtifact(store: Store, taskId: string, target: string) {
  const index = JSON.parse((await store.kvGet(indexKey(taskId))) ?? '{}') as Record<string, string>;
  const artifact = index[hash(target)] ? (await store.getPromotedArtifact(index[hash(target)]!)) : undefined;
  return artifact?.taskId === taskId && (artifact.expiresAt == null || artifact.expiresAt > Date.now())
    ? artifact : undefined;
}

/** The view with each open action's current saved copy named. */
export async function withReviewArtifacts(store: Pick<Store, 'kvGetAsync'>, taskId: string, view: TaskView): Promise<TaskView> {
  const actions = view.reviewInfo?.actions;
  if (!actions?.some((action) => action.kind === 'open' && action.target)) return view;
  const index = JSON.parse((await store.kvGetAsync(indexKey(taskId))) ?? '{}') as Record<string, string>;
  return { ...view, reviewInfo: { ...view.reviewInfo, actions: actions.map((action) => {
    const artifact = action.kind === 'open' && action.target ? index[reviewTargetKey(action.target)] : undefined;
    return artifact ? { ...action, artifact } : action;
  }) } };
}

export async function unsavedReviewArtifacts(store: Store, taskId: string, info: ReviewInfo | undefined): Promise<boolean> {
  return (await __asyncCollections.some((info?.actions ?? []), async (action) => action.kind === 'open' && action.target
    && !/^https?:\/\//i.test(action.target) && !(await savedReviewArtifact(store, taskId, action.target))));
}

/** Whether an open target is a web page (never saved: it is a link). */
export const isWebTarget = (target: string) => /^https?:\/\//i.test(target);

/**
 * Save one open target's current bytes as a review artifact and return its
 * id: the one path by which Review attachments (`create_review_info`) and
 * Status item attachments (wiki features/task-status § Attachments) are kept,
 * with the same size limit, storage reservation and usage record. Its id is
 * content-derived (task, target, bytes), so saving the same bytes again
 * reuses the copy and bills nothing more, and a later change to the file
 * makes a new copy rather than altering this one.
 */
export async function snapshotReviewArtifact(store: Store, objects: ObjectStore, world: World,
  taskId: string, target: string, organizationId?: string): Promise<string> {
  const task = (await store.getTask(taskId));
  const project = task && (await store.getProject(task.projectId));
  if (!project?.organizationId) throw new Error('review artifact task has no organization');
  organizationId ??= project.organizationId;
  const root = world.handle.root.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalized = target.replace(/\\/g, '/');
  let relative: string;
  if (normalized.startsWith('/')) {
    if (!normalized.startsWith(`${root}/`)) throw new Error('artifact path escapes world');
    relative = normalized.slice(root.length + 1);
    // Enforce traversal checks on absolute targets too.
    relative = worldWorkingRelativePath({ ...world.handle, workdir: root }, relative);
  } else relative = worldWorkingRelativePath(world.handle, normalized);
  const hostPath = path.resolve(root, relative);
  if (fs.existsSync(hostPath)) {
    const realRoot = await fs.promises.realpath(root);
    const real = await fs.promises.realpath(hostPath);
    if (!real.startsWith(realRoot + path.sep)) throw new Error('artifact path escapes world');
    const stat = await fs.promises.stat(real);
    if (!stat.isFile()) throw new Error('review artifact must be a file');
    if (stat.size > MAX_REVIEW_ARTIFACT_BYTES) throw new Error('artifact exceeds 100 MiB');
  }
  // A remote world has no host path to stat: one byte past the cap tells a
  // larger artifact apart without loading it whole.
  const data = await readWorldFilePrefix(world, relative, MAX_REVIEW_ARTIFACT_BYTES + 1);
  if (data.length > MAX_REVIEW_ARTIFACT_BYTES) throw new Error('artifact exceeds 100 MiB');
  const sha256 = hash(data);
  const id = `review-${hash(`${taskId}\0${target}\0${sha256}`)}`;
  if (await store.getPromotedArtifact(id)) return id;
  // Retries share the logical artifact identity, but never the upload key:
  // cleanup of one failed attempt must not erase another attempt's object.
  const uploadId = `artifact:${crypto.randomUUID()}`;
  const objectKey = `artifacts/${organizationId}/${project.id}/${taskId}/${id}/${uploadId.slice(9)}`;
  const name = path.posix.basename(normalized);
  const mediaType = ARTIFACT_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
  // The saved copy of an MP4/MOV has its index first, so a player shows the
  // duration and seeks from the first bytes; `id` still names the agent's bytes.
  const saved = savedMediaBytes(data, mediaType);
  const managed = (await store.listStorageLocations(organizationId)).find((location) => location.kind === 'managed');
  if (managed) (await store.reserveStorageUpload(uploadId, organizationId, managed.id,
    saved.length, Date.now() + 60 * 60_000));
  try {
    await objects.put(objectKey, saved, mediaType);
    await store.transaction(async () => {
      // The task's row: its deletion, and another publish of this artifact, wait.
      await store.lockTask(taskId);
      if (!(await store.getTask(taskId))) throw new Error('review artifact task was deleted during upload');
      if (!(await store.getPromotedArtifact(id))) {
        (await store.savePromotedArtifact({ id, organizationId, projectId: project.id,
          taskId, objectKey, sha256: saved === data ? sha256 : hash(saved), bytes: saved.length, mediaType, name, createdAt: Date.now() }));
        (await store.recordUsage({ id: `usage:artifact:${id}`, organizationId,
          projectId: project.id, taskId, worldId: world.handle.id, provider: 'managed-object-store',
          kind: 'resource.storage', quantity: saved.length, unit: 'byte', costMicros: 0, fundingSource: 'managed',
          startedAt: Date.now(), endedAt: Date.now(), metadata: { artifactId: id, mediaType } }));
      }
    });
  } finally {
    if ((await store.getPromotedArtifact(id))?.objectKey !== objectKey)
      await objects.delete(objectKey).catch(() => {});
    if (managed) (await store.releaseStorageUpload(uploadId));
  }
  return id;
}

/**
 * Delete saved copies a task no longer shows: each of `ids` (review artifacts
 * of `taskId`) that neither its Review (its index of saved copies) nor any of
 * its Status items' attachments names. Under the card's lock and the index's,
 * so a copy another item or the Review takes up meanwhile is kept.
 */
export async function releaseReviewArtifacts(store: Store, objects: ObjectStore | undefined, taskId: string, ids: Iterable<string>): Promise<string[]> {
  const candidates = [...new Set(ids)].filter((id) => id.startsWith('review-'));
  if (!candidates.length) return [];
  const released = await store.transaction(async () => {
    await store.lock(`task-todos:${taskId}`);
    await store.lock(`kv:${indexKey(taskId)}`);
    const kept = new Set(Object.values(JSON.parse((await store.kvGet(indexKey(taskId))) ?? '{}') as Record<string, string>));
    // A public link keeps the copy it shows (wiki features/share-review-info), indexed by it.
    const shared = `review-share-index:${taskId}:file:`;
    for (const entry of await store.kvEntries(shared)) kept.add(entry.key.slice(shared.length));
    for (const row of await store.todoRows(taskId))
      for (const attachment of row.attachments ?? []) if (attachment.kind === 'open' && attachment.artifact) kept.add(attachment.artifact);
    const gone = [];
    for (const id of candidates) {
      if (kept.has(id)) continue;
      const artifact = await store.getPromotedArtifact(id);
      if (artifact?.taskId !== taskId) continue;
      await store.deletePromotedArtifact(id);
      gone.push(artifact);
    }
    return gone;
  });
  for (const artifact of released) await objects?.delete(artifact.objectKey).catch(() => undefined);
  return released.map((artifact) => artifact.id);
}

/** Whether a saved copy is one the task shows now: in its Review, or attached to a Status item. */
export async function artifactShownByTask(store: Store, taskId: string, id: string): Promise<boolean> {
  if (Object.values(JSON.parse((await store.kvGet(indexKey(taskId))) ?? '{}') as Record<string, string>).includes(id)) return true;
  for (const row of await store.todoRows(taskId))
    if ((row.attachments ?? []).some((attachment) => attachment.kind === 'open' && attachment.artifact === id)) return true;
  return false;
}

/** Snapshot the published file bytes without rewriting agent-authored targets.
 * The index keeps existing task-scoped links valid after the world is released.
 * Retry identities include content, so repeated publication doesn't bill twice. */
export async function preserveReviewArtifacts(store: Store, objects: ObjectStore, world: World,
  taskId: string, info: ReviewInfo | undefined, onlyMissing = false): Promise<void> {
  const targets = [...new Set((info?.actions ?? []).filter((a) => a.kind === 'open')
    .map((a) => String(a.target ?? '')).filter((target) => target && !isWebTarget(target)))];
  if (!targets.length) return;
  const task = (await store.getTask(taskId));
  const project = task && (await store.getProject(task.projectId));
  if (!project?.organizationId) throw new Error('review artifact task has no organization');
  const index: Record<string, string> = {};
  for (const target of targets) {
    if (onlyMissing && (await savedReviewArtifact(store, taskId, target))) continue;
    index[hash(target)] = await snapshotReviewArtifact(store, objects, world, taskId, target, project.organizationId);
  }
  // Publish pointers only after every attachment is durable.
  await store.transaction(async () => {
    await store.lock(`kv:${indexKey(taskId)}`);
    await store.kvSet(indexKey(taskId), JSON.stringify({
      ...JSON.parse((await store.kvGet(indexKey(taskId))) ?? '{}'), ...index,
    }));
  });
}
