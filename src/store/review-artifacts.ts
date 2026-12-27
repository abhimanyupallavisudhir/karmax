import * as __asyncCollections from '../util/async-collections.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ReviewAction, ReviewInfo, TaskView } from '../domain/types.js';
import { worldWorkingRelativePath, type World } from '../world/types.js';
import { readWorldFilePrefix } from '../world/file-prefix.js';
import type { Store } from './db.js';
import type { ObjectStore } from './objects.js';
import { ARTIFACT_MIME } from './artifact-mime.js';
import { savedMediaBytes } from './mp4-faststart.js';

export const MAX_REVIEW_ARTIFACT_BYTES = 100 * 1024 * 1024;
const indexKey = (taskId: string) => `review-artifacts:${taskId}`;
/** The saved copies a task's asks show (wiki features/task-status § Evidence on an ask): never released. */
const askHoldsKey = (taskId: string) => `ask-artifacts:${taskId}`;
const askHolds = async (store: Pick<Store, 'kvGet'>, taskId: string) => JSON.parse((await store.kvGet(askHoldsKey(taskId))) ?? '[]') as string[];

/**
 * Record saved copies as shown by the task's asks. A question keeps its
 * evidence after it is answered, replaced or withdrawn (its history), so these
 * are kept for the task's life: no Status item or Review change releases them.
 */
export async function holdAskArtifacts(store: Store, taskId: string, ids: Iterable<string>): Promise<void> {
  const add = [...new Set(ids)].filter((id) => id.startsWith('review-'));
  if (!add.length) return;
  await store.transaction(async () => {
    await store.lock(`kv:${askHoldsKey(taskId)}`);
    const held = new Set(await askHolds(store, taskId));
    if (add.every((id) => held.has(id))) return;
    for (const id of add) held.add(id);
    await store.kvSet(askHoldsKey(taskId), JSON.stringify([...held]));
  });
}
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
 * At most `maxBytes` of a file of a world, named as an agent names it (a path
 * relative to its working directory, or absolute inside the world): never a
 * path outside it, a link out of it, or anything but a regular file. Throws
 * "over <n> MiB" past `maxBytes`.
 */
export async function readWorldTarget(world: World, target: string, maxBytes: number): Promise<Buffer> {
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
    if (stat.size > maxBytes) throw new Error(`over ${maxBytes / 1024 / 1024} MiB`);
  }
  // A remote world has no host path to stat: one byte past the cap tells a
  // larger artifact apart without loading it whole.
  const data = await readWorldFilePrefix(world, relative, maxBytes + 1);
  if (data.length > maxBytes) throw new Error(`over ${maxBytes / 1024 / 1024} MiB`);
  return data;
}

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
  const data = await readWorldTarget(world, target, MAX_REVIEW_ARTIFACT_BYTES);
  return saveArtifactBytes(store, objects, taskId, target, data, { organizationId, worldId: world.handle.id });
}

/**
 * Save bytes as a task's review artifact named `target` (a world path, or a
 * web address whose copy a form shows): content-derived id, the storage
 * reservation and usage record of every saved copy.
 */
export async function saveArtifactBytes(store: Store, objects: ObjectStore, taskId: string, target: string, data: Buffer,
  options: { organizationId?: string; worldId?: string; name?: string; mediaType?: string } = {}): Promise<string> {
  const task = (await store.getTask(taskId));
  const project = task && (await store.getProject(task.projectId));
  if (!project?.organizationId) throw new Error('review artifact task has no organization');
  const organizationId = options.organizationId ?? project.organizationId;
  const normalized = target.replace(/\\/g, '/');
  const sha256 = hash(data);
  const id = `review-${hash(`${taskId}\0${target}\0${sha256}`)}`;
  if (await store.getPromotedArtifact(id)) return id;
  // Retries share the logical artifact identity, but never the upload key:
  // cleanup of one failed attempt must not erase another attempt's object.
  const uploadId = `artifact:${crypto.randomUUID()}`;
  const objectKey = `artifacts/${organizationId}/${project.id}/${taskId}/${id}/${uploadId.slice(9)}`;
  const name = options.name ?? path.posix.basename(normalized);
  const mediaType = options.mediaType ?? ARTIFACT_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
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
          projectId: project.id, taskId, ...(options.worldId ? { worldId: options.worldId } : {}), provider: 'managed-object-store',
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
    // An ask shows its evidence for good (holdAskArtifacts); the same bytes attached elsewhere share its copy.
    for (const id of await askHolds(store, taskId)) kept.add(id);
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

/** Whether a saved copy is one the task shows now: in its Review, attached to a Status item, or to an ask. */
export async function artifactShownByTask(store: Store, taskId: string, id: string): Promise<boolean> {
  if (Object.values(JSON.parse((await store.kvGet(indexKey(taskId))) ?? '{}') as Record<string, string>).includes(id)) return true;
  if ((await askHolds(store, taskId)).includes(id)) return true;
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

// ─── Artifacts: what changed, per artifact (wiki features/task-status § Artifacts) ───
// A task's review info, as its Status card's Artifacts, is seen per artifact and per
// person. An artifact is new again only when the agent changes that one: a file
// saved with new bytes, or a new label, target or command. Each is recorded with a
// fingerprint of what a reader sees of it and when that last changed.

const changesKey = (taskId: string) => `review-artifact-changes:${taskId}`;
/** Each artifact's fingerprint and when it last changed, by artifactKey. */
export type ArtifactChanges = Record<string, { fp: string; at: number }>;

type ArtifactAction = Pick<ReviewAction, 'kind' | 'label' | 'target' | 'command' | 'server' | 'openUrls' | 'artifact'>;

/** Whether a Review action is an artifact (a file or page to open, a command to run), not a payment's buttons. */
export const isArtifactAction = (action: Pick<ReviewAction, 'kind'>) => action.kind === 'open' || action.kind === 'run';

/** An artifact's stable key: what makes create_review_info replace it (the same open target, the same run label). */
export const artifactKey = (action: ArtifactAction) =>
  `${action.kind === 'open' ? 'o' : 'r'}${hash(action.kind === 'open' ? String(action.target ?? '') : String(action.label ?? '')).slice(0, 20)}`;

/** What a reader sees of an artifact: its saved copy names its bytes. */
const artifactFingerprint = (action: ArtifactAction) => hash(JSON.stringify(action.kind === 'open'
  ? ['open', action.label ?? '', action.target ?? '', action.artifact ?? '']
  : ['run', action.label ?? '', action.command ?? '', !!action.server, action.openUrls ?? []]));

export async function readArtifactChanges(store: Pick<Store, 'kvGetAsync'>, taskId: string): Promise<ArtifactChanges> {
  try { return JSON.parse((await store.kvGetAsync(changesKey(taskId))) ?? '{}') as ArtifactChanges; } catch { return {}; }
}

/**
 * Record what changed among a task's artifacts, after its review info was set
 * (and its files saved): an artifact whose fingerprint differs from the one
 * recorded changed now. One never recorded changed now if the agent attached
 * it in this call (`supplied`), else it is from before records were kept and
 * counts as seen by everyone (at 0), so no task's old artifacts turn new.
 */
export async function recordArtifactChanges(store: Store, taskId: string, info: ReviewInfo | undefined,
  supplied: ReadonlyArray<Pick<ReviewAction, 'kind' | 'label' | 'target'>> = [], now = Date.now()): Promise<void> {
  const actions = (info?.actions ?? []).filter(isArtifactAction);
  if (!actions.length) return;
  const index = JSON.parse((await store.kvGet(indexKey(taskId))) ?? '{}') as Record<string, string>;
  const shown = actions.map((action) => {
    const artifact = action.kind === 'open' && action.target ? index[reviewTargetKey(action.target)] : undefined;
    return { ...action, ...(artifact ? { artifact } : {}) };
  });
  const fresh = new Set(supplied.filter(isArtifactAction).map((action) => artifactKey(action)));
  await store.transaction(async () => {
    await store.lock(`kv:${changesKey(taskId)}`);
    const changes = JSON.parse((await store.kvGet(changesKey(taskId))) ?? '{}') as ArtifactChanges;
    let changed = false;
    for (const action of shown) {
      const key = artifactKey(action);
      const fp = artifactFingerprint(action);
      const was = changes[key];
      if (was?.fp === fp) continue;
      changes[key] = { fp, at: was || fresh.has(key) ? now : 0 };
      changed = true;
    }
    if (changed) await store.kvSet(changesKey(taskId), JSON.stringify(changes));
  });
}
