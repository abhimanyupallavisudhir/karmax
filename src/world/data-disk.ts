import type { DataDiskNeed } from '../domain/computer-limits.js';
import { credentialResource, snapshotResource } from '../domain/resource-drivers.js';
import { choosableResource, dataChoiceOf, onDemandChoice } from '../domain/task-data.js';
import type { ResourceAttachment, ResourceRevision } from '../domain/types.js';
import type { Store } from '../store/db.js';
import type { Parts, StoredRef } from './restic-engine.js';

/** The part of a resource's top-level files (restic-engine.ts ROOT_PART). */
const ROOT_PART = '.';

/**
 * The disk a world needs for the project data its setup restores (wiki
 * features/resource-storage, *World setup*).
 *
 * Setup restores every resource's version in full before the agent starts
 * (resources.ts `materialize`), but what is on demand for the task. A computer whose disk cannot hold it fills up
 * mid-restore, and then nothing in the world can even record how it ended:
 * rw-data #8 (tavya-error 3b4ed193f5ec0941, 2026-11-20) restored 31.3 GB into
 * an E2B sandbox (22 GB of disk at most), each of three attempts filled the
 * disk after ~4 min, and the restore job, unable to write its exit record,
 * looked lost — "the sandbox was restarted" — until it went to a person.
 *
 * So the size of what is restored is known before any machine is made: "Any"
 * passes over an account whose disks can't hold it, a named provider that
 * can't is refused at once (`computer-unfit`), and the machine made is asked
 * for a disk that holds it (computer-limits.ts `diskHolding`).
 */

/** Restored data takes more than its bytes: every file rounds up to whole
 * blocks (168k files there), and restic writes beside what it replaces. */
const DATA_SLACK = 1.1;
/** Room beside the data: the checkouts, the agent's tools and its own work. */
const DATA_ROOM_GB = 5;

/** The disk (GB of 2^30 bytes) that holds `bytes` of data with room to work. */
export function dataDiskGb(bytes: number): number {
  return Math.ceil((bytes * DATA_SLACK) / 2 ** 30) + DATA_ROOM_GB;
}

/** A resource whose world gets its listing and fetches its parts itself
 * (`tavya-data`), rather than all of it at setup. */
export function onDemandResource(attachment: ResourceAttachment): boolean {
  return Boolean(attachment.onDemand) && snapshotResource(attachment.driver) && attachment.target.kind === 'path'
    && attachment.source.shape !== 'file';
}

/** Exact sizes where a caller can ask the repository (world setup): a
 * version's parts (splitting one saved whole), and the bytes of paths inside
 * a part. Without them a part's size, else the whole version's, stands in. */
export interface DataSizer {
  parts(attachment: ResourceAttachment, revision: ResourceRevision): Promise<Parts | undefined>;
  pathBytes(attachment: ResourceAttachment, revision: ResourceRevision, part: string, paths: string[]): Promise<number>;
}

/**
 * A project's top-level data made by Files (wiki features/project-files): the
 * folder resource at the root of its worlds, marked `source.topLevel` when
 * Files makes it. Its project's worlds always give each checkout a folder of
 * its own (`layout: 'nested'`), one repository too, so no repository is ever
 * checked out where that data lives. A root resource made otherwise (in
 * Settings) keeps whatever layout its worlds had.
 */
export function filesTopLevelData(attachment: Pick<ResourceAttachment, 'enabled' | 'source' | 'target'>): boolean {
  return attachment.enabled !== false && attachment.source.topLevel === true && attachment.target.kind === 'path'
    && attachment.target.repository === undefined && !attachment.target.path.replace(/^\.\/?/, '').replace(/\/+$/, '');
}

/** Whether a new world of `projectId` gives every checkout its own folder because of {@link filesTopLevelData}. */
export async function nestsCheckouts(store: Pick<Store, 'listResourceAttachments'>, projectId: string): Promise<boolean> {
  return (await store.listResourceAttachments(projectId)).some(filesTopLevelData);
}

/**
 * What a new world of `projectId` restores at setup, as `materialize` chooses
 * it: every data resource whole, at the version `revisions` names (a
 * sub-task's parent's, a fork's, a checkpoint's), else its current one; of a
 * resource on demand (by its setting or the task's `data` choice) only what
 * the task held when it last parked, else what it chose. Undefined when it
 * restores nothing.
 */
export async function setupDataNeed(store: Pick<Store, 'listResourceAttachments' | 'getResourceRevision'> & Partial<Pick<Store, 'getTask' | 'kvGet'>>,
  projectId: string, revisions: Record<string, string | undefined> = {}, options: { taskId?: string; sizer?: DataSizer } = {})
  : Promise<DataDiskNeed | undefined> {
  const params = options.taskId && store.getTask ? (await store.getTask(options.taskId))?.params as Record<string, unknown> | undefined : undefined;
  let bytes = 0;
  for (const attachment of await store.listResourceAttachments(projectId)) {
    if (!snapshotResource(attachment) || credentialResource(attachment)) continue;
    const revisionId = Object.prototype.hasOwnProperty.call(revisions, attachment.id) ? revisions[attachment.id] : attachment.currentRevisionId;
    const revision = revisionId ? await store.getResourceRevision(revisionId) : undefined;
    if (!revision) continue;
    const whole = Math.max(0, Number(revision.bytes) || 0);
    const choice = choosableResource(attachment) ? dataChoiceOf(params, attachment.id) : undefined;
    if (!onDemandResource(attachment) && !onDemandChoice(choice)) { bytes += whole; continue; }
    const wanted = (await heldBefore(store, options.taskId, attachment.id))
      ?? (choice === 'all' ? undefined : Array.isArray(choice) ? choice : []);
    if (wanted?.length === 0) continue;
    const parts = storedParts(revision) ?? await options.sizer?.parts(attachment, revision).catch(() => undefined);
    if (!parts || !wanted) { bytes += whole; continue; }
    const inPart = new Map<string, string[]>();
    for (const entry of wanted) {
      if (parts[entry]) { bytes += parts[entry]!.bytes; continue; }
      const part = entry.startsWith('./') || !entry.includes('/') ? ROOT_PART : entry.slice(0, entry.indexOf('/'));
      if (parts[part]) inPart.set(part, [...(inPart.get(part) ?? []), entry.startsWith('./') ? entry.slice(2) : entry]);
    }
    for (const [part, paths] of inPart) {
      if (wanted.includes(part)) continue;
      bytes += options.sizer ? await options.sizer.pathBytes(attachment, revision, part, paths).catch(() => parts[part]!.bytes) : parts[part]!.bytes;
    }
  }
  return bytes > 0 ? { bytes, diskGb: dataDiskGb(bytes) } : undefined;
}

/** A version's parts, when it is saved in parts. */
function storedParts(revision: ResourceRevision): Parts | undefined {
  try { return (JSON.parse(revision.sealedRef) as StoredRef).parts; } catch { return undefined; }
}

/** What a task held of a resource when it last parked (undefined: no record). */
async function heldBefore(store: Partial<Pick<Store, 'kvGet'>>, taskId: string | undefined, attachmentId: string): Promise<string[] | undefined> {
  if (!taskId || !store.kvGet) return undefined;
  const recorded = await store.kvGet(`resource-fetched:${taskId}:${attachmentId}`);
  if (recorded === undefined || recorded === null) return undefined;
  try { const value = JSON.parse(recorded); return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []; }
  catch { return []; }
}
