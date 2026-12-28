import { phase } from '../util/phases.js';
import { parseProjectFileRefs } from '../domain/project-file-ref.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { dataSize, setupPhase, setupProgress } from './setup-log.js';
import { ProviderOutage } from '../agent/limits.js';
import { transferResourceChunk } from './resource-transfer.js';
import { forEachConcurrent } from '../util/async-batch.js';
import { timed } from '../timing/index.js';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@temporalio/client';
import type { CredentialBroker } from '../autonomy/broker.js';
import { organizationScope } from '../autonomy/vault-keys.js';
import type { IgnoredResourceInventory, Project, ResourceAttachment, ResourceAccess, ResourceCandidate,
  PullRequestData, ResourceChangeSummary, ResourceLease, ResourcePublishPolicy, ResourceRevision, ResourceTarget, WorldLocation, FileActivityChange, FileActivityInput } from '../domain/types.js';
import type { ObjectStore } from '../store/objects.js';
import type { StorageLocationService } from '../store/storage-locations.js';
import type { Store } from '../store/db.js';
import { newId } from '../util/id.js';
import type { ExecOptions, ExecResult, World, WorldHandle, WorldHttpRequest, WorldHttpResponse,
  WorldOpenOptions, WorldProcess, WorldProcessSpec, WorldPty, WorldPtySpec } from './types.js';
import { WorldNotRunningError, isRemoteWorldKind, worldLocationPath, worldRelativePath, worldRepos, worldWorkingDirectory, worldWorkingRelativePath } from './types.js';
import { dotenvSecretName, renderDotenv } from '../domain/dotenv.js';
import type { WorldRegistry } from './registry.js';
import { QRY_RESOURCE_PUBLISH, RESOURCE_PUBLISH_COORDINATOR_WORKFLOW, SIG_CANCEL_RESOURCE_PUBLISH,
  SIG_ENQUEUE_RESOURCE_PUBLISH, SIG_RELEASE_RESOURCE_PUBLISH,
  resourcePublishCoordinatorId } from '../coordinators/names.js';
import type { ResourcePublishView } from '../coordinators/resource-publish.js';
import { credentialResource, resourceSecretHandle, snapshotResource } from '../domain/resource-drivers.js';
import { VaultItems, itemHandle, type VaultFieldName } from '../autonomy/vault-items.js';
import { handleRef, recordSecretRefs } from '../autonomy/task-secrets.js';
import { ensureWorldExcluded } from './secret-exclude.js';
import { dataFilledDisk, ComputerUnfit } from '../domain/computer-limits.js';
import { checkWorldDisk, describeDisk, diskWasFull, isDiskFullMessage } from './disk.js';
import { filesTopLevelData, onDemandResource, type DataSizer } from './data-disk.js';
import { choosableResource, dataChoiceOf, onDemandChoice, type DataChoice } from '../domain/task-data.js';
import { expandPath } from '../util/expand.js';
import { managedRepoPath } from './worktree.js';
import { screenEnvironment, type SkippedEnv } from '../util/work-env.js';
import { CHUNK_BYTES, chunkObjectKey, openCompressed, openDeterministic, openRandom,
  organizationKey, organizationKeyHandle, sha256 } from './chunk-store.js';
import { REPOSITORY_ROUTE, RepositoryTokens, ResourceRepositoryServer, parseRepositoryName } from './resource-repository.js';
import { PRUNE_POLICY, pruneDecision, worthBytes } from './restic-prune-policy.js';
import type { RepositoryPruneState } from '../store/repository-prunes.js';
import { EditRefused, nativeReads, type FileEdit, type NativeRepository } from './restic-native/index.js';
import { trashExits } from '../store/file-trash.js';
import { UploadError } from './resumable-uploads.js';
import { attachmentHasUploads, deleteFileUpload, expiredFileUploads, type FileUploadRow } from '../store/file-uploads.js';
import { NativeWriteUnavailable } from './native-write.js';
import { RESTIC_ENGINE, ROOT_PART, ResticResources, isParted, isPartsCapture, partsTotals, resticRef, storedRef, validPartName, type Parts, type PartsCapture,
  type ChangeSet, type Repository, type ResticCapture, type ResticPlace, type ResticProgress } from './restic-engine.js';
import { ResourceEdge } from './resource-edge.js';
import { pullRequestOf } from '../domain/pull-requests.js';
import { ResourceConflictError } from './resource-conflict.js';
import { changesFromDiff, validActor, type FileActivityVia } from '../domain/file-activity.js';
import { checkpointStale } from './checkpoint-staleness.js';
import { changedSince, compareManifestsScript, manifestPath, onlyPutBack, parseStamp, partStampKey, stampCopy, stampKey, type CopyChanges } from './resource-stamp.js';
import { clearUndo, insideCopy, readUndo, writeUndo, type MergeUndo } from './resource-merge-undo.js';
import type { SetupTime } from './setup-clock.js';
import { applyMerged, clearMerge, conflictKind, mergeFiles, type FileMerge } from './resource-file-merge.js';
import { policyFor, readPolicies, type PolicyRule } from './resource-policy.js';
import { fetchedEntry, installTool, mergeParts, otherPlaces, ownEntries, partChanges, partialParts, readFetched, readFetchedEntries, readGrant, readManifest,
  parsePartStamps, readPartStamps, removeGrants, restorePartial, saveParts, topLevel, worldPlaces, writeFetched, writeGrant, writeManifest,
  type OtherPlaces, type PartStamps } from './resource-on-demand.js';

const COPY_GLOB_SECRET_BYTES = 64 * 1024;
const PACK_BYTES = CHUNK_BYTES;

/** A file is its own chunks, or (version 2, when small) a slice of a shared pack. */
type SnapshotEntry = { path: string; bytes: number; sha256: string } & ({ chunks: string[] } | { pack: number; offset: number });
/** Version 3 adds per-capture keys: `keyed` names the key of every object not
 * under the organization key, and `keys` holds those keys, sealed with the
 * manifest under the organization key (wiki planned/direct-resource-uploads). */
interface SnapshotManifest { version: 1 | 2 | 3; attachmentId: string; files: SnapshotEntry[]; packs?: string[];
  keys?: Record<string, CaptureKey>; keyed?: Record<string, string>; rootDigest: string; bytes: number }
/** A key a world held while capturing, and the task it was made for. */
interface CaptureKey { key: string; task?: string }
interface SnapshotRef { objectKey: string; sha256: string; storageLocationId?: string }
/** A file for an import: an upload or a copied-over setting. */
export interface SnapshotInputFile { path: string; data: Buffer | AsyncIterable<Buffer>; bytes?: number }
export interface SnapshotVerification {
  status: 'complete' | 'partial' | 'failed';
  manifestVerified: boolean;
  rootDigest?: string;
  totalFiles?: number;
  totalBytes?: number;
  offset: number;
  nextOffset?: number;
  verifiedFiles: number;
  verifiedBytes: number;
  files: Array<{ path: string; bytes: number; sha256: string }>;
  issue?: 'unreadable-or-corrupt' | 'byte-limit' | 'invalid-offset';
}
const VERIFY_MAX_BYTES = 256 * 1024 * 1024;

export interface CopyGlobsMigrationResult {
  environmentSecrets: string[];
  fileSecrets: string[];
  data: string[];
  reused: string[];
  skipped: string[];
}

export interface ProposedResourceCandidate {
  candidate: ResourceCandidate;
  attachment: ResourceAttachment;
  revision?: ResourceRevision;
}

/** A candidate that no retry can stage: its world or path is gone. */
class UnstageableCandidate extends Error {}

export { ResourceConflictError };

/** A publication that keeps meeting newer ones gives up after this many merges. */
const PUBLISH_ATTEMPTS = 3;
/** Upkeep adds fast keys to older repositories for this long per run (one
 * core, ~0.5 s each: ~550 an hour). */
const FAST_KEYS_PER_RUN_MS = 5 * 60_000;
/** On this host each restic takes cores the app serves everyone with. */
const HOST_RESTORES_AT_ONCE = 2;

async function failLeases(store: Store, entries: Array<{ lease: { id: string } }>): Promise<void> {
  for (const { lease } of entries) (await store.updateResourceLease(lease.id, 'failed'));
}

interface ChangeCount { added: number; modified: number; deleted: number;
  /** Parts of a copy saved in parts that its world does not hold (or holds
   * only in part), whose newer snapshots came in without their files being
   * compared: their files are not on its disk to count. */
  unheldParts?: number }
/** What a sub-task's delivery brought into its parent's world, or the files that conflict. */
export interface ResourceRefresh extends ChangeCount { attachmentId: string; name: string; path: string; revisionId: string; conflicts?: string[];
  /** How the agent combines the conflicting files. */ guide?: string;
  /** The same conflict as the agent was last told of: nothing new to say. */ again?: true }

/** A sub-task's output waiting for its parent's world (kv `resource-delivery:<parent>:<attachment>:<sub-task>`):
 * its changes to a fork, relative to `baseRevisionId`, or a proposed output. */
interface Delivery { kind: 'fork' | 'candidate'; attachmentId: string; fromTaskId: string; revisionId?: string; baseRevisionId?: string; candidateId?: string }
function parseDelivery(value: string | undefined): Delivery | undefined {
  try { return value ? JSON.parse(value) as Delivery : undefined; } catch { return undefined; }
}

export interface RestoreOptions { signal?: AbortSignal }

/** A writable resource's world copy, saved, with what it changes. No
 * `capture` when the copy's stamp shows it is still the version it forked
 * (resource-stamp.ts): nothing was saved, and nothing changed. */
interface Inspection { summary: ResourceChangeSummary; repository: Repository; capture?: ResticCapture | PartsCapture }
/** Changes to a version, without which resource and version they are to. */
type Changes = Omit<ResourceChangeSummary, 'attachmentId' | 'baseRevisionId'>;
/** What a world's copy changes, kept under kv `resource-changes:<task>:<attachment>`
 * for Review to read: between two saved versions (`copy` against `base`), so
 * it holds for exactly those. Neither: not measured yet, or it failed (`error`). */
interface MeasuredChanges { base?: string; copy?: string; summary?: ResourceChangeSummary; error?: string }
function changesKey(taskId: string, attachmentId: string): string { return `resource-changes:${taskId}:${attachmentId}`; }
/** A copy Review decides on. With neither `summary` nor `error` it was not
 * inspected: it may have changed, so it is listed. */
export interface ReviewedCopy { resource: ResourceAttachment; summary?: ResourceChangeSummary; error?: string }

/** A resource whose world copies Review decides on: one that changed is
 * published once confirmed, unless excluded. */
export function reviewedResource(resource: ResourceAttachment): boolean {
  return isSnapshotDriver(resource.driver) && resource.publish === 'review' && resource.access === 'write'
    && resource.isolation === 'fork' && resource.target.kind === 'path';
}
/** Whether a copy has changes to decide on, and to publish: files whose
 * content differs (never their times or modes) that this task has not
 * published already. The one rule for what Review lists and Confirm publishes. */
export function changesToPublish(summary: ResourceChangeSummary): boolean {
  return !summary.promoted && !noChanges(summary);
}
function noChanges(changes: Changes): boolean { return changes.added + changes.modified + changes.deleted === 0; }
const NO_CHANGES: Readonly<Changes> = Object.freeze({ added: 0, modified: 0, deleted: 0, bytes: 0, changedPaths: [] });

function savedCapture(inspection: Inspection): ResticCapture | PartsCapture {
  if (!inspection.capture) throw new Error('an unchanged copy has nothing to publish');
  return inspection.capture;
}
/** Progress and cancellation for a long resource save. */
export interface ResourceWork { checkContinue?: () => Promise<void>; onProgress?: (progress: StagingProgress) => void;
  /** A file this task and a newer version (or a sub-task) changed differently
   *  keeps this task's version, instead of refusing to publish. */
  keepOwn?: boolean }

/** How far staging is through one candidate (`index` of `count`). */
export interface StagingProgress { path: string; index: number; count: number; files: number; totalFiles: number; bytes: number; totalBytes: number }
/** How far a save of one resource has got. */
export type ResourceSaveProgress = Omit<StagingProgress, 'index' | 'count'>;
/** How far bringing data into a world has got: saving its copy, or restoring what comes in. */
export interface SyncProgress extends ResourceSaveProgress { phase: 'save' | 'restore' | 'merge' }
/** Bringing sub-tasks' or newer published data into a world. `verify`
 * compares contents, never trusting a copy's manifest (wiki
 * features/resource-storage § Fast sync): the escape hatch. */
export interface SyncWork { checkContinue?: () => Promise<void>; onProgress?: (progress: SyncProgress) => void; verify?: boolean }

/** Whether merges may trust a copy's manifest (KARMAX_RESOURCE_FAST_SYNC=0 turns it off). */
export function fastSync(): boolean { return process.env.KARMAX_RESOURCE_FAST_SYNC !== '0'; }
/** Room left free on a world's disk after bringing data in. */
const SYNC_HEADROOM_BYTES = 1024 ** 3;
const NO_CHANGES_SET = (): ChangeSet => ({ files: new Map(), removedDirectories: [], addedDirectories: [] });

/** Too little disk for the data coming in: nothing was brought in, and
 * retrying cannot help until there is more room. */
export class SyncNoRoomError extends Error {
  constructor(label: string, neededBytes: number, freeBytes: number) {
    super(`${label}: bringing in ${size(neededBytes)} needs more room than the ${size(freeBytes)} free on this computer's disk. Nothing was brought in; give the task a bigger disk, or free space.`);
    this.name = 'SyncNoRoomError';
  }
}
function size(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 10 ? `${Math.round(gb)} GB` : gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}
/** Whether a failure bringing data in would only recur on retry: no room on the disk. */
export function syncCannotRetry(error: unknown): boolean {
  return error instanceof SyncNoRoomError || isDiskFullMessage(error instanceof Error ? error.message : String(error));
}

export interface StagedResourceCandidates {
  staged: string[];
  failed: Array<{ candidateId: string; sourcePath?: string; error: string }>;
}

/** Resource versions saved before restic (`object-snapshot@1`): read,
 * verified and deleted here until convertLegacyRevisions has moved them into
 * restic repositories; nothing writes them any more. */
export interface SnapshotEngine {
  readonly id: string;
  /** Release what an interrupted pre-restic capture of this attachment saved. */
  abandonProgress?(attachment: ResourceAttachment): Promise<void>;
  restore(revision: ResourceRevision, write: (path: string, data: Buffer, offset: number) => Promise<void>,
    options?: RestoreOptions): Promise<void>;
  manifest(revision: ResourceRevision): Promise<SnapshotManifest>;
  verify?(revision: ResourceRevision, offset: number, limit: number): Promise<SnapshotVerification>;
  /** `owner` releases a capture whose attachment row is already gone. */
  delete?(revision: ResourceRevision, owner?: ResourceAttachment): Promise<void>;
}

/** The pre-restic engine: tenant-keyed, encrypted content-addressed chunks over
 * the configured object store, described by a sealed manifest per revision. */
export class ObjectSnapshotEngine implements SnapshotEngine {
  readonly id = 'object-snapshot@1';
  constructor(private objects: ObjectStore, private broker: CredentialBroker,
    private storageLocations?: StorageLocationService) {}

  async objectStoreForAttachment(attachment: ResourceAttachment): Promise<ObjectStore> {
    const id = (await this.storageLocations?.requireForOrganization(attachment.organizationId, attachment.storageLocationId))?.id
      ?? attachment.storageLocationId;
    return id && this.storageLocations ? (await this.storageLocations.objectStore(id)) : this.objects;
  }

  /** Release what a capture interrupted before restic held (its kv progress record). */
  async abandonProgress(attachment: ResourceAttachment): Promise<void> {
    if (!this.progressStore) return;
    const held = await takeProgress(this.progressStore, await this.key(attachment.organizationId, false)
      .catch(() => undefined), attachment.id);
    if (!held?.ids.length) return;
    const objects = held.storageLocationId && this.storageLocations
      ? (await this.storageLocations.objectStore(held.storageLocationId)) : this.objects;
    const zero = (await this.chunkAccounting?.release(attachment.organizationId, held.ids)) ?? [];
    await Promise.allSettled(zero.map((chunkId) => objects.delete(chunkObjectKey(attachment.organizationId, chunkId))));
  }

  async restore(revision: ResourceRevision, write: (path: string, data: Buffer, offset: number) => Promise<void>,
    options: RestoreOptions = {}): Promise<void> {
    options.signal?.throwIfAborted();
    const manifest = await this.manifest(revision);
    const relayed = manifest.files;
    // Bound memory and request fan-out. Chunks of each file remain ordered;
    // independent files can transfer together. Settle all writes before cleanup.
    const packs = await this.packReader(revision, manifest);
    await forEachConcurrent(relayed, async file => {
      options.signal?.throwIfAborted();
      let offset = 0;
      let buffered: Buffer[] = [];
      let bytes = 0;
      const flush = async () => {
        options.signal?.throwIfAborted();
        await write(file.path, Buffer.concat(buffered, bytes), offset);
        options.signal?.throwIfAborted();
        offset += bytes; buffered = []; bytes = 0;
      };
      for await (const data of this.readFile(revision, manifest, file, packs)) {
        options.signal?.throwIfAborted();
        buffered.push(data); bytes += data.length;
        if (bytes >= 2 * CHUNK_BYTES) await flush();
      }
      if (buffered.length) await flush();
    }, 4);
  }

  private async *readFile(revision: ResourceRevision, manifest: SnapshotManifest, file: SnapshotEntry,
    packs: (index: number) => Promise<Buffer>): AsyncIterable<Buffer> {
    if ('pack' in file) {
      const data = (await packs(file.pack)).subarray(file.offset, file.offset + file.bytes);
      if (data.length !== file.bytes || sha256(data) !== file.sha256) throw new Error('resource snapshot integrity mismatch');
      yield data;
      return;
    }
    const attachment = (await this.attachmentFor(revision));
    const key = await this.key(attachment.organizationId, false);
    const objects = (await this.objectsForRevision(revision));
    const digest = crypto.createHash('sha256');
    let bytes = 0;
    for (const chunkId of file.chunks) {
      const encrypted = await timed('resource.chunk-read', () => objects.get(chunkObjectKey(attachment.organizationId, chunkId)));
      const data = openDeterministic(objectKey(manifest, key, chunkId), chunkId, encrypted);
      if (data.length !== Math.min(CHUNK_BYTES, file.bytes - bytes))
        throw new Error('resource chunk size mismatch');
      digest.update(data);
      bytes += data.length;
      yield data;
    }
    if (bytes !== file.bytes || digest.digest('hex') !== file.sha256)
      throw new Error('resource snapshot integrity mismatch');
  }

  /** Opens a manifest's packs on demand. Files are in path order and packs were
   * filled in path order, so a few recent packs serve every concurrent reader. */
  private async packReader(revision: ResourceRevision, manifest: SnapshotManifest): Promise<(index: number) => Promise<Buffer>> {
    if (!manifest.packs?.length) return async () => { throw new Error('resource manifest has no packs'); };
    const attachment = (await this.attachmentFor(revision));
    const key = await this.key(attachment.organizationId, false);
    const objects = (await this.objectsForRevision(revision));
    const cached = new Map<string, Promise<Buffer>>();
    return async (index) => {
      const id = manifest.packs![index]!;
      let plain = cached.get(id);
      if (!plain) {
        plain = timed('resource.chunk-read', () => objects.get(chunkObjectKey(attachment.organizationId, id)))
          .then((sealed) => openCompressed(objectKey(manifest, key, id), id, sealed, PACK_BYTES));
        cached.set(id, plain);
        plain.catch(() => cached.delete(id));
        while (cached.size > 8) cached.delete(cached.keys().next().value!);
      }
      return plain;
    };
  }

  async verify(revision: ResourceRevision, offset: number, limit: number): Promise<SnapshotVerification> {
    const result: SnapshotVerification = { status: 'failed', manifestVerified: false, offset,
      verifiedFiles: 0, verifiedBytes: 0, files: [] };
    try {
      const manifest = await this.manifest(revision);
      Object.assign(result, { manifestVerified: true, rootDigest: manifest.rootDigest,
        totalFiles: manifest.files.length, totalBytes: manifest.bytes });
      if (offset > manifest.files.length) return { ...result, issue: 'invalid-offset' };
      const packs = await this.packReader(revision, manifest);
      for (const file of manifest.files.slice(offset, offset + limit)) {
        if (result.verifiedBytes + file.bytes > VERIFY_MAX_BYTES) {
          result.issue = 'byte-limit';
          break;
        }
        // Do not retain plaintext. Exhaustion also checks empty files and the final hash.
        for await (const _data of this.readFile(revision, manifest, file, packs)) { /* checked by engine */ }
        result.files.push({ path: file.path, bytes: file.bytes, sha256: file.sha256 });
        result.verifiedFiles++;
        result.verifiedBytes += file.bytes;
      }
      const end = offset + result.verifiedFiles;
      result.status = offset === 0 && end === manifest.files.length ? 'complete' : 'partial';
      if (end < manifest.files.length) result.nextOffset = end;
    } catch {
      // Object-store exceptions may contain signed URLs, paths or provider response bodies.
      result.status = 'failed';
      result.issue = 'unreadable-or-corrupt';
    }
    return result;
  }

  async manifest(revision: ResourceRevision, owner?: ResourceAttachment): Promise<SnapshotManifest> {
    const attachment = (await this.attachmentFor(revision, owner));
    const ref = JSON.parse(revision.sealedRef) as SnapshotRef;
    if (typeof ref.objectKey !== 'string'
      || !ref.objectKey.startsWith(`resources/${attachment.organizationId}/manifests/${attachment.id}/`)
      || ref.objectKey.includes('..') || (ref.storageLocationId && ref.storageLocationId !== revision.storageLocationId))
      throw new Error('resource reference does not match revision');
    const encrypted = await (await this.objectsForRevision(revision, ref, owner)).get(ref.objectKey);
    if (sha256(encrypted) !== ref.sha256) throw new Error('resource manifest integrity mismatch');
    const manifest = JSON.parse(openRandom(await this.key(attachment.organizationId, false), encrypted).toString('utf8')) as SnapshotManifest;
    if (![1, 2, 3].includes(manifest.version) || manifest.attachmentId !== attachment.id || manifest.rootDigest !== revision.rootDigest)
      throw new Error('resource manifest does not match its revision');
    if (!Array.isArray(manifest.files) || manifest.files.length !== (revision.files ?? manifest.files.length)
      || manifest.bytes !== revision.bytes || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0)
      throw new Error('invalid resource manifest totals');
    const packs = manifest.version >= 2 ? manifest.packs : [];
    const keys = manifest.version === 3 ? manifest.keys : undefined;
    const keyed = manifest.version === 3 ? manifest.keyed : undefined;
    if (manifest.version === 3 && (!keys || typeof keys !== 'object' || !keyed || typeof keyed !== 'object'
      || Object.values(keys).some((value) => typeof value?.key !== 'string' || Buffer.from(value.key, 'base64').length !== 32)
      || Object.entries(keyed).some(([id, keyId]) => !/^[a-f0-9]{64}$/.test(id) || !Object.hasOwn(keys, keyId))))
      throw new Error('invalid resource manifest keys');
    if (!Array.isArray(packs) || packs.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))
      throw new Error('invalid resource manifest packs');
    const paths = new Set<string>();
    let bytes = 0;
    for (const file of manifest.files) {
      if (typeof file.path !== 'string' || file.path.length > 4096 || safePath(file.path) !== file.path
        || paths.has(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 0
        || !/^[a-f0-9]{64}$/.test(file.sha256))
        throw new Error('invalid resource manifest file');
      if ('pack' in file ? !Number.isSafeInteger(file.pack) || !packs[file.pack] || !Number.isSafeInteger(file.offset)
          || file.offset < 0 || file.offset + file.bytes > PACK_BYTES
        : !Array.isArray(file.chunks) || file.chunks.length !== Math.max(1, Math.ceil(file.bytes / CHUNK_BYTES))
          || file.chunks.some((id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))
        throw new Error('invalid resource manifest file');
      paths.add(file.path);
      bytes += file.bytes;
    }
    if (bytes !== manifest.bytes || manifestDigest(manifest.files, manifest.version >= 2 ? packs : undefined, keyed) !== manifest.rootDigest)
      throw new Error('resource manifest tree integrity mismatch');
    return manifest;
  }

  async delete(revision: ResourceRevision, owner?: ResourceAttachment): Promise<void> {
    const attachment = (await this.attachmentFor(revision, owner));
    const manifest = await this.manifest(revision, owner);
    const ref = JSON.parse(revision.sealedRef) as SnapshotRef;
    const objects = (await this.objectsForRevision(revision, ref, owner));
    await objects.delete(ref.objectKey);
    const zero = (await this.chunkAccounting?.release(attachment.organizationId, manifestObjects(manifest))) ?? [];
    for (const chunkId of zero) await objects.delete(chunkObjectKey(attachment.organizationId, chunkId));
  }

  private async attachmentFor(revision: ResourceRevision, owner?: ResourceAttachment): Promise<ResourceAttachment> {
    if (owner?.id === revision.attachmentId) return owner;
    const attachment = (await this.attachmentResolver?.(revision.attachmentId));
    if (!attachment) throw new Error('resource attachment no longer exists');
    return attachment;
  }
  private attachmentResolver?: (id: string) => ResourceAttachment | undefined | Promise<ResourceAttachment | undefined>;
  setAttachmentResolver(resolve: (id: string) => ResourceAttachment | undefined | Promise<ResourceAttachment | undefined>): void { this.attachmentResolver = resolve; }
  private chunkAccounting?: {
    retain(organizationId: string, chunks: Array<{ id: string; bytes: number }>, storageLocationId?: string,
      options?: { enforceQuota?: boolean }): void | Promise<void>;
    release(organizationId: string, chunkIds: string[]): string[] | Promise<string[]>;
  };
  setChunkAccounting(value: NonNullable<ObjectSnapshotEngine['chunkAccounting']>): void { this.chunkAccounting = value; }
  private progressStore?: ProgressStore;
  setProgressStore(value: ProgressStore): void { this.progressStore = value; }

  private async objectsForRevision(revision: ResourceRevision, ref?: SnapshotRef, owner?: ResourceAttachment): Promise<ObjectStore> {
    const locationId = ref?.storageLocationId ?? revision.storageLocationId;
    if (locationId && this.storageLocations)
      (await this.storageLocations.requireForOrganization((await this.attachmentFor(revision, owner)).organizationId, locationId));
    return locationId && this.storageLocations ? (await this.storageLocations.objectStore(locationId)) : this.objects;
  }

  private async key(organizationId: string, create = true): Promise<Buffer> {
    return organizationKey(this.broker, organizationId, create);
  }
}

/** Control-plane resource orchestrator. Workflows carry no credentials and no
 * snapshot refs: create/open activities resolve them immediately around the
 * live provider-owned World. */
/** A workspace pushed onto a version that is no longer the current one. */
export class WorkspaceConflict extends Error {
  readonly status = 409;
  readonly currentRevisionId: string | null;
  constructor(attachment: ResourceAttachment) {
    super(`resource "${attachment.name}" changed since you pulled it; pull first (or overwrite)`);
    this.currentRevisionId = attachment.currentRevisionId ?? null;
  }
}

export { WorldNotRunningError };

interface PendingFileWrite {
  batch: FileEdit[];
  activity: { actor?: string; via?: FileActivityInput['via'] };
  /** Trash items this batch brings back: out of Trash with its version, if the batch applies. */
  restores?: string[];
  resolve(value: { revisionId: string; changes: FileActivityChange[] }): void;
  reject(error: unknown): void;
}

/** Which part of an on-demand version a top-level entry is in (as ResticResources.split cuts them). */
function partOfNode(node: { name: string; type: string }): string {
  return node.type === 'dir' && validPartName(node.name) && node.name !== ROOT_PART ? node.name : ROOT_PART;
}

/** A data version too large to restore on the host to change a file of it. */
export class ResourceTooLargeError extends Error {
  constructor(name: string) { super(`${name} is too large to change here: change it in a task.`); }
}

export class ProjectResourceService {
  private publishLocks = new Map<string, Promise<void>>();
  /** How the work in progress opens worlds (`openingWith`); else the registry. */
  private openers = new AsyncLocalStorage<(handle: WorldHandle) => Promise<World>>();
  /** The restic repositories resources are saved in, and the server restic reaches them at. */
  readonly restic: ResticResources;
  readonly repositoryServer: ResourceRepositoryServer;
  private loopback?: Promise<string>;
  /** Whether saves go through the Cloudflare edge or straight here (resource-edge.ts). */
  readonly edgeRoute?: ResourceEdge;
  /** Derived files (thumbnails, previews; src/platform/derivations.ts): told after a prune, which may have removed the last copy of
   * some content, and when a resource's repositories go — so derived objects go with what they were made of. */
  derivedFiles?: { pruned(repository: string, native: () => Promise<NativeRepository>): Promise<unknown>; removed(repositories: readonly string[]): Promise<unknown>;
    projectRemoved(projectId: string): Promise<unknown> };

  /** `repositories.world` is where a remote sandbox reaches the repositories
   * (the public URL); this host's own restic uses a loopback port. */
  constructor(private store: Store, private worlds: WorldRegistry, private engine: SnapshotEngine,
    private broker: CredentialBroker, private coordinator?: { client: Client; taskQueue: string },
    private storageLocations?: StorageLocationService,
    repositories: { objects?: ObjectStore; world?: (handle: WorldHandle) => string | undefined; cacheDir?: string;
      proxyReads?: boolean;
      /** The repository edge (src/edge): remote worlds reach every repository
       * through it, and it uploads into stores that verify checksums. */
      edge?: () => string | undefined } = {}) {
    // A location must be the organization's own, whatever a row or URL names.
    const locationOf = async (attachment: ResourceAttachment) => (await this.storageLocations?.requireForOrganization(
      attachment.organizationId, attachment.storageLocationId))?.id ?? attachment.storageLocationId;
    const objects = async (attachment: ResourceAttachment, storageLocationId: string | undefined) => {
      if (storageLocationId && this.storageLocations) {
        await this.storageLocations.requireForOrganization(attachment.organizationId, storageLocationId);
        return this.storageLocations.objectStore(storageLocationId);
      }
      const fallback = repositories.objects ?? (engine instanceof ObjectSnapshotEngine ? await engine.objectStoreForAttachment(attachment) : undefined);
      if (!fallback) throw new Error('resource storage is not configured');
      return fallback;
    };
    if (repositories.edge) this.edgeRoute = new ResourceEdge({ store, url: () => repositories.edge?.() });
    const tokens = new RepositoryTokens(broker);
    this.repositoryServer = new ResourceRepositoryServer({ store, tokens, objects, edge: () => !!repositories.edge?.(),
      ...(repositories.proxyReads ? { proxyReads: true } : {}) });
    this.restic = new ResticResources({ store, broker, tokens, locationOf, objects,
      endpoints: { host: () => this.loopbackUrl(),
        // Reads skip the edge: it carries upload bytes and nothing else (RepositoryEndpoints.world).
        world: (handle) => repositories.world?.(handle) ?? repositories.edge?.(),
        ...(this.edgeRoute ? { edge: this.edgeRoute } : {}),
        direct: (repository) => this.repositoryServer.directUploads(repository.name) },
      ...(repositories.cacheDir ? { cacheDir: repositories.cacheDir } : {}) });
    if (engine instanceof ObjectSnapshotEngine) engine.setAttachmentResolver(async (id) => (await store.getResourceAttachment(id)));
    if (engine instanceof ObjectSnapshotEngine) engine.setChunkAccounting({
      retain: async (organizationId, chunks, storageLocationId, options) => (await store.retainResourceChunks(organizationId, chunks, storageLocationId, options)),
      release: async (organizationId, chunks) => (await store.releaseResourceChunks(organizationId, chunks)),
    });
    if (engine instanceof ObjectSnapshotEngine) engine.setProgressStore({
      get: (key) => store.kvGet(key),
      compareAndSet: (key, expected, next) => store.kvCompareAndSet(key, expected, next),
      keys: async (prefix) => (await store.kvEntries(prefix)).map((entry) => entry.key),
      delete: (key) => store.kvDelete(key),
    });
  }

  /** The repositories on a loopback port, for restic run by this process (and
   * by test worlds that only claim to be remote). */
  loopbackUrl(): Promise<string> {
    return this.loopback ??= new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith(REPOSITORY_ROUTE)) { res.writeHead(404).end(); return; }
        void this.repositoryServer.handle(req, res, url.pathname.slice(REPOSITORY_ROUTE.length) + url.search, { unmetered: true });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => { server.unref(); resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); });
    });
  }

  /** Caller must authorize project:settings:read for this exact project before calling. */
  async verifyRevision(projectId: string, attachmentId: string, revisionId: string, offset = 0, limit = 100) {
    const project = (await this.store.getProject(projectId));
    const attachment = (await this.store.getResourceAttachment(attachmentId));
    const revision = (await this.store.getResourceRevision(revisionId));
    if (!project || !attachment || attachment.projectId !== project.id
      || attachment.organizationId !== project.organizationId || !revision || revision.attachmentId !== attachment.id)
      throw new Error('resource revision not found');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new Error('offset must be a nonnegative integer; limit must be 1–1000');
    if (!isSnapshotDriver(attachment.driver) || (revision.engine !== RESTIC_ENGINE && (revision.engine !== this.engine.id || !this.engine.verify)))
      throw new Error('resource revision verification is unsupported');
    if (revision.storageLocationId && this.storageLocations) {
      try { (await this.storageLocations.requireForOrganization(attachment.organizationId, revision.storageLocationId)); }
      catch { throw new Error('resource revision storage is unavailable'); }
    }
    return { projectId, resourceId: attachment.id, revisionId: revision.id,
      storageLocationId: revision.storageLocationId ?? null,
      ...(revision.engine === RESTIC_ENGINE
        ? await this.restic.verify(this.restic.of(attachment, revision), storedRef(revision), offset, limit)
        : await this.engine.verify!(revision, offset, limit)) };
  }

  async storageLocationFor(organizationId: string, requested?: string): Promise<string | undefined> {
    return (await this.storageLocations?.requireForOrganization(organizationId, requested))?.id ?? requested;
  }

  storageLocationService(): StorageLocationService | undefined { return this.storageLocations; }

  async objectStoreFor(attachment: ResourceAttachment): Promise<ObjectStore> {
    if (!(this.engine instanceof ObjectSnapshotEngine)) throw new Error('resource uploads require an object-backed snapshot engine');
    return (await this.engine.objectStoreForAttachment(attachment));
  }

  /** Materialize all enabled project defaults into a newly-created generation.
   * The caller must select the agent workdir before resolving path targets. */
  async materialize(projectId: string, taskId: string, world: World, generation = world.handle.generation ?? 1,
    revisions: Record<string, string | undefined> = {}, options: { signal?: AbortSignal; clock?: SetupTime;
      /** Copies a ready image already holds (wiki features/ready-images): kept when of the same version, else restored on top, only what differs. */
      overImage?: Record<string, { target: string; revisionId?: string }> } = {}): Promise<WorldHandle> {
    const ephemeralPaths = new Set<string>(Array.isArray(world.handle.meta?.ephemeralPaths)
      ? world.handle.meta!.ephemeralPaths as string[] : []);
    const projections: Record<string, { target: string; revisionId?: string; access: string; onDemand?: true; name?: string;
      bytes?: number; files?: number; parts?: number; held?: number; chosen?: string; missing?: string[] }> = {};
    let compression: boolean | undefined;
    type Restore = { attachment: ResourceAttachment; lease: { id: string }; target: string; revisionId: string; revision: ResourceRevision };
    const restores: Restore[] = [];
    const excluded: string[] = [];
    // A resource's lease goes active, and its access is audited, once its files are in place.
    const settle = async (attachment: ResourceAttachment, lease: { id: string }, target: string | undefined, revisionId: string | undefined,
      madeReadOnly = false) => {
      if (target !== undefined && attachment.access === 'read' && !madeReadOnly)
        await world.exec('bash', ['-lc', `test ! -e ${quote(target)} || chmod -R a-w ${quote(target)}`], { cwd: world.handle.root });
      options.signal?.throwIfAborted();
      (await this.store.updateResourceLease(lease.id, 'active', JSON.stringify({ driver: attachment.driver })));
      (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:lease',
        scopeKey: `project:${projectId}`, detail: { attachmentId: attachment.id, leaseId: lease.id,
          revisionId, access: attachment.access, worldGeneration: generation } }));
    };
    const attachments = await this.store.listResourceAttachments(projectId);
    // Every place this world will have, for what a resource at its root never holds (wiki features/project-files).
    const places = worldPlaces(world.handle, attachments.flatMap((attachment) => {
      const location = attachment.target.kind === 'path' ? attachment.target : secretLocation(attachment);
      const target = location && !absentRepository(world.handle, attachment) ? attachmentPath(world.handle, attachment, location) : undefined;
      return target ? [target] : [];
    }));
    // What of each resource the task chose to get (wiki features/resource-storage § A task chooses its data).
    const taskParams = (await this.store.getTask(taskId))?.params as Record<string, unknown> | undefined;
    for (const attachment of attachments) {
      options.signal?.throwIfAborted();
      // Files' top-level data lives at the world's root: never inside a checkout there (a world made before it, with one repository).
      if (filesTopLevelData(attachment) && worldRepos(world.handle).some((repo) => repo.root === world.handle.root)) {
        await this.store.appendEvent({ taskId, type: 'world.warning', ts: Date.now(), payload: { warning:
          `resource "${attachment.name}" (the project's top-level files) is not here: this world's root is a repository checkout` } });
        continue;
      }
      const missing = absentRepository(world.handle, attachment);
      if (missing) {
        await this.store.appendEvent({ taskId, type: 'world.warning', ts: Date.now(), payload: { warning:
          `resource "${attachment.name}" belongs in the ${missing} repository, which this world has no checkout of; skipped` } });
        continue;
      }
      const revisionId = Object.prototype.hasOwnProperty.call(revisions, attachment.id)
        ? revisions[attachment.id] : attachment.currentRevisionId;
      const lease = (await this.store.createResourceLease({ attachmentId: attachment.id, revisionId,
        taskId, worldId: world.handle.id, worldGeneration: generation, access: attachment.access }));
      try {
        if (isSecretLike(attachment)) {
          if (!attachment.credentialHandles[0]) throw new Error(`resource "${attachment.name}" has no configured credential`);
          // Resolved now so a missing value fails provisioning; files are
          // written together below, since several variables may share a .env.
          await this.resolveSecret(attachment, taskId);
          const location = secretLocation(attachment);
          if (location) {
            const target = worldLocationPath(world.handle, location)!;
            ephemeralPaths.add(target);
            projections[attachment.id] = { target, revisionId, access: attachment.access };
          }
          await settle(attachment, lease, undefined, revisionId);
        } else if (isSnapshotDriver(attachment.driver)) {
          const target = attachment.target.kind === 'path' ? attachmentPath(world.handle, attachment, attachment.target) : undefined;
          if (!target) throw new Error(`resource "${attachment.name}" requires a path target`);
          const choice = choosableResource(attachment) ? dataChoiceOf(taskParams, attachment.id) : undefined;
          if (onDemand(attachment) || onDemandChoice(choice)) {
            if (target !== '.') await ensureWorldExcluded(world, target);
            // A ready image's copy of another version is stale: this world fetches what it needs instead.
            const image = options.overImage?.[attachment.id];
            const imageHolds = Boolean(image && image.target === target && image.revisionId === revisionId);
            if (image && !imageHolds && target !== '.')
              await world.exec('bash', ['-c', 'chmod -R u+w -- "$1" 2>/dev/null; rm -rf -- "$1"', 'fresh', path.posix.join(world.handle.root, target)],
                { cwd: world.handle.root });
            // Its listing, not its bytes: what the task chose, or what it held when it last parked, comes back.
            const listing = await this.materializeOnDemand(world, taskId, attachment, target, lease.id, revisionId, otherPlaces(target, places),
              options.signal, imageHolds ? 'held' : choice ?? (onDemand(attachment) ? 'none' : 'all'), options.clock);
            projections[attachment.id] = { target, revisionId, access: attachment.access, onDemand: true, ...listing };
            await settle(attachment, lease, target, revisionId);
          } else if (revisionId) {
            const revision = (await this.store.getResourceRevision(revisionId));
            if (!revision) throw new Error(`resource "${attachment.name}" revision is missing`);
            // A version saved before restic, until it is converted (convertLegacyRevisions).
            if (revision.engine !== RESTIC_ENGINE && compression === undefined) compression = world.handle.kind === 'e2b' &&
              (await world.exec('bash', ['-lc', 'command -v gzip >/dev/null'], { cwd: world.handle.root })).code === 0;
            projections[attachment.id] = { target, revisionId, access: attachment.access };
            // Excluded from git and restored below, all at once.
            if (target !== '.') excluded.push(target);
            restores.push({ attachment, lease, target, revisionId, revision });
          } else {
            if (target !== '.') await ensureWorldExcluded(world, target);
            projections[attachment.id] ??= { target, revisionId, access: attachment.access };
            await settle(attachment, lease, target, revisionId);
          }
        } else throw new Error(`no resource driver registered for ${attachment.driver}`);
      } catch (error) {
        (await this.store.updateResourceLease(lease.id, 'failed'));
        await failLeases(this.store, restores);
        throw error;
      }
    }
    // Each restore through its own job cost ~7 s whatever its size (some ten
    // commands into the world, each a round trip to the provider, and a
    // restic opening its repository through the edge), so personal-website
    // #7's 489 small files took an hour (then 13 min, 6 at a time). Now every
    // restic version is restored by one job in the world, 16 at a time
    // (ResticResources.restoreMany), and each restic opens its repository
    // with a fast key (restic-keys.ts). Events and leases per resource are
    // what they were: restoring when it starts, restored and the lease
    // active once its files are in place.
    // Leases not yet active or failed: if world setup fails, none is left pending.
    const unsettled = new Set(restores);
    const begun = new Map<Restore, number>();
    const announce = async (entry: Restore, at: number) => {
      begun.set(entry, at);
      await this.store.appendEvent({ taskId, type: 'world.resource-restoring', ts: at,
        payload: { attachmentId: entry.attachment.id, revisionId: entry.revisionId, bytes: entry.revision.bytes, files: entry.revision.files } });
    };
    // Dated as its start plus how long it took, on a clock that never goes
    // back: a second wall-clock reading could be earlier (CI #2705, #2739, #2740).
    const restored = async (entry: Restore, tookMs: number, madeReadOnly: boolean) => {
      const durationMs = Math.max(0, Math.round(tookMs));
      await this.store.appendEvent({ taskId, type: 'world.resource-restored', ts: begun.has(entry) ? begun.get(entry)! + durationMs : Date.now(),
        payload: { attachmentId: entry.attachment.id, revisionId: entry.revisionId, durationMs } });
      reachedBytes.set(entry, Number(entry.revision.bytes) || 0);
      await settle(entry.attachment, entry.lease, entry.target, entry.revisionId, madeReadOnly);
      unsettled.delete(entry);
    };
    const failed = async (entry: Restore) => {
      unsettled.delete(entry);
      (await this.store.updateResourceLease(entry.lease.id, 'failed'));
    };
    // A version saved before restic, until it is converted (convertLegacyRevisions).
    const legacyOne = async (entry: Restore, progress: () => void) => {
      const { attachment, target, revision } = entry;
      try {
        options.signal?.throwIfAborted();
        // A ready image never holds one (materializeImage): a copy there is stale, so it starts afresh.
        if (options.overImage?.[attachment.id] && target !== '.')
          await world.exec('bash', ['-c', 'chmod -R u+w -- "$1" 2>/dev/null; rm -rf -- "$1"', 'fresh', path.posix.join(world.handle.root, target)],
            { cwd: world.handle.root });
        await announce(entry, Date.now());
        const began = performance.now();
        const relativeOf = (file: string) => fileShaped(attachment) ? target : target === '.' ? file : `${target}/${file}`;
        await timed('resource.restore', () => this.engine.restore(revision, async (file, data, offset) => {
          options.signal?.throwIfAborted();
          await timed('resource.transfer', () => transferResourceChunk(world, relativeOf(file), data, offset,
            { compress: compression, signal: options.signal }));
          reachedBytes.set(entry, (reachedBytes.get(entry) ?? 0) + data.length);
          progress();
        }, options), { itemId: attachment.id });
        await restored(entry, performance.now() - began, false);
      } catch (error) {
        await failed(entry);
        throw error;
      }
    };
    // A ready image's copy of the very version this world restores is that version already
    // (restored by restic into this place, then captured): nothing to do but say so.
    const held = (entry: Restore) => {
      const image = options.overImage?.[entry.attachment.id];
      return Boolean(image && image.target === entry.target && image.revisionId === entry.revisionId);
    };
    const kept = restores.filter((entry) => entry.revision.engine === RESTIC_ENGINE && held(entry));
    const restic = restores.filter((entry) => entry.revision.engine === RESTIC_ENGINE && !held(entry));
    // How far restoring has got, as the setup under way shows it (setup-log.ts):
    // finished copies whole, running ones as far as they have got.
    const totalBytes = restores.reduce((sum, entry) => sum + (Number(entry.revision.bytes) || 0), 0);
    const reachedBytes = new Map<Restore, number>();
    const restoredSoFar = () => {
      const bytes = [...reachedBytes.values()].reduce((sum, value) => sum + value, 0);
      void setupProgress(totalBytes ? `${dataSize(Math.min(bytes, totalBytes))} of ${dataSize(totalBytes)}`
        : `${restores.length - unsettled.size} of ${restores.length}`);
    };
    const restoreAll = async (moved: () => void) => {
      const progress = (reached?: { index: number; bytes: number }) => {
        moved();
        const entry = reached ? restic[reached.index] : undefined;
        if (entry) reachedBytes.set(entry, Math.max(reachedBytes.get(entry) ?? 0, reached!.bytes));
        restoredSoFar();
      };
      for (const entry of kept) {
        await announce(entry, Date.now());
        await restored(entry, 0, true);
      }
      await timed('resource.restore-many', () => this.restic.restoreMany(world, restic.map((entry) => {
        const ref = storedRef(entry.revision);
        return { repository: this.restic.of(entry.attachment, entry.revision), path: path.posix.join(world.handle.root, entry.target),
          snapshots: ref.snapshot ? [ref.snapshot] : Object.values(ref.parts ?? {}).map((part) => part.snapshot),
          file: fileShaped(entry.attachment), readOnly: entry.attachment.access === 'read',
          ...(options.overImage?.[entry.attachment.id]?.target === entry.target ? { overwrite: true } : {}) };
      }), { key: `restore:${generation}`, hostConcurrency: HOST_RESTORES_AT_ONCE,
        checkContinue: async () => { options.signal?.throwIfAborted(); },
        started: (index, at) => announce(restic[index]!, at),
        progress,
        finished: async (index, tookMs, error) => {
          if (error) await failed(restic[index]!);
          else await restored(restic[index]!, tookMs, true);
        },
        // Kept even when resuming succeeds: the cause would be lost otherwise (2026-12-14).
        resumed: async (index, error) => {
          await this.store.appendEvent({ taskId, type: 'world.warning', ts: Date.now(), payload: { warning:
            `Restoring ${restic[index]!.attachment.name} stopped partway; it was resumed in place. ${error.message}`,
            attachmentId: restic[index]!.attachment.id } });
        } }), { worldKind: world.handle.kind, operation: `${restic.length} resources` });
      await forEachConcurrent(restores.filter((entry) => entry.revision.engine !== RESTIC_ENGINE), (entry) => legacyOne(entry, progress),
        HOST_RESTORES_AT_ONCE);
    };
    try {
      if (excluded.length) await ensureWorldExcluded(world, excluded);
      if (restores.length) await setupPhase('data', 'Restoring project data', totalBytes ? dataSize(totalBytes)
        : `${restores.length} ${restores.length === 1 ? 'copy' : 'copies'}`);
      // Restoring takes as long as the data needs, not world setup's budget,
      // as long as it keeps moving (setup-clock.ts; pramana #191: 31 GB).
      await (options.clock && restores.length ? options.clock.offClock(restoreAll) : restoreAll(() => {}));
    } catch (error) {
      // Those never started (or cut short) hold a lease nothing will use.
      await failLeases(this.store, [...unsettled]);
      throw (await filledDisk(world, restores, error, options.signal)) ?? error;
    }
    // A writable copy is exactly its version now: later saves of a copy
    // nobody touched can be skipped (resource-stamp.ts).
    for (const entry of restores) {
      if (entry.attachment.access !== 'write' || entry.target === '.') continue;
      options.signal?.throwIfAborted();
      const file = fileShaped(entry.attachment);
      await this.keepStamp(taskId, entry.lease.id, entry.revisionId, await stampCopy(world, path.posix.join(world.handle.root, entry.target),
        file, file ? undefined : manifestPath(world.handle.root, entry.lease.id)));
    }
    world.handle = { ...world.handle, generation, meta: { ...world.handle.meta,
      ...(ephemeralPaths.size ? { ephemeralPaths: [...ephemeralPaths] } : {}),
      ...(Object.keys(projections).length ? { resourceProjections: projections } : {}) } };
    await this.writeSecretFiles(world, false);
    return world.handle;
  }

  /**
   * A ready image's copy of the project's data (wiki features/ready-images):
   * every resource a new world restores in full — restic versions, not
   * on-demand ones or secrets, which never go into an image — at its current
   * version, into the place a task world has it. A resource restored into the
   * world's root, or nested in another's place, is left to each task: only a
   * place of its own can be brought up to date on top of an image (restored
   * with `--delete`) without touching anything else. No leases or events: no
   * task uses it, and a version pruned meanwhile only fails this build.
   */
  async materializeImage(projectId: string, world: World, options: { signal?: AbortSignal } = {}):
    Promise<Record<string, { revisionId: string; target: string; bytes: number }>> {
    const candidates: Array<{ attachment: ResourceAttachment; target: string; revision: ResourceRevision }> = [];
    for (const attachment of await this.store.listResourceAttachments(projectId)) {
      if (isSecretLike(attachment) || !isSnapshotDriver(attachment.driver) || onDemand(attachment) || !attachment.currentRevisionId) continue;
      if (absentRepository(world.handle, attachment) || attachment.target.kind !== 'path') continue;
      const target = attachmentPath(world.handle, attachment, attachment.target);
      if (!target || target === '.' || target.startsWith('..')) continue;
      const revision = await this.store.getResourceRevision(attachment.currentRevisionId);
      if (!revision || revision.engine !== RESTIC_ENGINE) continue;
      candidates.push({ attachment, target, revision });
    }
    const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
    const own = candidates.filter((entry) => !candidates.some((other) => other !== entry
      && (inside(entry.target, other.target) || inside(other.target, entry.target))));
    if (!own.length) return {};
    await ensureWorldExcluded(world, own.map((entry) => entry.target));
    let failure: Error | undefined;
    await this.restic.restoreMany(world, own.map((entry) => {
      const ref = storedRef(entry.revision);
      return { repository: this.restic.of(entry.attachment, entry.revision), path: path.posix.join(world.handle.root, entry.target),
        snapshots: ref.snapshot ? [ref.snapshot] : Object.values(ref.parts ?? {}).map((part) => part.snapshot),
        file: fileShaped(entry.attachment), readOnly: entry.attachment.access === 'read' };
    }), { key: `image:${world.handle.id}`, hostConcurrency: HOST_RESTORES_AT_ONCE,
      checkContinue: async () => { options.signal?.throwIfAborted(); },
      started: async () => {}, finished: async (_index, _ms, error) => { failure ??= error; } });
    if (failure) throw failure;
    return Object.fromEntries(own.map((entry) => [entry.attachment.id,
      { revisionId: entry.revision.id, target: entry.target, bytes: Math.max(0, Number(entry.revision.bytes) || 0) }]));
  }

  /** An on-demand resource in a new world: what this task held when it last
   * parked comes back, else what it chose (a sub-task fetches what it needs),
   * and `tavya-data` gets the listing and a grant to fetch the rest. `held`:
   * a ready image already holds all of it. */
  private async materializeOnDemand(world: World, taskId: string, attachment: ResourceAttachment, target: string, leaseId: string,
    revisionId: string | undefined, others: OtherPlaces, signal: AbortSignal | undefined, choice: DataChoice | 'held', clock?: SetupTime)
    : Promise<{ name: string; bytes: number; files: number; parts: number; held: number; chosen?: string; missing?: string[] }> {
    const revision = revisionId ? await this.store.getResourceRevision(revisionId) : undefined;
    if (revisionId && !revision) throw new Error(`resource "${attachment.name}" revision is missing`);
    const parts = revision ? await this.partsOf(attachment, revision) : {};
    const repository = revision ? this.restic.of(attachment, revision) : await this.restic.current(attachment);
    const absolute = path.posix.join(world.handle.root, target);
    const made = await world.exec('mkdir', ['-p', '--', absolute], { cwd: world.handle.root });
    if (made.code !== 0) throw new Error(`could not create ${target}: ${made.stderr.trim()}`);
    // What it held when it last parked; a world never made yet starts with what the task chose and the parts holding the files
    // attached to it (Files' Start a task with it…: wiki features/project-files § Ask and tasks on files).
    const before = choice === 'held' ? Object.keys(parts) : await this.heldBefore(taskId, attachment.id);
    const chosen = choice === 'all' ? Object.keys(parts) : choice === 'none' || choice === 'held' ? [] : choice;
    const wanted = before ?? [...new Set([...chosen, ...await this.attachedParts(taskId, attachment, target, Object.keys(parts))])];
    // Each wanted path is a part whole, or a path inside one; what the version lacks is said, not fetched.
    const whole: string[] = []; const inPart = new Map<string, string[]>(); const missing: string[] = [];
    for (const entry of wanted) {
      // Another place in its folder (a checkout, other data) is never one of its parts.
      if (others.names.includes(entry.split('/')[0]!)) continue;
      if (parts[entry]) { whole.push(entry); continue; }
      const part = entry.startsWith('./') ? ROOT_PART : entry.includes('/') ? entry.slice(0, entry.indexOf('/')) : ROOT_PART;
      const relative = entry.startsWith('./') ? entry.slice(2) : entry;
      if (!parts[part] || (part === ROOT_PART && relative.includes('/'))) { missing.push(entry); continue; }
      inPart.set(part, [...(inPart.get(part) ?? []), relative]);
    }
    for (const name of whole) inPart.delete(name);
    const bytes = whole.reduce((sum, name) => sum + parts[name]!.bytes, 0);
    if (choice !== 'held' && (whole.length || inPart.size)) {
      const startedAt = Date.now();
      const began = performance.now();
      await this.store.appendEvent({ taskId, type: 'world.resource-restoring', ts: startedAt, payload: { attachmentId: attachment.id, revisionId,
        bytes, files: whole.reduce((sum, name) => sum + parts[name]!.files, 0) } });
      await setupPhase('data', 'Restoring project data', bytes ? dataSize(bytes) : attachment.name);
      // Restoring takes as long as the data needs, not setup's budget, as long
      // as it keeps moving (setup-clock.ts), like every restore of the project's
      // data. pramana #316 (tavya-error c0eed977e2a579f8): all of a 212 GB
      // on-demand resource, restored on the clock, failed setup 16 times.
      const restoreAll = async (moved: () => void) => {
        let done = 0;
        for (const name of whole) {
          const watch = restoreMoves(moved, (reached) => { if (bytes) void setupProgress(`${dataSize(Math.min(done + reached, bytes))} of ${dataSize(bytes)}`); });
          await timed('resource.restore', () => this.restic.restore({ world, path: absolute }, repository, parts[name]!.snapshot,
            { key: `restore:${leaseId}:${name}`, checkContinue: async () => { signal?.throwIfAborted(); }, onProgress: watch }), { itemId: attachment.id });
          done += parts[name]!.bytes;
          moved();
        }
        for (const [name, paths] of inPart) {
          await timed('resource.restore', () => restorePartial(this.restic, { world, path: absolute }, repository,
            parts[name]!.snapshot, name, paths, [], { key: `restore:${leaseId}:${name}:paths`, checkContinue: async () => { signal?.throwIfAborted(); },
              onProgress: restoreMoves(moved) }), { itemId: attachment.id });
          moved();
        }
      };
      await (clock ? clock.offClock(restoreAll) : restoreAll(() => {}));
      const durationMs = Math.round(performance.now() - began);
      await this.store.appendEvent({ taskId, type: 'world.resource-restored', ts: startedAt + durationMs,
        payload: { attachmentId: attachment.id, revisionId, durationMs } });
    }
    if (missing.length) await this.store.appendEvent({ taskId, type: 'world.warning', ts: Date.now(), payload: { warning:
      `${attachment.name} has no ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}: not fetched (tavya-data ls shows what there is)` } });
    await this.writeDataFiles(world, attachment, target, repository, parts, whole, others, inPart);
    // For the agent's prompt: what there is, how much of it is here, and what the task chose.
    return { name: attachment.name, ...partsTotals(parts), parts: Object.keys(parts).length, held: bytes,
      ...(before === undefined && Array.isArray(choice) ? { chosen: choice.join(', ') } : {}), ...(missing.length ? { missing } : {}) };
  }

  /** What `tavya-data` works from: the version's parts, the parts here, the grant. */
  private async writeDataFiles(world: World, attachment: ResourceAttachment, target: string, repository: Repository, parts: Parts,
    held?: Iterable<string>, others?: OtherPlaces, partial?: Map<string, string[]>): Promise<void> {
    await ensureWorldExcluded(world, '.karmax-injection').catch(() => undefined);
    const reader = await this.restic.worldReader(world, repository);
    await installTool(world);
    await writeGrant(world, attachment.id, { env: reader.env, expiresAt: reader.expiresAt });
    this.grants.set(`${world.handle.id}\0${attachment.id}`, { expiresAt: reader.expiresAt, base: reader.env.RESTIC_REPOSITORY! });
    await writeManifest(world, { version: 1, attachmentId: attachment.id, name: attachment.name, path: path.posix.join(world.handle.root, target),
      label: attachment.target.kind === 'path' ? locationLabel(attachment.target) : attachment.name, access: attachment.access,
      restic: reader.binary, parts, ...(repository.storageLocationId ? { storageLocationId: repository.storageLocationId } : {}),
      ...(others && (others.names.length || others.inside.length) ? { others } : {}) });
    if (held) await writeFetched(world, attachment.id, held, partial ?? new Map());
  }
  private grants = new Map<string, { expiresAt: number; base: string }>();

  /** Keep `tavya-data`'s grants valid: renewed when a world opens with less
   * than half a day left (or, for a local world, after this process restarted
   * on another loopback port). */
  private async refreshDataGrants(world: World): Promise<void> {
    const projections = (world.handle.meta?.resourceProjections ?? {}) as Record<string, { onDemand?: boolean }>;
    for (const [attachmentId, projection] of Object.entries(projections)) {
      if (!projection?.onDemand) continue;
      const key = `${world.handle.id}\0${attachmentId}`;
      const known = this.grants.get(key) ?? await readGrant(world, attachmentId).then((grant) => grant
        ? { expiresAt: grant.expiresAt, base: grant.env.RESTIC_REPOSITORY ?? '' } : undefined).catch(() => undefined);
      // A local world reaches this process's loopback port, which changes when it restarts.
      const local = isRemoteWorldKind(world.handle.kind) ? undefined : `rest:${await this.loopbackUrl()}${REPOSITORY_ROUTE}`;
      if (known && known.expiresAt - Date.now() > 12 * 3_600_000 && (!local || known.base.startsWith(local))) { this.grants.set(key, known); continue; }
      const manifest = await readManifest(world, attachmentId).catch(() => undefined);
      const attachment = manifest && await this.store.getResourceAttachment(attachmentId);
      if (!manifest || !attachment) continue;
      const reader = await this.restic.worldReader(world, this.restic.repository(attachment, manifest.storageLocationId));
      await writeGrant(world, attachmentId, { env: reader.env, expiresAt: reader.expiresAt });
      this.grants.set(key, { expiresAt: reader.expiresAt, base: reader.env.RESTIC_REPOSITORY! });
    }
  }

  /** The parts a task held when it last parked (kv `resource-fetched:<task>:<attachment>`); undefined before its world first parked. */
  private async heldBefore(taskId: string, attachmentId: string): Promise<string[] | undefined> {
    const recorded = await this.store.kvGet(`resource-fetched:${taskId}:${attachmentId}`);
    if (recorded === undefined || recorded === null) return undefined;
    try {
      const value = JSON.parse(recorded);
      return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string' && fetchedEntry(name)) : [];
    } catch { return []; }
  }

  /** The parts of an on-demand resource mounted at `target` that hold a task's attached files of its own project (`params.projectFiles`). */
  private async attachedParts(taskId: string, attachment: ResourceAttachment, target: string, names: readonly string[]): Promise<string[]> {
    const task = await this.store.getTask(taskId).catch(() => undefined);
    let refs: ReturnType<typeof parseProjectFileRefs>;
    try { refs = parseProjectFileRefs(task?.params?.projectFiles); } catch { return []; }
    if (!task || !refs) return [];
    return partsHolding(refs.filter((ref) => ref.projectId === task.projectId).map((ref) => ref.path), target, names);
  }

  /** Exact sizes of what a task's setup restores (data-disk.ts): a version's
   * parts, splitting one saved whole, and the bytes of paths inside a part. */
  dataSizer(): DataSizer {
    return {
      parts: (attachment, revision) => this.partsOf(attachment, revision),
      pathBytes: async (attachment, revision, part, paths) => {
        const parts = await this.partsOf(attachment, revision);
        if (!parts[part]) return 0;
        const nodes = await this.restic.nodes(this.restic.of(attachment, revision), parts[part]!.snapshot, paths);
        return nodes.reduce((sum, node) => sum + (node.type === 'file' ? node.size : 0), 0);
      },
    };
  }

  /** Restore a version, whole or every part of it. */
  private async restoreRevision(place: ResticPlace, attachment: ResourceAttachment, revision: ResourceRevision,
    options: { key: string; checkContinue?: () => Promise<void> }): Promise<void> {
    const repository = this.restic.of(attachment, revision);
    const ref = storedRef(revision);
    if (ref.snapshot) return this.restic.restore(place, repository, ref.snapshot, options);
    for (const [name, part] of Object.entries(ref.parts ?? {}))
      await this.restic.restore(place, repository, part.snapshot, { ...options, key: `${options.key}:${name}` });
  }

  /** A revision's parts. A whole snapshot (saved before the resource was on
   * demand) is split now, and the revision keeps the parts: same content,
   * same revision. */
  private async partsOf(attachment: ResourceAttachment, revision: ResourceRevision): Promise<Parts> {
    if (revision.engine !== RESTIC_ENGINE)
      throw new Error(`resource "${attachment.name}" is still being converted to the current storage format; try again in an hour`);
    const ref = storedRef(revision);
    if (ref.parts) return ref.parts;
    const repository = this.restic.of(attachment, revision);
    const split = await this.restic.split(repository, ref.snapshot!);
    const fields = this.restic.revisionFields({ parts: split.parts, ...partsTotals(split.parts), added: 0, fresh: split.fresh }, repository);
    if (await this.store.partResourceRevision(revision.id, revision.sealedRef, fields)) return split.parts;
    // Split by someone else meanwhile.
    await this.restic.discard(repository, split.fresh);
    const again = await this.store.getResourceRevision(revision.id);
    const parts = again && storedRef(again).parts;
    if (!parts) throw new Error(`resource "${attachment.name}" changed while it was being split into parts; try again`);
    return parts;
  }

  /** Resolve environment/service projections each time a world is opened. Raw
   * values live only in this wrapper and disappear with the activity. */
  async environmentFor(handle: WorldHandle, skipped?: SkippedEnv[]): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    const serviceHandles = handle.meta?.serviceEnvironmentHandles;
    if (serviceHandles && typeof serviceHandles === 'object') {
      const services: Record<string, string> = {};
      for (const [name, secretHandle] of Object.entries(serviceHandles as Record<string, unknown>)) {
        if (typeof secretHandle !== 'string') continue;
        (await recordSecretRefs(this.store, handle.id, [handleRef(secretHandle)]));
        services[name] = await this.broker.resolve(secretHandle, {
          taskId: handle.id,
          caps: [`use-credential:${secretHandle}`],
        });
      }
      Object.assign(env, screenEnvironment(services, () => 'a world service', skipped));
    }
    for (const lease of (await this.store.listResourceLeases(handle.id, handle.generation ?? 1))) {
      if (lease.state !== 'active') continue;
      const attachment = (await this.store.getResourceAttachment(lease.attachmentId));
      if (!attachment?.enabled || !isSecretLike(attachment)) continue;
      // Every world command carries these (EnvironmentWorld), so a value the OS
      // refuses would fail them all, the platform's own git included.
      if ((attachment.target.kind === 'environment' && !attachment.target.dotenv) || attachment.target.kind === 'service')
        Object.assign(env, screenEnvironment({ [attachment.target.name]: await this.resolveSecret(attachment, lease.taskId) },
          () => `project secret "${attachment.name}"`, skipped));
    }
    return env;
  }

  /** Resolve environment/service projections each time a world is opened. Raw
   * values live only in this wrapper and disappear with the activity. */
  async withEnvironment(world: World): Promise<World> {
    const env = (await this.environmentFor(world.handle));
    return Object.keys(env).length ? new EnvironmentWorld(world, env) : world;
  }

  /** Store generated per-world service endpoints behind opaque vault handles.
   * World metadata may be durable; connection strings and tokens may not be. */
  async registerServiceEnvironment(handle: WorldHandle, values: Record<string, string>, organizationId: string): Promise<WorldHandle> {
    const refs: Record<string, string> = {};
    for (const [name, value] of Object.entries(values)) {
      const ref = `world-service:${handle.id}:${handle.generation ?? 1}:${name}`;
      (await this.broker.registerHandle(ref, value, organizationScope(organizationId)));
      refs[name] = ref;
    }
    return { ...handle, meta: { ...handle.meta,
      ...(Object.keys(refs).length ? { serviceEnvironmentHandles: refs } : {}) } };
  }

  /** Project secrets reach worlds created before them: at the next open, and
   * mid-turn through refresh(). A late file secret is recorded as a projection
   * before it is written, so checkpoints and forks never capture it as output.
   * Never rematerialize snapshots here, and never revive a previously
   * released/failed lease. */
  private async refreshSecretLeases(world: World): Promise<void> {
    const handle = world.handle;
    const task = (await this.store.getTask(handle.id));
    const current = (await this.store.currentWorld(handle.id));
    const generation = handle.generation ?? 1;
    if (!task || !current || (current.generation ?? 1) !== generation
      || (await this.store.worldState(handle.id)) === 'released'
      || current.meta?.projectId !== task.projectId || handle.meta?.projectId !== task.projectId) return;
    const project = (await this.store.getProject(task.projectId));
    if (!project) return;
    const existing = new Set((await this.store.listResourceLeases(handle.id, generation)).map((lease) => lease.attachmentId));
    const late = (await this.store.listResourceAttachments(project.id)).filter((attachment) =>
      attachment.organizationId === project.organizationId && isSecretLike(attachment) && !existing.has(attachment.id)
      && !absentRepository(handle, attachment));
    // Resolve before recording anything: a transient broker failure must fail
    // this open, but remain retryable on the next one.
    for (const attachment of late) await this.resolveSecret(attachment, task.id);
    const projections = Object.fromEntries(late.flatMap((attachment) => {
      const location = secretLocation(attachment);
      return location ? [[attachment.id, { target: worldLocationPath(handle, location)!, access: attachment.access }]] : [];
    }));
    if (Object.keys(projections).length)
      world.handle = (await this.store.updateWorldMeta(handle, { resourceProjections: {
        ...(current.meta?.resourceProjections as Record<string, unknown> | undefined), ...projections } })) as WorldHandle;
    for (const attachment of late) {
      const lease = (await this.store.createResourceLease({ attachmentId: attachment.id, taskId: task.id,
        worldId: handle.id, worldGeneration: generation, access: attachment.access, state: 'active',
        sealedDriverRef: JSON.stringify({ driver: attachment.driver }) }));
      (await this.store.appendAudit({ principalId: `task:${task.id}`, action: 'resource:lease',
        scopeKey: `project:${project.id}`, detail: { attachmentId: attachment.id, leaseId: lease.id,
          access: attachment.access, worldGeneration: generation } }));
    }
  }

  /** Write every leased file secret, and each `.env` from the variables that
   * are lines of it (`changedOnly`: only files whose content differs from what
   * this process last wrote, so a running agent's own edits survive until the
   * project value actually changes). The cache is this process's alone: a file
   * another process scrubbed, or the agent deleted, is written again (audit R-9). */
  private async writeSecretFiles(world: World, changedOnly: boolean): Promise<void> {
    const files = new Map<string, { contents: string[]; variables: Array<{ name: string; value: string }> }>();
    for (const lease of (await this.store.listResourceLeases(world.handle.id, world.handle.generation ?? 1))) {
      if (lease.state !== 'active') continue;
      const attachment = (await this.store.getResourceAttachment(lease.attachmentId));
      if (!attachment?.enabled || !isSecretLike(attachment) || !secretLocation(attachment)) continue;
      const target = resourcePath(world.handle, attachment);
      const file = files.get(target) ?? { contents: [], variables: [] };
      files.set(target, file);
      const value = await this.resolveSecret(attachment, lease.taskId);
      if (attachment.target.kind === 'environment') file.variables.push({ name: attachment.target.name, value });
      else file.contents.push(value);
    }
    for (const [target, file] of files) {
      const value = [...file.contents, renderDotenv(file.variables.sort((a, b) => a.name.localeCompare(b.name)))].join('');
      const key = `${writtenPrefix(world.handle)}${target}`;
      const digest = sha256(Buffer.from(value));
      if (changedOnly && this.writtenSecrets.get(key) === digest
        && (await world.exec('test', ['-e', target], { cwd: world.handle.root }).catch(() => undefined))?.code === 0) continue;
      await world.writeFile(target, value);
      await world.exec('chmod', ['600', target], { cwd: world.handle.root });
      await ensureWorldExcluded(world, target);
      this.writtenSecrets.set(key, digest);
    }
  }
  private writtenSecrets = new Map<string, string>();

  /** Rehydrate path credentials after a park/resume and wrap environment
   * credentials for this one access. Provider snapshots are scrubbed first. */
  async prepare(world: World): Promise<World> {
    (await this.refreshSecretLeases(world));
    (await this.writeSecretFiles(world, true));
    await this.refreshDataGrants(world).catch((error) => console.warn(`world ${world.handle.id}: tavya-data grant not renewed: ${message(error)}`));
    return (await this.withEnvironment(world));
  }

  /** Keep an already-running agent current with project settings: enroll
   * secrets added since the world was opened, rewrite changed files, and
   * return the work-command environment as it stands now. */
  async refresh(world: World): Promise<Record<string, string>> {
    (await this.refreshSecretLeases(world));
    (await this.writeSecretFiles(world, true));
    return (await this.environmentFor(world.handle));
  }

  async scrubSecrets(handle: WorldHandle, liveWorld?: World): Promise<void> {
    const world = liveWorld ?? await this.openWorld(handle).catch(() => undefined);
    if (!world) return;
    for (const key of this.writtenSecrets.keys()) if (key.startsWith(writtenPrefix(handle))) this.writtenSecrets.delete(key);
    for (const key of this.grants.keys()) if (key.startsWith(`${handle.id}\0`)) this.grants.delete(key);
    await removeGrants(world);
    for (const lease of (await this.store.listResourceLeases(handle.id, handle.generation ?? 1))) {
      const attachment = (await this.store.getResourceAttachment(lease.attachmentId));
      if (attachment && isSecretLike(attachment) && secretLocation(attachment))
        await world.exec('rm', ['-f', resourcePath(handle, attachment)], { cwd: handle.root }).catch(() => undefined);
    }
  }

  async release(handle: WorldHandle, liveWorld?: World): Promise<void> {
    await this.scrubSecrets(handle, liveWorld);
    const world = liveWorld ?? await this.openWorld(handle).catch(() => undefined);
    const serviceHandles = handle.meta?.serviceEnvironmentHandles;
    if (serviceHandles && typeof serviceHandles === 'object')
      for (const value of Object.values(serviceHandles as Record<string, unknown>))
        if (typeof value === 'string') (await this.broker.deleteHandle(value));
    for (const lease of (await this.store.listResourceLeases(handle.id, handle.generation ?? 1))) {
      const attachment = (await this.store.getResourceAttachment(lease.attachmentId));
      // Read-only projections remove write permission recursively. Restore owner
      // write permission before a local/provider cleanup tries to unlink them;
      // otherwise a perfectly released resource can make world destruction fail.
      if (world && attachment?.access === 'read' && attachment.target.kind === 'path')
        await world.exec('chmod', ['-R', 'u+w', resourcePath(handle, attachment)], { cwd: handle.root }).catch(() => undefined);
      (await this.store.updateResourceLease(lease.id, 'released'));
      if (attachment) (await this.store.appendAudit({ principalId: `task:${lease.taskId}`, action: 'resource:release',
        scopeKey: `project:${attachment.projectId}`, detail: { attachmentId: attachment.id, leaseId: lease.id } }));
    }
  }

  async importFiles(attachmentId: string, files: Iterable<SnapshotInputFile> | AsyncIterable<SnapshotInputFile>, createdByTaskId?: string): Promise<ResourceRevision> {
    const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'karmax-import-'));
    try {
      for await (const file of asAsync(files)) {
        const destination = path.join(scratch, ...safePath(file.path).split('/'));
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        await fs.promises.writeFile(destination, file.data as Buffer | AsyncIterable<Buffer>);
      }
      return await this.importPath(attachmentId, scratch, '.', createdByTaskId);
    } finally { await fs.promises.rm(scratch, { recursive: true, force: true }); }
  }

  /** `activity`: who saves it and how, for the file activity log (Files: `files`/`offline`; an import: `import`). */
  async importDirectory(attachmentId: string, source: string, activity?: { actor: string; via: FileActivityVia }): Promise<ResourceRevision> {
    const root = path.resolve(source);
    const stat = await fs.promises.stat(root);
    if (stat.isDirectory()) return this.importPath(attachmentId, root, '.', undefined, activity);
    if (stat.isFile()) return this.importPath(attachmentId, path.dirname(root), path.basename(root), undefined, activity);
    throw new Error('resource import source must be a regular file or directory');
  }

  /**
   * Change a data resource's files natively (wiki planned/files-drive D1):
   * `batch` (applied whole, or refused with EditRefused) becomes part of its
   * next version, written by tavya's restic writer without restoring
   * anything: only the bytes it adds and the trees on its way are stored.
   * Batches arriving while a version is being written go into the next one
   * (of the same actor and route), so a burst of uploads makes a handful of
   * versions; each caller still hears of its own batch. The version is
   * recorded with its file changes (`activity`) and made current only if the
   * current version is still the one it was written on; otherwise it is
   * written again on the new one. A version in another storage location than
   * new ones are saved in cannot be changed this way (NativeWriteUnavailable).
   */
  changeFiles(attachmentId: string, batch: FileEdit[], activity?: { actor?: string; via?: FileActivityInput['via']; restores?: string[] })
    : Promise<{ revisionId: string; changes: FileActivityChange[] }> {
    return new Promise((resolve, reject) => {
      let queue = this.fileWrites.get(attachmentId);
      if (!queue) this.fileWrites.set(attachmentId, queue = { pending: [], running: false });
      const { restores, ...rest } = activity ?? {};
      queue.pending.push({ batch, activity: rest, ...(restores?.length ? { restores } : {}), resolve, reject });
      if (!queue.running) void this.drainFileWrites(attachmentId, queue);
    });
  }

  /** The writes of `round` whose folder deletes (`seen`) find nothing logged inside since; the others refused (409). */
  private async refuseUnseen(attachment: ResourceAttachment, round: PendingFileWrite[]): Promise<PendingFileWrite[]> {
    const kept: PendingFileWrite[] = [];
    for (const write of round) {
      let refused: string | undefined;
      for (const edit of write.batch)
        if (edit.op === 'delete' && edit.seen !== undefined && await this.store.fileActivityChangedUnder(attachment.projectId, attachment.id, edit.path, edit.seen)) {
          refused = edit.path; break;
        }
      if (refused === undefined) kept.push(write);
      else write.reject(new EditRefused(`${refused.split('/').pop()} changed since you saw it.`, 'conflict'));
    }
    return kept;
  }

  /**
   * Put back files or folders of earlier versions (Versions and Trash, wiki
   * planned/files-drive D3, D4): each item's node, read from its version
   * (which must still exist: its revision row, and its snapshot under the
   * write's lock), is grafted at `to` in the next version — no bytes move,
   * the blobs are the repository's already, so it costs what a rename does.
   * Items arriving together go into one version (changeFiles' coalescing);
   * each is applied or refused on its own. `restores`: the Trash item it
   * brings back (out of Trash in the version's transaction).
   */
  async restoreFiles(attachmentId: string, items: ReadonlyArray<{ revisionId: string; path: string; to: string; expect?: string; free?: boolean; restores?: string }>,
    activity: { actor: string; via?: FileActivityInput['via'] }): Promise<Array<{ ok: true; revisionId: string; path: string } | { ok: false; error: unknown }>> {
    const attachment = await this.requiredAttachment(attachmentId);
    // KARMAX_RESTIC_NATIVE=0 (the escape hatch): a graft needs the native writer; each item says so (Versions, Trash).
    if (!nativeReads()) return items.map(() => ({ ok: false as const, error: new NativeWriteUnavailable(attachment.name, 'off') }));
    const repository = await this.restic.current(attachment);
    return Promise.all(items.map(async (item) => {
      try {
        const revision = await this.store.getResourceRevision(item.revisionId);
        if (!revision || revision.attachmentId !== attachmentId) throw new EditRefused('That version is no longer kept.', 'missing');
        if (revision.engine !== RESTIC_ENGINE) throw new EditRefused('That version is in an older storage format: restore it whole in Settings.', 'refused');
        if (this.restic.of(attachment, revision).name !== repository.name) throw new NativeWriteUnavailable(attachment.name);
        const ref = storedRef(revision);
        const top = item.path.split('/')[0]!;
        const snapshot = ref.snapshot ?? (ref.parts?.[top] && top !== ROOT_PART ? ref.parts[top]!.snapshot : ref.parts?.[ROOT_PART]?.snapshot);
        if (!snapshot) throw new EditRefused(`${item.path} is not in that version any more.`, 'missing');
        const { revisionId, changes } = await this.changeFiles(attachmentId, [{ op: 'graft', path: item.to, from: { snapshot, path: item.path },
          ...(item.expect ? { expect: item.expect } : {}), ...(item.free ? { free: true } : {}) }],
        { ...activity, ...(item.restores ? { restores: [item.restores] } : {}) });
        // Where it landed: the graft's own row comes last (folders made on its way before it).
        return { ok: true as const, revisionId, path: changes.at(-1)?.path ?? item.to };
      } catch (error) { return { ok: false as const, error }; }
    }));
  }

  private readonly fileWrites = new Map<string, { pending: PendingFileWrite[]; running: boolean }>();

  private async drainFileWrites(attachmentId: string, queue: { pending: PendingFileWrite[]; running: boolean }): Promise<void> {
    queue.running = true;
    try {
      while (queue.pending.length) {
        // One version records one actor and route: the others' batches go into the next.
        const first = queue.pending[0]!;
        const key = (write: PendingFileWrite) => `${write.activity.actor ?? ''}\n${write.activity.via ?? ''}`;
        const round = queue.pending.filter((write) => key(write) === key(first));
        queue.pending = queue.pending.filter((write) => key(write) !== key(first));
        try { await this.writeFileRound(attachmentId, round); }
        catch (error) { for (const write of round) write.reject(error); }
      }
    } finally {
      queue.running = false;
      if (!queue.pending.length) this.fileWrites.delete(attachmentId);
      else void this.drainFileWrites(attachmentId, queue);
    }
  }

  /**
   * A Trash item brought back once, however often it is asked (a double-click,
   * two tabs, an agent's retry): one already out of Trash answers where it
   * landed (or "Not in Trash" when it was deleted forever) and is not grafted
   * again; a second ask in the same round follows the first's answer. This
   * queue serializes an attachment's writes on this server, so the check
   * holds until the version is recorded.
   */
  private async oncePerTrashItem(round: PendingFileWrite[]): Promise<PendingFileWrite[]> {
    const ids = round.flatMap((write) => write.restores ?? []);
    if (!ids.length) return round;
    const out = await trashExits(this.store.db, ids);
    const leaders = new Map<string, PendingFileWrite>();
    const kept: PendingFileWrite[] = [];
    for (const write of round) {
      const id = write.restores?.[0];
      if (id === undefined) { kept.push(write); continue; }
      const exit = out.get(id);
      if (exit?.how === 'restored') { write.resolve({ revisionId: exit.version ?? '', changes: [{ path: exit.path ?? '', op: 'add' }] }); continue; }
      if (exit) { write.reject(new EditRefused('Not in Trash.', 'missing')); continue; }
      const leader = leaders.get(id);
      if (leader) {
        const [resolve, reject] = [leader.resolve, leader.reject];
        leader.resolve = (value) => { resolve(value); write.resolve(value); };
        leader.reject = (error) => { reject(error); write.reject(error); };
        continue;
      }
      leaders.set(id, write);
      kept.push(write);
    }
    return kept;
  }

  private async writeFileRound(attachmentId: string, asked: PendingFileWrite[]): Promise<void> {
    let round = await this.oncePerTrashItem(asked);
    if (!round.length) return;
    for (let attempt = 0; ; attempt++) {
      const attachment = await phase('data.attachment', () => this.requiredAttachment(attachmentId));
      if (!isSnapshotDriver(attachment.driver)) throw new Error('only snapshot-backed resources hold files');
      const current = attachment.currentRevisionId ? await phase('data.attachment', () => this.store.getResourceRevision(attachment.currentRevisionId!)) : undefined;
      // A folder deleted as a sync client last saw it (`seen`): refused if anything at or under it was logged since. The log
      // holds every version up to `current` (their rows commit with them); a version made after it fails this round's
      // promotion, and the round is written again on it and checked again (wiki planned/files-drive P4-2).
      round = await phase('data.refuse-unseen', () => this.refuseUnseen(attachment, round));
      if (!round.length) return;
      if (current && current.engine !== RESTIC_ENGINE)
        throw new Error(`${attachment.name} is still being converted to the current storage format; try again in an hour.`);
      const restic = this.restic;
      const repository = await phase('data.repository', () => restic.current(attachment));
      if (current && restic.of(attachment, current).name !== repository.name) throw new NativeWriteUnavailable(attachment.name);
      const ref = current ? storedRef(current) : undefined;
      const parted = Boolean(ref?.parts) || onDemand(attachment);
      // A one-file resource's write (path '') replaces its one file, under the name it has.
      let only: string | undefined;
      if (round.some((write) => write.batch.some((edit) => (edit.op === 'write' || edit.op === 'graft') && edit.path === ''))) {
        const entries = ref?.snapshot ? await restic.treeAt(repository, ref.snapshot, '') : undefined;
        only = entries?.length === 1 ? entries[0]!.name : path.posix.basename(attachment.target.kind === 'path' ? attachment.target.path : '') || attachment.name;
      }
      const batches = round.map((write) => only === undefined ? write.batch
        : write.batch.map((edit) => (edit.op === 'write' || edit.op === 'graft') && edit.path === '' ? { ...edit, path: only! } : edit));
      const written = await phase('data.write', () => restic.writeFiles(repository, ref && { ...ref, ...(current!.files != null ? { files: current!.files } : {}), bytes: current!.bytes },
        batches, { quota: true, ...(parted ? { partOf: partOfNode } : {}) }));
      // A one-file resource's change is of the resource itself: path ''.
      const changesOf = (changes: FileActivityChange[]) => only === undefined ? changes : changes.map((change) => change.path === only ? { ...change, path: '' } : change);
      const settle = (revisionId?: string) => written.results.forEach((result, at) => {
        const write = round[at]!;
        if (!result.ok) write.reject(result.error);
        else if (revisionId) write.resolve({ revisionId, changes: changesOf(result.changes) });
      });
      if (!written.snapshot && !written.parts) { settle(); return; }
      const capture = written.parts
        ? { parts: written.parts, files: written.files, bytes: written.bytes, added: written.added, fresh: written.fresh }
        : { snapshot: written.snapshot!, files: written.files, bytes: written.bytes, added: written.added };
      const fields = restic.revisionFields(capture, repository);
      const changes = written.results.flatMap((result) => result.ok ? changesOf(result.changes) : []);
      // Where each restored Trash item landed: its graft's own row comes last.
      const restores = written.results.flatMap((result, at) => result.ok ? (round[at]!.restores ?? [])
        .map((id) => ({ id, path: changesOf(result.changes).at(-1)?.path ?? '' })) : []);
      const activity = round[0]!.activity;
      let revision: ResourceRevision;
      try {
        revision = await phase('data.revision', () => this.store.saveAndPromoteResourceRevision({ attachmentId, parentRevisionId: current?.id, ...fields,
          metadata: { files: true } }, current?.id, activity.actor ? { changes, ...activity, ...(restores.length ? { restores } : {}) } : undefined));
      } catch (error) {
        await restic.discard(repository, written.fresh);
        // Changed meanwhile (a task's publication, another server's write): written again on the new current version.
        const now = await this.store.getResourceAttachment(attachmentId);
        if (now && (now.currentRevisionId ?? undefined) !== current?.id && attempt < 5) continue;
        throw error;
      }
      await phase('data.usage', async () => this.store.recordUsage({ organizationId: attachment.organizationId, projectId: attachment.projectId,
        provider: RESTIC_ENGINE, kind: 'resource.storage', quantity: written.added, unit: 'byte', costMicros: 0,
        fundingSource: (await this.store.getStorageLocation(fields.storageLocationId ?? ''))?.kind === 's3' ? 'byok' : 'managed',
        startedAt: revision.createdAt, endedAt: revision.createdAt,
        metadata: { attachmentId, revisionId: revision.id, files: capture.files } }));
      settle(revision.id);
      return;
    }
  }

  /** The resource's current version, written into `target` on this host (a
   * folder resource's files, or a file resource's one file named `name`), for
   * the Files page to change and save back with `importDirectory`. Refuses a
   * version larger than `maxBytes`: restoring it all to change one file
   * would take too long here (a task changes such data instead). */
  async restoreCurrentOnHost(attachmentId: string, target: string, maxBytes: number): Promise<{ revisionId?: string }> {
    const attachment = (await this.requiredAttachment(attachmentId));
    if (!isSnapshotDriver(attachment.driver)) throw new Error('only snapshot-backed resources hold files');
    fs.mkdirSync(target, { recursive: true });
    const revision = attachment.currentRevisionId ? await this.store.getResourceRevision(attachment.currentRevisionId) : undefined;
    if (!revision) return {};
    if (revision.engine !== RESTIC_ENGINE)
      throw new Error(`${attachment.name} is still being converted to the current storage format; try again in an hour.`);
    if ((revision.bytes ?? 0) > maxBytes) throw new ResourceTooLargeError(attachment.name);
    const repository = this.restic.of(attachment, revision);
    const ref = storedRef(revision);
    // An on-demand version keeps each top-level folder in its own snapshot, each rooted at the resource.
    for (const snapshot of ref.snapshot ? [ref.snapshot] : Object.values(ref.parts ?? {}).map((part) => part.snapshot))
      await this.restic.restoreOnHost(repository, snapshot, target);
    return { revisionId: revision.id };
  }

  /** Save `entry` of a directory on this host as the resource's new current version. */
  private async importPath(attachmentId: string, directory: string, entry: string, createdByTaskId?: string,
    activity?: { actor: string; via: FileActivityVia }): Promise<ResourceRevision> {
    const attachment = (await this.requiredAttachment(attachmentId));
    if (!isSnapshotDriver(attachment.driver)) throw new Error('only snapshot-backed resources accept files');
    const restic = this.restic;
    const repository = await restic.current(attachment);
    const current = attachment.currentRevisionId ? await this.store.getResourceRevision(attachment.currentRevisionId) : undefined;
    const parent = this.parentIn(repository, current);
    const whole = await restic.backupDirectory(directory, repository, { quota: true, entry, ...(parent ? { parent } : {}) });
    const capture = (await this.storedCapture(attachment, repository, whole, current)).capture;
    const fields = restic.revisionFields(capture, repository);
    // What it changed, told from the two versions' trees, goes into the log with it (one transaction).
    const actor = activity?.actor ?? (createdByTaskId ? `task:${createdByTaskId}` : undefined);
    const changes = actor ? await this.versionChanges(attachment, current, fields) : undefined;
    const revision = (await this.store.saveAndPromoteResourceRevision({ attachmentId, parentRevisionId: attachment.currentRevisionId,
      ...fields, metadata: { imported: true }, createdByTaskId }, attachment.currentRevisionId,
      changes && actor ? { changes, actor, via: activity?.via ?? 'import' } : undefined));
    (await this.store.recordUsage({ organizationId: attachment.organizationId, projectId: attachment.projectId,
      taskId: createdByTaskId, provider: RESTIC_ENGINE, kind: 'resource.storage', quantity: capture.added,
      unit: 'byte', costMicros: 0, fundingSource: (await this.store.getStorageLocation(fields.storageLocationId ?? ''))?.kind === 's3' ? 'byok' : 'managed',
      startedAt: revision.createdAt, endedAt: revision.createdAt,
      metadata: { attachmentId, revisionId: revision.id, files: capture.files } }));
    return revision;
  }

  /**
   * The file changes `to` makes over `from` (the file activity log, wiki
   * planned/files-drive D2): from the two versions' trees, reading only the
   * subtrees whose ids differ. A file-shaped resource is its one file (path
   * ''). Undefined when they cannot be told (another engine, another
   * repository, a read failing): the version is still saved, without rows —
   * a write never fails over its log (stated trade-off).
   */
  async versionChanges(attachment: ResourceAttachment, from: Pick<ResourceRevision, 'sealedRef' | 'engine'> | undefined,
    to: Pick<ResourceRevision, 'sealedRef' | 'engine'>): Promise<FileActivityChange[] | undefined> {
    try {
      if (to.engine !== RESTIC_ENGINE || (from && from.engine !== RESTIC_ENGINE)) return undefined;
      const repository = this.restic.of(attachment, to);
      if (from && this.restic.of(attachment, from).name !== repository.name) return undefined;
      const diff = await this.restic.diffVersions(repository, from ? storedRef(from) : undefined, storedRef(to));
      if (fileShaped(attachment)) {
        const file = diff.find((change) => change.after?.type === 'file');
        return file ? [{ path: '', op: from ? 'change' : 'add', kind: 'file', ...(file.after?.identity ? { contentId: file.after.identity } : {}),
          ...(file.after?.size !== undefined ? { size: file.after.size } : {}) }] : [];
      }
      return changesFromDiff(diff);
    } catch (error) {
      console.warn(`[file activity] ${attachment.name}: could not tell what changed: ${message(error)}`);
      return undefined;
    }
  }

  /** A task's publication as the log records it: by the task, `via: task`. */
  private async taskActivity(taskId: string, attachment: ResourceAttachment, from: ResourceRevision | undefined,
    to: Pick<ResourceRevision, 'sealedRef' | 'engine'>): Promise<FileActivityInput | undefined> {
    const changes = await this.versionChanges(attachment, from, to);
    return changes ? { changes, actor: `task:${taskId}`, via: 'task' } : undefined;
  }

  /** One-time exit ramp for the deprecated host-only copyGlobs setting. The
   * accepted files become ordinary typed attachments at their original world
   * locations; no compatibility KV/object plane is introduced. */
  async migrateCopyGlobs(project: Project): Promise<CopyGlobsMigrationResult> {
    const globs = project.config.copyGlobs ?? [];
    const result: CopyGlobsMigrationResult = {
      environmentSecrets: [], fileSecrets: [], data: [], reused: [], skipped: [],
    };
    if (!globs.length) return result;
    const sources = project.config.repos ?? [];
    const repoNames = copyGlobRepoNames(sources);
    const created: string[] = [];
    try {
      for (let index = 0; index < sources.length; index++) {
        const source = sources[index]!;
        const local = expandPath(source);
        const managed = managedRepoPath(source);
        const root = fs.existsSync(local) ? local : fs.existsSync(managed) ? managed : undefined;
        if (!root) throw new Error(`cannot migrate copyGlobs because repository "${source}" has no local checkout`);
        const entries = fs.readdirSync(root, { withFileTypes: true });
        const seen = new Set<string>();
        for (const glob of globs) {
          const pattern = copyGlobRegExp(glob);
          for (const entry of entries) {
            if (!entry.isFile() || !pattern.test(entry.name) || seen.has(entry.name)) continue;
            seen.add(entry.name);
            const absolute = path.join(root, entry.name);
            let data: Buffer | undefined;
            try { data = await readSmallFile(absolute, COPY_GLOB_SECRET_BYTES); }
            catch (error) {
              throw new Error(`could not read copyGlobs match "${source}:${entry.name}": ${
                error instanceof Error ? error.message : String(error)}`);
            }
            // copyGlobs copied each match into its own checkout; keep it there.
            const target = { path: entry.name, repository: repoNames[index]! };
            const label = locationLabel(target);
            const sourceRecord = { migratedFrom: 'copyGlobs', repository: source, path: entry.name };
            const env = data && /^\.env(?:\.|$)/i.test(entry.name) ? parseCopyEnv(data.toString('utf8')) : [];
            if (env.length) {
              for (const value of env) {
                const existing = (await this.store.listResourceAttachments(project.id, true)).find((attachment) =>
                  attachment.driver === 'secret@1' && attachment.target.kind === 'environment'
                  && attachment.target.name === value.name && sameLocation(attachment.target.dotenv, target));
                if (existing) { result.reused.push(value.name); continue; }
                const id = newId('resource'), handle = `resource:${id}:credential`;
                (await this.broker.registerHandle(handle, value.value, organizationScope(project.organizationId!)));
                try {
                  (await this.store.createResourceAttachment({ id, organizationId: project.organizationId!,
                    projectId: project.id, name: dotenvSecretName(target, value.name), driver: 'secret@1',
                    target: { kind: 'environment', name: value.name, dotenv: target }, access: 'read', isolation: 'fork',
                    source: sourceRecord, credentialHandles: [handle], publish: 'discard' }));
                } catch (error) { (await this.broker.deleteHandle(handle)); throw error; }
                created.push(id); result.environmentSecrets.push(value.name);
              }
              continue;
            }
            const existing = (await this.store.listResourceAttachments(project.id, true)).find((attachment) =>
              attachment.target.kind === 'path' && sameLocation(attachment.target, target));
            if (existing) { result.reused.push(label); continue; }
            if (data && !data.includes(0)) {
              const id = newId('resource'), handle = `resource:${id}:credential`;
              (await this.broker.registerHandle(handle, data.toString('utf8'), organizationScope(project.organizationId!)));
              try {
                (await this.store.createResourceAttachment({ id, organizationId: project.organizationId!,
                  projectId: project.id, name: copyGlobSecretName(entry.name), driver: 'secret@1',
                  target: { kind: 'path', ...target }, access: 'read', isolation: 'fork',
                  source: sourceRecord, credentialHandles: [handle], publish: 'discard' }));
              } catch (error) { (await this.broker.deleteHandle(handle)); throw error; }
              created.push(id); result.fileSecrets.push(label);
            } else {
              const attachment = (await this.store.createResourceAttachment({ organizationId: project.organizationId!,
                projectId: project.id, name: `Imported ${entry.name}`, driver: 'volume@1',
                target: { kind: 'path', ...target }, access: 'read', isolation: 'fork',
                source: { ...sourceRecord, shape: 'file' }, credentialHandles: [], publish: 'discard' }));
              created.push(attachment.id);
              const stat = await fs.promises.stat(absolute);
              await this.importFiles(attachment.id,
                [{ path: entry.name, data: data ?? fs.createReadStream(absolute) as AsyncIterable<Buffer>,
                  bytes: stat.size }]);
              result.data.push(label);
            }
          }
        }
      }
      (await this.store.updateProjectConfig(project.id, { copyGlobs: [] }));
      (await this.store.appendAudit({ principalId: 'system:copyglobs-migration', action: 'resource:migrate-copyglobs',
        scopeKey: `project:${project.id}`, detail: {
          environmentSecrets: result.environmentSecrets, fileSecrets: result.fileSecrets,
          data: result.data, reused: result.reused, skipped: result.skipped,
        } }));
      return result;
    } catch (error) {
      for (const id of created.reverse()) await this.deleteAttachment(id).catch(() => undefined);
      throw error;
    }
  }

  /** Remove control-plane records, credentials, and revision manifests. Shared
   * content chunks are left for the snapshot engine's mark-and-sweep policy. */
  /** Delete a revision only if nothing references it, then its objects. A
   * failure deleting objects leaks bytes rather than leaving a dangling row. */
  async deleteRevision(revisionId: string, options: { allowCurrent?: boolean } = {}): Promise<ResourceRevision | undefined> {
    const revision = (await this.store.deleteResourceRevisionIfUnreferenced(revisionId, options));
    if (revision) await this.deleteRevisionData(revision).catch((error) =>
      console.warn(`resource revision ${revision.id}: objects not deleted: ${error instanceof Error ? error.message : String(error)}`));
    return revision;
  }

  /** A deleted revision's snapshot is forgotten (its data goes with the next
   * prune); a legacy one releases its chunks. */
  private async deleteRevisionData(revision: ResourceRevision, owner?: ResourceAttachment): Promise<void> {
    if (revision.engine !== RESTIC_ENGINE) return this.engine.delete?.(revision, owner);
    const attachment = owner ?? await this.store.getResourceAttachment(revision.attachmentId);
    if (!attachment) return;
    // An on-demand version's unchanged parts are other versions' too.
    const ref = storedRef(revision);
    const repository = this.restic.of(attachment, revision);
    const snapshots = ref.snapshot ? [ref.snapshot] : Object.values(ref.parts ?? {}).map((part) => part.snapshot);
    // Now, so its space is freed at the next prune; a save holding the
    // repository leaves it to upkeep.
    await this.restic.forgetUnreferenced(repository, snapshots).catch(() => this.restic.discard(repository, snapshots));
  }

  /** Where an upload into this data stores its parts: the repository new
   * versions go to, and the storage location whose quota counts them (wiki
   * features/project-files § Resumable uploads). */
  async uploadPlace(attachmentId: string): Promise<{ repository: string; storageLocationId?: string }> {
    const repository = await this.restic.current(await this.uploadAttachment(attachmentId));
    return { repository: repository.name, ...(repository.storageLocationId ? { storageLocationId: repository.storageLocationId } : {}) };
  }

  /** One part of a resumable upload, stored as blobs of the data's repository and anchored (ResticResources.storeUploadPart). */
  async storeUploadPart(attachmentId: string, upload: { id: string; tail?: string; parts: string[] }, source: AsyncIterable<Uint8Array>,
    final: (size: number) => boolean): Promise<{ content: string[]; size: number; tail?: string; tailSize: number; tree?: string; anchor: string }> {
    const attachment = await this.uploadAttachment(attachmentId);
    return this.restic.storeUploadPart(await this.restic.current(attachment), upload, source, final, { quota: true });
  }

  /** Anchors an upload no longer needs (replaced by a newer one, or the upload is over): upkeep forgets them, and the next prune frees what only they held. */
  async discardAnchors(repositoryName: string, anchors: string[]): Promise<void> {
    const repository = await this.repositoryNamed(repositoryName);
    if (repository && anchors.length) await this.restic.discard(repository, anchors);
  }

  /** A resumable upload a change wrote: its row goes, and its anchor (the version names its blobs now). */
  async usedUpload(upload: FileUploadRow): Promise<void> {
    if (!(await deleteFileUpload(this.store.db, upload.id, Date.now() + 60_000))) return;
    if (upload.anchor) await this.discardAnchors(upload.repository, [upload.anchor]);
  }

  /** The data an upload goes into; removed in Settings meanwhile, the upload is over (410). */
  private async uploadAttachment(attachmentId: string): Promise<ResourceAttachment> {
    const attachment = await this.store.getResourceAttachment(attachmentId);
    if (!attachment || !isSnapshotDriver(attachment.driver)) throw new UploadError('The data this upload was going into is gone.', 410);
    return attachment;
  }

  /** Remove an upload (given up, or expired) unless a part is arriving: its
   * anchor is forgotten and the next prune of its repository reclaims what it stored, and data it made
   * that never got a version goes with it. False when a part is arriving. */
  async discardUpload(upload: FileUploadRow, now = Date.now()): Promise<boolean> {
    if (!(await deleteFileUpload(this.store.db, upload.id, now))) return false;
    // Its anchor goes at upkeep's next forget, and what only it held at a prune
    // after: at most the bytes it received (an anchor adds nothing to the estimate).
    if (upload.anchor) await this.discardAnchors(upload.repository, [upload.anchor]);
    if (upload.anchor && upload.received > 0) await this.store.markRepositoryGarbage(upload.repository, { bytes: upload.received }, now);
    // Data made for uploads (a large file kept as data in a repository's folder) that none of them wrote into yet.
    const attachment = await this.store.getResourceAttachment(upload.attachmentId);
    if (attachment && (upload.madeAttachment || (attachment.source as { madeForUpload?: unknown }).madeForUpload === true)
      && !attachment.currentRevisionId && !(await attachmentHasUploads(this.store.db, attachment.id, upload.id)))
      await this.deleteAttachment(attachment.id);
    return true;
  }

  /** Uploads left past their expiry, removed (their bytes go at the next prune). */
  async expireUploads(now = Date.now()): Promise<number> {
    let expired = 0;
    for (const upload of await expiredFileUploads(this.store.db, now)) {
      try { if (await this.discardUpload(upload, now)) expired++; }
      catch (error) { console.warn(`upload ${upload.id}: not removed yet: ${message(error)}`); }
    }
    return expired;
  }

  /** Hourly upkeep of the resource repositories: forget snapshots no version
   * names (after a day, so a save in progress is never touched), prune what
   * that freed, and move a batch of versions saved before restic into it
   * (10 GiB a run: the bytes pass through this host). */
  async maintainRepositories(now = Date.now(), options: { convertBytes?: number; signal?: AbortSignal } = {})
    : Promise<{ forgotten: number; pruned: number; converted: number; keyed: number }> {
    // Uploads given up by being left: what they stored goes with this run's prune.
    await this.expireUploads(now);
    // What saves discarded first: known to be unneeded, it need not wait a day.
    let forgotten = await this.restic.forgetDiscarded((name) => this.repositoryNamed(name));
    const byRepository = new Map<string, string[]>();
    for (const snapshot of await this.store.unreferencedRepositorySnapshots(now - 24 * 3_600_000))
      byRepository.set(snapshot.repository, [...byRepository.get(snapshot.repository) ?? [], snapshot.name]);
    for (const [name, snapshots] of byRepository) {
      const repository = await this.repositoryNamed(name);
      if (!repository || await this.restic.saveInProgress(repository)) continue;
      try { forgotten += await this.restic.forget(repository, snapshots); }
      catch (error) { console.warn(`resource repository ${name}: could not forget unused versions: ${message(error)}`); }
    }
    const converted = await this.convertLegacyRevisions(options.convertBytes ?? 10 * 2 ** 30);
    // Repositories made before fast keys get one (~0.5 s of this host's CPU
    // each, once), five minutes' worth per run: restic in a world then opens
    // them in a millisecond (restic-keys.ts).
    const keyed = await this.restic.addFastKeys((name) => this.repositoryNamed(name), Date.now() + FAST_KEYS_PER_RUN_MS);
    return { forgotten, pruned: await this.pruneRepositories({ now, ...(options.signal ? { signal: options.signal } : {}) }), converted, keyed };
  }

  /**
   * Prune the repositories whose garbage is worth it now (restic-prune-policy.ts:
   * at most daily, when the estimate is large or the garbage a week old), or,
   * given `only`, those a person or the quota policy just freed space in: those
   * now, whatever the schedule (Delete older versions, over quota). A save
   * holding a repository makes it wait for the next run. `signal` (a shutdown)
   * stops the prune running and starts no other.
   */
  async pruneRepositories(options: { only?: readonly string[]; now?: number; signal?: AbortSignal } = {}): Promise<number> {
    await this.adoptLegacyPruneMarks();
    const now = options.now ?? Date.now();
    if (options.only) for (const name of options.only) await this.store.requestRepositoryPrune(name, now);
    let pruned = 0;
    for (const state of await this.store.repositoryPruneStates(options.only)) {
      if (options.signal?.aborted) break;
      if (state.markedAt === undefined) continue;
      const repository = await this.repositoryNamed(state.repository);
      if (!repository) { await this.store.deleteRepositoryPruneState(state.repository); continue; }
      const stored = await this.store.repositoryStoredBytes(state.repository);
      const decision = pruneDecision(state, now, stored);
      if (!decision.due) continue;
      // An upload in progress does not hold it: its anchor snapshot keeps its blobs.
      if (await this.restic.saveInProgress(repository)) continue;
      const why = { rule: decision.reason!, thresholdBytes: worthBytes(stored) };
      try { await this.restic.prune(repository, why, options.signal ? { signal: options.signal } : {}); pruned++; }
      catch (error) { console.warn(`resource repository ${repository.name}: prune deferred: ${message(error)}`); continue; }
      await this.derivedFiles?.pruned(repository.name, () => this.restic.native(repository))
        .catch((error) => console.warn(`resource repository ${repository.name}: derived files not checked: ${message(error)}`));
    }
    return pruned;
  }

  /** Prune now the repositories of these resources that hold garbage (the
   * quota policy needs the space). `signal` (a shutdown): none starts; the
   * requests stay for the next run. */
  async pruneResources(attachmentIds: Iterable<string>, options: { signal?: AbortSignal } = {}): Promise<number> {
    await this.adoptLegacyPruneMarks();
    const only = (await this.prunesOf(attachmentIds)).filter((state) => state.markedAt !== undefined).map((state) => state.repository);
    return only.length ? this.pruneRepositories({ only, ...(options.signal ? { signal: options.signal } : {}) }) : 0;
  }

  /** Free now what deleting these versions left (Delete older versions, over
   * quota): their repositories are pruned whatever the estimate says. A
   * version can be the only holder of data an earlier snapshot added and an
   * earlier prune kept for it: its forget estimates nothing. */
  async pruneRevisions(revisions: Iterable<ResourceRevision>, options: { signal?: AbortSignal } = {}): Promise<number> {
    const names = new Set<string>();
    for (const revision of revisions) {
      if (revision.engine !== RESTIC_ENGINE) continue;
      const attachment = await this.store.getResourceAttachment(revision.attachmentId);
      if (attachment) names.add(this.restic.of(attachment, revision).name);
    }
    for (const name of names) await this.store.markRepositoryGarbage(name, { unestimated: 1 });
    return names.size ? this.pruneRepositories({ only: [...names], ...(options.signal ? { signal: options.signal } : {}) }) : 0;
  }

  /** Whether a prune asked for in these resources' repositories has not
   * finished yet (a save held the repository, it failed or was stopped and
   * waits to be retried), unless it has failed in a row as often as the
   * policy retries: what it would free is not freed yet. */
  async prunesPending(attachmentIds: Iterable<string>): Promise<boolean> {
    return (await this.prunesOf(attachmentIds)).some((state) => state.markedAt !== undefined && state.requestedAt !== undefined
      && state.interruptions + 1 < PRUNE_POLICY.retries);
  }

  private async prunesOf(attachmentIds: Iterable<string>): Promise<RepositoryPruneState[]> {
    const ids = new Set(attachmentIds);
    return (await this.store.repositoryPruneStates()).filter((state) => ids.has(parseRepositoryName(state.repository)?.attachmentId ?? ''));
  }

  /** Marks a release before task #1677 left (kv `restic-prune:<repository>`, a
   * time): garbage without a figure since then. A release draining beside this
   * one may still write them, so every run looks. */
  private async adoptLegacyPruneMarks(): Promise<void> {
    for (const { key, value } of await this.store.kvEntries('restic-prune:')) {
      const at = Number(value);
      await this.store.markRepositoryGarbage(key.slice('restic-prune:'.length), { unestimated: 1 }, Number.isFinite(at) && at > 0 ? at : Date.now());
      await this.store.kvDelete(key);
    }
  }

  private async repositoryNamed(name: string): Promise<Repository | undefined> {
    const parsed = parseRepositoryName(name);
    const attachment = parsed && await this.store.getResourceAttachment(parsed.attachmentId);
    return attachment ? this.restic.repository(attachment, parsed.storageLocationId) : undefined;
  }

  /** A whole snapshot entering an on-demand resource's history (an import, a
   * laptop's push), as parts: a part no different from `baseline`'s keeps
   * its snapshot. `changed` is false when no part differs. */
  private async storedCapture(attachment: ResourceAttachment, repository: Repository, capture: ResticCapture, baseline?: ResourceRevision)
    : Promise<{ capture: ResticCapture | PartsCapture; changed: boolean }> {
    if (!onDemand(attachment) && !isParted(baseline)) return { capture, changed: true };
    const restic = this.restic;
    const comparable = baseline?.engine === RESTIC_ENGINE && restic.of(attachment, baseline).name === repository.name;
    const base = comparable ? await this.partsOf(attachment, baseline!) : undefined;
    // Folders no different from their part already saved are not split out again.
    const split = await restic.split(repository, capture.snapshot, base ? { reuse: await restic.unchangedParts(repository, capture.snapshot, base) } : {});
    const parts = { ...split.parts };
    let changed = !base || Object.keys(base).some((name) => !parts[name]);
    let added = 0;
    for (const [name, part] of Object.entries(parts)) {
      const prior = base?.[name];
      if (prior) {
        // Reused as it was (its own totals: a rewritten snapshot's summary is the whole one's).
        if (prior.snapshot === part.snapshot) { parts[name] = prior; continue; }
        const difference = await restic.diff(repository, prior.snapshot, part.snapshot);
        if (difference.added + difference.modified + difference.deleted === 0) { parts[name] = prior; continue; }
        added += difference.bytes;
      } else added += part.bytes;
      changed = true;
    }
    const used = new Set(Object.values(parts).map((part) => part.snapshot));
    await restic.discard(repository, split.fresh.filter((id) => !used.has(id)));
    return { capture: { parts, ...partsTotals(parts), added: base ? added : capture.added, fresh: split.fresh.filter((id) => used.has(id)) }, changed };
  }

  /** A revision's snapshot as the parent of a save into `repository`: only a
   * snapshot in that same repository can be one. */
  private parentIn(repository: Repository, revision: ResourceRevision | undefined): string | undefined {
    return revision?.engine === RESTIC_ENGINE && !isParted(revision) && revision.attachmentId === repository.attachment.id
      && this.restic.of(repository.attachment, revision).name === repository.name ? resticRef(revision).snapshot : undefined;
  }

  /** Move versions saved before restic into their resource's repository, in
   * place (the revision keeps its id), then release their old chunks. Current
   * versions go first. Bytes pass through this host once, in a scratch directory. */
  async convertLegacyRevisions(maxBytes: number): Promise<number> {
    const restic = this.restic;
    let converted = 0;
    let bytes = 0;
    for (const revision of await this.store.legacyResourceRevisions(1000)) {
      // Its bytes pass through the same process that relays worlds' saves: a
      // task saving a resource goes first, and the rest waits for the next run.
      if (bytes >= maxBytes || await restic.busy()) break;
      const attachment = await this.store.getResourceAttachment(revision.attachmentId);
      if (!attachment) continue;
      const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'karmax-convert-'));
      try {
        await this.engine.restore(revision, async (file, data, offset) => {
          const destination = path.join(scratch, ...safePath(file).split('/'));
          await fs.promises.mkdir(path.dirname(destination), { recursive: true });
          const handle = await fs.promises.open(destination, offset ? 'r+' : 'w');
          try { await handle.write(data, 0, data.length, offset); } finally { await handle.close(); }
        });
        // Converted into the location the version was saved in.
        const repository = restic.repository(attachment, revision.storageLocationId);
        const capture = await restic.backupDirectory(scratch, repository, { quota: false });
        const fields = restic.revisionFields(capture, repository);
        if (await this.store.convertResourceRevision(revision.id, revision.sealedRef, fields)) {
          await this.engine.delete?.(revision, attachment);
          converted++; bytes += revision.bytes;
        } else await restic.discard(repository, [capture.snapshot]);
      } catch (error) {
        console.warn(`resource revision ${revision.id}: not converted to restic yet: ${message(error)}`);
      } finally { await fs.promises.rm(scratch, { recursive: true, force: true }); }
    }
    return converted;
  }

  async deleteAttachment(attachmentId: string): Promise<void> {
    const attachment = (await this.store.getResourceAttachment(attachmentId));
    if (!attachment) return;
    await this.engine.abandonProgress?.(attachment);
    for (const revision of (await this.store.listResourceRevisions(attachmentId)))
      if (revision.engine !== RESTIC_ENGINE) await this.engine.delete?.(revision);
    const repositories = this.derivedFiles ? [...new Set((await this.store.attachmentRepositoryFiles(attachment.id)).map((file) => file.repository))] : [];
    await this.restic.removeRepositories(attachment);
    await this.derivedFiles?.removed(repositories).catch((error) => console.warn(`resource ${attachment.id}: derived files not released: ${message(error)}`));
    // Only the resource's own secret is its to delete. A vault item it projects
    // may control a live external account or serve another project, and any
    // other handle belongs to someone else (AU-40).
    const own = resourceSecretHandle(attachment.id);
    if (attachment.credentialHandles.includes(own)) (await this.broker.deleteHandle(own));
    (await this.store.deleteResourceAttachment(attachmentId));
  }

  async deleteProject(projectId: string): Promise<void> {
    for (const attachment of (await this.store.listResourceAttachments(projectId, true))) await this.deleteAttachment(attachment.id);
    await this.derivedFiles?.projectRemoved(projectId).catch((error) => console.warn(`project ${projectId}: derived files not released: ${message(error)}`));
    (await this.store.kvDelete(`project-environment:${projectId}`));
    (await this.store.kvDelete(`project-environment-builds:${projectId}`));
    (await this.store.kvDelete(`project-services:${projectId}`));
  }

  async deleteOrganizationKey(organizationId: string): Promise<void> {
    (await this.broker.deleteHandle(organizationKeyHandle(organizationId)));
  }

  /** Declare a non-secret path from the caller's current generation. The
   * disabled attachment reserves its accepted shape; the bytes are snapshotted
   * later by {@link stageCandidates}, which the workflow runs as a durable
   * activity at the end of Do. A multi-GB snapshot must not depend on the
   * agent's HTTP call, its turn, or the gateway process staying up. */
  async proposePath(taskId: string, input: { path: string; name: string; target: ResourceTarget;
    access?: ResourceAccess; publish?: ResourcePublishPolicy; driver?: 'volume@1' | 'object-tree@1' }): Promise<ProposedResourceCandidate> {
    const { task, project, handle, world } = await this.currentTaskWorld(taskId);
    const sourcePath = safePath(input.path);
    if (sourcePath === '.' || sourcePath === '.env' || sourcePath === '.git' || sourcePath.startsWith('.git/')
      || sourcePath.startsWith('.karmax-injection/'))
      throw new Error('candidate path must name declared non-secret task output, not the world root or an injection path');
    const projections = Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string }>);
    if (projections.some((projection) => projection.target
      && pathsOverlap(projection.target, worldWorkingRelativePath(handle, sourcePath))))
      throw new Error('path already belongs to an attached resource; promote that resource instead');
    if ((await this.store.listResourceCandidates(taskId, false)).some((candidate) => candidate.sourcePath
      && pathsOverlap(candidate.sourcePath, sourcePath)))
      throw new Error('path is already staged as a resource candidate');
    const kind = await world.exec('bash', ['-lc', `if test -f ${quote(sourcePath)}; then printf file; elif test -d ${quote(sourcePath)}; then printf directory; else exit 1; fi`]);
    if (kind.code !== 0) throw new Error('candidate path must be an existing regular file or directory in this task world');
    const links = await world.exec('bash', ['-lc',
      `test ! -L ${quote(sourcePath)} && test -z "$(find ${quote(sourcePath)} -type l -print -quit)"`]);
    if (links.code !== 0) throw new Error('candidate paths cannot contain symbolic links');
    const access = input.access ?? 'read';
    const publish = access === 'write' ? (input.publish ?? 'review') : 'discard';
    const attachment = (await this.store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
      name: input.name, driver: input.driver ?? 'volume@1', target: input.target, access, isolation: 'fork',
      source: { candidate: true, createdByTaskId: task.id, sourcePath, shape: kind.stdout === 'file' ? 'file' : 'directory' },
      credentialHandles: [], publish, enabled: false }));
    try {
      const candidate = (await this.store.createResourceCandidate({ organizationId: project.organizationId!, projectId: project.id,
        taskId, worldId: handle.id, worldGeneration: handle.generation ?? 1, attachmentId: attachment.id,
        sourceKind: 'path', sourcePath }));
      return { candidate, attachment };
    } catch (error) {
      (await this.store.deleteResourceAttachment(attachment.id));
      throw error;
    }
  }

  /** Snapshot every pending path candidate from the world generation that
   * proposed it, so Review shows, and Confirm adopts, the output as it is now.
   * A staged candidate is refreshed incrementally: unchanged files are neither
   * read nor uploaded. A transient failure is retried by the activity with the
   * other candidates still staged; a candidate with no snapshot whose world or
   * path is gone, or that still fails on the `final` attempt, is discarded with
   * its reason, which Review shows. An earlier snapshot is never thrown away. */
  async stageCandidates(taskId: string, options: { final?: boolean; checkContinue?: () => Promise<void>;
    onProgress?: (progress: StagingProgress) => void } = {}): Promise<StagedResourceCandidates> {
    const result: StagedResourceCandidates = { staged: [], failed: [] };
    const transient: unknown[] = [];
    const candidates = (await this.store.listResourceCandidates(taskId, false)).filter((candidate) => candidate.sourceKind === 'path');
    for (const [index, candidate] of candidates.entries()) {
      await options.checkContinue?.();
      try {
        const progress = options.onProgress && ((done: Omit<StagingProgress, 'path' | 'index' | 'count'>) =>
          options.onProgress!({ path: candidate.sourcePath!, index, count: candidates.length, ...done }));
        if (await this.stageCandidate(taskId, candidate, options.checkContinue, progress)) result.staged.push(candidate.id);
        if (candidate.error) await this.store.recordResourceCandidateError(candidate.id, null);
      } catch (error) {
        await options.checkContinue?.(); // cancellation is not a staging failure
        if ((await this.store.getResourceCandidate(candidate.id))?.state !== 'pending') continue;
        const reason = error instanceof Error ? error.message : String(error);
        const staged = Boolean((await this.store.getResourceAttachment(candidate.attachmentId))?.currentRevisionId);
        if (!staged && !(error instanceof UnstageableCandidate)) await this.store.recordResourceCandidateError(candidate.id, reason);
        // A provider that cannot start the world yet (an outage, a full
        // account limit) is waited out by the workflow, last attempt or not.
        if ((!options.final || error instanceof ProviderOutage) && !(error instanceof UnstageableCandidate)) { transient.push(error); continue; }
        // A refresh that still fails keeps the snapshot already taken.
        if (staged) continue;
        if (error instanceof UnstageableCandidate) {
          // Its world or path is gone: nothing could ever save it.
          await this.discardCandidate(taskId, candidate.id, 'system:resource-stage-failed', reason);
          result.failed.push({ candidateId: candidate.id, sourcePath: candidate.sourcePath, error: reason });
          continue;
        }
        // Anything else may yet save: the output stays in its world, pending, with
        // the reason shown at Review, and Confirm tries again. Only an explicit
        // Exclude gives it up (pramana#1 lost raw_data to an automatic discard).
        result.failed.push({ candidateId: candidate.id, sourcePath: candidate.sourcePath, error: reason });
      }
    }
    if (transient.length) throw transient[0];
    return result;
  }

  /** True when a new revision was promoted. */
  private async stageCandidate(taskId: string, candidate: ResourceCandidate, checkContinue?: () => Promise<void>,
    onProgress?: (done: Omit<StagingProgress, 'path' | 'index' | 'count'>) => void): Promise<boolean> {
    const attachment = await this.store.getResourceAttachment(candidate.attachmentId);
    if (!attachment) throw new UnstageableCandidate('resource candidate attachment is unavailable');
    const baseline = attachment.currentRevisionId ? await this.store.getResourceRevision(attachment.currentRevisionId) : undefined;
    const current = (await this.store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!current || candidate.worldId !== current.id || candidate.worldGeneration !== (current.generation ?? 1)) {
      if (baseline) return false; // keep the snapshot taken while the world lived
      throw new UnstageableCandidate('the task world that produced this output no longer exists');
    }
    const { project, handle, world } = await this.currentTaskWorld(taskId);
    const sourcePath = candidate.sourcePath!;
    // A vanished path would otherwise capture as an empty, "successful" snapshot.
    const present = await world.exec('bash', ['-lc', `if test -e ${quote(sourcePath)}; then echo present; else echo absent; fi`]);
    if (present.code !== 0 || !['present', 'absent'].includes(present.stdout.trim()))
      throw new Error(`could not inspect ${sourcePath}: ${present.stderr || present.stdout || `exit ${present.code}`}`);
    if (present.stdout.trim() === 'absent') {
      if (baseline) return false;
      throw new UnstageableCandidate(`${sourcePath} no longer exists in the task world`);
    }
    // restic resumes an interrupted save from what it already stored, and a
    // retried activity finds the save still running in the world.
    const place = { world, path: path.posix.resolve(worldWorkingDirectory(handle), sourcePath), file: fileShaped(attachment) };
    const captured = await this.capture(place, attachment, baseline, { key: `candidate:${candidate.id}`, quota: true, checkContinue,
      onProgress: (progress) => onProgress?.(progress) });
    if (!captured) return false;
    // Discarded or staged by someone else meanwhile, this throws; the snapshot
    // no revision names goes with the next sweep (collectRepositoryGarbage).
    const revision = (await this.store.saveAndPromoteResourceRevision({ attachmentId: attachment.id, parentRevisionId: baseline?.id,
      ...captured.fields, metadata: { candidate: true, sourcePath }, createdByTaskId: taskId }, baseline?.id,
      await this.taskActivity(taskId, attachment, baseline, captured.fields)));
    (await this.store.recordUsage({ organizationId: project.organizationId!, projectId: project.id, taskId,
      worldId: handle.id, provider: RESTIC_ENGINE, kind: 'resource.storage', quantity: captured.capture.added, unit: 'byte',
      costMicros: 0, fundingSource: (await this.store.getStorageLocation(captured.fields.storageLocationId ?? ''))?.kind === 's3' ? 'byok' : 'managed',
      startedAt: candidate.createdAt, endedAt: Date.now(),
      metadata: { candidateId: candidate.id, attachmentId: attachment.id, revisionId: revision.id, files: captured.fields.files } }));
    (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:candidate-stage',
      scopeKey: `project:${project.id}`, detail: { candidateId: candidate.id, attachmentId: attachment.id,
        sourcePath, worldGeneration: candidate.worldGeneration, bytes: captured.fields.bytes, files: captured.fields.files,
        ...(baseline ? { refreshedFrom: baseline.id } : {}) } }));
    return true;
  }

  /** Save a resource from a world as a new snapshot, deduplicated against
   * `baseline` (the version the world started from). Undefined when nothing
   * changed since `baseline`: then there is no new version to record. */
  private async capture(place: ResticPlace, attachment: ResourceAttachment, baseline: ResourceRevision | undefined,
    options: { key: string; quota: boolean; checkContinue?: () => Promise<void>; onProgress?: (progress: { files: number;
      totalFiles: number; bytes: number; totalBytes: number }) => void }): Promise<{ capture: ResticCapture;
      fields: ReturnType<ResticResources['revisionFields']> } | undefined> {
    const restic = this.restic;
    const repository = await restic.current(attachment);
    const elsewhere = await this.changesElsewhere(place, repository, baseline, options);
    if (elsewhere && noChanges(elsewhere)) return undefined;
    const parent = this.parentIn(repository, baseline);
    // No snapshot at all when nothing changed since the baseline (task #1677: such snapshots were discarded, forgotten and pruned).
    const capture = await restic.backup(place, repository, { ...options, ...(parent ? { parent, skipIfUnchanged: true } : {}) });
    if (capture.unchanged) return undefined;
    if (parent) {
      const changes = await restic.diff(repository, parent, capture.snapshot);
      if (changes.added + changes.modified + changes.deleted === 0) {
        await restic.discard(repository, [capture.snapshot]);
        return undefined;
      }
    }
    return { capture, fields: restic.revisionFields(capture, repository) };
  }


  /** Create a reviewable projection of a vault item without resolving its
   * plaintext. Authorization/provenance of the item is checked by KarmaxApi. */
  async proposeCredential(taskId: string, input: { itemId: string; field: string; credentialHandle: string;
    name: string; driver: 'secret@1' | 'service@1' | 'database@1'; target: ResourceTarget;
    access?: ResourceAccess; source?: Record<string, unknown> }): Promise<ProposedResourceCandidate> {
    const { task, project, handle } = await this.currentTaskWorld(taskId);
    if (!await this.broker.hasHandle(input.credentialHandle)) throw new Error('vault item field is not stored');
    const shared = input.driver === 'service@1' || input.driver === 'database@1';
    const attachment = (await this.store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
      name: input.name, driver: input.driver, target: input.target, access: input.access ?? 'read',
      isolation: shared ? 'shared' : 'fork', source: { ...input.source, candidate: true,
        createdByTaskId: task.id, vaultItemId: input.itemId, vaultField: input.field },
      credentialHandles: [input.credentialHandle], publish: 'discard', enabled: false }));
    try {
      const candidate = (await this.store.createResourceCandidate({ organizationId: project.organizationId!, projectId: project.id,
        taskId, worldId: handle.id, worldGeneration: handle.generation ?? 1, attachmentId: attachment.id,
        sourceKind: 'vault-item', vaultItemId: input.itemId, vaultField: input.field }));
      (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:candidate-stage',
        scopeKey: `project:${project.id}`, detail: { candidateId: candidate.id, attachmentId: attachment.id,
          vaultItemId: input.itemId, vaultField: input.field, worldGeneration: candidate.worldGeneration } }));
      return { candidate, attachment };
    } catch (error) {
      (await this.store.deleteResourceAttachment(attachment.id));
      throw error;
    }
  }

  async adoptCandidate(taskId: string, candidateId: string, resolvedBy: string): Promise<ProposedResourceCandidate> {
    const candidate = (await this.requiredCandidate(taskId, candidateId));
    if (candidate.state === 'adopted') {
      const attachment = (await this.store.getResourceAttachment(candidate.attachmentId));
      if (!attachment?.enabled) throw new Error('adopted resource candidate attachment is unavailable');
      const revision = attachment.currentRevisionId
        ? (await this.store.getResourceRevision(attachment.currentRevisionId)) : undefined;
      return { candidate, attachment, revision };
    }
    const adopted = (await this.store.adoptResourceCandidate(candidate.id, taskId, resolvedBy));
    (await this.store.kvDelete(`resource-candidate-observed:${candidate.id}`));
    // An interrupted refresh's saved progress is not part of what was adopted.
    await this.engine.abandonProgress?.(adopted.attachment);
    const revision = adopted.attachment.currentRevisionId
      ? (await this.store.getResourceRevision(adopted.attachment.currentRevisionId)) : undefined;
    (await this.store.appendAudit({ principalId: resolvedBy, action: 'resource:candidate-adopt',
      scopeKey: `project:${candidate.projectId}`, detail: { candidateId, attachmentId: candidate.attachmentId,
        taskId, worldId: candidate.worldId, worldGeneration: candidate.worldGeneration } }));
    return { ...adopted, revision };
  }

  async discardCandidate(taskId: string, candidateId: string, resolvedBy: string, error?: string): Promise<ResourceCandidate> {
    const existing = (await this.store.getResourceCandidate(candidateId));
    if (!existing || existing.taskId !== taskId) throw new Error('resource candidate does not belong to task');
    if (existing.state === 'discarded') return existing;
    const candidate = (await this.store.beginDiscardResourceCandidate(candidateId, taskId));
    await this.deleteAttachment(candidate.attachmentId);
    const discarded = (await this.store.resolveResourceCandidate(candidate.id, 'discarded', resolvedBy, error));
    (await this.store.kvDelete(`resource-candidate-observed:${candidate.id}`));
    (await this.store.appendAudit({ principalId: resolvedBy, action: 'resource:candidate-discard',
      scopeKey: `project:${candidate.projectId}`, detail: { candidateId, attachmentId: candidate.attachmentId,
        taskId, worldId: candidate.worldId, worldGeneration: candidate.worldGeneration, ...(error ? { error } : {}) } }));
    return discarded;
  }

  async discardTaskCandidates(taskId: string, resolvedBy: string): Promise<void> {
    for (const candidate of (await this.store.listResourceCandidates(taskId))
      .filter((value) => value.state === 'pending' || value.state === 'discarding'))
      await this.discardCandidate(taskId, candidate.id, resolvedBy);
  }

  /** Metadata-only safety net for ignored output that has neither an attachment
   * nor a staged candidate. No bytes are read and the bounded result is safe to
   * show at checkpoint/Review. A pull request of a task (SPEC §11.1) has no
   * world of its own: its task keeps the world and whatever is ignored in it. */
  async ignoredInventory(taskId: string, limit = 100, checkContinue?: () => Promise<void>,
    options: { wake?: boolean } = {}): Promise<IgnoredResourceInventory> {
    if (pullRequestOf(await this.store.getTask(taskId))) return { entries: [], truncated: false };
    if (options.wake === false) {
      // Looking at a task must not start its computer: a woken cloud machine
      // stays up with nothing to park it (production, 2026-11-01: the task
      // page's inventory woke parked VMs, a Hetzner one as a new billed hour).
      const current = (await this.store.currentWorld(taskId)) as WorldHandle | undefined;
      if (current && this.worlds.get(current.kind).capabilities?.remote && (await this.store.worldState(current.id)) !== 'ready')
        throw new WorldNotRunningError();
    }
    // The store says `ready` until a park in flight records it, so the provider
    // is asked too: it refuses to start a machine it finds stopped (production,
    // 2026-11-03: the page's refresh as a turn ended woke two Hetzner worlds).
    const { handle, world } = await this.currentTaskWorld(taskId, options.wake === false ? { wake: false } : undefined);
    const excluded = [
      ...Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string }>)
        .map((projection) => projection.target).filter((value): value is string => Boolean(value)),
      ...(await this.store.listResourceCandidates(taskId, false)).map((candidate) => candidate.sourcePath)
        .filter((value): value is string => Boolean(value)).map((value) => worldWorkingRelativePath(handle, value)),
    ];
    const found: IgnoredResourceInventory['entries'] = [];
    let truncated = false;
    const repos = worldRepos(handle);
    for (const repo of repos) {
      await checkContinue?.();
      const listed = await world.exec('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: repo.root });
      if (listed.code !== 0) continue;
      for (const raw of listed.stdout.split('\0').filter(Boolean)) {
        const local = raw.replace(/\/$/, '');
        const relative = repos.length > 1 ? `${repo.name}/${local}` : local;
        if (excluded.some((root) => pathsOverlap(root, relative))) continue;
        if (found.length >= Math.max(1, Math.min(limit, 500))) { truncated = true; break; }
        await checkContinue?.();
        const sized = await world.exec('du', ['-sb', '--', local], { cwd: repo.root });
        const bytes = sized.code === 0 ? Number(sized.stdout.trim().split(/\s+/)[0]) : 0;
        found.push({ ...(repos.length > 1 ? { checkout: repo.name } : {}), path: relative,
          bytes: Number.isFinite(bytes) ? bytes : 0, likelySecret: likelySecretPath(relative) });
      }
      if (truncated) break;
    }
    return { entries: found, truncated };
  }

  /**
   * Run `work` with every world it opens opened by `open`: a workflow's
   * activity passes its leased open, so resource work that wakes a parked
   * world (a sub-task's delivery before the next turn, a save at Confirm) is
   * admitted, held and parked again like a turn, instead of starting a
   * machine nothing accounts for or parks — which the lifecycle sweep then
   * stopped as a stray, under the turn that followed (pramana#137).
   */
  openingWith<T>(open: (handle: WorldHandle) => Promise<World>, work: () => Promise<T>): Promise<T> {
    return this.openers.run(open, work);
  }

  private async openWorld(handle: WorldHandle, options?: WorldOpenOptions): Promise<World> {
    const open = this.openers.getStore();
    // Not waking it is never a lease's business.
    if (open && options?.wake !== false) return open(handle);
    return options ? this.worlds.open(handle, options) : this.worlds.open(handle);
  }

  private async currentTaskWorld(taskId: string, open?: WorldOpenOptions) {
    const task = (await this.store.getTask(taskId));
    if (!task) throw new Error('calling task not found');
    const project = (await this.store.getProject(task.projectId));
    if (!project?.organizationId) throw new Error('calling task project is unavailable');
    const handle = (await this.store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!handle) throw new Error('calling task has no active world');
    (await this.store.assertCurrentWorld(handle));
    return { task, project, handle, world: await this.openWorld(handle, open) };
  }

  private async requiredCandidate(taskId: string, candidateId: string): Promise<ResourceCandidate> {
    const candidate = (await this.store.getResourceCandidate(candidateId));
    if (!candidate || candidate.taskId !== taskId) throw new Error('resource candidate does not belong to task');
    return candidate;
  }

  /** Start a Review of the task's resources. Returns how many copies it may
   * publish; until {@link inspectReview} measures them, none counts as unchanged. */
  async beginReview(taskId: string, reviewId = 'manual'): Promise<number> {
    await this.store.resourceReview(taskId, { begin: reviewId });
    const forks = await this.reviewForks(taskId);
    for (const { attachment } of forks) await this.store.kvSet(changesKey(taskId, attachment.id), '{}');
    return forks.length;
  }

  /** The copies in a task's world that its Review decides on (output it
   * proposes is decided on as a candidate). */
  private async reviewForks(taskId: string): Promise<Array<{ handle: WorldHandle; lease: ResourceLease; attachment: ResourceAttachment }>> {
    const handle = await this.store.currentWorld(taskId) as WorldHandle | undefined;
    if (!handle) return [];
    const proposed = new Set((await this.store.listResourceCandidates(taskId)).map((candidate) => candidate.attachmentId));
    const forks: Awaited<ReturnType<typeof this.reviewForks>> = [];
    for (const lease of await this.store.listResourceLeases(handle.id, handle.generation ?? 1)) {
      if (lease.state !== 'active' || proposed.has(lease.attachmentId)) continue;
      const attachment = await this.store.getResourceAttachment(lease.attachmentId);
      if (attachment && reviewedResource(attachment)) forks.push({ handle, lease, attachment });
    }
    return forks;
  }

  /** What Review lists, with what each changes: the copies whose content
   * differs from the version they forked, and those not known not to. Reads
   * only what {@link inspectReview} and parks stored: opening a task's page
   * must neither wake its world nor save anything. */
  async reviewChanges(taskId: string): Promise<ReviewedCopy[]> {
    const listed: ReviewedCopy[] = [];
    for (const { handle, lease, attachment } of await this.reviewForks(taskId)) {
      const known = await this.knownChanges(handle, lease, attachment);
      if (!known.summary || changesToPublish(known.summary)) listed.push({ resource: attachment, ...known });
    }
    return listed;
  }

  private async knownChanges(handle: WorldHandle, lease: ResourceLease, attachment: ResourceAttachment)
    : Promise<Pick<ReviewedCopy, 'summary' | 'error'>> {
    let measured: MeasuredChanges | undefined;
    try { measured = JSON.parse((await this.store.kvGet(changesKey(lease.taskId, attachment.id))) ?? 'null') ?? undefined; } catch {}
    if (measured?.error) return { error: measured.error };
    if (measured && !measured.summary) return {};
    const { forkedId } = await this.measuredFrom(lease.taskId, handle, lease, attachment);
    const copyId = (await this.worldBase(handle, lease, attachment.id))?.id;
    if (measured?.summary && measured.base === forkedId && measured.copy === copyId) return { summary: measured.summary };
    // Saved as the very version it forked: a Review begun before changes were
    // measured (its park saved it), or a later park that put it back.
    if (copyId && copyId === forkedId && await this.savedAs(handle, lease, attachment.id))
      return { summary: { attachmentId: attachment.id, baseRevisionId: forkedId, ...NO_CHANGES } };
    return {};
  }

  /**
   * As a task enters Review (and after a Reviewer's turn, which may write):
   * save each copy Review decides on as a park would (nothing is saved of one
   * its stamp shows untouched, and the park that follows finds it saved), and
   * measure what it changes. One that cannot be saved is listed with the
   * reason; Confirm inspects the copies again and publishes what differs.
   */
  async inspectReview(taskId: string, work: ResourceWork = {}): Promise<void> {
    return this.inspectForks(taskId, await this.reviewForks(taskId), work);
  }

  /** {@link inspectReview} again, for a world about to park without a
   * checkpoint after someone used it while its task is in Review. One that
   * stopped already is not started for this: its copies are then listed. */
  async saveReviewed(taskId: string): Promise<void> {
    if ((await this.store.taskMetadata(taskId))?.lastView?.stage !== 'review') return;
    const measured: Awaited<ReturnType<typeof this.reviewForks>> = [];
    for (const fork of await this.reviewForks(taskId))
      if (await this.store.kvHas(changesKey(taskId, fork.attachment.id))) measured.push(fork);
    await this.inspectForks(taskId, measured, {}, { wake: false });
  }

  private async inspectForks(taskId: string, forks: Awaited<ReturnType<typeof this.reviewForks>>, work: ResourceWork,
    open?: WorldOpenOptions): Promise<void> {
    for (const [index, { handle, lease, attachment }] of forks.entries()) {
      await work.checkContinue?.();
      try {
        // A world already asleep was saved as it parked, unless that failed. Looking never wakes it.
        const asleep = this.worlds.get(handle.kind).capabilities?.remote && (await this.store.worldState(handle.id)) !== 'ready';
        if (asleep) {
          if (!await checkpointStale(this.store, handle)) await this.measure(handle, lease, attachment, undefined, work.checkContinue);
          continue;
        }
        const world = await this.openWorld(handle, open);
        await this.saveCopy(world, handle, lease, attachment, { ...(work.checkContinue ? { checkContinue: work.checkContinue } : {}),
          ...(work.onProgress ? { onProgress: (progress) => work.onProgress!({ ...progress, index, count: forks.length }) } : {}) });
        await this.measure(handle, lease, attachment, world, work.checkContinue);
      } catch (error) {
        await work.checkContinue?.(); // stopped, not failed
        await this.store.kvSet(changesKey(taskId, attachment.id),
          JSON.stringify((error instanceof WorldNotRunningError ? {} : { error: message(error) }) satisfies MeasuredChanges));
      }
    }
  }

  /** Measure a copy a Review already measured again, as just saved. Never
   * why a park or an import fails: one that cannot be measured is listed. */
  private async measureAgain(handle: WorldHandle, lease: ResourceLease, attachment: ResourceAttachment, world: World,
    checkContinue?: () => Promise<void>): Promise<void> {
    if (!reviewedResource(attachment) || !await this.store.kvHas(changesKey(lease.taskId, attachment.id))) return;
    try { await this.measure(handle, lease, attachment, world, checkContinue); }
    catch {
      await checkContinue?.();
      await this.store.kvSet(changesKey(lease.taskId, attachment.id), '{}');
    }
  }

  /** Files of a task's world were edited by a person (the Files page): a
   * copy holding one of these root-relative paths is listed by Review until
   * the next park measures it again. */
  async noteEdited(taskId: string, paths: string[]): Promise<void> {
    for (const { handle, attachment } of await this.reviewForks(taskId)) {
      const key = changesKey(taskId, attachment.id);
      const target = resourcePath(handle, attachment);
      if (paths.some((edited) => target === '.' || pathsOverlap(target, edited)) && await this.store.kvHas(key))
        await this.store.kvSet(key, '{}');
    }
  }

  /** Measure what a world's copy, as last saved, changes from the version it
   * forked, by content, and keep it for {@link reviewChanges}. */
  private async measure(handle: WorldHandle, lease: ResourceLease, attachment: ResourceAttachment, world: World | undefined,
    checkContinue?: () => Promise<void>): Promise<void> {
    const key = changesKey(lease.taskId, attachment.id);
    const { forkedId, forkPointId } = await this.measuredFrom(lease.taskId, handle, lease, attachment);
    const copy = await this.worldBase(handle, lease, attachment.id);
    const known = await this.store.kvGet(key);
    const before: MeasuredChanges = known ? JSON.parse(known) : {};
    if (before.summary && before.copy === copy?.id && before.base === forkedId) return;
    const started = forkedId ? await this.store.getResourceRevision(forkedId) : undefined;
    let changes: Changes | undefined;
    if (copy?.id === forkedId) changes = NO_CHANGES; // neither: it never had files
    else if (copy?.engine === RESTIC_ENGINE) {
      const repository = this.restic.of(attachment, copy);
      if (this.savedElsewhere(repository, started)) {
        // Only the copy itself can be compared there; asleep, it stays unmeasured.
        changes = world && await this.changesElsewhere({ world, path: resourceAbsolutePath(handle, attachment), file: fileShaped(attachment) },
          repository, started, { key: `measure:${lease.id}`, ...(checkContinue ? { checkContinue } : {}) });
      } else changes = await this.changes(repository, started,
        isParted(started) ? { parts: await this.partsOf(attachment, copy) } : storedRef(copy));
    }
    if (!changes) { await this.store.kvSet(key, '{}'); return; }
    const summary: ResourceChangeSummary = { attachmentId: attachment.id, ...(forkedId ? { baseRevisionId: forkedId } : {}), ...changes,
      ...(forkedId !== forkPointId && noChanges(changes) ? { promoted: true } : {}) };
    await this.store.kvSet(key, JSON.stringify({ ...(forkedId ? { base: forkedId } : {}), ...(copy ? { copy: copy.id } : {}), summary } satisfies MeasuredChanges));
  }

  async reviewExclusions(taskId: string): Promise<string[]> {
    return (await this.store.resourceReview(taskId)).excluded;
  }

  async setReviewExcluded(taskId: string, resourceId: string, excluded: boolean) {
    const task = await this.store.getTask(taskId);
    const resource = await this.store.getResourceAttachment(resourceId);
    if (!task || !resource || resource.projectId !== task.projectId) throw new Error('resource does not belong to task project');
    const candidates = await this.store.listResourceCandidates(taskId);
    const candidate = candidates.find((c) => c.attachmentId === resourceId);
    if (candidate) {
      if (candidate.state !== 'pending') throw new Error('resource candidate is already resolved');
    } else {
      const world = await this.store.currentWorld(taskId) as WorldHandle | undefined;
      const leases = world ? await this.store.listResourceLeases(world.id, world.generation ?? 1) : [];
      if (!reviewedResource(resource)
        || !leases.some((lease) => lease.attachmentId === resourceId && lease.state === 'active'))
        throw new Error('task has no reviewable fork for resource');
    }
    const state = await this.store.resourceReview(taskId, { resourceId, excluded });
    return { resourceId, excluded: state.excluded.includes(resourceId) };
  }

  /** Runs once all confirmation layers approve, inside a retriable workflow activity.
   * Freeze all choices together; individual publication CAS fences remain authoritative. */
  /** A pull request of a task with several branches carries the task's data
   * (SPEC §11.1): what was published since is merged into the task's copies
   * first, then each copy that changed is saved. Published when the pull
   * request is approved, on top of exactly that version; kept until then under
   * kv `resource-pull-request:<key>`. A conflict is the agent's to combine. */
  async snapshotForPullRequest(taskId: string, key: string, work: { checkContinue?: () => Promise<void> } = {}): Promise<PullRequestData[]> {
    const conflicts = (await this.integratePublished(taskId, work)).filter((report) => report.conflicts?.length);
    if (conflicts.length) throw ResourceConflictError.combine(conflicts.map((report) =>
      new ResourceConflictError(report.path, report.conflicts!, undefined, report.guide)));
    const world = await this.store.currentWorld(taskId) as WorldHandle | undefined;
    const parent = await this.parentWorld(taskId);
    const proposed = new Set((await this.store.listResourceCandidates(taskId)).map((candidate) => candidate.attachmentId));
    const data: PullRequestData[] = [];
    for (const lease of world ? await this.store.listResourceLeases(world.id, world.generation ?? 1) : []) {
      if (lease.state !== 'active' || proposed.has(lease.attachmentId) || parent?.forks.has(lease.attachmentId)) continue;
      const resource = await this.store.getResourceAttachment(lease.attachmentId);
      if (!resource || !reviewedResource(resource) || resource.target.kind !== 'path') continue;
      await work.checkContinue?.();
      const inspection = await this.inspect(taskId, resource.id, work);
      const { summary } = inspection;
      if (!changesToPublish(summary)) {
        await this.discardCapture(inspection.repository, inspection.capture);
        continue;
      }
      const label = locationLabel(resource.target);
      const current = (await this.requiredAttachment(resource.id)).currentRevisionId;
      // Published over a version the copy does not hold, it would undo that version's changes.
      if (summary.baseRevisionId !== current)
        throw new Error(`${label} has a newer version this task could not take in yet; try again`);
      const snapshot = await this.store.saveResourceRevision({ attachmentId: resource.id, parentRevisionId: current,
        ...this.restic.revisionFields(savedCapture(inspection), inspection.repository),
        metadata: { checkpoint: true, pullRequest: key, summary }, createdByTaskId: taskId });
      data.push({ attachmentId: resource.id, name: resource.name, path: label, revisionId: snapshot.id,
        ...(current ? { baseRevisionId: current } : {}), summary });
    }
    await this.store.kvSet(`resource-pull-request:${key}`, JSON.stringify(data));
    return data;
  }

  /** Publish the data a pull request carries, as reviewed: each snapshot on top
   * of the version it was taken against, or not at all (a newer version means
   * the agent takes it in and opens the pull request again). */
  async publishPullRequestData(taskId: string, key: string): Promise<void> {
    let data: PullRequestData[] = [];
    try { data = JSON.parse((await this.store.kvGet(`resource-pull-request:${key}`)) ?? '[]'); } catch {}
    const ready: Array<{ item: PullRequestData; attachment: ResourceAttachment; snapshot: ResourceRevision }> = [];
    for (const item of data) {
      const attachment = await this.requiredAttachment(item.attachmentId);
      const current = attachment.currentRevisionId ? await this.store.getResourceRevision(attachment.currentRevisionId) : undefined;
      if (current?.metadata?.pullRequestSnapshot === item.revisionId) continue; // published already (a retry)
      const snapshot = await this.store.getResourceRevision(item.revisionId);
      if (!snapshot) throw new Error(`the snapshot of ${item.path} is gone; open the pull request again`);
      if (attachment.currentRevisionId !== item.baseRevisionId)
        throw new Error(`${item.path} has a newer version than the one this pull request's data was taken against; open the pull request again to take it in`);
      ready.push({ item, attachment, snapshot });
    }
    for (const { item, attachment, snapshot } of ready) {
      const { engine, storageLocationId, sealedRef, rootDigest, bytes, files } = snapshot;
      const revision = await this.store.saveResourceRevision({ attachmentId: attachment.id, parentRevisionId: item.baseRevisionId,
        engine, ...(storageLocationId ? { storageLocationId } : {}), sealedRef, rootDigest, bytes, ...(files !== undefined ? { files } : {}),
        metadata: { summary: item.summary, pullRequestSnapshot: item.revisionId }, createdByTaskId: taskId });
      const base = item.baseRevisionId ? await this.store.getResourceRevision(item.baseRevisionId) : undefined;
      const activity = await this.taskActivity(taskId, attachment, base, revision);
      try {
        await this.serializePublish(attachment.id, taskId, async () => {
          await this.store.promoteResourceRevision(attachment.id, revision.id, item.baseRevisionId, activity);
          await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:promote', scopeKey: `project:${attachment.projectId}`,
            detail: { attachmentId: attachment.id, from: item.baseRevisionId, to: revision.id, summary: item.summary, pullRequest: key } });
        });
      } catch (error) {
        await this.store.deleteResourceRevisionIfUnreferenced(revision.id).catch(() => undefined);
        if (/baseline changed/.test(String((error as Error)?.message)))
          throw new Error(`${item.path} has a newer version than the one this pull request's data was taken against; open the pull request again to take it in`);
        throw error;
      }
    }
  }

  /** The pull request settled: its snapshots are no longer kept for it. */
  async releasePullRequestData(key: string): Promise<void> {
    await this.store.kvDelete(`resource-pull-request:${key}`);
  }

  /** Output the task proposed that has no snapshot yet and was not excluded:
   * completing now would lose it with the task's world. Its path, and why the
   * last save failed. */
  /** Does this task have data a Review would publish: a proposed candidate, or a
   * writable resource whose copy in its world differs from the version it forked?
   * A copy that cannot be inspected counts as changed: losing it with the world
   * is worse than one Review too many. */
  async hasChangesToReview(taskId: string): Promise<boolean> {
    if ((await this.store.listResourceCandidates(taskId)).some((candidate) => candidate.state === 'pending')) return true;
    for (const { attachment } of await this.reviewForks(taskId)) {
      try {
        if (changesToPublish(await this.summarize(taskId, attachment.id))) return true;
      } catch { return true; }
    }
    return false;
  }

  async unsavedCandidates(taskId: string): Promise<Array<{ path: string; error?: string }>> {
    const excluded = new Set((await this.store.resourceReview(taskId)).excluded);
    const unsaved: Array<{ path: string; error?: string }> = [];
    for (const candidate of await this.store.listResourceCandidates(taskId, false)) {
      if (candidate.state !== 'pending' || candidate.sourceKind !== 'path' || excluded.has(candidate.attachmentId)) continue;
      if (!(await this.store.getResourceAttachment(candidate.attachmentId))?.currentRevisionId)
        unsaved.push({ path: candidate.sourcePath ?? candidate.attachmentId, ...(candidate.error ? { error: candidate.error } : {}) });
    }
    return unsaved;
  }

  async settleReview(taskId: string, work: ResourceWork = {}): Promise<void> {
    // A parent publishes what its sub-tasks handed it too: anything still
    // waiting for its world goes in first, and a conflict stops publication.
    const conflicted = (await this.takeDeliveries(taskId, { ...(work.checkContinue ? { checkContinue: work.checkContinue } : {}),
      ...(work.keepOwn ? { keepOwn: true } : {}),
      ...(work.onProgress ? { onProgress: ({ phase: _phase, ...done }) => work.onProgress!({ ...done, index: 0, count: 1 }) } : {}) }))
      .filter((delivery) => delivery.conflicts);
    if (conflicted.length) throw ResourceConflictError.combine(conflicted.map((delivery) =>
      new ResourceConflictError(delivery.path, delivery.conflicts!, 'a sub-task', delivery.guide)));
    const selection = await this.store.resourceReview(taskId, { freeze: true });
    const excluded = new Set(selection.excluded);
    const principal = `task:${taskId}:confirmation`;
    // A sub-task's output goes to its parent, as its branch does (SPEC §11.4).
    const parent = await this.parentWorld(taskId);
    const candidates = await this.store.listResourceCandidates(taskId);
    for (const candidate of candidates) {
      if (candidate.state === 'discarding' || (candidate.state === 'pending' && excluded.has(candidate.attachmentId)))
        await this.discardCandidate(taskId, candidate.id, principal);
      else if (candidate.state === 'pending' && candidate.sourceKind === 'path'
        && !(await this.store.getResourceAttachment(candidate.attachmentId))?.currentRevisionId)
        // Staging never finished (or a pre-staging workflow lost it). There are
        // no bytes to adopt; failing the confirmed task over it helps no one.
        await this.discardCandidate(taskId, candidate.id, 'system:resource-stage-failed',
          'its snapshot never completed');
      else if (candidate.state === 'pending' && parent) await this.handCandidate(taskId, candidate, parent);
      else if (candidate.state === 'pending') await this.adoptCandidate(taskId, candidate.id, principal);
    }
    const world = await this.store.currentWorld(taskId) as WorldHandle | undefined;
    if (!world) return;
    const candidateIds = new Set(candidates.map((c) => c.attachmentId));
    const forks: ResourceAttachment[] = [];
    for (const lease of await this.store.listResourceLeases(world.id, world.generation ?? 1)) {
      if (lease.state !== 'active' || candidateIds.has(lease.attachmentId)) continue;
      const resource = await this.store.getResourceAttachment(lease.attachmentId);
      if (!resource || !reviewedResource(resource)) continue;
      if (excluded.has(resource.id)) { await this.discard(taskId, resource.id); continue; }
      forks.push(resource);
    }
    // Every resource is tried: the agent combines all their conflicts at once.
    const conflicts: ResourceConflictError[] = [];
    for (const [index, resource] of forks.entries()) {
      await work.checkContinue?.();
      // One save per resource: the snapshot taken to see what changed is the
      // one published (the world is idle once the task is confirmed).
      const inspection = await this.inspect(taskId, resource.id, { ...work,
        onProgress: work.onProgress && ((progress) => work.onProgress!({ ...progress, index, count: forks.length })) });
      const { summary } = inspection;
      if (!noChanges(summary) && parent?.forks.has(resource.id))
        await this.deliver(taskId, resource, inspection, parent.taskId);
      else if (changesToPublish(summary)) {
        try { await this.promoteReviewed(taskId, resource.id, inspection, { keepOwn: work.keepOwn }); }
        catch (error) { if (!(error instanceof ResourceConflictError)) throw error; conflicts.push(error); }
      } else await this.discardCapture(inspection.repository, inspection.capture);
    }
    if (conflicts.length) throw ResourceConflictError.combine(conflicts);
  }

  /**
   * A sub-task's data for its parent before Confirm (POST /api/tasks/:id/deliver-data),
   * so the parent can test its merged work with it: its changes to each
   * writable resource the parent forked are delivered as at Confirm — whose
   * delivery then builds on this one — and taken into the parent's world now.
   * Returns what the parent's world took in, conflicts included.
   */
  async deliverNow(taskId: string, work: { checkContinue?: () => Promise<void>; verify?: boolean } = {}): Promise<ResourceRefresh[]> {
    const parent = await this.parentWorld(taskId);
    if (!parent) throw new Error('this task has no parent world to bring its data into');
    const world = await this.store.currentWorld(taskId) as WorldHandle | undefined;
    if (!world) throw new Error('this task has no world yet');
    for (const lease of await this.store.listResourceLeases(world.id, world.generation ?? 1)) {
      if (lease.state !== 'active' || !parent.forks.has(lease.attachmentId)) continue;
      const resource = await this.store.getResourceAttachment(lease.attachmentId);
      if (!resource || resource.access !== 'write' || resource.isolation !== 'fork' || resource.target.kind !== 'path') continue;
      await work.checkContinue?.();
      // `verify` reads the sub-task's copy too, whatever its stamp says.
      const inspection = await this.inspect(taskId, resource.id, { ...work, ...(work.verify ? { save: true } : {}) });
      const { summary } = inspection;
      if (!noChanges(summary)) await this.deliver(taskId, resource, inspection, parent.taskId);
      else await this.discardCapture(inspection.repository, inspection.capture);
    }
    return this.takeDeliveries(parent.taskId, work);
  }

  /** The parent of a sub-task whose world is still to receive output, and
   * the writable resources it forked (any generation). */
  private async parentWorld(taskId: string): Promise<{ taskId: string; handle: WorldHandle; forks: Set<string> } | undefined> {
    const parentTaskId = (await this.store.getTask(taskId))?.parentTaskId;
    if (!parentTaskId) return undefined;
    const handle = (await this.store.currentWorld(parentTaskId)) as WorldHandle | undefined;
    if (!handle || (await this.store.worldState(handle.id)) === 'released') return undefined;
    const forks = new Set((await this.store.listResourceLeases(handle.id))
      .filter((lease) => lease.access === 'write').map((lease) => lease.attachmentId));
    return { taskId: parentTaskId, handle, forks };
  }

  /** Record a sub-task's changes to a writable resource for its parent's
   * world, which takes them in before the parent's next turn or at its
   * Confirm ({@link takeDeliveries}). The saved snapshot is kept as a version
   * that was never current. Delivering again (after a follow-up) replaces a
   * delivery still waiting, and builds on one already taken in. */
  private async deliver(taskId: string, attachment: ResourceAttachment, inspection: Inspection, parentTaskId: string): Promise<void> {
    const { summary, repository } = inspection;
    const capture = savedCapture(inspection); // delivered only when it changed: always saved
    const key = `resource-delivery:${parentTaskId}:${attachment.id}:${taskId}`;
    const waiting = parseDelivery(await this.store.kvGet(key));
    const delivered = await this.store.kvGet(`resource-delivered:${parentTaskId}:${attachment.id}:${taskId}`);
    const { lease } = await this.worldResource(taskId, attachment.id);
    const baseRevisionId = waiting?.baseRevisionId ?? delivered ?? await this.ownForkPoint(taskId, lease.revisionId);
    const revision = await this.store.saveResourceRevision({ attachmentId: attachment.id, parentRevisionId: baseRevisionId,
      ...this.restic.revisionFields(capture, repository), metadata: { summary, deliveredTo: parentTaskId }, createdByTaskId: taskId });
    await this.store.kvSet(key, JSON.stringify({ kind: 'fork', attachmentId: attachment.id, revisionId: revision.id,
      ...(baseRevisionId ? { baseRevisionId } : {}), fromTaskId: taskId } satisfies Delivery));
    await this.store.kvSet(`resource-delivered:${parentTaskId}:${attachment.id}:${taskId}`, revision.id);
    (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:deliver',
      scopeKey: `project:${attachment.projectId}`, detail: { attachmentId: attachment.id, to: parentTaskId, revisionId: revision.id, summary } }));
  }

  /** A sub-task's proposed output becomes its parent's: the parent's Review
   * adopts or excludes it, and its world receives the files. */
  private async handCandidate(taskId: string, candidate: ResourceCandidate, parent: { taskId: string; handle: WorldHandle }): Promise<void> {
    await this.store.reassignResourceCandidate(candidate.id, taskId,
      { taskId: parent.taskId, worldId: parent.handle.id, worldGeneration: parent.handle.generation ?? 1 });
    if (candidate.sourceKind === 'path') await this.store.kvSet(`resource-delivery:${parent.taskId}:${candidate.attachmentId}:${taskId}`,
      JSON.stringify({ kind: 'candidate', attachmentId: candidate.attachmentId, candidateId: candidate.id, fromTaskId: taskId } satisfies Delivery));
    (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:candidate-hand',
      scopeKey: `project:${candidate.projectId}`, detail: { candidateId: candidate.id, attachmentId: candidate.attachmentId, to: parent.taskId } }));
  }

  /** Bring what sub-tasks handed this task into its world: their changes to
   * the writable resources it forked, merged file by file with its own, and
   * the output they proposed. One that conflicts stays waiting, reported. */
  async takeDeliveries(taskId: string, work: SyncWork & { keepOwn?: boolean } = {}): Promise<ResourceRefresh[]> {
    const entries = await this.store.kvEntries(`resource-delivery:${taskId}:`);
    const handle = (await this.store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!entries.length || !handle) return [];
    const taken: ResourceRefresh[] = [];
    // A resource whose delivery conflicts takes no other in this pass: its merge
    // folder holds that conflict, and a later delivery would replace or clear it.
    const conflicted = new Set<string>();
    for (const entry of entries) {
      await work.checkContinue?.();
      const delivery = parseDelivery(entry.value);
      const attachment = delivery && await this.store.getResourceAttachment(delivery.attachmentId);
      if (!delivery || !attachment) { await this.store.kvDelete(entry.key); continue; }
      if (delivery.kind !== 'candidate' && conflicted.has(attachment.id)) continue;
      const told = `resource-conflict-told:${taskId}:${attachment.id}`;
      const report = { attachmentId: attachment.id, name: attachment.name, added: 0, modified: 0, deleted: 0 };
      try {
        if (delivery.kind === 'candidate') {
          const candidate = await this.store.getResourceCandidate(delivery.candidateId!);
          const revisionId = attachment.currentRevisionId;
          if (candidate?.state === 'pending' && candidate.taskId === taskId && revisionId) {
            Object.assign(report, { path: candidate.sourcePath!, revisionId });
            const revision = (await this.store.getResourceRevision(revisionId))!;
            const world = await this.openWorld(handle);
            const target = path.posix.resolve(worldWorkingDirectory(handle), candidate.sourcePath!);
            const present = await world.exec('bash', ['-c', 'test -e "$1" && echo present || echo absent', 'probe', target], { cwd: handle.root });
            if (present.stdout.trim() !== 'absent') throw new ResourceConflictError(candidate.sourcePath!, [candidate.sourcePath!], 'a sub-task');
            await this.restoreRevision({ world, path: target, file: fileShaped(attachment) }, attachment, revision,
              { key: `deliver:${candidate.id}`, ...(work.checkContinue ? { checkContinue: work.checkContinue } : {}) });
            await this.store.reassignResourceCandidate(candidate.id, taskId, { taskId, worldId: handle.id, worldGeneration: handle.generation ?? 1 });
            report.added = revision.files ?? 0;
            taken.push(report as ResourceRefresh);
          }
        } else {
          const { lease, world, target } = await this.worldResource(taskId, attachment.id);
          Object.assign(report, { path: attachment.target.kind === 'path' ? locationLabel(attachment.target) : attachment.name, revisionId: delivery.revisionId });
          const baseline = await this.worldBase(handle, lease, attachment.id);
          const delivered = delivery.revisionId ? await this.store.getResourceRevision(delivery.revisionId) : undefined;
          const parted = await this.partedWorld(handle, attachment, baseline, delivered);
          if (!parted) await this.recoverMerge(world, handle, lease, attachment);
          if (parted) {
            const key = `deliver:${lease.id}:${delivery.revisionId}`;
            const work2 = work.checkContinue ? { checkContinue: work.checkContinue } : {};
            const mine = await this.saveWorldParts(world, handle, lease, attachment, baseline, { key, quota: false, ...work2 });
            const label = attachment.target.kind === 'path' ? locationLabel(attachment.target) : attachment.name;
            const merged = await this.mergeWorldParts({ world, path: target }, attachment, mine.repository, delivery.baseRevisionId,
              delivery.revisionId, mine.capture, mine.fetched, { key: `${key}:merge`, quota: false, applied: report, source: 'a sub-task',
                keepOwn: work.keepOwn, ...work2,
                ...(work.onProgress ? { onMerge: (done: ResticProgress) => work.onProgress!({ path: label, phase: 'merge', ...done }) } : {}) });
            await this.recordWorld(world, handle, lease, attachment, { ...mine,
              capture: merged.merged && merged.merged !== 'none' ? merged.merged : mine.capture, fetched: merged.fetched });
            await this.store.kvDelete(entry.key);
            await this.store.kvDelete(told);
            (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:take-delivery',
              scopeKey: `project:${attachment.projectId}`, detail: { ...report, from: delivery.fromTaskId } }));
            taken.push(report as ResourceRefresh);
            continue;
          }
          const repository = await this.restic.current(attachment);
          const place = { world, path: target, file: fileShaped(attachment) };
          const label = attachment.target.kind === 'path' ? locationLabel(attachment.target) : attachment.name;
          const progress = work.onProgress && ((phase: SyncProgress['phase']) => (done: ResticProgress) => work.onProgress!({ path: label, phase, ...done }));
          const going = work.checkContinue ? { checkContinue: work.checkContinue } : {};
          const quick = await this.mergeQuickly({ lease, attachment, place, repository, baseId: delivery.baseRevisionId, incomingId: delivery.revisionId,
            applied: report, key: `deliver:${lease.id}:${delivery.revisionId}:quick`, verify: work.verify, ...going,
            ...(progress ? { onProgress: progress('restore') } : {}) });
          if (!quick) {
            const restoredFrom = lease.revisionId ? await this.store.getResourceRevision(lease.revisionId) : undefined;
            const parent = this.parentIn(repository, restoredFrom);
            // This world's copy as it is now; a park would save the same (counted, never refused).
            const mine = await this.restic.backup(place, repository, { key: `deliver:${lease.id}:${delivery.revisionId}`, quota: false,
              ...(parent ? { parent } : {}), ...going, ...(progress ? { onProgress: progress('save') } : {}) });
            await this.mergePublished(place, repository, delivery.baseRevisionId, delivery.revisionId, mine.snapshot,
              { key: `deliver:${lease.id}:${delivery.revisionId}:merge`, quota: false, applied: report, source: 'a sub-task', keepOwn: work.keepOwn,
                ...going, ...(progress ? { onRestore: progress('restore'), onProgress: progress('save') } : {}) });
          }
          taken.push(report as ResourceRefresh);
        }
        await this.store.kvDelete(entry.key);
        if (delivery.kind !== 'candidate') await this.store.kvDelete(told);
        (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:take-delivery',
          scopeKey: `project:${attachment.projectId}`, detail: { ...report, from: delivery.fromTaskId } }));
      } catch (error) {
        if (!(error instanceof ResourceConflictError)) throw error;
        const revisionId = (report as Partial<ResourceRefresh>).revisionId ?? '';
        if (delivery.kind !== 'candidate') conflicted.add(attachment.id);
        // Each finished sub-task retries what waits; the agent hears of a conflict once.
        const signature = JSON.stringify({ revisionId, paths: [...error.paths].sort() });
        const again = (await this.store.kvGet(told)) === signature;
        if (!again) await this.store.kvSet(told, signature);
        taken.push({ ...report, path: (report as Partial<ResourceRefresh>).path ?? attachment.name,
          revisionId, conflicts: error.paths, ...(error.guide ? { guide: error.guide } : {}), ...(again ? { again: true as const } : {}) });
      }
    }
    return taken;
  }

  /** Save the writable resources a world forked, for its sub-tasks to start
   * from, as its branch is committed for them: attachment → version. */
  async snapshotForks(handle: WorldHandle, work: { checkContinue?: () => Promise<void>; onProgress?: (progress: ResourceSaveProgress) => void } = {})
    : Promise<Record<string, string>> {
    const forks: Record<string, string> = {};
    for (const ref of await this.checkpoint(handle, work.checkContinue, work.onProgress)) {
      const attachment = await this.store.getResourceAttachment(ref.attachmentId);
      if (attachment?.access === 'write' && attachment.isolation === 'fork') forks[ref.attachmentId] = ref.revisionId;
    }
    return forks;
  }

  async summarize(taskId: string, attachmentId: string): Promise<ResourceChangeSummary> {
    return (await this.inspect(taskId, attachmentId)).summary;
  }

  /** Save what a world holds of a writable resource, and what that changes
   * from the version it started from. */
  private async inspect(taskId: string, attachmentId: string, work: { checkContinue?: () => Promise<void>;
    onProgress?: (progress: Omit<StagingProgress, 'index' | 'count'>) => void; save?: boolean } = {}): Promise<Inspection> {
    const { attachment, world, lease, target, handle } = await this.worldResource(taskId, attachmentId);
    const { forkedId, forkPointId } = await this.measuredFrom(taskId, handle, lease, attachment);
    const started = forkedId ? await this.store.getResourceRevision(forkedId) : undefined;
    const restoredFrom = lease.revisionId && lease.revisionId !== forkedId ? await this.store.getResourceRevision(lease.revisionId) : started;
    const label = attachment.target.kind === 'path' ? locationLabel(attachment.target) : attachment.name;
    const saving = { key: `inspect:${lease.id}`, quota: true, ...(work.checkContinue ? { checkContinue: work.checkContinue } : {}),
      ...(work.onProgress ? { onProgress: (progress: { files: number; totalFiles: number; bytes: number; totalBytes: number }) =>
        work.onProgress!({ path: label, ...progress }) } : {}) };
    let repository: Repository;
    let capture: ResticCapture | PartsCapture;
    let changes: Changes | undefined;
    const baseline = await this.worldBase(handle, lease, attachmentId);
    const parted = await this.partedWorld(handle, attachment, baseline, started);
    if (!parted) await this.recoverMerge(world, handle, lease, attachment);
    const unchanged = async (from: Repository): Promise<Inspection> => {
      const summary: ResourceChangeSummary = { attachmentId: attachment.id, baseRevisionId: forkedId,
        ...NO_CHANGES, ...(forkedId !== forkPointId ? { promoted: true } : {}) };
      (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:inspect',
        scopeKey: `project:${attachment.projectId}`, detail: { attachmentId, summary, unchangedCopy: true } }));
      return { summary, repository: from };
    };
    // Untouched since it was the version it forked: no save, no changes
    // (resource-stamp.ts). Measured against this task's own later
    // publication by the save below instead.
    if (!work.save && baseline && baseline.id === forkedId && await this.stampShows(taskId, lease.id, baseline.id,
      await this.stampOf(world, handle, attachment, parted)) && !await this.publishedBy(taskId, attachment.currentRevisionId, forkedId))
      return unchanged(await this.restic.current(attachment));
    if (!baseline && !started && !parted && await holdsNothing(world, target)) return unchanged(await this.restic.current(attachment));
    if (parted) {
      // Only the parts the world holds are saved; the others stay as they were.
      ({ repository, capture } = await this.saveWorldParts(world, handle, lease, attachment, baseline, saving));
    } else {
      repository = await this.restic.current(attachment);
      const place = { world, path: target, file: fileShaped(attachment) };
      changes = await this.changesElsewhere(place, repository, started, saving);
      if (!work.save && changes && noChanges(changes) && !await this.publishedBy(taskId, attachment.currentRevisionId, forkedId))
        return unchanged(repository);
      // Deduplicated against the version the world was restored from, so mostly a scan.
      const parent = this.parentIn(repository, restoredFrom);
      capture = await this.restic.backup(place, repository, { ...saving, ...(parent ? { parent } : {}) });
    }
    const summary: ResourceChangeSummary = { attachmentId: attachment.id, baseRevisionId: forkedId,
      ...changes ?? await this.changes(repository, started, capture) };
    // Measured from its own publication: nothing new means it is all published.
    if (forkedId !== forkPointId && noChanges(summary)) summary.promoted = true;
    // Keep the lease's original baseline (and its publication CAS fence), but
    // stop asking for a decision on bytes this task has already published.
    let publishedId = attachment.currentRevisionId;
    const visited = new Set<string>();
    while (publishedId && publishedId !== forkedId && !visited.has(publishedId)) {
      visited.add(publishedId);
      const published = await this.store.getResourceRevision(publishedId);
      if (!published) break;
      if (published.createdByTaskId === taskId) {
        const reviewed = await this.changes(repository, published, capture);
        summary.promoted = reviewed.added + reviewed.modified + reviewed.deleted === 0;
        break;
      }
      // Follow only published ancestry: failed CAS captures and checkpoints do
      // not count. Later promotions by other tasks must not revive this card.
      publishedId = published.parentRevisionId;
    }
    (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:inspect',
      scopeKey: `project:${attachment.projectId}`, detail: { attachmentId, summary } }));
    return { summary, repository, capture };
  }

  /** The version a copy's changes are measured from: the one it forked (a
   * sub-task's: its parent's copy), also once restored from a park's capture;
   * or the newest version merged into it before Review (`forkPointId`, either
   * way); or what this task published itself since (a pull request carries
   * its data), so that Review shows only what is new. */
  private async measuredFrom(taskId: string, handle: WorldHandle, lease: { id: string; revisionId?: string }, attachment: ResourceAttachment)
    : Promise<{ forkPointId?: string; forkedId?: string }> {
    const forkPointId = await this.integratedBase(taskId, handle, lease, attachment.id) ?? await this.ownForkPoint(taskId, lease.revisionId);
    return { forkPointId, forkedId: await this.mergeBase(taskId, attachment.currentRevisionId, forkPointId) };
  }

  /** Whether a whole-snapshot version is in another restic repository than
   * `repository`: the resource moved to another storage location since. */
  private savedElsewhere(repository: Repository, base: ResourceRevision | undefined): base is ResourceRevision {
    return base?.engine === RESTIC_ENGINE && !isParted(base) && this.restic.of(repository.attachment, base).name !== repository.name;
  }

  /** What a world's copy changes from a version saved in another repository.
   * Repositories cut files into chunks differently, so their hashes only
   * compare within one: the copy is saved incrementally beside that version,
   * compared there, and its snapshot left for upkeep to forget. (Comparing
   * sizes instead missed every edit that kept a file's size.) Undefined when
   * the version is not elsewhere. */
  private async changesElsewhere(place: ResticPlace, repository: Repository, base: ResourceRevision | undefined,
    options: { key: string; checkContinue?: () => Promise<void> }): Promise<Changes | undefined> {
    if (!this.savedElsewhere(repository, base)) return undefined;
    const there = this.restic.of(repository.attachment, base);
    const parent = storedRef(base).snapshot!;
    const saved = await this.restic.backup(place, there, { key: `${options.key}:elsewhere`, quota: false, parent,
      ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
    try { return await this.restic.diff(there, parent, saved.snapshot); }
    finally { await this.restic.discard(there, [saved.snapshot]); }
  }

  /** What a save changes relative to a revision (none: everything is new). */
  private async changes(repository: Repository, base: ResourceRevision | undefined, to: { snapshot?: string; parts?: Parts })
    : Promise<Changes> {
    const restic = this.restic;
    const attachment = repository.attachment;
    if (to.parts) {
      const comparable = !base || (base.engine === RESTIC_ENGINE && restic.of(attachment, base).name === repository.name);
      if (comparable) return partChanges(restic, repository, base ? await this.partsOf(attachment, base) : undefined, to.parts);
      return this.listingChanges(base, await restic.filesOf(repository, { parts: to.parts }));
    }
    const parent = this.parentIn(repository, base);
    if (parent) return restic.diff(repository, parent, to.snapshot!);
    return this.listingChanges(base, await restic.files(repository, to.snapshot!));
  }

  /** A version saved before restic (until it is converted) is compared by its
   * listing: a file whose size is unchanged counts as unchanged. */
  private async listingChanges(base: ResourceRevision | undefined, after: Array<{ path: string; bytes: number }>)
    : Promise<Changes> {
    const restic = this.restic;
    const owner = base && await this.store.getResourceAttachment(base.attachmentId);
    const before = new Map((!base || !owner ? [] : base.engine === RESTIC_ENGINE
      ? await restic.filesOf(restic.of(owner, base), storedRef(base))
      : (await this.engine.manifest(base)).files).map((file) => [file.path, file.bytes]));
    let added = 0; let modified = 0; let bytes = 0;
    const changedPaths: string[] = [];
    for (const file of after) {
      const prior = before.get(file.path);
      before.delete(file.path);
      if (prior === undefined) added++;
      else if (prior !== file.bytes) modified++;
      else continue;
      bytes += file.bytes;
      if (changedPaths.length < 100) changedPaths.push(file.path);
    }
    for (const file of before.keys()) if (changedPaths.length < 100) changedPaths.push(file);
    return { added, modified, deleted: before.size, bytes, changedPaths };
  }

  /** Capture writable task forks for portable hibernation without promoting
   * them to the project's current baseline. */
  async checkpoint(handle: WorldHandle, checkContinue?: () => Promise<void>, onProgress?: (progress: ResourceSaveProgress) => void)
    : Promise<Array<{ attachmentId: string; revisionId: string }>> {
    const world = await this.openWorld(handle);
    const refs: Array<{ attachmentId: string; revisionId: string }> = [];
    for (const lease of (await this.store.listResourceLeases(handle.id, handle.generation ?? 1))) {
      await checkContinue?.();
      if (lease.state !== 'active') continue;
      const attachment = (await this.store.getResourceAttachment(lease.attachmentId));
      if (!attachment || !isSnapshotDriver(attachment.driver) || attachment.target.kind !== 'path') continue;
      if (attachment.access === 'read' && lease.revisionId) {
        if (projectionOf(handle, attachment.id)?.onDemand) await this.rememberHeld(world, lease.taskId, attachment.id);
        refs.push({ attachmentId: attachment.id, revisionId: lease.revisionId });
        continue;
      }
      const label = locationLabel(attachment.target);
      const revisionId = await this.saveCopy(world, handle, lease, attachment, { checkContinue,
        ...(onProgress ? { onProgress: (p) => onProgress({ ...p, path: label }) } : {}) });
      if (revisionId) refs.push({ attachmentId: attachment.id, revisionId });
      // Written since Review measured it (a terminal, say): measured again.
      await this.measureAgain(handle, lease, attachment, world, checkContinue);
    }
    return refs;
  }

  /** Save a world's writable copy as a version that is never current (work
   * in progress: counted, never refused; see WorldCheckpointService), and
   * record it as what the copy now is. An unchanged copy keeps the version it
   * was, and one its stamp shows untouched is not read at all. Undefined for
   * a resource that has no version and no files: there is nothing to save. */
  private async saveCopy(world: World, handle: WorldHandle, lease: ResourceLease, attachment: ResourceAttachment,
    work: { checkContinue?: () => Promise<void>; onProgress?: (progress: ResourceSaveProgress) => void }): Promise<string | undefined> {
    // The previous save of this lease is the baseline, else the revision the
    // world started from: an unchanged resource keeps its existing revision (LT-11).
    const baseline = await this.worldBase(handle, lease, attachment.id);
    const label = attachment.target.kind === 'path' ? locationLabel(attachment.target) : attachment.name;
    const saving = { key: `checkpoint:${lease.id}`, quota: false, ...(work.checkContinue ? { checkContinue: work.checkContinue } : {}),
      ...(work.onProgress ? { onProgress: (p: Omit<ResourceSaveProgress, 'path'>) => work.onProgress!({ path: label, ...p }) } : {}) };
    const parted = await this.partedWorld(handle, attachment, baseline);
    if (!baseline && !parted && await holdsNothing(world, resourceAbsolutePath(handle, attachment))) return undefined;
    const recorded = (revisionId: string) => this.store.kvSet(`resource-checkpoint:${handle.id}:${attachment.id}`,
      JSON.stringify({ leaseId: lease.id, revisionId }));
    // Untouched since it was that version: nothing to save (resource-stamp.ts).
    // Taken before any save, so a write during the save never hides in it.
    // What a merge that never finished wrote is not the copy's (resource-merge-undo.ts).
    if (!parted) await this.recoverMerge(world, handle, lease, attachment);
    const stamp = await this.stampOf(world, handle, attachment, parted, manifestPath(handle.root, lease.id));
    if (baseline && await this.stampShows(lease.taskId, lease.id, baseline.id, stamp)) {
      await recorded(baseline.id);
      return baseline.id;
    }
    let revisionId: string;
    if (parted) {
      const saved = await this.saveWorldParts(world, handle, lease, attachment, baseline, saving);
      revisionId = await this.recordWorld(world, handle, lease, attachment, saved);
    } else {
      const captured = await this.capture({ world, path: resourceAbsolutePath(handle, attachment), file: fileShaped(attachment) },
        attachment, baseline, saving);
      revisionId = !captured && baseline ? baseline.id : (await this.store.saveResourceRevision({ attachmentId: attachment.id,
        parentRevisionId: lease.revisionId, ...captured!.fields, metadata: { checkpoint: true, ...carriedIntegration(baseline, lease.taskId) },
        createdByTaskId: lease.taskId })).id;
      await recorded(revisionId);
    }
    await this.keepStamp(lease.taskId, lease.id, revisionId, stamp);
    return revisionId;
  }

  // ── On-demand resources (wiki features/resource-storage) ──

  /** Whether a world's copy of a resource is saved in parts: the resource is
   * on demand, the world holds only some of it, or its history already is. */
  private async partedWorld(handle: WorldHandle, attachment: ResourceAttachment, ...revisions: Array<ResourceRevision | undefined>): Promise<boolean> {
    if (projectionOf(handle, attachment.id)?.onDemand || onDemand(attachment)) return true;
    const current = attachment.currentRevisionId ? await this.store.getResourceRevision(attachment.currentRevisionId) : undefined;
    return [...revisions, current].some((revision) => isParted(revision));
  }

  /** A copy's stamp now (resource-stamp.ts). One saved in parts is also
   * which parts it holds: a part it lacks is one it dropped, or deleted. */
  private async stampOf(world: World, handle: WorldHandle, attachment: ResourceAttachment, parted: boolean, manifest?: string): Promise<string | undefined> {
    const file = !parted && fileShaped(attachment);
    // A manifest only of a folder kept whole: a copy in parts is merged part by part.
    const digest = await stampCopy(world, resourceAbsolutePath(handle, attachment), file, file || parted ? undefined : manifest);
    if (!digest || !parted) return digest;
    const held = await readFetchedEntries(world, attachment.id);
    return crypto.createHash('sha256').update(JSON.stringify([digest, held ? [...held].sort() : null])).digest('hex');
  }

  /** Whether a world's copy still is `revisionId`: its stamp now is the one
   * kept when it was. */
  private async stampShows(taskId: string, leaseId: string, revisionId: string, digest: string | undefined): Promise<boolean> {
    if (!digest) return false;
    const kept = parseStamp(await this.store.kvGet(stampKey(taskId, leaseId)));
    return kept?.revisionId === revisionId && kept.digest === digest;
  }

  /** A copy whose save found nothing of its own since version `revisionId`
   * is that version: recorded as the world's copy of it, with its stamp
   * (taken before that save) and the listing taken with the stamp as its
   * manifest, so its next look (a sync, a park, Review) needs no save. */
  private async recordAsVersion(world: World, handle: WorldHandle, lease: { id: string; taskId: string }, attachmentId: string,
    revisionId: string, stamp: string, manifest: string): Promise<void> {
    await world.exec('bash', ['-c', '[ ! -e "$1" ] || mv -f -- "$1" "$2"', 'keep', `${manifest}.next`, manifest], { cwd: handle.root });
    await this.store.kvSet(`resource-checkpoint:${handle.id}:${attachmentId}`, JSON.stringify({ leaseId: lease.id, revisionId }));
    await this.keepStamp(lease.taskId, lease.id, revisionId, stamp);
  }

  /** Remember that a copy whose stamp is `digest` is `revisionId` (forget, when it could not be stamped). */
  private async keepStamp(taskId: string, leaseId: string, revisionId: string, digest: string | undefined): Promise<void> {
    if (digest) await this.store.kvSet(stampKey(taskId, leaseId), JSON.stringify({ revisionId, digest }));
    else await this.store.kvDelete(stampKey(taskId, leaseId));
  }

  /** Whether this task published a version between `forkedId` and the current one. */
  private async publishedBy(taskId: string, currentId: string | undefined, forkedId: string | undefined): Promise<boolean> {
    const visited = new Set<string>();
    for (let id = currentId; id && id !== forkedId && !visited.has(id);) {
      visited.add(id);
      const revision = await this.store.getResourceRevision(id);
      if (!revision) return false;
      if (revision.createdByTaskId === taskId) return true;
      id = revision.parentRevisionId;
    }
    return false;
  }

  /** The latest save of a world's copy, if it was ever saved. */
  private async savedAs(handle: WorldHandle, lease: { id: string }, attachmentId: string): Promise<{ revisionId?: string } | undefined> {
    let recorded: { leaseId?: string; revisionId?: string } = {};
    try { recorded = JSON.parse((await this.store.kvGet(`resource-checkpoint:${handle.id}:${attachmentId}`)) ?? '{}'); } catch {}
    return recorded.leaseId === lease.id ? recorded : undefined;
  }

  /** The version a world's copy of a resource last was: its latest park
   * (or merge) capture, else the version it started from. */
  private async worldBase(handle: WorldHandle, lease: { id: string; revisionId?: string }, attachmentId: string): Promise<ResourceRevision | undefined> {
    const saved = await this.savedAs(handle, lease, attachmentId);
    const id = saved ? saved.revisionId : lease.revisionId;
    const found = id ? await this.store.getResourceRevision(id) : undefined;
    return found?.attachmentId === attachmentId ? found : undefined;
  }

  /** Save the parts a world holds of a resource whose copy was `baseline`. */
  private async saveWorldParts(world: World, handle: WorldHandle, lease: { id: string; taskId?: string }, attachment: ResourceAttachment,
    baseline: ResourceRevision | undefined, options: { key: string; quota: boolean; checkContinue?: () => Promise<void>;
      onProgress?: (progress: { files: number; totalFiles: number; bytes: number; totalBytes: number }) => void })
    : Promise<{ base: Parts; baseline?: ResourceRevision; repository: Repository; capture: PartsCapture; fetched: Set<string> }> {
    const base = baseline ? await this.partsOf(attachment, baseline) : {};
    // A version's parts are snapshots of its repository: new ones are saved beside them.
    const repository = baseline ? this.restic.of(attachment, baseline) : await this.restic.current(attachment);
    const target = resourceAbsolutePath(handle, attachment);
    // A world that holds no record of what it fetched (it got the whole resource) holds every part.
    const entries = await readFetchedEntries(world, attachment.id);
    const held = entries ? new Set(entries.filter((entry) => !entry.includes('/'))) : projectionOf(handle, attachment.id)?.onDemand ? new Set<string>() : new Set(Object.keys(base));
    const partial = partialParts(entries ?? []);
    // A part the world fetched and only read is not saved again (pramana#276).
    const vouched = await readPartStamps(world, attachment.id);
    const stampsKey = lease.taskId ? partStampKey(lease.taskId, lease.id) : undefined;
    const kept = stampsKey ? parsePartStamps(await this.store.kvGet(stampsKey)) : {};
    const stamps: PartStamps = {
      take: (name) => stampCopy(world, path.posix.join(target, name), false),
      shows: (name, snapshot, digest) => [kept[name], vouched[name]].some((stamp) => stamp?.snapshot === snapshot && stamp.digest === digest),
      keep: async (name, snapshot, digest) => {
        if (!stampsKey) return;
        kept[name] = { snapshot, digest };
        await this.store.kvSet(stampsKey, JSON.stringify(kept));
      },
    };
    const saved = await saveParts(this.restic, { world, path: target }, repository, base, held, { ...options, partial, stamps,
      others: otherPlaces(resourcePath(handle, attachment), worldPlaces(handle)),
      ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
    if (!sameSet(held, saved.fetched) || saved.completed.length) await writeFetched(world, attachment.id, saved.fetched, saved.partial);
    // A part held in part that was written into anyway: nothing of it is lost, and the agent is told why it is whole now.
    if (lease.taskId) for (const { part, changed } of saved.completed)
      await this.store.appendEvent({ taskId: lease.taskId, type: 'world.warning', ts: Date.now(), payload: { warning:
        `${locationLabel(attachment.target as WorldLocation)}/${part} was fetched only in part (read-only) but changed anyway `
        + `(${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', …' : ''}): the rest of it was fetched so that nothing is lost, and it is saved whole.` } });
    return { base, ...(baseline ? { baseline } : {}), repository, capture: saved.capture, fetched: saved.fetched };
  }

  /** Make a capture what the world's copy is from now on: a park capture
   * (unless it is the version it already was), which later saves keep the
   * parts it did not fetch from, and which `tavya-data` fetches from. */
  private async recordWorld(world: World, handle: WorldHandle, lease: { id: string; taskId: string; revisionId?: string },
    attachment: ResourceAttachment, saved: { base: Parts; baseline?: ResourceRevision; repository: Repository; capture: PartsCapture; fetched: Set<string> },
    revisionId?: string): Promise<string> {
    const unchanged = saved.baseline && sameParts(saved.base, saved.capture.parts);
    const id = revisionId ?? (unchanged ? saved.baseline!.id : (await this.store.saveResourceRevision({ attachmentId: attachment.id,
      parentRevisionId: lease.revisionId, ...this.restic.revisionFields(saved.capture, saved.repository),
      metadata: { checkpoint: true, ...carriedIntegration(saved.baseline, lease.taskId) }, createdByTaskId: lease.taskId })).id);
    await this.store.kvSet(`resource-checkpoint:${handle.id}:${attachment.id}`, JSON.stringify({ leaseId: lease.id, revisionId: id }));
    await writeFetched(world, attachment.id, saved.fetched);
    const entries = (await readFetchedEntries(world, attachment.id)) ?? [...saved.fetched];
    await this.store.kvSet(`resource-fetched:${lease.taskId}:${attachment.id}`, JSON.stringify([...entries].sort()));
    if (!unchanged) {
      const manifest = await readManifest(world, attachment.id).catch(() => undefined);
      if (manifest) await writeManifest(world, { ...manifest, parts: saved.capture.parts });
    }
    return id;
  }

  /** Remember which parts a task holds, for its world to have them back after a park. */
  private async rememberHeld(world: World, taskId: string, attachmentId: string): Promise<void> {
    const held = await readFetchedEntries(world, attachmentId).catch(() => undefined);
    if (held) await this.store.kvSet(`resource-fetched:${taskId}:${attachmentId}`, JSON.stringify([...held].sort()));
  }

  /** Leave the snapshots a save made that no version came to name for upkeep to forget. */
  private async discardCapture(repository: Repository, capture: ResticCapture | PartsCapture | undefined): Promise<void> {
    if (!capture) return;
    await this.restic.discard(repository, isPartsCapture(capture) ? capture.fresh : [capture.snapshot]);
  }

  /** {@link mergePublished} for a copy saved in parts. */
  private async mergeWorldParts(place: { world: World; path: string }, attachment: ResourceAttachment, repository: Repository,
    baseId: string | undefined, currentId: string | undefined, mine: PartsCapture, held: Set<string>,
    options: { key: string; quota: boolean; checkContinue?: () => Promise<void>; applied?: ChangeCount; source?: string;
      keepOwn?: boolean; kept?: Set<string>; merged?: Set<string>; ownChangesOnly?: boolean;
      onMerge?: (progress: ResticProgress) => void }): Promise<{ merged?: PartsCapture | 'none'; fetched: Set<string> }> {
    const [base, current] = await Promise.all([baseId ? this.store.getResourceRevision(baseId) : undefined,
      currentId ? this.store.getResourceRevision(currentId) : undefined]);
    const here = (revision: ResourceRevision | undefined) => revision?.engine === RESTIC_ENGINE && this.restic.of(attachment, revision).name === repository.name;
    // Parts are snapshots of one repository (a resource moved to another storage location starts a new one).
    if (!current || !here(current) || (base && !here(base)))
      throw new Error('resource baseline changed before publish; review the newer revision and retry');
    const [baseParts, currentParts] = [base ? await this.partsOf(attachment, base) : {}, await this.partsOf(attachment, current)];
    if (options.ownChangesOnly && sameParts(baseParts, mine.parts)) return { merged: 'none', fetched: held };
    const label = attachment.target.kind === 'path' ? path.posix.basename(attachment.target.path) : attachment.name;
    const others = otherPlaces(resourcePath(place.world.handle, attachment), worldPlaces(place.world.handle));
    const partial = partialParts(await readFetchedEntries(place.world, attachment.id) ?? []);
    const result = await mergeParts(this.restic, place, repository, baseParts, currentParts, mine.parts, held,
      { ...options, label, theirsId: currentId, others, partial });
    await writeFetched(place.world, attachment.id, result.fetched, result.partial);
    return { ...(result.merged ? { merged: result.merged } : {}), fetched: result.fetched };
  }

  // ── Workspaces: the tavya CLI on a laptop (wiki planned/tavya-cli) ──
  // A laptop is treated like a remote world: it runs restic itself with the
  // same short-lived grant, against the edge when one is deployed.

  /** The version a workspace of `taskId` (else of the project) starts from:
   * the task world's last park of its private copy, else the version the
   * world started from, else the project's current one. */
  async workspaceRevision(attachment: ResourceAttachment, taskId?: string): Promise<string | undefined> {
    const handle = taskId ? (await this.store.currentWorld(taskId)) as WorldHandle | undefined : undefined;
    if (!handle) return attachment.currentRevisionId;
    const lease = (await this.store.listResourceLeases(handle.id, handle.generation ?? 1))
      .find((candidate) => candidate.attachmentId === attachment.id && candidate.state === 'active');
    if (!lease) return attachment.currentRevisionId;
    try {
      const parked = JSON.parse((await this.store.kvGet(`resource-checkpoint:${handle.id}:${attachment.id}`)) ?? '{}');
      if (parked.leaseId === lease.id && typeof parked.revisionId === 'string') return parked.revisionId;
    } catch { /* none recorded */ }
    return lease.revisionId;
  }

  /** restic's environment for reading one version (`read`), or for saving a
   * new one into the resource's current repository (`append`, quota counted).
   * `parent` is the snapshot a save should be incremental against. */
  async workspaceGrant(attachmentId: string, options: { access: 'read' | 'append'; revisionId?: string; baseRevisionId?: string;
    publicUrl: string }): Promise<{ env: Record<string, string>; expiresAt: number; snapshot?: string; parts?: Record<string, string>;
      revisionId?: string; parent?: string }> {
    const attachment = await this.requiredAttachment(attachmentId);
    if (!isSnapshotDriver(attachment.driver)) throw new Error(`resource "${attachment.name}" has no files to transfer`);
    // Only an upload needs the edge, and only while it serves; a read is redirected to the store by tavya.
    const edge = options.access === 'append' ? await this.edgeRoute?.forSaves() : undefined;
    if (options.access === 'append' && this.edgeRoute?.url() && !edge) await this.edgeRoute.countDirect();
    const base = edge ?? options.publicUrl;
    const expiresAt = Date.now() + 23 * 3_600_000;
    if (options.access === 'read') {
      const revisionId = options.revisionId ?? attachment.currentRevisionId;
      const revision = revisionId ? await this.store.getResourceRevision(revisionId) : undefined;
      if (!revision || revision.attachmentId !== attachment.id) throw new Error(`resource "${attachment.name}" has no such version`);
      if (revision.engine !== RESTIC_ENGINE)
        throw new Error(`resource "${attachment.name}" is still being converted to the current storage format; try again in an hour`);
      const repository = this.restic.of(attachment, revision);
      // An on-demand resource's version is one snapshot per part: a workspace restores each.
      const ref = storedRef(revision);
      return { env: await this.restic.clientEnvironment(repository, base, 'read'), expiresAt,
        ...(ref.snapshot ? { snapshot: ref.snapshot }
          : { parts: Object.fromEntries(Object.entries(ref.parts ?? {}).map(([name, part]) => [name, part.snapshot])) }),
        revisionId: revision.id };
    }
    const repository = await this.restic.current(attachment);
    await this.restic.prepare(repository);
    const baseline = options.baseRevisionId ? await this.store.getResourceRevision(options.baseRevisionId) : undefined;
    const parent = this.parentIn(repository, baseline?.attachmentId === attachment.id ? baseline : undefined);
    return { env: await this.restic.clientEnvironment(repository, base, 'append'), expiresAt, ...(parent ? { parent } : {}) };
  }

  /** Make a snapshot a workspace saved the resource's current version. Refused
   * (409) unless the current version is still `baseRevisionId`: there is no
   * merge of files, as for agents. An unchanged snapshot makes no version. */
  async adoptWorkspaceSnapshot(attachmentId: string, snapshot: string, baseRevisionId: string | null, principal: string):
    Promise<{ revision?: ResourceRevision; unchanged: boolean }> {
    const attachment = await this.requiredAttachment(attachmentId);
    if (!isSnapshotDriver(attachment.driver)) throw new Error(`resource "${attachment.name}" has no files to save`);
    if ((attachment.currentRevisionId ?? null) !== baseRevisionId) throw new WorkspaceConflict(attachment);
    const repository = await this.restic.current(attachment);
    if (!await this.restic.hasSnapshot(repository, snapshot)) throw new Error('snapshot not found in the resource repository; save it again');
    const baseline = attachment.currentRevisionId ? await this.store.getResourceRevision(attachment.currentRevisionId) : undefined;
    if (onDemand(attachment) || isParted(baseline)) return this.adoptWorkspaceParts(attachment, repository, snapshot, baseline, principal);
    const parent = this.parentIn(repository, baseline);
    let added = 0;
    if (parent) {
      const changes = await this.restic.diff(repository, parent, snapshot);
      if (changes.added + changes.modified + changes.deleted === 0) {
        await this.restic.discard(repository, [snapshot]);
        return { revision: baseline, unchanged: true };
      }
      added = changes.bytes;
    }
    const files = await this.restic.files(repository, snapshot);
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    if (!parent) added = bytes;
    let revision: ResourceRevision;
    try {
      const fields = this.restic.revisionFields({ snapshot, files: files.length, bytes, added }, repository);
      const changes = validActor(principal) ? await this.versionChanges(attachment, baseline, fields) : undefined;
      revision = await this.store.saveAndPromoteResourceRevision({ attachmentId, parentRevisionId: baseline?.id,
        ...fields, metadata: { workspace: true, savedBy: principal } }, baseline?.id, changes ? { changes, actor: principal, via: 'sync' } : undefined);
    } catch (error) {
      if (/baseline changed/.test(message(error))) throw new WorkspaceConflict((await this.requiredAttachment(attachmentId)));
      throw error;
    }
    (await this.store.appendAudit({ principalId: principal, action: 'resource:workspace-save',
      scopeKey: `project:${attachment.projectId}`, detail: { attachmentId, from: baseline?.id ?? null, to: revision.id,
        bytes, files: files.length } }));
    return { revision, unchanged: false };
  }

  /** {@link adoptWorkspaceSnapshot} for an on-demand resource: the laptop's
   * snapshot of the whole resource, split into parts. */
  private async adoptWorkspaceParts(attachment: ResourceAttachment, repository: Repository, snapshot: string,
    baseline: ResourceRevision | undefined, principal: string): Promise<{ revision?: ResourceRevision; unchanged: boolean }> {
    const files = await this.restic.files(repository, snapshot);
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    const stored = await this.storedCapture(attachment, repository, { snapshot, files: files.length, bytes, added: bytes }, baseline);
    if (!stored.changed && baseline) {
      if (isPartsCapture(stored.capture)) await this.restic.discard(repository, stored.capture.fresh);
      return { revision: baseline, unchanged: true };
    }
    let revision: ResourceRevision;
    try {
      const fields = this.restic.revisionFields(stored.capture, repository);
      const changes = validActor(principal) ? await this.versionChanges(attachment, baseline, fields) : undefined;
      revision = await this.store.saveAndPromoteResourceRevision({ attachmentId: attachment.id, parentRevisionId: baseline?.id,
        ...fields, metadata: { workspace: true, savedBy: principal } }, baseline?.id, changes ? { changes, actor: principal, via: 'sync' } : undefined);
    } catch (error) {
      if (/baseline changed/.test(message(error))) throw new WorkspaceConflict((await this.requiredAttachment(attachment.id)));
      throw error;
    }
    (await this.store.appendAudit({ principalId: principal, action: 'resource:workspace-save',
      scopeKey: `project:${attachment.projectId}`, detail: { attachmentId: attachment.id, from: baseline?.id ?? null, to: revision.id,
        bytes, files: files.length } }));
    return { revision, unchanged: false };
  }

  /** Put a workspace's snapshot of a writable resource into the task's world,
   * replacing its private copy exactly; the task publishes it at Confirm. */
  async importWorkspaceSnapshot(taskId: string, world: World, attachmentId: string, snapshot: string): Promise<void> {
    const attachment = await this.requiredAttachment(attachmentId);
    const task = await this.store.getTask(taskId);
    if (!task || task.projectId !== attachment.projectId) throw new Error('resource does not belong to task project');
    if (!isSnapshotDriver(attachment.driver) || attachment.target.kind !== 'path')
      throw new Error(`resource "${attachment.name}" has no files to import`);
    if (attachment.access !== 'write') throw new Error(`resource "${attachment.name}" is read-only in tasks`);
    const lease = (await this.store.listResourceLeases(world.handle.id, world.handle.generation ?? 1))
      .find((candidate) => candidate.attachmentId === attachmentId && candidate.state === 'active');
    if (!lease) throw new Error(`the task world has no copy of resource "${attachment.name}"`);
    const repository = await this.restic.current(attachment);
    if (!await this.restic.hasSnapshot(repository, snapshot)) throw new Error('snapshot not found in the resource repository; push again');
    await this.restic.restore({ world, path: resourceAbsolutePath(world.handle, attachment), file: fileShaped(attachment) },
      repository, snapshot, { key: `workspace:${lease.id}:${snapshot.slice(0, 16)}`, mirror: true });
    // The world now holds the whole resource: every part is its own.
    if (projectionOf(world.handle, attachmentId)?.onDemand || await readFetched(world, attachmentId)) {
      const disk = ownEntries(await topLevel(world, resourceAbsolutePath(world.handle, attachment)),
        otherPlaces(resourcePath(world.handle, attachment), worldPlaces(world.handle)));
      await writeFetched(world, attachmentId, [...disk.folders, ...(disk.loose.length ? [ROOT_PART] : [])]);
    }
    // A push into a task comes while it is in Review, which then shows what it changed.
    const reviewed = changesKey(taskId, attachmentId);
    if (await this.store.kvHas(reviewed)) {
      await this.store.kvSet(reviewed, '{}');
      try {
        await this.saveCopy(world, world.handle, lease, attachment, {});
        await this.measureAgain(world.handle, lease, attachment, world);
      } catch { /* stays listed */ }
    }
    (await this.store.appendEvent({ taskId, type: 'world.resource-imported', ts: Date.now(),
      payload: { attachmentId, snapshot } }));
  }

  /** A location relative to a workspace's working directory, as CLIs before
   * repository-pinned locations read `file` (wiki features/tavya-cli). */
  private async workdirPath(projectId: string, location: WorldLocation): Promise<string> {
    if (location.repository === undefined) return location.path;
    const linked = await this.store.listProjectRepositories(projectId);
    return linked.length === 1 ? location.path : path.posix.join(location.repository, location.path);
  }

  /** The project's secret values, for a person's own machine (`tavya run`).
   * Every value read is audited by name. */
  async workspaceSecretValues(projectId: string, principal: string, names?: string[]):
    Promise<Array<{ id: string; name: string; variable?: string; file?: string; value: string }>> {
    const wanted = names?.length ? new Set(names) : undefined;
    const values: Array<{ id: string; name: string; variable?: string; file?: string; value: string }> = [];
    for (const attachment of (await this.store.listResourceAttachments(projectId))) {
      if (!attachment.enabled || !isSecretLike(attachment) || !attachment.credentialHandles[0]) continue;
      // A .env line has neither: older CLIs would export it, or write its bare
      // value over the file. Newer ones place it from the workspace manifest.
      const variable = (attachment.target.kind === 'environment' && !attachment.target.dotenv) || attachment.target.kind === 'service'
        ? attachment.target.name : undefined;
      const file = attachment.target.kind === 'path' ? await this.workdirPath(projectId, attachment.target) : undefined;
      if (wanted && !wanted.has(attachment.name) && !(variable && wanted.has(variable))) continue;
      const handle = await this.ownedCredentialHandle(attachment);
      const value = await this.broker.resolve(handle, { taskId: `workspace:${principal}`, caps: [`use-credential:${handle}`] });
      (await this.store.appendAudit({ principalId: principal, action: 'resource:secret-read', scopeKey: `project:${projectId}`,
        detail: { attachmentId: attachment.id, name: attachment.name } }));
      values.push({ id: attachment.id, name: attachment.name, ...(variable ? { variable } : {}), ...(file ? { file } : {}), value });
    }
    return values;
  }

  async promote(taskId: string, attachmentId: string): Promise<{ attachment: ResourceAttachment; revision: ResourceRevision; summary: ResourceChangeSummary }> {
    return this.promoteReviewed(taskId, attachmentId);
  }

  private async promoteReviewed(taskId: string, attachmentId: string, inspection?: Inspection, choice: { keepOwn?: boolean } = {}): Promise<{ attachment: ResourceAttachment; revision: ResourceRevision; summary: ResourceChangeSummary }> {
    const { attachment, lease, world, target, handle } = await this.worldResource(taskId, attachmentId);
    if (attachment.publish !== 'review' || attachment.access !== 'write' || attachment.isolation !== 'fork')
      throw new Error('resource is not configured for reviewed promotion');
    // The immutable candidate is saved before entering the singleton. The only
    // serialized operation is the tiny baseline pointer CAS, so a multi-GB
    // upload cannot block another publication merely while bytes are moving.
    const { summary, repository, capture } = inspection ?? await this.inspect(taskId, attachmentId);
    const integrated = await this.integratedBase(taskId, handle, lease, attachmentId);
    const forkedId = integrated ?? await this.ownForkPoint(taskId, lease.revisionId);
    const started = forkedId ? await this.store.getResourceRevision(forkedId) : undefined;
    // Nothing of its own since its last publication: publishing changes nothing
    // (neither reverting what others published since, nor taking it in).
    if (summary.baseRevisionId !== forkedId && summary.added + summary.modified + summary.deleted === 0) {
      await this.discardCapture(repository, capture);
      const now = await this.requiredAttachment(attachmentId);
      return { attachment: now, revision: (await this.store.getResourceRevision(now.currentRevisionId!))!, summary };
    }
    // Identical to what the world started from: there is nothing to publish.
    if (started?.attachmentId === attachment.id && summary.added + summary.modified + summary.deleted === 0) {
      await this.discardCapture(repository, capture);
      return { attachment, revision: started, summary };
    }
    // No files, of a resource that never had any: not even a first version.
    if (!started && noChanges(summary)) {
      await this.discardCapture(repository, capture);
      throw new Error('there is nothing to publish');
    }
    // Not saved, as unchanged from a version other than the one publishing measures from: save it now.
    if (!capture) return this.promoteReviewed(taskId, attachmentId, await this.inspect(taskId, attachmentId, { save: true }), choice);
    const place = { world, path: target, file: fileShaped(attachment) };
    let base = await this.mergeBase(taskId, attachment.currentRevisionId, integrated ?? await this.forkPoint(lease.revisionId));
    let saved = capture;
    // The parts the world holds (a merge may fetch more).
    let held = isPartsCapture(capture) ? (await readFetched(world, attachmentId)) ?? new Set(Object.keys(capture.parts)) : undefined;
    const kept = new Set<string>();
    const merged = new Set<string>();
    for (let attempt = 1; ; attempt++) {
      // Whatever other tasks (a sibling sub-task, say) published since this
      // world forked is merged in, so publications combine instead of refusing.
      const currentId = (await this.requiredAttachment(attachmentId)).currentRevisionId;
      if (currentId !== base) {
        const merging = { key: `publish:${lease.id}:${attempt}`, quota: true, ownChangesOnly: true, keepOwn: choice.keepOwn, kept, merged };
        let combined: ResticCapture | PartsCapture | 'none' | undefined;
        if (isPartsCapture(saved)) {
          const result = await this.mergeWorldParts(place, attachment, repository, base, currentId, saved, held!, merging);
          combined = result.merged; held = result.fetched;
        } else combined = await this.mergePublished(place, repository, base, currentId, saved.snapshot, merging);
        if (combined === 'none') {
          // Everything here was published already (by this task, before others built on it).
          await this.discardCapture(repository, capture);
          return { attachment: (await this.requiredAttachment(attachmentId)), revision: (await this.store.getResourceRevision(currentId!))!, summary };
        }
        if (combined) saved = combined;
        base = currentId;
      }
      const revision = (await this.store.saveResourceRevision({ attachmentId, parentRevisionId: base,
        ...this.restic.revisionFields(saved, repository), metadata: { summary }, createdByTaskId: taskId }));
      // What this publication changes in the current version (base → it): the log's rows, written with the promotion.
      const activity = await this.taskActivity(taskId, attachment, base ? await this.store.getResourceRevision(base) : undefined, revision);
      try {
        const published = await this.serializePublish(attachmentId, taskId, async () => {
          const promoted = (await this.store.promoteResourceRevision(attachmentId, revision.id, base, activity));
          (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:promote',
            scopeKey: `project:${attachment.projectId}`, detail: { attachmentId, from: base, to: revision.id, summary,
              ...(kept.size ? { keptOwn: kept.size, keptOwnPaths: [...kept].slice(0, 100) } : {}),
              ...(merged.size ? { lineMerged: merged.size, lineMergedPaths: [...merged].slice(0, 100) } : {}) } }));
          return { attachment: promoted, revision, summary };
        });
        // The world holds what it published: later saves (after a follow-up) start from it.
        if (isPartsCapture(saved)) await this.recordWorld(world, handle, lease, attachment,
          { base: {}, repository, capture: saved, fetched: held! }, revision.id);
        return published;
      } catch (error) {
        // Not a version: its snapshot stays, to merge again from.
        await this.store.deleteResourceRevisionIfUnreferenced(revision.id).catch(() => undefined);
        // Another publication landed while this one merged: merge that too.
        if (attempt >= PUBLISH_ATTEMPTS || !/baseline changed/.test(String((error as Error)?.message))) throw error;
      }
    }
  }

  /**
   * Run `merge`, which writes into a folder copy, so that if it fails partway
   * the copy is as it was (src/world/resource-merge-undo.ts): its undo is
   * recorded in the world first, played on any failure (a cancel included),
   * and left for {@link recoverMerge} if even that cannot run.
   */
  private async undoably<T>(place: ResticPlace, repository: Repository,
    undo: Omit<MergeUndo, 'path' | 'repository'> & { lease?: ResourceLease }, merge: () => Promise<T>): Promise<T> {
    const attachmentId = repository.attachment.id;
    const { lease, ...record } = undo;
    await writeUndo(place.world, attachmentId, { ...record, path: place.path, repository: repository.name });
    let result: T;
    try { result = await merge(); }
    catch (error) {
      await this.playUndo(place, repository, lease).catch(() => undefined); // else left for recoverMerge
      throw error;
    }
    await clearUndo(place.world, attachmentId);
    return result;
  }

  /** Undo a merge into this world's copy that never finished (its worker
   * died), before anything reads or saves the copy. True when one was undone. */
  private async recoverMerge(world: World, handle: WorldHandle, lease: ResourceLease, attachment: ResourceAttachment): Promise<boolean> {
    if (attachment.target.kind !== 'path' || fileShaped(attachment)) return false;
    const place = { world, path: resourceAbsolutePath(handle, attachment), file: false };
    return this.playUndo(place, await this.restic.current(attachment), lease);
  }

  /** Put a copy back as its undo record says: what the merge added goes
   * first (room), then the copy's own version of every other path it wrote
   * comes back. Then, if the copy is exactly the version its stamp was kept
   * with, the stamp is taken again so it still counts as untouched. */
  private async playUndo(place: ResticPlace, repository: Repository, lease: ResourceLease | undefined): Promise<boolean> {
    const attachmentId = repository.attachment.id;
    const undo = await readUndo(place.world, attachmentId);
    if (!undo) return false;
    // A record for another place or repository (the resource moved) cannot be played.
    if (undo.path !== place.path || undo.repository !== repository.name
      || ![...undo.restore, ...undo.remove, ...undo.addedDirectories].every(insideCopy)) {
      await clearUndo(place.world, attachmentId);
      return false;
    }
    const key = `undo:${attachmentId}:${undo.snapshot.slice(0, 12)}`;
    if (undo.remove.length || undo.addedDirectories.length)
      await this.restic.applyPaths(place, repository, undo.snapshot, { paths: [], deletions: undo.remove, removedDirectories: undo.addedDirectories }, { key });
    if (undo.restore.length) await this.restic.restoreFiles(place.world, repository, undo.snapshot, undo.restore, place.path, { key });
    await clearUndo(place.world, attachmentId);
    if (lease) await this.restampAfterUndo(place, lease, new Set(undo.restore));
    return true;
  }

  /** After an undo, keep the copy's stamp (with a new manifest) if the copy
   * is its version again: it differs from its manifest only by the files put
   * back, each as it was but for its status-change time ({@link onlyPutBack}). */
  private async restampAfterUndo(place: ResticPlace, lease: ResourceLease, putBack: Set<string>): Promise<void> {
    const kept = parseStamp(await this.store.kvGet(stampKey(lease.taskId, lease.id)));
    if (!kept) return;
    const world = place.world;
    const manifest = manifestPath(world.handle.root, lease.id);
    const next = `${manifest}.next`; const out = `${manifest}.diff`;
    try {
      const digest = await stampCopy(world, place.path, false, next);
      if (!digest) return;
      const compared = await world.exec('bash', ['-c', compareManifestsScript(manifest, next, kept.digest, out)], { cwd: world.handle.root });
      if (compared.code !== 0) return;
      if (!onlyPutBack((await world.readFileBuffer(path.posix.relative(world.handle.root, out))).toString('utf8'), putBack)) return;
      const moved = await world.exec('mv', ['-f', '--', next, manifest], { cwd: world.handle.root });
      if (moved.code === 0) await this.keepStamp(lease.taskId, lease.id, kept.revisionId, digest);
    } catch { /* not re-stamped: the copy's next save reads it */ } finally {
      await world.exec('rm', ['-f', '--', next, out], { cwd: world.handle.root }).catch(() => undefined);
    }
  }

  /**
   * Bring the changes from `baseId` to `incomingId` into a folder copy in time
   * proportional to them (wiki features/resource-storage § Fast sync): what
   * the copy changed since the version its stamp was kept with is read from
   * its manifest (one walk, no save), what that version changed since
   * `baseId` from the repository, and only the incoming files are restored.
   * Taken only when nothing the copy changed is also incoming; otherwise, or
   * when the manifest cannot vouch for the copy, or with `verify`, it touches
   * nothing and answers false, and the caller saves the copy and compares
   * contents ({@link mergePublished}). Nothing is saved: the copy's next save
   * (a park, Review) finds what came in.
   */
  private async mergeQuickly(args: { lease: ResourceLease; attachment: ResourceAttachment; place: ResticPlace; repository: Repository;
    baseId: string | undefined; incomingId: string | undefined; applied: ChangeCount; key: string; verify?: boolean;
    checkContinue?: () => Promise<void>; onProgress?: (progress: ResticProgress) => void }): Promise<boolean> {
    const { lease, place, repository } = args;
    if (args.verify || !fastSync() || place.file || !args.baseId || !args.incomingId) return false;
    const kept = parseStamp(await this.store.kvGet(stampKey(lease.taskId, lease.id)));
    if (!kept) return false;
    const [at, base, incoming] = await Promise.all([kept.revisionId, args.baseId, args.incomingId]
      .map(async (id) => this.parentIn(repository, await this.store.getResourceRevision(id))));
    // restic compares snapshots of one repository only.
    if (!at || !base || !incoming) return false;
    const since = await changedSince(place.world, place.path, manifestPath(place.world.handle.root, lease.id), kept.digest);
    if (!since) return false;
    const [theirs, before] = await Promise.all([this.restic.changeSet(repository, base, incoming),
      at === base ? NO_CHANGES_SET() : this.restic.changeSet(repository, base, at)]);
    const ours = unionChanges(before, since);
    const policies = await readPolicies(place.world, place);
    for (const file of theirs.files.keys()) if (policyFor(policies, file) === 'skip') theirs.files.delete(file);
    // A file both changed: its contents decide (the same change, a line merge, or the agent).
    for (const file of theirs.files.keys()) if (ours.files.has(file)) return false;
    const paths: string[] = []; const deletions: string[] = [];
    for (const [file, change] of theirs.files) {
      (change === '-' ? deletions : paths).push(file);
      args.applied[change === '+' ? 'added' : change === 'M' ? 'modified' : 'deleted']++;
    }
    if (paths.length || deletions.length) {
      await args.checkContinue?.();
      if (paths.length) await ensureRoom(place, theirs.bytes ?? 0);
      // Not one of these is the copy's own change: its version of each is the base's.
      await this.undoably(place, repository, { lease, snapshot: base,
        restore: [...theirs.files].filter(([, change]) => change !== '+').map(([file]) => file),
        remove: [...theirs.files].filter(([, change]) => change === '+').map(([file]) => file), addedDirectories: theirs.addedDirectories },
      () => this.restic.applyPaths(place, repository, incoming, { paths, deletions, removedDirectories: theirs.removedDirectories,
        addedDirectories: theirs.addedDirectories, own: ours }, { key: args.key,
        ...(args.checkContinue ? { checkContinue: args.checkContinue } : {}), ...(args.onProgress ? { onProgress: args.onProgress } : {}) }));
    }
    await clearMerge(place.world, repository.attachment.id, args.incomingId);
    return true;
  }

  /** Bring into the world's copy (whose snapshot is `mine`) what changed
   * between versions `baseId` and `currentId` (a newer published version, or
   * a sub-task's output), file by file. A file both sides changed
   * differently is a conflict, and nothing is touched. The new snapshot of
   * the merged copy; undefined when it already held everything. */
  private async mergePublished(place: ResticPlace, repository: Repository, baseId: string | undefined, currentId: string | undefined,
    mine: string, options: { key: string; quota: boolean; checkContinue?: () => Promise<void>; applied?: ChangeCount;
      /** Who made the changes brought in, for a conflict's message. */ source?: string;
      /** Keep this copy's version of a file both changed differently; such files are added to `kept`. */
      keepOwn?: boolean; kept?: Set<string>;
      /** Files merged line by line are added to it. */ merged?: Set<string>;
      /** Merge nothing into a copy without changes of its own: answer `none`. */ ownChangesOnly?: boolean;
      /** How far restoring what comes in has got (`onProgress` is the saves'). */ onRestore?: (progress: ResticProgress) => void }): Promise<ResticCapture | 'none' | undefined> {
    const label = path.posix.basename(place.path);
    const [base, current] = await Promise.all([baseId ? this.store.getResourceRevision(baseId) : undefined,
      currentId ? this.store.getResourceRevision(currentId) : undefined]);
    const baseSnapshot = this.parentIn(repository, base);
    const currentSnapshot = this.parentIn(repository, current);
    // restic compares snapshots of one repository only (a resource moved to
    // another storage location starts a new one).
    if (!currentSnapshot || (base && !baseSnapshot))
      throw new Error('resource baseline changed before publish; review the newer revision and retry');
    const restic = this.restic;
    const [theirs, ours] = await Promise.all([restic.changeSet(repository, baseSnapshot, currentSnapshot),
      restic.changeSet(repository, baseSnapshot, mine)]);
    if (options.ownChangesOnly && !ours.files.size) return 'none';
    // This copy's .tavyamerge: files never synced, and how both-sides changes settle.
    const policies = await readPolicies(place.world, place);
    const skipped = (file: string) => policyFor(policies, file) === 'skip';
    for (const file of theirs.files.keys()) if (skipped(file)) theirs.files.delete(file);
    const both = [...theirs.files.keys()].filter((file) => ours.files.has(file));
    let fileMerge: FileMerge | undefined;
    /** Files both changed that the incoming version settles (`theirs`, or `newest` when it is newer). */
    const takeTheirs = new Set<string>();
    if (both.length) {
      const differing = (await restic.changeSet(repository, currentSnapshot, mine)).files;
      let conflicts = both.filter((file) => differing.has(file));
      const settled = await this.settleByPolicy(repository, policies, conflicts, currentSnapshot, mine, theirs, ours);
      for (const file of settled.theirs) takeTheirs.add(file);
      for (const file of settled.mine) options.kept?.add(file);
      conflicts = conflicts.filter((file) => !settled.theirs.has(file) && !settled.mine.has(file));
      if (conflicts.length && !options.keepOwn) {
        // Merged line by line, else combined by the agent (whose copy is then kept).
        fileMerge = await mergeFiles(restic, place, repository, [{ base: baseSnapshot, theirs: currentSnapshot, mine,
          files: conflicts.map((file) => ({ path: file, kind: conflictKind(theirs.files.get(file), ours.files.get(file)) })) }],
        { ...options, key: `${options.key}:files`, label, theirsId: currentId });
        for (const file of conflicts) if (fileMerge.resolved.has(file)) options.kept?.add(file);
      } else for (const file of conflicts) options.kept?.add(file);
      // The loop below brings in only files this copy did not change.
    }
    const paths: string[] = []; const deletions: string[] = [];
    for (const [file, change] of theirs.files) {
      // The same change is already here, or merged — unless its policy takes the incoming one.
      if (ours.files.has(file) && !takeTheirs.has(file)) continue;
      (change === '-' ? deletions : paths).push(file);
      if (options.applied) options.applied[change === '+' ? 'added' : change === 'M' ? 'modified' : 'deleted']++;
    }
    if (!paths.length && !deletions.length && !fileMerge?.merged.size) {
      await clearMerge(place.world, repository.attachment.id, currentId ?? '');
      return undefined;
    }
    await options.checkContinue?.();
    // What this copy changed, less what the incoming version settles.
    const own = takeTheirs.size ? { ...ours, files: new Map([...ours.files].filter(([file]) => !takeTheirs.has(file))) } : ours;
    if (paths.length) await ensureRoom(place, theirs.bytes ?? 0);
    const restoring = { ...options, onProgress: options.onRestore };
    // The copy as it was is `mine`: what the merge writes comes back from it, or goes.
    const written = [...paths, ...deletions, ...fileMerge?.merged.keys() ?? []];
    const held = (file: string) => (ours.files.has(file) ? ours.files.get(file) !== '-' : theirs.files.get(file) !== '+');
    const undo = place.file ? undefined : { snapshot: mine, restore: written.filter(held), remove: written.filter((file) => !held(file)),
      addedDirectories: theirs.addedDirectories };
    const merging = async () => {
      if (place.file && (paths.length || deletions.length)) await restic.restore(place, repository, currentSnapshot, restoring);
      else if (paths.length || deletions.length) await restic.applyPaths(place, repository, currentSnapshot,
        { paths, deletions, removedDirectories: theirs.removedDirectories, addedDirectories: theirs.addedDirectories, own }, restoring);
      if (fileMerge) {
        await applyMerged(place, fileMerge);
        for (const file of fileMerge.merged.keys()) options.merged?.add(file);
      }
      const saved = await restic.backup(place, repository, { ...options, key: `${options.key}:save`, parent: mine });
      // The merge is right only if it differs from the published version
      // exactly where this world's own changes are.
      const stray = [...(await restic.changeSet(repository, currentSnapshot, saved.snapshot)).files.keys()]
        .filter((file) => !ours.files.has(file) && !skipped(file));
      if (stray.length) throw new Error(`${label} changed while newer published changes were merged into it (${stray.slice(0, 3).join(', ')}); try again`);
      return saved;
    };
    const merged = undo ? await this.undoably(place, repository, undo, merging) : await merging();
    await clearMerge(place.world, repository.attachment.id, currentId ?? '');
    return merged;
  }

  /** Files both sides changed that this copy's `.tavyamerge` settles without
   * a merge: `mine` keeps this copy's, `theirs` takes the incoming one,
   * `newest` whichever was modified last (the incoming one on a tie). */
  private async settleByPolicy(repository: Repository, policies: PolicyRule[], conflicts: string[], theirsSnapshot: string, mine: string,
    theirs: ChangeSet, ours: ChangeSet): Promise<{ mine: Set<string>; theirs: Set<string> }> {
    const settled = { mine: new Set<string>(), theirs: new Set<string>() };
    if (!policies.length) return settled;
    const newest: string[] = [];
    for (const file of conflicts) {
      const policy = policyFor(policies, file);
      if (policy === 'mine') settled.mine.add(file);
      else if (policy === 'theirs') settled.theirs.add(file);
      else if (policy === 'newest') newest.push(file);
    }
    if (newest.length) {
      // A deleted side has no time: the side that kept the file is the newer write.
      const present = newest.filter((file) => theirs.files.get(file) !== '-' && ours.files.get(file) !== '-');
      const [incoming, here] = await Promise.all([this.restic.mtimes(repository, theirsSnapshot, present), this.restic.mtimes(repository, mine, present)]);
      for (const file of newest) {
        if (theirs.files.get(file) === '-') settled.mine.add(file);
        else if (ours.files.get(file) === '-') settled.theirs.add(file);
        else if ((here.get(file) ?? 0) > (incoming.get(file) ?? 0)) settled.mine.add(file);
        else settled.theirs.add(file);
      }
    }
    return settled;
  }

  /** The published version a world's copy descends from: a copy restored
   * from a park, or forked from another task's unpublished work, starts from
   * a checkpoint capture, never published itself. */
  private async forkPoint(revisionId: string | undefined): Promise<string | undefined> {
    const visited = new Set<string>();
    let id = revisionId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const revision = await this.store.getResourceRevision(id);
      if (!revision?.metadata?.checkpoint) return id;
      id = revision.parentRevisionId;
    }
    return id;
  }

  /** The published version merged into a world's copy before Review
   * ({@link integratePublished}), if any: its latest capture names it. */
  private async integratedBase(taskId: string, handle: WorldHandle, lease: { id: string; revisionId?: string }, attachmentId: string)
    : Promise<string | undefined> {
    const integrated = carriedIntegration(await this.worldBase(handle, lease, attachmentId), taskId).integrated;
    return integrated && (await this.store.getResourceRevision(integrated))?.attachmentId === attachmentId ? integrated : undefined;
  }

  /** Before Review, as a branch takes in its target: merge into a world's
   * copy of each writable resource what was published since it forked, so
   * Review shows the copy as it would be published, its changes are measured
   * from the newest version, and conflicts reach the agent while it works. A
   * copy that conflicts is reported, untouched. A sub-task's copy of its
   * parent's resource is left alone: its parent publishes it. So is a copy
   * without changes of its own: it publishes nothing, so nothing newer need
   * come in, and its next world starts from the newest version (pramana #227
   * spent 25 minutes, and filled its disk, bringing 184 GB into a copy it
   * never touched). Its stamp says so without reading it, unless `verify`. */
  async integratePublished(taskId: string, work: SyncWork = {}): Promise<ResourceRefresh[]> {
    const handle = (await this.store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!handle) return [];
    const parent = await this.parentWorld(taskId);
    const reports: ResourceRefresh[] = [];
    const going = work.checkContinue ? { checkContinue: work.checkContinue } : {};
    for (const lease of await this.store.listResourceLeases(handle.id, handle.generation ?? 1)) {
      await work.checkContinue?.();
      if (lease.state !== 'active') continue;
      const attachment = await this.store.getResourceAttachment(lease.attachmentId);
      if (!attachment || !reviewedResource(attachment) || attachment.target.kind !== 'path' || parent?.forks.has(attachment.id)) continue;
      const currentId = attachment.currentRevisionId;
      const integrated = await this.integratedBase(taskId, handle, lease, attachment.id);
      const base = await this.mergeBase(taskId, currentId, integrated ?? await this.forkPoint(lease.revisionId));
      if (!currentId || currentId === base) continue;
      const { world, target } = await this.worldResource(taskId, attachment.id);
      const report: ResourceRefresh = { attachmentId: attachment.id, name: attachment.name, path: locationLabel(attachment.target),
        revisionId: currentId, added: 0, modified: 0, deleted: 0 };
      const key = `integrate:${lease.id}:${currentId}`;
      const label = locationLabel(attachment.target);
      const progress = work.onProgress && ((phase: SyncProgress['phase']) => (done: ResticProgress) => work.onProgress!({ path: label, phase, ...done }));
      // Nothing of its own: nothing comes in (merged answers `none`).
      const merging = { key: `${key}:merge`, quota: false, applied: report, ownChangesOnly: true, ...going,
        ...(progress ? { onRestore: progress('restore'), onProgress: progress('save'), onMerge: progress('merge') } : {}) };
      const marked = { checkpoint: true, integrated: currentId };
      try {
        const baseline = await this.worldBase(handle, lease, attachment.id);
        const parted = await this.partedWorld(handle, attachment, baseline);
        if (!parted) await this.recoverMerge(world, handle, lease, attachment);
        // Still exactly the version it forked (or last took in): nothing to bring in.
        if (!work.verify && fastSync() && base && baseline?.id === base
          && await this.stampShows(lease.taskId, lease.id, base, await this.stampOf(world, handle, attachment, parted))) continue;
        if (parted) {
          const mine = await this.saveWorldParts(world, handle, lease, attachment, baseline, { key, quota: false, ...going });
          const result = await this.mergeWorldParts({ world, path: target }, attachment, mine.repository, base, currentId,
            mine.capture, mine.fetched, merging);
          if (result.merged === 'none') continue;
          const capture = result.merged ?? mine.capture;
          const revision = await this.store.saveResourceRevision({ attachmentId: attachment.id, parentRevisionId: lease.revisionId,
            ...this.restic.revisionFields(capture, mine.repository), metadata: marked, createdByTaskId: taskId });
          await this.recordWorld(world, handle, lease, attachment, { ...mine, capture, fetched: result.fetched }, revision.id);
        } else {
          const repository = await this.restic.current(attachment);
          const place = { world, path: target, file: fileShaped(attachment) };
          const parentSnapshot = this.parentIn(repository, baseline);
          // Taken before the save, so a write during it is never hidden; kept
          // only if the save finds nothing of the copy's own (below). Not for a
          // copy that took in a version (`integrated`): its base is measured
          // through that capture, which recording `base` would lose.
          const manifest = manifestPath(handle.root, lease.id);
          const stamp = base && !integrated ? await this.stampOf(world, handle, attachment, false, `${manifest}.next`) : undefined;
          let merged: Awaited<ReturnType<ProjectResourceService['mergePublished']>>;
          let mine: ResticCapture;
          try {
            mine = await this.restic.backup(place, repository, { key, quota: false, ...(parentSnapshot ? { parent: parentSnapshot } : {}), ...going,
              ...(progress ? { onProgress: progress('save') } : {}) });
            merged = await this.mergePublished(place, repository, base, currentId, mine.snapshot, merging);
            // Nothing of its own: the copy is `base` (again: pramana #227's, once its
            // clean-up undid what a merge from before undo records wrote and a
            // park then saved as its version). Recorded as that version, so the
            // next look skips it instead of saving every file to find nothing.
            if (merged === 'none' && stamp) await this.recordAsVersion(world, handle, lease, attachment.id, base!, stamp, manifest);
          } finally {
            await world.exec('rm', ['-f', '--', `${manifest}.next`], { cwd: handle.root }).catch(() => undefined);
          }
          if (merged === 'none') continue;
          const capture = merged ?? mine;
          const revision = await this.store.saveResourceRevision({ attachmentId: attachment.id, parentRevisionId: lease.revisionId,
            ...this.restic.revisionFields(capture, repository), metadata: marked, createdByTaskId: taskId });
          await this.store.kvSet(`resource-checkpoint:${handle.id}:${attachment.id}`, JSON.stringify({ leaseId: lease.id, revisionId: revision.id }));
        }
        (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:integrate',
          scopeKey: `project:${attachment.projectId}`, detail: { ...report } }));
      } catch (error) {
        // A version in another repository (moved, or not converted yet) is merged at publication.
        if (/baseline changed/.test(message(error))) continue;
        if (!(error instanceof ResourceConflictError)) throw error;
        Object.assign(report, { conflicts: error.paths, ...(error.guide ? { guide: error.guide } : {}) });
      }
      reports.push(report);
    }
    return reports;
  }

  /** The version a world's copy started from as this task saw it: through
   * its own park captures to the version it forked (published, or the
   * parent's copy for a sub-task). What its Review shows is relative to it. */
  private async ownForkPoint(taskId: string, revisionId: string | undefined): Promise<string | undefined> {
    const visited = new Set<string>();
    let id = revisionId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const revision = await this.store.getResourceRevision(id);
      if (!revision?.metadata?.checkpoint || revision.createdByTaskId !== taskId) return id;
      id = revision.parentRevisionId;
    }
    return id;
  }

  /** The newest published version the world's copy already contains: its
   * fork point, or this task's own later publication, which merged
   * everything before it. */
  private async mergeBase(taskId: string, currentId: string | undefined, forkedId: string | undefined) {
    const visited = new Set<string>();
    let id = currentId;
    while (id && id !== forkedId && !visited.has(id)) {
      visited.add(id);
      const published = await this.store.getResourceRevision(id);
      if (!published) break;
      if (published.createdByTaskId === taskId && !published.metadata?.checkpoint) return id;
      id = published.parentRevisionId;
    }
    return forkedId;
  }

  async discard(taskId: string, attachmentId: string): Promise<void> {
    const { attachment, lease } = await this.worldResource(taskId, attachmentId);
    (await this.store.updateResourceLease(lease.id, 'released'));
    (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'resource:discard',
      scopeKey: `project:${attachment.projectId}`, detail: { attachmentId, revisionId: lease.revisionId, leaseId: lease.id } }));
  }

  private async worldResource(taskId: string, attachmentId: string) {
    const handle = (await this.store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!handle) throw new Error('task has no active world');
    (await this.store.assertCurrentWorld(handle));
    const attachment = (await this.requiredAttachment(attachmentId));
    const task = (await this.store.getTask(taskId));
    if (!task || task.projectId !== attachment.projectId) throw new Error('resource does not belong to task project');
    const lease = (await this.store.listResourceLeases(handle.id, handle.generation ?? 1))
      .find((candidate) => candidate.attachmentId === attachmentId && candidate.state === 'active');
    if (!lease) throw new Error('task has no active lease for resource');
    if (attachment.target.kind !== 'path') throw new Error('resource has no filesystem state to publish');
    return { attachment, lease, handle, target: resourceAbsolutePath(handle, attachment), world: await this.openWorld(handle) };
  }

  private async requiredAttachment(id: string): Promise<ResourceAttachment> {
    const value = (await this.store.getResourceAttachment(id));
    if (!value) throw new Error('resource attachment not found');
    return value;
  }

  private async resolveSecret(attachment: ResourceAttachment, taskId: string): Promise<string> {
    const handle = await this.ownedCredentialHandle(attachment);
    // The world receives this value; scrub it from what tavya keeps of the task (SS-3).
    (await recordSecretRefs(this.store, taskId, [handleRef(handle)]));
    return this.broker.resolve(handle, { taskId, caps: [`use-credential:${handle}`] });
  }

  /** A resource grants itself the use of one credential, so it may name only
   * its own secret or a field of a vault item of its own organization. The
   * vault also holds other tenants' credentials and the installation's own
   * keys (the GitHub App's under a fixed name); a stored handle naming any of
   * those is refused, never resolved (AU-40). */
  private async ownedCredentialHandle(attachment: ResourceAttachment): Promise<string> {
    const handle = attachment.credentialHandles[0];
    if (handle && handle === resourceSecretHandle(attachment.id)) return handle;
    const { vaultItemId, vaultField } = attachment.source;
    if (handle && typeof vaultItemId === 'string' && typeof vaultField === 'string'
      && handle === itemHandle(vaultItemId, vaultField as VaultFieldName)) {
      const item = await new VaultItems(this.store, this.broker, undefined, attachment.organizationId).get(vaultItemId);
      if (item?.fields.includes(vaultField as VaultFieldName)) return handle;
    }
    throw new Error(`resource "${attachment.name}" names a credential it does not own`);
  }

  private async serializePublish<T>(key: string, taskId: string, action: () => Promise<T>): Promise<T> {
    if (this.coordinator) return this.serializeDurably(key, taskId, action);
    const previous = this.publishLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.publishLocks.set(key, tail);
    await previous;
    try { return await action(); }
    finally {
      release();
      if (this.publishLocks.get(key) === tail) this.publishLocks.delete(key);
    }
  }

  private async serializeDurably<T>(attachmentId: string, taskId: string, action: () => Promise<T>): Promise<T> {
    const { client, taskQueue } = this.coordinator!;
    const workflowId = resourcePublishCoordinatorId(attachmentId);
    const token = newId('publish');
    let granted = false;
    try {
      await client.workflow.signalWithStart(RESOURCE_PUBLISH_COORDINATOR_WORKFLOW, {
        workflowId, taskQueue, args: [{ attachmentId }], signal: SIG_ENQUEUE_RESOURCE_PUBLISH,
        signalArgs: [{ token, taskId }],
      });
      const handle = client.workflow.getHandle(workflowId);
      const deadline = Date.now() + 30 * 60_000;
      let pollMs = 100;
      while (Date.now() < deadline) {
        const view = await handle.query<ResourcePublishView>(QRY_RESOURCE_PUBLISH);
        if (view.current?.token === token) { granted = true; break; }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        pollMs = Math.min(pollMs * 2, 5000);
      }
      if (!granted) throw new Error('timed out waiting to publish resource');
      return await action();
    } finally {
      await client.workflow.getHandle(workflowId).signal(granted ? SIG_RELEASE_RESOURCE_PUBLISH : SIG_CANCEL_RESOURCE_PUBLISH,
        { token }).catch(() => undefined);
    }
  }
}

class EnvironmentWorld implements World {
  /** Present only when the inner world has it: its absence marks a local world. */
  readonly diagnose?: World['diagnose'];
  readonly addCheckout?: World['addCheckout'];
  readonly readFilePrefix?: World['readFilePrefix'];
  readonly readFileStream?: World['readFileStream'];
  readonly fileSize?: World['fileSize'];
  constructor(private inner: World, private env: Record<string, string>) {
    if (inner.readFilePrefix) this.readFilePrefix = (path, maxBytes) => inner.readFilePrefix!(path, maxBytes);
    if (inner.readFileStream) this.readFileStream = (path, range) => inner.readFileStream!(path, range);
    if (inner.fileSize) this.fileSize = (path) => inner.fileSize!(path);
    if (inner.addCheckout) this.addCheckout = spec => inner.addCheckout!(spec);
    if (inner.diagnose) this.diagnose = (window) => inner.diagnose!(window);
  }
  withoutProjectEnvironment(): World { return this.inner.withoutProjectEnvironment?.() ?? this.inner; }
  get handle() { return this.inner.handle; }
  set handle(value: WorldHandle) { this.inner.handle = value; }
  exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.inner.exec(cmd, args, { ...opts, env: { ...this.env, ...opts.env } });
  }
  readFile(path: string) { return this.inner.readFile(path); }
  readFileBuffer(path: string) { return this.inner.readFileBuffer(path); }
  writeFile(path: string, value: string) { return this.inner.writeFile(path, value); }
  writeFileBuffer(path: string, value: Buffer) { return this.inner.writeFileBuffer
    ? this.inner.writeFileBuffer(path, value) : this.inner.writeFile(path, value.toString('utf8')); }
  listFiles() { return this.inner.listFiles(); }
  startProcess(spec: WorldProcessSpec): Promise<WorldProcess> { return this.inner.startProcess({ ...spec, env: { ...this.env, ...spec.env } }); }
  openPty(spec: WorldPtySpec = {}): Promise<WorldPty> { return this.inner.openPty({ ...spec, env: { ...this.env, ...spec.env } }); }
  fetchPort(port: number, requestPath: string, request?: WorldHttpRequest): Promise<WorldHttpResponse> {
    if (!this.inner.fetchPort) throw new Error('world does not support ports');
    return this.inner.fetchPort(port, requestPath, request);
  }
  previewSocketTarget(port: number, requestPath: string) { return this.inner.previewSocketTarget?.(port, requestPath)
    ?? Promise.reject(new Error('world does not support preview sockets')); }
  desktopSession() { return this.inner.desktopSession?.() ?? Promise.reject(new Error('world does not support desktop sessions')); }
  get desktop() { return this.inner.desktop ? () => this.inner.desktop!() : undefined; }
  destroy() { return this.inner.destroy(); }
}


/** Read only files small enough to become credential-backed resources. The
 * extra byte closes the stat/read race: a file that grows while migration runs
 * is classified as a streamed snapshot instead of being buffered without bound. */
async function readSmallFile(file: string, maximumBytes: number): Promise<Buffer | undefined> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maximumBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset > maximumBytes ? undefined : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** Stream a resource's files out of a world. One command lists every file with
 * its size and stamp; a file's bytes are read only if the consumer reads them,
 * which an unchanged file in an incremental capture never does (LT-11). Small
 * files can be read many to a round trip through their `range`; larger ones
 * stream one at a time. */
function pathContains(root: string, value: string): boolean {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/$/, '');
  const normalizedValue = value.replace(/\\/g, '/').replace(/\/$/, '');
  return normalizedValue === normalizedRoot || normalizedValue.startsWith(`${normalizedRoot}/`);
}

function pathsOverlap(left: string, right: string): boolean {
  return pathContains(left, right) || pathContains(right, left);
}

function likelySecretPath(value: string): boolean {
  const base = path.posix.basename(value).toLowerCase();
  return /^\.env(?:\.|$)/.test(base) || /(?:secret|credential|token|private[-_.]?key|\.pem$|\.p12$|\.key$)/i.test(base);
}

/** Whether a resource's place in a world holds no file at all, or is not
 * there (restic saves no empty snapshot, nor a missing folder). */
async function holdsNothing(world: World, target: string): Promise<boolean> {
  const result = await world.exec('bash', ['-c', 'if [ -d "$1" ]; then found=$(cd -- "$1" && find . -mindepth 1 -print -quit) && [ -z "$found" ];'
    + ' else [ ! -e "$1" ] && [ ! -L "$1" ]; fi', 'empty', target], { cwd: world.handle.root });
  return result.code === 0;
}

async function* asAsync(values: Iterable<SnapshotInputFile> | AsyncIterable<SnapshotInputFile>): AsyncGenerator<SnapshotInputFile> {
  for await (const value of values as AsyncIterable<SnapshotInputFile>) yield value;
}

function isSecretLike(value: ResourceAttachment): boolean { return credentialResource(value); }
/** Projections are physical, world-root-relative paths, pinned for the lifetime
 * of a generation. Honor historical root projections even if the agent cwd has
 * since changed; never capture an unrelated file from the new cwd. */
function resourcePath(handle: WorldHandle, attachment: ResourceAttachment): string {
  const projections = handle.meta?.resourceProjections as Record<string, { target?: string }> | undefined;
  const pinned = projections?.[attachment.id]?.target;
  if (pinned) return safePath(pinned);
  const location = attachment.target.kind === 'path' ? attachment.target : secretLocation(attachment);
  if (!location) throw new Error('resource has no filesystem target');
  // Historical file secrets were root-relative and recorded only as ephemeral.
  if (location.repository === undefined && Array.isArray(handle.meta?.ephemeralPaths)
    && handle.meta.ephemeralPaths.includes(location.path)) return safePath(location.path);
  const target = attachmentPath(handle, attachment, location);
  if (target === undefined) throw new Error(`this world has no checkout of the ${location.repository} repository`);
  return target;
}
function sameLocation(a: WorldLocation | undefined, b: WorldLocation): boolean {
  return a?.path === b.path && a.repository === b.repository;
}
function locationLabel(location: WorldLocation): string {
  return location.repository === undefined ? location.path : `${location.repository}/${location.path}`;
}
/** Where a file-shaped secret is written: its own file, or the `.env` it is a line of. */
function secretLocation(attachment: ResourceAttachment): WorldLocation | undefined {
  if (!isSecretLike(attachment)) return undefined;
  return attachment.target.kind === 'path' ? attachment.target
    : attachment.target.kind === 'environment' ? attachment.target.dotenv : undefined;
}
/** The repository a resource is placed in, when this world has no checkout of it. */
/** Where a resource's location is in a world: Files' top-level data is always at the world's root
 * (wiki features/project-files), whatever the agent's working folder; anything else as its location says. */
function attachmentPath(handle: WorldHandle, attachment: ResourceAttachment, location: WorldLocation): string | undefined {
  return filesTopLevelData(attachment) && location === attachment.target ? '.' : worldLocationPath(handle, location);
}
function absentRepository(handle: WorldHandle, attachment: ResourceAttachment): string | undefined {
  const location = attachment.target.kind === 'path' ? attachment.target
    : attachment.target.kind === 'environment' ? attachment.target.dotenv : undefined;
  return location?.repository !== undefined && worldLocationPath(handle, location) === undefined ? location.repository : undefined;
}
function resourceAbsolutePath(handle: WorldHandle, attachment: ResourceAttachment): string {
  return path.posix.join(handle.root, resourcePath(handle, attachment));
}
function isSnapshotDriver(value: string): boolean { return snapshotResource(value); }
function fileShaped(value: ResourceAttachment): boolean { return value.source.shape === 'file'; }
function projectionOf(handle: WorldHandle, attachmentId: string): { target?: string; onDemand?: boolean } | undefined {
  return (handle.meta?.resourceProjections as Record<string, { target?: string; onDemand?: boolean }> | undefined)?.[attachmentId];
}
function sameParts(a: Parts, b: Parts): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => b[name]?.snapshot === a[name]!.snapshot);
}
function sameSet<T>(a: Set<T>, b: Set<T>): boolean { return a.size === b.size && [...a].every((value) => b.has(value)); }
/** Worlds get its listing, and fetch its parts themselves. */
function onDemand(value: ResourceAttachment): boolean { return onDemandResource(value); }

/**
 * A restore's status lines as setup's clock reads them (setup-clock.ts):
 * `moved` each time a line says something new. A remote restore's poll reads
 * restic's last line again until it writes the next, and that is not
 * progress, or a stuck restore would look alive for ever; a line lower than
 * the last (the next of several restics starting) is. `reached`: the bytes it
 * says are restored.
 */
function restoreMoves(moved: () => void, reached?: (bytes: number) => void): (progress: ResticProgress) => void {
  let last: string | undefined;
  return (progress) => {
    const now = `${progress.bytes} ${progress.files}`;
    if (now === last) return;
    last = now;
    moved();
    reached?.(progress.bytes);
  };
}

/**
 * A restore that failed because the world's disk filled: said as the
 * computer being too small for the data (ComputerUnfit), not as whatever its
 * job looked like afterwards. A full disk leaves nothing a restore can write,
 * so its job cannot even record how it ended and looked lost, "the sandbox was
 * restarted" (rw-data #8, tavya-error 3b4ed193f5ec0941: 31.3 GB on an E2B
 * disk of 22 GB, three attempts). The disk is read once the restore has
 * stopped, while what it wrote is still there; a world that cannot answer, or
 * a cancelled setup, keeps the original error.
 */
async function filledDisk(world: World, restores: Array<{ revision: ResourceRevision }>, error: unknown,
  signal?: AbortSignal): Promise<ComputerUnfit | undefined> {
  if (signal?.aborted || error instanceof ComputerUnfit || !restores.length) return undefined;
  const check = await checkWorldDisk(world, 20_000).catch(() => undefined);
  if (!check || !diskWasFull(check)) return undefined;
  const bytes = restores.reduce((sum, entry) => sum + Math.max(0, Number(entry.revision.bytes) || 0), 0);
  return new ComputerUnfit(dataFilledDisk(bytes, describeDisk(check.disk)), { cause: error });
}
function parseCopyEnv(value: string): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];
  for (const raw of value.split('\n')) {
    const match = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let secret = match[2]!.trim();
    if ((secret.startsWith('"') && secret.endsWith('"')) || (secret.startsWith("'") && secret.endsWith("'")))
      secret = secret.slice(1, -1);
    else secret = secret.replace(/\s+#.*$/, '');
    if (secret) entries.push({ name: match[1]!, value: secret });
  }
  return entries;
}
function copyGlobSecretName(file: string): string {
  const value = file.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'FILE';
  return /^[A-Z_]/.test(value) ? value : `FILE_${value}`;
}
function copyGlobRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}
function copyGlobRepoNames(sources: string[]): string[] {
  const used = new Set<string>();
  return sources.map((source) => {
    const base = (source.split(/[/:]/).filter(Boolean).pop() ?? 'repo').replace(/\.git$/i, '')
      .replace(/[^a-zA-Z0-9_.-]/g, '-') || 'repo';
    let name = base;
    for (let suffix = 2; used.has(name); suffix++) name = `${base}-${suffix}`;
    used.add(name);
    return name;
  });
}
function safePath(value: string): string { return worldRelativePath(value); }
function writtenPrefix(handle: WorldHandle): string { return `${handle.id}\0${handle.generation ?? 1}\0`; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

/** The key an object was sealed with: its capture key, else the organization's. */
function objectKey(manifest: SnapshotManifest, organizationKey: Buffer, id: string): Buffer {
  const keyId = manifest.keyed?.[id];
  return keyId ? Buffer.from(manifest.keys![keyId]!.key, 'base64') : organizationKey;
}

function manifestDigest(files: SnapshotEntry[], packs?: string[], keyed?: Record<string, string>): string {
  return sha256(Buffer.from(JSON.stringify(packs ? (keyed && Object.keys(keyed).length ? { packs, files, keyed } : { packs, files }) : files)));
}
/** Every object a manifest references, once each. */
function manifestObjects(manifest: SnapshotManifest): string[] {
  return [...new Set([...manifest.packs ?? [], ...manifest.files.flatMap((file) => 'chunks' in file ? file.chunks : [])])];
}

interface ProgressStore {
  get(key: string): Promise<string | undefined>;
  compareAndSet(key: string, expected: string | undefined, next: string | undefined): Promise<boolean>;
  /** Keys starting with a prefix. */
  keys(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

/** Remove the progress record (`resource-capture:<attachment>`, a sealed head
 * and its segments) a capture interrupted before restic left behind, returning
 * the chunk references it held. */
async function takeProgress(store: ProgressStore, key: Buffer | undefined, attachmentId: string)
  : Promise<{ ids: string[]; storageLocationId?: string } | undefined> {
  const recordKey = `resource-capture:${attachmentId}`;
  const dropSegments = async () => { for (const segment of await store.keys(`${recordKey}:`)) await store.delete(segment); };
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = await store.get(recordKey);
    if (value === undefined) { await dropSegments(); return undefined; }
    if (!await store.compareAndSet(recordKey, value, undefined)) continue;
    await dropSegments();
    let head: { attachmentId?: string; held?: Array<[string, number]>; storageLocationId?: string } | undefined;
    try { head = key ? JSON.parse(openRandom(key, Buffer.from(value, 'base64')).toString('utf8')) : undefined; } catch { head = undefined; }
    return head?.attachmentId === attachmentId && Array.isArray(head.held)
      ? { ids: head.held.map(([id]) => id), storageLocationId: head.storageLocationId } : { ids: [] };
  }
  throw new Error('resource capture progress kept changing');
}

/** A capture's record of the published version merged into the copy before
 * Review, carried on by the next capture of the same task. */
function carriedIntegration(revision: ResourceRevision | undefined, taskId: string): { integrated?: string } {
  const integrated = revision?.createdByTaskId === taskId ? revision.metadata?.integrated : undefined;
  return typeof integrated === 'string' ? { integrated } : {};
}

/** Changes on either side, as one: a file either changed is changed. */
function unionChanges(a: ChangeSet, b: CopyChanges): ChangeSet {
  const files = new Map(a.files);
  for (const [file, change] of b.files) if (!files.has(file)) files.set(file, change);
  return { files, removedDirectories: [...new Set([...a.removedDirectories, ...b.removedDirectories])],
    addedDirectories: [...new Set([...a.addedDirectories, ...b.addedDirectories])] };
}

/** Refuse, before writing anything, data that would fill the world's disk:
 * a full disk also stops it from being saved or parked (pramana #227). */
async function ensureRoom(place: ResticPlace, bytes: number): Promise<void> {
  if (!(bytes > 0)) return;
  const free = await place.world.exec('df', ['-Pk', '--', place.file ? path.posix.dirname(place.path) : place.path], { cwd: place.world.handle.root })
    .then((result) => Number(result.stdout.trim().split('\n').pop()?.split(/\s+/)[3]) * 1024).catch(() => NaN);
  if (Number.isFinite(free) && bytes + SYNC_HEADROOM_BYTES > free) throw new SyncNoRoomError(path.posix.basename(place.path), bytes, free);
}

/**
 * The parts of an on-demand resource mounted at `target` (world-relative) that
 * hold `paths` (Files paths, which are world-relative too): the top-level
 * folder each is in, `.` for a file beside them, every part for the mount or a
 * folder above it. Parts are the unit fetched: a file deep in a folder brings
 * that whole top-level folder.
 */
export function partsHolding(paths: readonly string[], target: string, names: readonly string[]): string[] {
  const mount = target.split('/').filter((segment) => segment && segment !== '.');
  const found = new Set<string>();
  for (const filesPath of paths) {
    const segments = filesPath.split('/').filter(Boolean);
    if (segments.length <= mount.length) {
      if (mount.slice(0, segments.length).every((segment, i) => segments[i] === segment)) for (const name of names) found.add(name);
      continue;
    }
    if (!mount.every((segment, i) => segments[i] === segment)) continue;
    const first = segments[mount.length]!;
    found.add(names.includes(first) ? first : '.');
  }
  return names.filter((name) => found.has(name));
}
