import { phase } from '../util/phases.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forEachConcurrent } from '../util/async-batch.js';
import { readPolicies, skipExcludes } from './resource-policy.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import type { ResourceAttachment, ResourceChangeSummary, ResourceRevision } from '../domain/types.js';
import type { Store } from '../store/db.js';
import type { PruneCause, RepositoryPruneOutcome } from '../store/repository-prunes.js';
import type { ObjectStore } from '../store/objects.js';
import { uploadAnchors } from '../store/file-uploads.js';
import { SYSTEM_JOB_ROOT, WORLD_TICKS_MS, followJob, jobStatuses, startJob, stopJobs } from './jobs.js';
import { fastKeyFile, isFastKey, openKeyFile, type ResticKeyFile } from './restic-keys.js';
import { REPOSITORY_ROUTE, RepositoryTokens, parseRepositoryName, repositoryName, repositoryObjectKey, repositoryPassword,
  stageRepositoryFile, storeRepositoryFile, type RepositoryAccess } from './resource-repository.js';
import { RESTIC_VERSION, hostResticBinary, resticFailure, runHostRestic, streamHostRestic, worldResticBinary, type ResticRun } from './restic.js';
import { ensureWorldExcluded } from './secret-exclude.js';
import { scheduleResticCacheTrim } from './restic-cache.js';
import { ResourceKeptChangingError } from './resource-conflict.js';
import { NativeRepository, abandoned, RepositoryPool, RepositoryWriter, StoreBackend, diffTrees, factsOf, lockRepository, nativeReads, treeCache as nativeTrees, treeJson, writeVersion,
  type FileEdit, type TreeChange, type TreeNode, type WrittenVersion } from './restic-native/index.js';
import { NativeWriteUnavailable } from './native-write.js';
import { newRepositoryFiles } from './restic-native/init.js';
import type { Readable } from 'node:stream';
import type { EdgeHold, ResourceEdge } from './resource-edge.js';
import type { SnapshotVerification } from './resources.js';
import type { World, WorldHandle } from './types.js';
import { isRemoteWorldKind } from './types.js';
import { isDiskFullMessage } from './disk.js';
import { SYNC_HEADROOM_BYTES, freeBytes } from './sync-room.js';

/**
 * Project resources saved and restored by restic (wiki features/resource-storage).
 *
 * Every resource is one restic repository behind the server in
 * resource-repository.ts, and a revision is one of its snapshots. A remote
 * sandbox runs restic itself, as a durable job, so its bytes move at the
 * sandbox's own bandwidth and a worker restart only means reattaching to the
 * job; a local world (a worktree or a container's bind mount) is on this host,
 * so restic runs here. Either way it is one standard program doing the whole
 * transfer: chunking, deduplication against every earlier version,
 * encryption, parallel upload, resumption after an interruption.
 */
export const RESTIC_ENGINE = 'restic@1';

export interface RepositoryEndpoints {
  /** tavya's own base URL (no trailing slash) as a remote world reaches it:
   * every read, and every save the edge does not take. A read never goes
   * through the edge: tavya answers it with a redirect to the store either
   * way, and through Workers Free each one counted against 100,000 a day (one
   * restore of pramana's raw_data made ~8.8k, 2026-12-14). */
  world(handle: WorldHandle): string | undefined;
  /** The Cloudflare edge saves go through, when one is deployed (resource-edge.ts). */
  edge?: ResourceEdge;
  /** Whether a world's uploads go from the edge straight into the store,
   * holding none of them in this server's memory. */
  direct?(repository: Repository): Promise<boolean>;
  /** Base URL at which this process reaches it. */
  host(): string | Promise<string>;
}

export interface ResticDeps {
  store: Store;
  broker: CredentialBroker;
  tokens: RepositoryTokens;
  endpoints: RepositoryEndpoints;
  /** Where an attachment's new versions are saved. */
  locationOf(attachment: ResourceAttachment): Promise<string | undefined>;
  objects(attachment: ResourceAttachment, storageLocationId: string | undefined): Promise<ObjectStore>;
  /** restic's cache for commands this host runs. */
  cacheDir?: string;
}

/** One top-level entry of an on-demand resource, saved as its own snapshot
 * whose root holds just that entry (`.`: the files beside the folders). */
export interface PartRef { snapshot: string; files: number; bytes: number }
/** An on-demand resource's version: part name → snapshot. Versions share the
 * snapshots of the parts they did not change. */
export type Parts = Record<string, PartRef>;
/** The part holding a resource's top-level files (everything but folders). */
export const ROOT_PART = '.';

/** What a revision's `sealedRef` holds for this engine: one snapshot of the
 * whole resource, or (on demand) one per part. */
export interface StoredRef { snapshot?: string; parts?: Parts; storageLocationId?: string }
export interface ResticRef { snapshot: string; storageLocationId?: string }
const SNAPSHOT_ID = /^[0-9a-f]{64}$/;

/** A revision's reference, either form. */
export function storedRef(revision: Pick<ResourceRevision, 'sealedRef'>): StoredRef {
  const ref = JSON.parse(revision.sealedRef) as StoredRef;
  if (ref?.parts && typeof ref.parts === 'object' && !ref.snapshot) {
    for (const [name, part] of Object.entries(ref.parts))
      if (!validPartName(name) || !SNAPSHOT_ID.test(part?.snapshot ?? '')) throw new Error('resource revision has an invalid part');
    return ref;
  }
  if (!SNAPSHOT_ID.test(ref?.snapshot ?? '')) throw new Error('resource revision has no restic snapshot');
  return ref;
}

/** A whole-snapshot revision's reference; a version saved in parts has none. */
export function resticRef(revision: Pick<ResourceRevision, 'sealedRef'>): ResticRef {
  const ref = storedRef(revision);
  if (!ref.snapshot) throw new Error('this resource version is saved in parts (on demand), not as one snapshot');
  return ref as ResticRef;
}

export function isParted(revision: Pick<ResourceRevision, 'engine' | 'sealedRef'> | undefined): boolean {
  if (revision?.engine !== RESTIC_ENGINE) return false;
  try { return Boolean(storedRef(revision).parts); } catch { return false; }
}

/** A top-level entry's name, or ROOT_PART. */
export function validPartName(name: string): boolean {
  return name === ROOT_PART || (name.length > 0 && name.length <= 255 && name !== '..' && !/[/\0\n\r]/.test(name));
}

/** The part a resource-relative path belongs to. */
export function partOf(relative: string): string {
  const slash = relative.indexOf('/');
  return slash < 0 ? ROOT_PART : relative.slice(0, slash);
}

/** Identifies a version's content: its parts' snapshots. */
export function partsDigest(parts: Parts): string {
  return crypto.createHash('sha256').update(Object.keys(parts).sort().map((name) => `${name}\0${parts[name]!.snapshot}\n`).join('')).digest('hex');
}

export function partsTotals(parts: Parts): { files: number; bytes: number } {
  let files = 0; let bytes = 0;
  for (const part of Object.values(parts)) { files += part.files; bytes += part.bytes; }
  return { files, bytes };
}

/** A save of an on-demand resource: its parts, and the snapshots it made. */
export interface PartsCapture { parts: Parts; files: number; bytes: number; added: number; fresh: string[] }
export function isPartsCapture(capture: ResticCapture | PartsCapture): capture is PartsCapture {
  return 'parts' in capture;
}

/** A resource's repository in one storage location ({@link repositoryName}). */
/** One entry of a snapshot directory (`ResticResources.entries`, `tree`).
 * From a tree, a file also has `identity` (its content: `contentIdentity`)
 * and a folder `tree` (its own tree's id). */
/** A node of a snapshot as {@link ResticResources.nodes} lists it. */
export interface SnapshotNode { path: string; type: string; size: number; mtimeNs: string; mode: number }

/** An RFC 3339 time as restic writes it, in nanoseconds since the epoch (-1: unreadable). */
export function mtimeNs(text: unknown): bigint {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(String(text ?? ''));
  if (!match) return -1n;
  return BigInt(Date.parse(`${match[1]}${match[3]}`)) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0').slice(0, 9));
}

export interface SnapshotEntry { name: string; type: 'dir' | 'file' | 'symlink' | 'other'; size?: number; linkTarget?: string; modifiedAt?: number;
  identity?: string; tree?: string }

export { contentIdentity } from './restic-native/identity.js';

/** Trees and snapshots never change: read once per process, kept by id. */
const TREE_CACHE = 4_000;
const treeCache = new Map<string, Promise<SnapshotEntry[] | undefined>>();
const snapshotTrees = new Map<string, Promise<string>>();
function cached<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const known = cache.get(key);
  if (known) { cache.delete(key); cache.set(key, known); return known; }
  const pending = read();
  pending.catch(() => cache.delete(key));
  if (cache.size >= TREE_CACHE) cache.delete(cache.keys().next().value!);
  cache.set(key, pending);
  return pending;
}
/** Forget every tree and snapshot read (tests compare the two readers). */
export function forgetReads(): void { treeCache.clear(); snapshotTrees.clear(); nativeTrees.clear(); }

/** restic's tree JSON as entries. */
function treeEntries(stdout: string): SnapshotEntry[] {
  return nodeEntries((JSON.parse(stdout).nodes ?? []) as TreeNode[]);
}
/** A tree's nodes as entries. */
function nodeEntries(nodes: readonly TreeNode[]): SnapshotEntry[] {
  return nodes.map((node) => {
    const facts = factsOf(node);
    return { name: String(node.name), type: facts.type,
      ...(facts.type === 'file' ? { size: facts.size, identity: facts.identity } : {}),
      ...(node.type === 'dir' && typeof node.subtree === 'string' ? { tree: node.subtree } : {}),
      ...(facts.linkTarget !== undefined ? { linkTarget: facts.linkTarget } : {}),
      ...(facts.modifiedAt !== undefined ? { modifiedAt: facts.modifiedAt } : {}) };
  });
}
/** The path segments of a folder or file relative to a snapshot's root. */
function segmentsOf(relative: string): string[] {
  return relative.split('/').filter(Boolean);
}
/** A file of a snapshot as `open` gives it: the bytes from `offset` on (a
 * range asked for, when the reader can seek; else the whole file), and, when
 * it can, `range` to read any other part without reading what is before it. */
export interface OpenedSnapshotFile { stream: Readable; done: Promise<void>; stop: () => void; offset: number;
  range?: (start: number, end: number) => Promise<OpenedSnapshotFile>;
  /** Read natively: the file's content blobs (derived files keep a sample, to learn after a prune whether any version still holds them). */
  content?: readonly string[] }
export interface Repository { attachment: ResourceAttachment; storageLocationId?: string; name: string }

export interface ChangeSet { files: Map<string, '+' | 'M' | '-'>; removedDirectories: string[]; addedDirectories: string[];
  /** Bytes of content `to` adds (restic's count of new blobs): about what restoring its changes writes. */
  bytes?: number }

export interface ResticProgress { files: number; totalFiles: number; bytes: number; totalBytes: number }
export interface ResticCapture {
  snapshot: string; files: number; bytes: number; added: number;
  /** Nothing changed since the parent: no snapshot was made, `snapshot` is the parent's (a save with `skipIfUnchanged`). */
  unchanged?: boolean;
}

/** Where a resource lives in a world: a directory saved whole, or one file. */
export interface ResticPlace {
  /** A remote world runs restic itself; otherwise this host does. */
  world: World;
  /** Absolute path of the resource in the world. */
  path: string;
  file?: boolean;
  /** Save only these entries of the directory (an on-demand resource's part),
   * so the snapshot's root holds just them. */
  entries?: string[];
  /** Paths inside it (relative to `path`) that are not saved: other places within the resource's folder. */
  exclude?: string[];
}

export interface ResticRunOptions {
  /** Names the durable job, so a retried activity finds the one it started. */
  key: string;
  checkContinue?: () => Promise<void>;
  onProgress?: (progress: ResticProgress) => void;
}

const BIN_DIR = '.karmax-injection/bin';
const CACHE_DIR = '.karmax-injection/restic-cache';
const TOKEN_HOURS = 24;
const POLL_MS = 2_000;
/** A job in a world is polled from this soon, backing off to POLL_MS: most
 * saves and restores of a changed few files take well under a second. */
const FIRST_POLL_MS = 100;
const CONNECTIONS = 8;
/** A save through the edge stopped because the edge refuses requests (resource-edge.ts). */
export class EdgeRefused extends Error {
  constructor(readonly hold: EdgeHold) { super(`the resource edge refuses requests (${hold.reason})`); }
}

/** restic's line for a request it will try again: "Save(<data/…>) returned
 * error, retrying after 1.2s: …". It goes on retrying a refused request for
 * many minutes, so a save through the edge asks the edge at the first such
 * line, and again at most every {@link EDGE_CHECK_EVERY_MS} while they come. */
const RESTIC_RETRYING = /returned error, retrying after/;
const EDGE_CHECK_EVERY_MS = 30_000;
/** Lines of a save's log read at each poll: enough to see a retry among progress lines. */
const EDGE_TAIL_LINES = 40;

/** Each upload through the edge waits on two calls to this server, an ocean
 * away from many sandboxes: measured from E2B (Seattle) to R2 EU, 8, 16 and 32
 * connections uploaded at 46, 55 and 85 MiB/s. The relay keeps 8: it buffers
 * every upload in memory, in slots all worlds share. */
const EDGE_CONNECTIONS = 32;
const RESTORE_CONNECTIONS = 16;
/** Restores one world-setup job runs at once ({@link ResticResources.restoreMany}).
 * Each is mostly waiting on a dozen round trips an ocean long, and with a fast
 * key (restic-keys.ts) takes ~27 MB and next to no CPU; a world restoring
 * through the slow key takes ~57 MB and ~0.4 s of CPU each. */
const WORLD_RESTORES_AT_ONCE = 16;
/** How often world setup reads how far its restores have got (restoreMany). */
const RESTORE_PROGRESS_MS = 30_000;
/** {@link RESTORE_PROGRESS_MS}, or `KARMAX_RESTORE_PROGRESS_MS` (tests). */
function restoreProgressMs(): number {
  const configured = Number(process.env.KARMAX_RESTORE_PROGRESS_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : RESTORE_PROGRESS_MS;
}
/** restic writes a status line about six times a second with --json; one
 * every 5 s says as much to a reader every 30 s, in a fraction of the file. */
const RESTORE_STATUS_FPS = '0.2';
/** {@link WORLD_RESTORES_AT_ONCE}, or `KARMAX_WORLD_RESTORES_AT_ONCE` (tests). */
function worldRestoresAtOnce(): number {
  const configured = Number(process.env.KARMAX_WORLD_RESTORES_AT_ONCE);
  return Number.isInteger(configured) && configured > 0 ? configured : WORLD_RESTORES_AT_ONCE;
}
/** kv `restic-fast-key:<repository>`: the repository's fast key (restic-keys.ts). */
const FAST_KEY_PREFIX = 'restic-fast-key:';
/** A save that finds files changed under it saves again, this many times. */
const SETTLE_ROUNDS = 5;
/** And waits this long before saving again, doubled each round (2, 4, 8, 16 s:
 * a build or a job finishing its output gets half a minute). */
const SETTLE_PAUSE_MS = 2_000;
/** The first pause; `KARMAX_RESOURCE_SETTLE_PAUSE_MS` shortens it (tests). */
function settlePauseMs(): number {
  const configured = Number(process.env.KARMAX_RESOURCE_SETTLE_PAUSE_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : SETTLE_PAUSE_MS;
}
const VERIFY_MAX_BYTES = 256 * 1024 * 1024;
/** restic tests every node of a snapshot against every restore pattern, so a
 * merge's pattern count multiplies the resource's size. Past this many, a merge
 * restores everything but this world's own changes when they are fewer. */
const MERGE_PATTERNS = 1_000;
/** A creator that has not finished by then has died. */
const INIT_STALE_MS = 2 * 60_000;
/** A save holds its repository's save lease ({@link ResticResources.saving}),
 * renewing it this often; one not renewed for SAVE_STALE_MS was left by a
 * process that died, and the next save takes it over. */
const SAVE_RENEW_MS = 20_000;
const SAVE_STALE_MS = 2 * 60_000;
const SAVE_POLL_MS = 1_000;
/** How long a command that takes restic's repository lock waits for one held
 * by another (`--retry-lock`). A save waits out upkeep's forget or prune, and
 * a lock its holder died with, which the server expires (resource-repository.ts
 * `STALE_LOCK_MS`). Without it, any overlap failed the save with exit 11. */
const SAVE_LOCK_WAIT = '1h';
/** A Files write waits this long for a prune (restic's exclusive lock) to end. */
const NATIVE_LOCK_WAIT_MS = 10 * 60_000;
/** Upkeep gives way instead: it runs again within the hour. */
const UPKEEP_LOCK_WAIT = '1m';
/** A restic job that ended without recording how: the sandbox restarted, or
 * its processes were killed, or its disk filled, which leaves nothing it can
 * write (world setup tells that one apart: resources.ts filledDisk). */
const JOB_LOST = 'restic stopped without finishing (its job ended without recording how: the sandbox restarted, or its processes were killed); it resumes from what it stored when retried';

/** Snapshots a save made that no version came to name, forgotten by upkeep
 * ({@link ResticResources.forgetDiscarded}): `restic-discard:<repository>:<snapshot>`. */
const DISCARD_PREFIX = 'restic-discard:';
const HOST_CORES = Math.max(1, Math.min(2, Math.floor(os.cpus().length / 2)));
/** restic's exit code when it could not lock the repository (restic ≥ 0.17). */
const RESTIC_LOCK_FAILED = 11;
const UPLOAD_ANCHOR_TAG = 'tavya-upload';

function formatBytes(bytes: number): string {
  return bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(2)} GiB` : `${(bytes / 2 ** 20).toFixed(1)} MiB`;
}

export class ResticResources {
  private initialized = new Set<string>();
  /** Repositories opened by the native reader (restic-native/), kept between reads. */
  private readonly opened = new RepositoryPool();

  constructor(private deps: ResticDeps) {}

  /** The repository new versions of an attachment are saved in. */
  async current(attachment: ResourceAttachment): Promise<Repository> {
    return this.repository(attachment, await this.deps.locationOf(attachment));
  }

  /** The repository holding a revision's snapshot (or parts). */
  of(attachment: ResourceAttachment, revision: Pick<ResourceRevision, 'sealedRef'>): Repository {
    return this.repository(attachment, storedRef(revision).storageLocationId);
  }

  repository(attachment: ResourceAttachment, storageLocationId: string | undefined): Repository {
    return { attachment, ...(storageLocationId ? { storageLocationId } : {}), name: repositoryName(attachment.id, storageLocationId) };
  }

  /** A revision's fields for a snapshot (or parts) saved in `repository`. */
  revisionFields(capture: ResticCapture | PartsCapture, repository: Repository) {
    const { storageLocationId } = repository;
    const location = storageLocationId ? { storageLocationId } : {};
    if (isPartsCapture(capture)) {
      const parts = Object.fromEntries(Object.keys(capture.parts).sort().map((name) => [name, capture.parts[name]!]));
      return { engine: RESTIC_ENGINE, sealedRef: JSON.stringify({ parts, ...location }), rootDigest: partsDigest(parts),
        ...partsTotals(parts), ...location };
    }
    return { engine: RESTIC_ENGINE, sealedRef: JSON.stringify({ snapshot: capture.snapshot, ...location }),
      rootDigest: capture.snapshot, bytes: capture.bytes, files: capture.files, ...location };
  }

  /** Whether a save of `place` would find nothing new or changed against
   * `parent` (a dry run: no snapshot, nothing sent). Only its files are
   * compared, by size and mtime as a save does: one `parent` holds that the
   * place does not is no change. */
  async unchangedSince(place: ResticPlace, attachment: Repository, parent: string, options: ResticRunOptions & { quota: boolean }): Promise<boolean> {
    await this.ensureRepository(attachment);
    const exclude = (place.exclude ?? []).map((relative) => exactPattern(path.posix.join(place.path, relative)));
    const run = await this.backupOnce(place, attachment, { ...options, parent, exclude, dryRun: true, key: `${options.key}:unchanged` })
      .catch((error) => { if (error instanceof NothingToSave) return { changed: true }; throw error; });
    return !run.changed;
  }

  /** Save `place` as a new snapshot. A file that changes while it is read
   * makes the save run again (incrementally, from what it just stored), so a
   * snapshot never mixes the before and after of a write. */
  async backup(place: ResticPlace, attachment: Repository, options: ResticRunOptions & { parent?: string; quota: boolean;
    /** A save that changes nothing since `parent` makes no snapshot and answers `unchanged` with the parent's
     * (restic's `--skip-if-unchanged`): for a caller that keeps the parent then, never one that discards what it gets. */
    skipIfUnchanged?: boolean }): Promise<ResticCapture> {
    await this.ensureRepository(attachment);
    const began = Date.now();
    const superseded: string[] = [];
    let parent = options.parent;
    // Files its `.tavyamerge` says to skip are never saved (resource-policy.ts).
    const exclude = [...(place.entries ? [] : skipExcludes(await readPolicies(place.world, place), place.path)),
      ...(place.exclude ?? []).map((relative) => exactPattern(path.posix.join(place.path, relative)))];
    for (let round = 0; round < SETTLE_ROUNDS; round++) {
      let summary: ResticCapture & { changed: boolean };
      // Only the first round compares with the caller's parent: a later one's parent is a snapshot this save superseded.
      const skipIfUnchanged = round === 0 && Boolean(options.skipIfUnchanged && parent);
      try { summary = await this.backupOnce(place, attachment, { ...options, parent, exclude, key: `${options.key}:${round}`, skipIfUnchanged }); }
      catch (error) {
        // Every file deleted: a folder is saved as an empty snapshot.
        if (error instanceof NothingToSave && !place.file && !place.entries) {
          const empty = await this.emptySnapshot(attachment, options);
          if (superseded.length) await this.discard(attachment, superseded);
          return empty;
        }
        // What it uploaded before failing is in no index: the next prune deletes it.
        await this.failedSave(attachment, began);
        throw error instanceof NothingToSave ? error.failure : error;
      }
      // Emptied while it was saved: changed, so the next round saves it empty.
      const settled = await this.backupOnce(place, attachment, { ...options, parent: summary.snapshot, exclude, dryRun: true, key: `${options.key}:${round}:check` })
        .catch((error) => { if (error instanceof NothingToSave) return { changed: true }; throw error; });
      if (!settled.changed) {
        if (superseded.length) await this.discard(attachment, superseded);
        // The finished figures, also for a save shorter than restic's progress interval.
        options.onProgress?.({ files: summary.files, totalFiles: summary.files, bytes: summary.bytes, totalBytes: summary.bytes });
        return { snapshot: summary.snapshot, files: summary.files, bytes: summary.bytes, added: summary.added,
          ...(summary.unchanged ? { unchanged: true } : {}) };
      }
      // A round restic skipped made none: its snapshot is the parent, not this save's to discard.
      if (!summary.unchanged) superseded.push(summary.snapshot);
      parent = summary.snapshot;
      // A writer that is finishing (a job flushing its output) gets a while,
      // longer each time; one that keeps running (a server, an open database)
      // will not settle.
      if (round + 1 < SETTLE_ROUNDS) await new Promise((resolve) => setTimeout(resolve, settlePauseMs() * 2 ** round));
    }
    // What changed from each save to the next is what something kept writing.
    const changing = await this.changedBetween(attachment, superseded).catch(() => ({ paths: [], total: 0 }));
    await this.discard(attachment, superseded);
    throw new ResourceKeptChangingError(path.posix.basename(place.path), changing.paths, changing.total);
  }

  /** Files (not directories) whose content or metadata differ between each
   * of `snapshots` and the next, those changed most often first. */
  private async changedBetween(attachment: Repository, snapshots: string[]): Promise<{ paths: string[]; total: number }> {
    const counts = new Map<string, number>();
    for (let i = 1; i < snapshots.length; i++) {
      const run = await this.onHost(attachment, 'read', false, ['diff', '--json', '--no-lock', '--metadata', snapshots[i - 1]!, snapshots[i]!], { key: 'host' });
      if (run.code !== 0) throw resticFailure(run, 'comparing saves of the resource');
      for (const line of run.stdout.split('\n')) {
        if (!line.startsWith('{')) continue;
        const entry = JSON.parse(line);
        if (entry.message_type !== 'change' || String(entry.path).endsWith('/')) continue;
        const relative = String(entry.path).replace(/^\/+/, '');
        counts.set(relative, (counts.get(relative) ?? 0) + 1);
      }
    }
    const paths = [...counts].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : a > b ? 1 : 0)).map(([file]) => file);
    return { paths: paths.slice(0, 50), total: paths.length };
  }

  /** `mirror` also deletes what the snapshot does not have, so the place ends
   * up exactly the snapshot (a laptop's push into a task world). `keep`
   * restores beside the place first and moves in only what the place lacks:
   * files already there (an agent's own) win, and an interrupted restore never
   * leaves a half-written file where one is expected. */
  async restore(place: ResticPlace, attachment: Repository, snapshot: string, options: ResticRunOptions & { mirror?: boolean; keep?: boolean }): Promise<void> {
    if (options.keep && !place.file) return this.restoreKeeping(place, attachment, snapshot, options);
    const remote = isRemoteWorldKind(place.world.handle.kind);
    const scratch = place.file ? path.posix.join(place.world.handle.root, `.karmax-injection/restore-${crypto.randomBytes(6).toString('hex')}`) : undefined;
    const args = ['restore', snapshot, '--target', scratch ?? place.path, '--no-lock', '--json', '-o', `rest.connections=${RESTORE_CONNECTIONS}`,
      ...(options.mirror && !scratch ? ['--delete'] : [])];
    if (remote) {
      // One job does the restore and puts a single file in place.
      const move = scratch ? `\nshopt -s dotglob nullglob; e=(${quote(scratch)}/*); [ \${#e[@]} -eq 1 ] || { echo "expected one file" >&2; exit 3; }
mkdir -p -- ${quote(path.posix.dirname(place.path))}; rm -rf -- ${quote(place.path)}; mv -f -- "\${e[0]}" ${quote(place.path)}; rm -rf -- ${quote(scratch)}` : '';
      const prepare = scratch ? `rm -rf -- ${quote(scratch)}` : `mkdir -p -- ${quote(place.path)}`;
      // A scratch is named at random: no retry ever finds it, so a failed restore's is removed at once.
      const run = await this.inWorld(place.world, attachment, 'read', false, args, { ...options, prefix: prepare, suffix: move })
        .catch(async (error) => { if (scratch) await removeScratch(place.world, scratch); throw error; });
      if (run.code !== 0) {
        if (scratch) await removeScratch(place.world, scratch);
        throw resticFailure(run, 'restoring the resource');
      }
      return;
    }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    else fs.mkdirSync(place.path, { recursive: true });
    try {
      const run = await this.onHost(attachment, 'read', false, args, options);
      if (run.code !== 0) throw resticFailure(run, 'restoring the resource');
      if (scratch) {
        const entries = fs.readdirSync(scratch);
        if (entries.length !== 1) throw new Error('restoring the resource failed: expected one file');
        fs.mkdirSync(path.dirname(place.path), { recursive: true });
        fs.rmSync(place.path, { recursive: true, force: true });
        fs.renameSync(path.join(scratch, entries[0]!), place.path);
      }
    } finally {
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Restore many snapshots, each into its own place, as world setup does with
   * a project's resources. In a remote world it is one platform job that runs
   * {@link WORLD_RESTORES_AT_ONCE} restics at a time and reports each start
   * and end on its output, which one command reads back per poll: restoring
   * them one job at a time cost ~10 commands into the world per resource,
   * each a round trip to the provider, and personal-website #7's 489 small
   * files took an hour (wiki features/resource-storage). Locally (a worktree,
   * a container's bind mount) restic runs on this host, `hostConcurrency` at a
   * time. `started` is told when each item starts (`at`, on this host's
   * clock) and `finished` how long it took, measured on a clock that never
   * goes back, so its end is never before its start. After a failure no
   * further item starts, the ones running finish, and the first failure is
   * thrown. `progress` is told whenever a restore moves (starts, restores
   * more bytes or files, ends): world setup gives restoring as long as it
   * keeps moving (setup-clock.ts).
   */
  async restoreMany(world: World, items: RestoreItem[], options: { key: string; hostConcurrency: number;
    checkContinue?: () => Promise<void>; started(index: number, at: number): Promise<void>;
    finished(index: number, tookMs: number, error?: Error): Promise<void>;
    /** Item `index`'s restore failed and is being resumed in place, once (`error`: restic's first errors). */
    resumed?(index: number, error: Error): Promise<void>;
    /** `reached`: how many bytes of item `index` are restored, when a status line says. */
    progress?: (reached?: { index: number; bytes: number }) => void }): Promise<void> {
    if (!items.length) return;
    if (!isRemoteWorldKind(world.handle.kind)) {
      await forEachConcurrent(items.map((item, index) => ({ item, index })), async ({ item, index }) => {
        await options.checkContinue?.();
        await options.started(index, Date.now());
        options.progress?.();
        const began = performance.now();
        try {
          for (const [n, snapshot] of item.snapshots.entries())
            await this.restore({ world, path: item.path, file: item.file }, item.repository, snapshot,
              { key: `${options.key}:${index}:${n}`, checkContinue: options.checkContinue, onProgress: () => options.progress?.() });
          if (item.readOnly) {
            const made = await world.exec('bash', ['-c', 'test ! -e "$1" || chmod -R a-w -- "$1"', 'read-only', item.path], { cwd: world.handle.root });
            if (made.code !== 0) throw new Error(`could not make ${item.path} read-only: ${made.stderr.trim()}`);
          }
        } catch (error) {
          await options.finished(index, performance.now() - began, error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
        await options.finished(index, performance.now() - began);
      }, options.hostConcurrency);
      return;
    }
    const base = this.deps.endpoints.world(world.handle);
    if (!base) throw new Error('this world cannot reach the resource store (no public URL is configured)');
    const binary = await this.worldBinary(world, base, items[0]!.repository);
    // The plan holds every item's grant and password: written mode 600 beside
    // the job, read once by it and deleted, never on a command line or in the
    // job's saved command.
    const dir = path.posix.join(world.handle.root, `.karmax-injection/restore-${crypto.randomBytes(6).toString('hex')}`);
    let plan = `N=${items.length}\n`;
    for (const [i, item] of items.entries()) {
      const env = await this.env(item.repository, base, 'read', false);
      plan += `R[${i}]=${quote(env.RESTIC_REPOSITORY!)} T[${i}]=${quote(env.RESTIC_REST_PASSWORD!)} P[${i}]=${quote(env.RESTIC_PASSWORD!)}`
        + ` H[${i}]=${quote(env.RESTIC_KEY_HINT ?? '')} S[${i}]=${quote(item.snapshots.join(' '))} D[${i}]=${quote(item.path)}`
        + ` F[${i}]=${item.file ? 1 : 0} W[${i}]=${item.readOnly ? 1 : 0} O[${i}]=${item.overwrite && !item.file ? 1 : 0}\n`;
    }
    const written = await world.exec('bash', ['-c', 'umask 077; mkdir -p -- "$1" && cat > "$1/plan"', 'restore-plan', dir],
      { cwd: world.handle.root, input: plan, timeoutMs: 60_000 });
    if (written.code !== 0) throw new Error(`could not prepare the restore: ${(written.stderr || written.stdout).trim().slice(0, 300)}`);
    const command = `bash -c ${quote(RESTORE_MANY)} restore-many ${quote(dir)} ${quote(binary)} ${worldRestoresAtOnce()} ${RESTORE_CONNECTIONS}`;
    const { job, forget } = await this.worldJob(world, options.key, command,
      async () => ({ RESTIC_CACHE_DIR: path.posix.join(world.handle.root, CACHE_DIR), RESTIC_PROGRESS_FPS: RESTORE_STATUS_FPS }));
    const started = new Set<number>();
    const ended = new Set<number>();
    const failures = new Map<number, string>();
    // How far each running restore has got (bytes plus files), from the last
    // status line its restic wrote: read every RESTORE_PROGRESS_MS, one command.
    const reached = new Map<number, number>();
    let progressRead = performance.now();
    const readProgress = async () => {
      progressRead = performance.now();
      const read = await world.exec('bash', ['-c', READ_RESTORE_PROGRESS, 'restore-progress', dir], { cwd: world.handle.root, timeoutMs: 30_000 })
        .catch(() => undefined);
      for (const line of read?.code === 0 ? read.stdout.split('\n') : []) {
        const match = /^(\d+) (\{.*)$/.exec(line);
        const status = match ? progressOf(match[2]!) : undefined;
        if (!status) continue;
        const i = Number(match![1]);
        const value = status.bytes + status.files;
        if (value > (reached.get(i) ?? -1)) { reached.set(i, value); options.progress?.({ index: i, bytes: status.bytes }); }
      }
    };
    let first: Error | undefined;
    // The world's clock to this host's, measured once (each poll's reading
    // also carries that poll's round trip), for when each item started. When it
    // ended is not read from a clock but added: how long it took, which the job
    // measures on one that never goes back (CI #2705, #2739).
    let shift: number | undefined;
    try {
      let from = 0;
      let pending = '';
      for (let wait = FIRST_POLL_MS; ; wait = Math.min(wait * 2, POLL_MS)) {
        await options.checkContinue?.();
        const status = await followJob(world, job, from, { root: SYSTEM_JOB_ROOT });
        shift ??= Date.now() - status.now;
        from += Buffer.byteLength(status.output);
        const text = pending + status.output;
        const end = text.lastIndexOf('\n');
        pending = text.slice(end + 1);
        for (const line of end < 0 ? [] : text.slice(0, end).split('\n')) {
          const [what, index, value, code] = line.split(' ');
          const i = Number(index);
          if (!Number.isInteger(i) || i < 0 || i >= items.length) continue;
          if (what === 'start' && !started.has(i)) { started.add(i); options.progress?.(); await options.started(i, Number(value) + shift); }
          else if (what === 'error') failures.set(i, Buffer.from(value ?? '', 'base64').toString('utf8'));
          else if (what === 'resumed') {
            // `resumed <index> <exit code> <its output, base64>`
            const output = Buffer.from(code ?? '', 'base64').toString('utf8');
            await options.resumed?.(i, resticFailure({ code: Number(value), stdout: output, stderr: output }, 'restoring the resource'));
          }
          else if (what === 'done' && started.has(i)) {
            ended.add(i);
            options.progress?.();
            const failed = Number(code) !== 0
              ? resticFailure({ code: Number(code), stdout: failures.get(i) ?? '', stderr: failures.get(i) ?? '' }, 'restoring the resource') : undefined;
            first ??= failed;
            await options.finished(i, Math.max(0, Number(value)) || 0, failed);
          }
        }
        if (status.state === 'exited') {
          await forget();
          if (first) throw first;
          if (status.exitCode !== 0) throw new Error(`restoring the resources failed (exit ${status.exitCode}): ${pending.trim().slice(-300)}`);
          return;
        }
        if (status.state !== 'running') {
          await forget();
          throw new Error(JOB_LOST);
        }
        if (options.progress && started.size > ended.size && performance.now() - progressRead >= restoreProgressMs()) await readProgress();
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    } catch (error) {
      // Cancelled: the job stops with the activity that waited on it.
      if (await forget()) await stopJobs(world, [job], SYSTEM_JOB_ROOT).catch(() => undefined);
      throw error;
    }
  }

  private async restoreKeeping(place: ResticPlace, attachment: Repository, snapshot: string, options: ResticRunOptions): Promise<void> {
    // Named by the job's key, so a retry restores into the same directory and resumes.
    const scratch = path.posix.join(place.world.handle.root, `.karmax-injection/restore-${crypto.createHash('sha256').update(options.key).digest('hex').slice(0, 12)}`);
    try {
      await this.restore({ world: place.world, path: scratch }, attachment, snapshot, { ...options, keep: false });
    } catch (error) {
      // What a restore stopped by a full disk wrote is what fills it: kept, it
      // failed every later step in the world (a save, a park, the agent's own
      // work, even starting a job) with "No space left on device", and a retry
      // cannot resume it without room (tavya-error 17ae45333697ebd9). It goes;
      // a restore stopped otherwise (a lost job, a dropped connection) stays, so
      // that the retry resumes it.
      if (isDiskFullMessage(errorText(error)) || await diskNearlyFull(place.world, scratch)) await removeScratch(place.world, scratch);
      throw error;
    }
    const merged = await place.world.exec('bash', ['-c', `${MERGE_TREE}\nmkdir -p -- "$2"; merge "$1" "$2"; rm -rf -- "$1"`, 'merge', scratch, place.path],
      { cwd: place.world.handle.root, timeoutMs: 10 * 60_000 });
    if (merged.code !== 0) throw new Error(`restoring the resource failed: ${(merged.stderr || merged.stdout).trim().slice(0, 300)}`);
  }

  /** Create the repository if it does not exist yet: before a client outside
   * any world (the tavya CLI) is given an append grant for it. */
  async prepare(repository: Repository): Promise<void> { await this.ensureRepository(repository); }

  /** Whether `snapshot` was saved in `repository` (its file is listed there). */
  async hasSnapshot(repository: Repository, snapshot: string): Promise<boolean> {
    return /^[0-9a-f]{64}$/.test(snapshot) && Boolean(await this.deps.store.repositoryFile(repository.name, 'snapshots', snapshot));
  }

  /** restic's environment for a client outside any world: the same grant a
   * sandbox gets, for `base` (the edge, else the public URL). */
  clientEnvironment(repository: Repository, base: string, access: 'read' | 'append'): Promise<Record<string, string>> {
    return this.env(repository, base, access, access === 'append');
  }

  /** Save `entry` (`.`: all of it) of a directory on this host: an upload, an import. */
  async backupDirectory(directory: string, attachment: Repository, options: { quota: boolean; parent?: string; entry?: string }): Promise<ResticCapture> {
    await this.ensureRepository(attachment);
    const began = Date.now();
    const run = await this.saving(attachment, crypto.randomUUID(), {}, () =>
      this.onHost(attachment, 'append', options.quota, [...backupArgs(options.parent), options.entry ?? '.'], { key: 'host', cwd: directory }));
    if (run.code !== 0) {
      await this.failedSave(attachment, began);
      throw resticFailure(run, 'saving the resource');
    }
    return captureOf(run.stdout);
  }

  /** Restore a snapshot into `target`, a folder on this host (the Files
   * page changing a data resource: restored, changed, saved as a new version). */
  async restoreOnHost(repository: Repository, snapshot: string, target: string): Promise<void> {
    fs.mkdirSync(target, { recursive: true });
    const run = await this.onHost(repository, 'read', false, ['restore', snapshot, '--target', target, '--no-lock', '--json',
      '-o', `rest.connections=${RESTORE_CONNECTIONS}`], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'restoring the resource');
  }

  /** Files of a snapshot, by path relative to the resource. */
  async files(attachment: Repository, snapshot: string): Promise<Array<{ path: string; bytes: number }>> {
    const run = await this.onHost(attachment, 'read', false, ['ls', '--json', '--no-lock', snapshot], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'listing the resource');
    const files: Array<{ path: string; bytes: number }> = [];
    for (const line of run.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const node = JSON.parse(line);
      if (node.struct_type === 'node' && node.type === 'file') files.push({ path: String(node.path).replace(/^\/+/, ''), bytes: Number(node.size ?? 0) });
    }
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  /** Files of a stored version: its snapshot's, or every part's. */
  async filesOf(attachment: Repository, ref: StoredRef): Promise<Array<{ path: string; bytes: number }>> {
    if (ref.snapshot) return this.files(attachment, ref.snapshot);
    const files: Array<{ path: string; bytes: number }> = [];
    for (const name of Object.keys(ref.parts ?? {}).sort()) files.push(...await this.files(attachment, ref.parts![name]!.snapshot));
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  /** What is directly inside `dir` (relative to the snapshot's root, '' for
   * the root) of a snapshot, as `restic ls` gives one directory: the project
   * Files page. A path that is not a directory there lists nothing. */
  async entries(repository: Repository, snapshot: string, dir: string): Promise<SnapshotEntry[]> {
    if (nativeReads()) {
      return ((await this.treeAt(repository, snapshot, dir)) ?? []).map(({ identity: _identity, tree: _tree, ...entry }) => entry);
    }
    const parent = `/${dir.replace(/^\/+|\/+$/g, '')}`.replace(/\/$/, '') || '/';
    const run = await this.onHost(repository, 'read', false, ['ls', '--json', '--no-lock', snapshot, parent], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'listing the resource');
    const entries: SnapshotEntry[] = [];
    for (const line of run.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const node = JSON.parse(line);
      if (node.struct_type !== 'node' || path.posix.dirname(String(node.path)) !== parent) continue;
      entries.push({ name: String(node.name), type: node.type === 'dir' || node.type === 'file' || node.type === 'symlink' ? node.type : 'other',
        ...(node.type === 'file' ? { size: Number(node.size ?? 0) } : {}),
        ...(node.type === 'symlink' && typeof node.linktarget === 'string' ? { linkTarget: node.linktarget } : {}),
        ...(node.mtime ? { modifiedAt: Date.parse(node.mtime) } : {}) });
    }
    return entries;
  }

  /** The id of a snapshot's root tree. */
  snapshotTree(repository: Repository, snapshot: string): Promise<string> {
    return cached(snapshotTrees, `${repository.name}\n${snapshot}`, async () => {
      if (nativeReads()) return this.reading(async () => (await (await this.native(repository)).snapshot(snapshot, { cached: true })).tree);
      const run = await this.onHost(repository, 'read', false, ['cat', '--no-lock', 'snapshot', snapshot], { key: 'host' });
      if (run.code !== 0) throw resticFailure(run, 'reading the resource');
      const tree = JSON.parse(run.stdout).tree;
      if (typeof tree !== 'string') throw new Error('reading the resource failed: a snapshot without a tree');
      return tree;
    });
  }

  /** What changed between two stored versions in this repository (the file
   * activity log, wiki planned/files-drive D2): only subtrees whose ids differ
   * are read, so the cost follows what changed, not the resource's size. An
   * on-demand version's parts together form its root. */
  async diffVersions(repository: Repository, from: StoredRef | undefined, to: StoredRef): Promise<TreeChange[]> {
    const roots = async (ref: StoredRef | undefined) => ref === undefined ? undefined : ref.snapshot ? this.snapshotTree(repository, ref.snapshot)
      : Promise.all(Object.keys(ref.parts ?? {}).sort().map((name) => this.snapshotTree(repository, ref.parts![name]!.snapshot)));
    const [before, after] = await Promise.all([roots(from), roots(to)]);
    if (nativeReads()) return this.reading(async () => diffTrees(await this.native(repository), before, after));
    // Through restic's listing: each entry as the tree node it came from.
    return diffTrees({ tree: async (id) => (await this.tree(repository, id)).map((entry): TreeNode => ({ name: entry.name, type: entry.type,
      ...(entry.tree ? { subtree: entry.tree } : {}), ...(entry.size !== undefined ? { size: entry.size } : {}),
      ...(entry.linkTarget !== undefined ? { linktarget: entry.linkTarget } : {}), ...(entry.identity ? { identity: entry.identity } : {}) } as TreeNode)) },
    before, after);
  }

  /** What one tree holds: each file with its content identity, each folder
   * with its tree's id. A tree is immutable, so a new snapshot that left a
   * folder alone costs nothing to read again. */
  tree(repository: Repository, id: string): Promise<SnapshotEntry[]> {
    if (!/^[0-9a-f]{64}$/.test(id)) return Promise.reject(new Error('reading the resource failed: not a tree id'));
    return cached(treeCache, `${repository.name}\n${id}`, async () => {
      if (nativeReads()) return this.reading(async () => nodeEntries(await (await this.native(repository)).tree(id)));
      const run = await this.onHost(repository, 'read', false, ['cat', '--no-lock', 'blob', id], { key: 'host' });
      if (run.code !== 0) throw resticFailure(run, 'reading the resource');
      return treeEntries(run.stdout);
    }) as Promise<SnapshotEntry[]>;
  }

  /** What the folder `dir` of a snapshot holds, as `tree` gives it; none when
   * nothing (or a file) is there. Natively, the trees on the way down (kept
   * by id); else one `restic cat tree` however deep. */
  treeAt(repository: Repository, snapshot: string, dir: string): Promise<SnapshotEntry[] | undefined> {
    const at = dir.replace(/^\/+|\/+$/g, '');
    return cached(treeCache, `${repository.name}\n${snapshot}\n${at}`, async () => {
      if (nativeReads()) {
        const root = await this.snapshotTree(repository, snapshot);
        return this.reading(async () => {
          const reader = await this.native(repository);
          const tree = await reader.subtree(root, segmentsOf(at));
          return tree === undefined ? undefined : nodeEntries(await reader.tree(tree));
        });
      }
      const run = await this.onHost(repository, 'read', false, ['cat', '--no-lock', 'tree', at ? `${snapshot}:/${at}` : snapshot], { key: 'host' });
      if (run.code !== 0) {
        if (/: not (?:a directory|found)\s*$/m.test(run.stderr)) return undefined;
        throw resticFailure(run, 'reading the resource');
      }
      return treeEntries(run.stdout);
    }) as Promise<SnapshotEntry[] | undefined>;
  }

  /** One file of a snapshot, streamed as it is decrypted. `done` rejects if
   * the read fails, even after some bytes were read. Natively, only the blobs
   * covering `range` (inclusive offsets) are read, and the result can read any
   * other range the same way (`range`); through restic (`restic dump`) the
   * stream always starts at the file's first byte (`offset` 0). */
  async open(repository: Repository, snapshot: string, file: string, range?: { start: number; end: number }): Promise<OpenedSnapshotFile> {
    if (nativeReads()) {
      const root = await this.snapshotTree(repository, snapshot);
      const node = await this.reading(async () => (await this.native(repository)).node(root, segmentsOf(file)));
      if (node?.type !== 'file') throw new Error('reading the resource failed: no such file in this version');
      const reader = await this.native(repository);
      const content = Array.isArray(node.content) ? node.content : [];
      const opened = (part?: { start: number; end: number }): OpenedSnapshotFile => {
        const read = reader.stream(content, part ?? {});
        return { ...read, done: read.done.catch((error) => { throw readFailure(error); }), offset: part?.start ?? 0,
          range: async (start, end) => opened({ start, end }), content };
      };
      return opened(range);
    }
    const env = { ...await this.env(repository, await this.deps.endpoints.host(), 'read', false),
      ...(this.deps.cacheDir ? { RESTIC_CACHE_DIR: this.deps.cacheDir } : {}), GOMAXPROCS: String(HOST_CORES) };
    const run = streamHostRestic([...(this.deps.cacheDir ? [] : ['--no-cache']), 'dump', '--no-lock', snapshot, `/${file.replace(/^\/+/, '')}`], env);
    return { stream: run.stdout, stop: run.stop, offset: 0,
      done: run.done.then((result) => {
        this.trimCache();
        if (result.code !== 0) throw resticFailure(result, 'reading the resource');
      }) };
  }

  /** The repository, read in-process (restic-native/): opened once with its
   * fast key, then kept with its index (RepositoryPool). The native writer
   * adds files to it as the repository server adds a world's: checked against
   * the quota, recorded in `resource_repository_files`, its object's write
   * pending until then (storeRepositoryFile). */
  native(repository: Repository): Promise<NativeRepository> {
    const { attachment, storageLocationId, name } = repository;
    const objects = () => this.deps.objects(attachment, storageLocationId);
    const place = { repository: name, attachmentId: attachment.id, organizationId: attachment.organizationId, ...(storageLocationId ? { storageLocationId } : {}) };
    return this.opened.get(name, async () => NativeRepository.open(
      new StoreBackend({ store: this.deps.store, repository: name, objects,
        write: async (kind, file, data, options) => storeRepositoryFile(this.deps.store, await objects(), { ...place, kind, name: file }, data, options),
        stage: async (kind, file, data, options) => stageRepositoryFile(this.deps.store, await objects(), { ...place, kind, name: file }, data, options),
        unlock: async (file) => { await this.deps.store.deleteRepositoryFile(name, 'locks', file); },
        // Every lock file of a repository tavya serves is a row added under one database lock (Store.addRepositoryLockIf).
        lockIfFree: (file, data, conflicts) => this.deps.store.addRepositoryLockIf({ ...place, name: file, bytes: data.length, content: data.toString('base64') },
          (held) => conflicts(held.map((lock) => ({ name: lock.name, createdAt: lock.createdAt, ...(lock.content !== undefined ? { data: Buffer.from(lock.content, 'base64') } : {}) })))),
        // As the repository server removes a file: its row (and with it, its count in the usage totals), then its object.
        remove: async (kind, file) => {
          if (await this.deps.store.deleteRepositoryFile(name, kind, file)) await (await objects()).delete(repositoryObjectKey(name, kind, file));
        } }),
      await repositoryPassword(this.deps.broker, attachment), { keyHint: await this.fastKey(repository) }));
  }

  /**
   * A new version of a resource, written natively (wiki planned/files-drive
   * D1): `batches` of changes applied to `base` (a version saved in this
   * repository), holding the repository's save lease as every save does, and
   * restic's lock beside it. Only what the changes add is stored; only the
   * trees on their way are new. Kept in parts when `partOf` says which part a
   * top-level entry is (an on-demand resource). Each batch is applied whole or
   * refused (its result says why); nothing names the snapshots it wrote until
   * a revision does (`fresh`: discard them if none will).
   */
  async writeFiles(repository: Repository, base: (StoredRef & { files?: number; bytes?: number }) | undefined, batches: FileEdit[][],
    options: { partOf?: (node: { name: string; type: string }) => string; quota: boolean }): Promise<WrittenVersion> {
    // The escape hatch: no caller writes natively with it, whatever path it came by (a change falls back to restic).
    if (!nativeReads()) throw new NativeWriteUnavailable(repository.attachment.name, 'off');
    await phase('restic.ensure-repository', () => this.ensureRepository(repository));
    return phase('restic.save-lease+write', () => this.saving(repository, `native:${crypto.randomUUID()}`, {}, async () => {
      const native = await phase('restic.open', () => this.native(repository));
      return writeVersion(native, base && { ...(base.snapshot ? { snapshot: base.snapshot } : {}), ...(base.parts ? { parts: base.parts } : {}),
        ...(base.files !== undefined ? { files: base.files } : {}), ...(base.bytes !== undefined ? { bytes: base.bytes } : {}) },
      batches, { quota: options.quota, ...(options.partOf ? { partOf: options.partOf } : {}), lock: { waitMs: NATIVE_LOCK_WAIT_MS },
        schedulePrune: (bytes) => this.schedulePrune(repository, bytes) });
    }));
  }

  /** Something a write sent (`bytes` of it, as stored) is in no snapshot: recorded for a prune. */
  private async schedulePrune(repository: Repository, bytes: number): Promise<void> {
    await this.deps.store.markRepositoryGarbage(repository.name, bytes > 0 ? { bytes } : { unestimated: 1 });
  }

  /**
   * One part of a resumable upload (wiki features/project-files § Resumable
   * uploads), stored as it arrives: `source`'s bytes, after the bytes the
   * last part left uncut (`tail`, a blob), are cut by restic's chunker with
   * this repository's polynomial and their new blobs packed and indexed,
   * under restic's shared lock but not the save lease (a part may take
   * minutes; versions and world saves go on meanwhile). When `final` says
   * the bytes so far are not the whole file, those after the last cut are
   * stored as one blob, the next part's `tail`.
   *
   * Still under the lock, an **anchor**: a snapshot (tagged `tavya-upload`,
   * `upload:<id>`) naming every blob the upload stored so far, so a prune
   * keeps them whenever it runs; no version names it, and upkeep leaves it
   * alone while its upload is open (forget). Its tree holds one folder per
   * part (`part-000000`, written once, holding that part's blobs as one
   * file: the anchor grows by a node per part, not by every blob again) and
   * the uncut bytes as `tail`. `parts` are the earlier parts' folders.
   */
  async storeUploadPart(repository: Repository, upload: { id: string; tail?: string; parts: string[] }, source: AsyncIterable<Uint8Array>,
    final: (size: number) => boolean, options: { quota: boolean }): Promise<{ content: string[]; size: number; tail?: string; tailSize: number;
      tree?: string; anchor: string; added: number }> {
    if (!nativeReads()) throw new NativeWriteUnavailable(repository.attachment.name, 'off');
    await this.ensureRepository(repository);
    const native = await this.native(repository);
    const lock = await lockRepository(native, { waitMs: NATIVE_LOCK_WAIT_MS }, () => native.refreshIndex({ fresh: true }));
    const writer = new RepositoryWriter(native, { quota: options.quota, held: () => lock.check() });
    try {
      const carried = upload.tail ? await native.blob(upload.tail, 'data') : undefined;
      const stream = (async function* () { if (carried?.length) yield carried; yield* source; })();
      const saved = await writer.saveFile(stream, { final });
      const rest = saved.tail?.length ? await writer.saveBlob('data', saved.tail) : undefined;
      const at = new Date().toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z');
      const file = (name: string, content: string[], size: number) => ({ name, type: 'file', mode: 420, mtime: at, atime: at, ctime: at,
        uid: 0, gid: 0, ...(size ? { size } : {}), links: 1, content });
      // This part's blobs, as a folder of their own; the anchor lists the folders.
      const tree = saved.content.length
        ? await writer.saveTree(treeJson([file('part', saved.content, saved.size - (saved.tail?.length ?? 0))])) : undefined;
      const folders = [...upload.parts, ...(tree ? [tree] : [])].map((subtree, index) => ({ name: `part-${String(index).padStart(6, '0')}`,
        type: 'dir', mode: 2147484141, mtime: at, atime: at, ctime: at, uid: 0, gid: 0, content: null, subtree }));
      const root = await writer.saveTree(treeJson([...folders, ...(rest ? [file('tail', [rest], saved.tail!.length)] : [])]));
      await writer.flush();
      const anchor = await writer.saveUnpacked('snapshots', { time: at, tree: root, paths: ['/'], hostname: 'tavya', username: 'tavya',
        tags: [UPLOAD_ANCHOR_TAG, `upload:${upload.id}`], program_version: 'tavya (restic format, written natively)' });
      lock.check();
      return { content: saved.content, size: saved.size, ...(rest ? { tail: rest } : {}), tailSize: saved.tail?.length ?? 0,
        ...(tree ? { tree } : {}), anchor, added: writer.stats.dataAddedPacked };
    } catch (error) {
      // A client that went away or stopped sending, the quota, the storage: what the part stored goes, and a prune takes the rest.
      await abandoned(writer, error, (bytes) => this.schedulePrune(repository, bytes));
      throw error;
    } finally { await lock.release(); }
  }

  /** A native read whose failure says only that reading failed, and why in
   * terms that name nothing of the repository's keys or contents. */
  private async reading<T>(read: () => Promise<T>): Promise<T> {
    try { return await read(); }
    catch (error) { throw readFailure(error); }
  }

  /** Split a snapshot of a whole resource into parts, one per top-level
   * entry (ROOT_PART: the files beside the folders), each a snapshot holding
   * just that entry. `restic rewrite` only writes new trees: no data moves. */
  async split(repository: Repository, snapshot: string, options: { reuse?: Parts } = {}): Promise<{ parts: Parts; fresh: string[] }> {
    const listed = await this.onHost(repository, 'read', false, ['ls', '--json', '--no-lock', snapshot, '/'], { key: 'host' });
    if (listed.code !== 0) throw resticFailure(listed, 'listing the resource');
    const folders: string[] = []; let loose = false;
    for (const line of listed.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const node = JSON.parse(line);
      if (node.struct_type !== 'node') continue;
      const name = String(node.name ?? '');
      if (node.type === 'dir' && validPartName(name) && name !== ROOT_PART) folders.push(name);
      else loose = true;
    }
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-split-'));
    const made: Array<{ name: string; snapshot: string }> = [];
    const fresh: string[] = [];
    try {
      const rewrite = async (name: string, filter: string[]) => {
        // A part that is already the whole snapshot is not rewritten: restic says so.
        if ((name === ROOT_PART ? !folders.length : !loose && folders.length === 1)) { made.push({ name, snapshot }); return; }
        const rewritten = await this.rewrite(repository, snapshot, filter, false, 'splitting the resource into parts');
        if (!rewritten) { made.push({ name, snapshot }); return; }
        made.push({ name, snapshot: rewritten }); fresh.push(rewritten);
      };
      for (const [index, folder] of folders.entries()) {
        // The same folder as a part already saved: that part, not a new snapshot of it to discard (task #1677).
        const kept = options.reuse?.[folder];
        if (kept) { made.push({ name: folder, snapshot: kept.snapshot }); continue; }
        const include = path.join(scratch, `include-${index}`);
        fs.writeFileSync(include, patternList([folder]));
        await rewrite(folder, ['--include-file', include]);
      }
      if (loose) {
        const exclude = path.join(scratch, 'exclude');
        fs.writeFileSync(exclude, patternList(folders));
        await rewrite(ROOT_PART, folders.length ? ['--exclude-file', exclude] : []);
      }
      const totals = await this.snapshotTotals(repository, [...new Set(made.map((part) => part.snapshot))]);
      return { parts: Object.fromEntries(made.map((part) => [part.name, { snapshot: part.snapshot, ...totals.get(part.snapshot)! }])), fresh };
    } catch (error) {
      await this.discard(repository, fresh);
      throw error;
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }

  /**
   * Those of `parts` (folders, not the loose files) whose folder in `snapshot`
   * holds exactly what the part holds: the same files with the same contents,
   * as a diff tells them (times and inodes aside: a new import's or a laptop's
   * files differ in those alone). A split need not rewrite them. Read
   * natively, each part's trees once; empty when it cannot tell (native reads
   * off, a read failing), and then the split rewrites every part as before.
   */
  async unchangedParts(repository: Repository, snapshot: string, parts: Parts): Promise<Parts> {
    const same: Parts = {};
    if (!nativeReads()) return same;
    try {
      const native = await this.native(repository);
      const top = async (id: string) => native.tree((await native.snapshot(id, { cached: true })).tree);
      const now = new Map((await top(snapshot)).filter((node) => node.type === 'dir').map((node) => [node.name, node.subtree]));
      for (const [name, part] of Object.entries(parts)) {
        if (name === ROOT_PART || !now.get(name)) continue;
        const before = (await top(part.snapshot)).find((node) => node.name === name && node.type === 'dir');
        if (!before?.subtree) continue;
        // The same content (files saved elsewhere differ in times and inodes, not in what they hold).
        if (before.subtree === now.get(name) || !(await diffTrees(native, before.subtree, now.get(name)!)).length) same[name] = part;
      }
    } catch { return {}; }
    return same;
  }

  /** Files and bytes of snapshots, from restic's summary of each. */
  private async snapshotTotals(repository: Repository, snapshots: string[]): Promise<Map<string, { files: number; bytes: number }>> {
    const totals = new Map<string, { files: number; bytes: number }>();
    if (!snapshots.length) return totals;
    const run = await this.onHost(repository, 'read', false, ['snapshots', '--json', '--no-lock', ...snapshots], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'reading resource versions');
    for (const entry of JSON.parse(run.stdout.slice(run.stdout.indexOf('['))) as Array<{ id: string; summary?: Record<string, unknown> }>)
      totals.set(entry.id, { files: Number(entry.summary?.total_files_processed ?? 0), bytes: Number(entry.summary?.total_bytes_processed ?? 0) });
    for (const snapshot of snapshots) {
      if (totals.has(snapshot)) continue;
      // A snapshot without a summary (rewritten before restic recorded one): count its files.
      const files = await this.files(repository, snapshot);
      totals.set(snapshot, { files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0) });
    }
    return totals;
  }

  /** What changed between two snapshots of the same repository. Metadata
   * alone (a restored file's new inode or owner) is not a change. */
  async diff(attachment: Repository, from: string, to: string): Promise<Omit<ResourceChangeSummary, 'attachmentId' | 'baseRevisionId'>> {
    const run = await this.onHost(attachment, 'read', false, ['diff', '--json', '--no-lock', from, to], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'comparing versions of the resource');
    let added = 0; let modified = 0; let deleted = 0; let bytes = 0;
    const changedPaths: string[] = [];
    for (const line of run.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const entry = JSON.parse(line);
      if (entry.message_type === 'statistics') { bytes = Number(entry.added?.bytes ?? 0); continue; }
      if (entry.message_type !== 'change' || String(entry.path).endsWith('/')) continue;
      const modifier = String(entry.modifier ?? '');
      if (modifier.includes('+')) added++;
      else if (modifier.includes('-')) deleted++;
      else if (/[MT]/.test(modifier)) modified++;
      else continue;
      if (changedPaths.length < 100) changedPaths.push(String(entry.path).replace(/^\/+/, ''));
    }
    return { added, modified, deleted, bytes, changedPaths };
  }

  /** Every file `to` adds (`+`), changes (`M`) or removes (`-`) relative to
   * `from` (none: an empty resource), and the directories it removes. As
   * {@link diff}, metadata alone is not a change. */
  async changeSet(attachment: Repository, from: string | undefined, to: string): Promise<ChangeSet> {
    const files = new Map<string, '+' | 'M' | '-'>();
    const removedDirectories: string[] = [];
    const addedDirectories: string[] = [];
    if (!from) {
      const directories = new Set<string>();
      for (const file of await this.files(attachment, to)) {
        files.set(file.path, '+');
        for (const directory of ancestors(file.path)) directories.add(directory);
      }
      return { files, removedDirectories, addedDirectories: [...directories] };
    }
    const run = await this.onHost(attachment, 'read', false, ['diff', '--json', '--no-lock', from, to], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'comparing versions of the resource');
    let bytes: number | undefined;
    for (const line of run.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const entry = JSON.parse(line);
      if (entry.message_type === 'statistics') { bytes = Number(entry.added?.bytes ?? 0) || 0; continue; }
      if (entry.message_type !== 'change') continue;
      const modifier = String(entry.modifier ?? '');
      const relative = String(entry.path).replace(/^\/+/, '');
      if (relative.endsWith('/')) {
        if (modifier.includes('-')) removedDirectories.push(relative.slice(0, -1));
        else if (modifier.includes('+')) addedDirectories.push(relative.slice(0, -1));
        continue;
      }
      if (modifier.includes('+')) files.set(relative, '+');
      else if (modifier.includes('-')) files.set(relative, '-');
      else if (/[MT]/.test(modifier)) files.set(relative, 'M');
    }
    return { files, removedDirectories, addedDirectories, ...(bytes !== undefined ? { bytes } : {}) };
  }

  /** Make `paths` of a directory-shaped `place` what they are in `snapshot`,
   * delete `deletions`, then the `removedDirectories` left empty. Nothing
   * else in the place is touched: in particular not `own`, the place's own
   * changes, which a merge keeps.
   *
   * restic tests every node of the snapshot against every pattern it is given
   * (pramana#3: 706,916 patterns over 777,367 files made no progress in hours),
   * so the patterns stay few: a file inside a directory the snapshot adds goes
   * with that whole directory, and when even then there are more than
   * {@link MERGE_PATTERNS} and the place's own changes are fewer, everything
   * but those is restored instead. A file that both sides changed is the
   * same on both (the caller refuses a conflict), so restoring it is a no-op. */
  async applyPaths(place: ResticPlace, attachment: Repository, snapshot: string,
    change: { paths: string[]; deletions: string[]; removedDirectories: string[]; addedDirectories?: string[]; own?: ChangeSet },
    options: ResticRunOptions): Promise<void> {
    const all = [...change.paths, ...change.deletions, ...change.removedDirectories];
    const awkward = all.find((file) => /[\n\r]/.test(file) || file.split('/').includes('..'));
    if (awkward !== undefined) throw new Error(`cannot merge a file named ${JSON.stringify(awkward)}`);
    // Named by the job's key, so a retried merge issues the same command and
    // finds the restore an earlier attempt left running.
    const lists = `.karmax-injection/merge-${crypto.createHash('sha256').update(options.key).digest('hex').slice(0, 12)}`;
    const root = place.world.handle.root;
    const write = async (name: string, value: string) => {
      await place.world.writeFile(`${lists}/${name}`, value);
      return path.posix.join(root, lists, name);
    };
    try {
      if (change.paths.length) {
        const include = collapse(change.paths, new Set(change.addedDirectories ?? []));
        let exclude: string[] | undefined;
        if (include.length > MERGE_PATTERNS && change.own) {
          // A directory of the place's own may go whole only if nothing in it changed in the snapshot.
          const touched = new Set([...all, ...all.flatMap(ancestors)]);
          const own = collapse(change.own.files.keys(), new Set([...change.own.addedDirectories, ...change.own.removedDirectories]
            .filter((directory) => !touched.has(directory))));
          if (own.length < include.length) exclude = own;
        }
        const selection = exclude
          // Unchanged files are left alone: size and mtime say so, as they do for a save (backupArgs).
          ? ['--exclude-file', await write('exclude', patternList(exclude)), '--overwrite', 'if-changed']
          : ['--include-file', await write('include', patternList(include))];
        const args = ['restore', snapshot, '--target', place.path, ...selection, '--no-lock', '--json',
          '-o', `rest.connections=${RESTORE_CONNECTIONS}`];
        const run = isRemoteWorldKind(place.world.handle.kind)
          ? await this.inWorld(place.world, attachment, 'read', false, args, options)
          : await this.onHost(attachment, 'read', false, args, options);
        if (run.code !== 0) throw resticFailure(run, 'merging the resource');
      }
      if (change.deletions.length || change.removedDirectories.length) {
        const deletions = await write('delete', change.deletions.map((file) => `${file}\0`).join(''));
        // Deepest first, so a removed tree goes once it is empty; a directory still holding files stays.
        const directories = await write('rmdir', [...change.removedDirectories].sort((a, b) => b.length - a.length).map((dir) => `${dir}\0`).join(''));
        const removed = await place.world.exec('bash', ['-c', `set -e; cd -- "$1"; xargs -0 -r rm -f -- < "$2"; xargs -0 -r rmdir --ignore-fail-on-non-empty -- < "$3" 2>/dev/null || true`,
          'merge', place.path, deletions, directories], { cwd: root, timeoutMs: 10 * 60_000 });
        if (removed.code !== 0) throw new Error(`merging the resource failed: ${(removed.stderr || removed.stdout).trim().slice(0, 300)}`);
      }
    } finally {
      await place.world.exec('rm', ['-rf', '--', lists], { cwd: root }).catch(() => undefined);
    }
  }

  /** The sizes of `paths` (relative to the snapshot's root) that `snapshot` holds. */
  async sizes(attachment: Repository, snapshot: string, paths: string[]): Promise<Map<string, number>> {
    return this.fileFacts(attachment, snapshot, paths, (node) => Number(node.size ?? 0));
  }

  /** When each of `paths` was last modified in `snapshot` (epoch ms). */
  async mtimes(attachment: Repository, snapshot: string, paths: string[]): Promise<Map<string, number>> {
    return this.fileFacts(attachment, snapshot, paths, (node) => Date.parse(String(node.mtime ?? '')) || 0);
  }

  private async fileFacts(attachment: Repository, snapshot: string, paths: string[], fact: (node: Record<string, unknown>) => number)
    : Promise<Map<string, number>> {
    const wanted = new Set(paths);
    const sizes = new Map<string, number>();
    if (!wanted.size) return sizes;
    // restic lists only what it is given, a few hundred paths per run; past that, all of it.
    const batches = wanted.size > 1_000 ? [[]] : chunks([...wanted], 250);
    for (const batch of batches) {
      const run = await this.onHost(attachment, 'read', false, ['ls', '--json', '--no-lock', snapshot, ...batch.map((file) => `/${file}`)], { key: 'host' });
      if (run.code !== 0) throw resticFailure(run, 'listing the resource');
      for (const line of run.stdout.split('\n')) {
        if (!line.startsWith('{')) continue;
        const node = JSON.parse(line);
        const relative = String(node.path ?? '').replace(/^\/+/, '');
        if (node.type === 'file' && wanted.has(relative)) sizes.set(relative, fact(node));
      }
    }
    return sizes;
  }

  /** Restore `paths` of `snapshot` under `target`, a folder of the world,
   * {@link MERGE_PATTERNS} at a time (restic tests every node against every pattern). */
  async restoreFiles(world: World, attachment: Repository, snapshot: string, paths: string[], target: string, options: ResticRunOptions): Promise<void> {
    const awkward = paths.find((file) => /[\n\r]/.test(file) || file.split('/').includes('..'));
    if (awkward !== undefined) throw new Error(`cannot restore a file named ${JSON.stringify(awkward)}`);
    for (const [index, batch] of chunks(paths, MERGE_PATTERNS).entries()) {
      const key = `${options.key}:${index}`;
      const list = `.karmax-injection/restore-files-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
      await world.writeFile(list, patternList(batch));
      try {
        const args = ['restore', snapshot, '--target', target, '--include-file', path.posix.join(world.handle.root, list), '--no-lock', '--json',
          '-o', `rest.connections=${RESTORE_CONNECTIONS}`];
        const run = isRemoteWorldKind(world.handle.kind)
          ? await this.inWorld(world, attachment, 'read', false, args, { ...options, key, prefix: `mkdir -p -- ${quote(target)}` })
          : (fs.mkdirSync(target, { recursive: true }), await this.onHost(attachment, 'read', false, args, { ...options, key }));
        if (run.code !== 0) throw resticFailure(run, 'restoring files of the resource');
      } finally {
        await world.exec('rm', ['-f', '--', list], { cwd: world.handle.root }).catch(() => undefined);
      }
    }
  }

  /** Everything `snapshot` holds at and under `paths` (relative to its root):
   * each node's type, size, modification time (ns, as text) and permission
   * bits. Only those subtrees are read, whatever the snapshot's size. */
  async nodes(attachment: Repository, snapshot: string, paths: string[]): Promise<SnapshotNode[]> {
    const out: SnapshotNode[] = [];
    for (const batch of chunks([...new Set(paths)], 250)) {
      const run = await this.onHost(attachment, 'read', false, ['ls', '--json', '--no-lock', '--recursive', snapshot,
        ...batch.map((file) => `/${file}`)], { key: 'host' });
      if (run.code !== 0) throw resticFailure(run, 'listing the resource');
      for (const line of run.stdout.split('\n')) {
        if (!line.startsWith('{')) continue;
        const node = JSON.parse(line);
        if (node.struct_type !== 'node') continue;
        out.push({ path: String(node.path ?? '').replace(/^\/+/, ''), type: String(node.type), size: Number(node.size ?? 0),
          mtimeNs: mtimeNs(node.mtime).toString(), mode: Number(node.mode ?? 0) & 0o7777 });
      }
    }
    return out;
  }

  /** Restore everything of `snapshot` but `excludes` into a directory-shaped
   * place, never replacing a file already there: what a world wrote (or
   * deleted) under `excludes`, and every file it has, is kept as it is. */
  async restoreAround(place: ResticPlace, attachment: Repository, snapshot: string, excludes: string[], options: ResticRunOptions): Promise<void> {
    const awkward = excludes.find((file) => /[\n\r]/.test(file) || file.split('/').includes('..'));
    if (awkward !== undefined) throw new Error(`cannot restore around a file named ${JSON.stringify(awkward)}`);
    const list = `.karmax-injection/restore-around-${crypto.createHash('sha256').update(options.key).digest('hex').slice(0, 12)}`;
    await place.world.writeFile(list, patternList(excludes));
    try {
      const args = ['restore', snapshot, '--target', place.path, '--exclude-file', path.posix.join(place.world.handle.root, list),
        '--overwrite', 'never', '--no-lock', '--json', '-o', `rest.connections=${RESTORE_CONNECTIONS}`];
      const run = isRemoteWorldKind(place.world.handle.kind)
        ? await this.inWorld(place.world, attachment, 'read', false, args, { ...options, prefix: `mkdir -p -- ${quote(place.path)}` })
        : (fs.mkdirSync(place.path, { recursive: true }), await this.onHost(attachment, 'read', false, args, options));
      if (run.code !== 0) throw resticFailure(run, 'restoring the rest of the resource');
    } finally {
      await place.world.exec('rm', ['-f', '--', list], { cwd: place.world.handle.root }).catch(() => undefined);
    }
  }

  /** Read back files of a version, decrypting and checking every byte, a page at a time. */
  async verify(attachment: Repository, ref: StoredRef, offset: number, limit: number): Promise<SnapshotVerification> {
    let files: Array<{ path: string; bytes: number }>;
    // restic's errors may name URLs and paths: report only that it failed.
    try { files = await this.filesOf(attachment, ref); }
    catch { return { status: 'failed' as const, manifestVerified: false, offset, verifiedFiles: 0, verifiedBytes: 0, files: [], issue: 'unreadable-or-corrupt' as const }; }
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    const base = { manifestVerified: true, rootDigest: ref.snapshot ?? partsDigest(ref.parts ?? {}), totalFiles: files.length, totalBytes, offset,
      verifiedFiles: 0, verifiedBytes: 0, files: [] as Array<{ path: string; bytes: number; sha256: string }> };
    if (offset > files.length) return { ...base, status: 'failed' as const, issue: 'invalid-offset' as const };
    // Nothing counts as verified unless every file of the page read back.
    const failed = () => ({ ...base, verifiedFiles: 0, verifiedBytes: 0, files: [], status: 'failed' as const, issue: 'unreadable-or-corrupt' as const });
    const page: typeof files = [];
    let pageBytes = 0;
    let limited = false;
    for (const file of files.slice(offset, offset + limit)) {
      if (pageBytes + file.bytes > VERIFY_MAX_BYTES) { limited = true; break; }
      page.push(file); pageBytes += file.bytes;
    }
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-verify-'));
    try {
      // Each part's files come from its own snapshot.
      const bySnapshot = new Map<string, typeof page>();
      for (const file of page) {
        const snapshot = ref.snapshot ?? ref.parts?.[partOf(file.path)]?.snapshot;
        if (!snapshot) return failed();
        bySnapshot.set(snapshot, [...bySnapshot.get(snapshot) ?? [], file]);
      }
      for (const [index, [snapshot, chosen]] of [...bySnapshot].entries()) {
        const includes = path.join(scratch, `include-${index}`);
        fs.writeFileSync(includes, chosen.map((file) => `/${file.path.replace(/[\\*?[]/g, '\\$&')}`).join('\n'));
        const run = await this.onHost(attachment, 'read', false, ['restore', snapshot, '--target', path.join(scratch, 'files'),
          '--include-file', includes, '--no-lock', '--json'], { key: 'host' });
        if (run.code !== 0) return failed();
      }
      for (const file of page) {
        const data = fs.readFileSync(path.join(scratch, 'files', file.path));
        if (data.length !== file.bytes) return failed();
        base.files.push({ path: file.path, bytes: file.bytes, sha256: crypto.createHash('sha256').update(data).digest('hex') });
        base.verifiedFiles++; base.verifiedBytes += file.bytes;
      }
    } catch {
      return failed();
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    const end = offset + base.verifiedFiles;
    return { ...base, status: offset === 0 && end === files.length ? 'complete' as const : 'partial' as const,
      ...(end < files.length ? { nextOffset: end } : {}), ...(limited ? { issue: 'byte-limit' as const } : {}) };
  }

  /** Whether a world is saving or restoring a resource right now (a job
   * started within the last six hours that no waiter has finished with). */
  async busy(): Promise<boolean> {
    const cutoff = Date.now() - 6 * 3_600_000;
    return (await this.deps.store.kvEntries('restic-job:')).some((entry) => {
      try { return Number(JSON.parse(entry.value).at ?? 0) > cutoff; } catch { return false; }
    });
  }

  /** Drop snapshots now; their data goes with the next {@link prune}.
   * Forgetting needs restic's exclusive lock, which any save in progress
   * holds a share of, so only upkeep and a person's deletion call this: work
   * that merely made a snapshot it no longer needs {@link discard}s it. */
  async forget(attachment: Repository, snapshots: string[]): Promise<number> {
    const present = new Set((await this.deps.store.listRepositoryFiles(attachment.name, 'snapshots')).map((file) => file.name));
    // An upload's anchor keeps its blobs from a prune while it is open: never forgotten then (storeUploadPart).
    const anchors = await uploadAnchors(this.deps.store.db, attachment.name);
    const gone = [...new Set(snapshots)].filter((snapshot) => present.has(snapshot) && !anchors.has(snapshot));
    if (!gone.length) return 0;
    // What they stored is what a prune may free; read before they go. Unread: each counts without a figure.
    const garbage = await this.storedBy(attachment, gone).catch(() => ({ bytes: 0, unestimated: gone.length }));
    const run = await this.onHost(attachment, 'admin', false, ['forget', '--json', '--retry-lock', UPKEEP_LOCK_WAIT, ...gone], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, 'forgetting resource versions');
    await this.deps.store.markRepositoryGarbage(attachment.name, garbage);
    return gone.length;
  }

  /**
   * What `snapshots` stored, as each one's own summary says (restic's
   * `data_added_packed`, which tavya's native writer records too): an upper
   * bound on what forgetting them leaves for a prune (less when a version kept
   * uses some of it). A snapshot that stored nothing (a save that changed
   * nothing, made with the same tree) adds nothing. One with no figure of its
   * own counts in `unestimated`: no summary (restic before 0.17), or
   * rewritten (`restic rewrite` copies the original's summary: a split's
   * parts, an emptied snapshot). An upload's anchor adds nothing: its blobs
   * are in the anchor that replaced it or the version that wrote them, and a
   * given-up upload counts what it received when it goes (discardUpload).
   */
  private async storedBy(repository: Repository, snapshots: string[]): Promise<{ bytes: number; unestimated: number }> {
    let bytes = 0; let unestimated = 0;
    const seen = new Set<string>();
    for (const chunk of chunks(snapshots, 200)) {
      const run = await this.onHost(repository, 'read', false, ['snapshots', '--json', '--no-lock', ...chunk], { key: 'host' });
      if (run.code !== 0) throw resticFailure(run, 'reading resource versions');
      for (const entry of JSON.parse(run.stdout.slice(run.stdout.indexOf('['))) as Array<{ id: string; original?: string; tags?: string[]; summary?: Record<string, unknown> }>) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        if (entry.tags?.includes(UPLOAD_ANCHOR_TAG)) continue;
        const added = Number(entry.summary?.data_added_packed ?? entry.summary?.data_added);
        if (!entry.summary || entry.original || !Number.isFinite(added)) unestimated++;
        else bytes += Math.max(0, added);
      }
    }
    return { bytes, unestimated: unestimated + snapshots.filter((id) => !seen.has(id)).length };
  }

  /** A save failed: whatever packs reached the repository while it ran are
   * in no snapshot (in no index, if it failed before writing one), and a
   * prune deletes them. None arrived (it failed before storing anything: a
   * lock, a refused grant, nothing to save): nothing to prune. Another save's
   * packs meanwhile count too, which only makes the estimate larger. */
  private async failedSave(repository: Repository, began: number): Promise<void> {
    const bytes = await this.deps.store.repositoryPackBytesSince(repository.name, began - 5_000).catch(() => 0);
    if (bytes > 0) await this.deps.store.markRepositoryGarbage(repository.name, { bytes });
  }

  /** Drop those of `snapshots` that no version of the resource names (an
   * on-demand version shares its unchanged parts with others). */
  async forgetUnreferenced(attachment: Repository, snapshots: string[]): Promise<number> {
    const referenced = await this.deps.store.referencedRepositorySnapshots(attachment.attachment.id, snapshots);
    return this.forget(attachment, [...new Set(snapshots)].filter((snapshot) => !referenced.has(snapshot)));
  }

  /** Leave snapshots a save made, and no version came to name, for upkeep to
   * forget ({@link forgetDiscarded}). Never fails the save, park or merge that
   * made them: before, its forget met another world's save holding the
   * repository and failed it with exit 11 (pramana, 2026-10-14: hibernations,
   * parks and sub-task preparations). */
  /** `snapshot` rewritten through `filter` on this host (new trees only, no
   * data moves): the new snapshot's id, or undefined when restic found
   * nothing to change. */
  private async rewrite(repository: Repository, snapshot: string, filter: string[], quota: boolean, what: string): Promise<string | undefined> {
    const run = await this.onHost(repository, 'append', quota, ['rewrite', snapshot, ...filter, '-v', '--retry-lock', SAVE_LOCK_WAIT], { key: 'host' });
    if (run.code !== 0) throw resticFailure(run, what);
    const short = /saved new snapshot ([0-9a-f]{8,64})/.exec(`${run.stdout}\n${run.stderr}`)?.[1];
    if (!short) return undefined;
    const full = (await this.deps.store.listRepositoryFiles(repository.name, 'snapshots')).map((file) => file.name).filter((id) => id.startsWith(short));
    if (full.length !== 1) throw new Error(`${what} failed: restic's new snapshot is not listed`);
    return full[0]!;
  }

  /** A snapshot of a folder with nothing in it (every file deleted, or only
   * what is never saved left). restic saves none ("snapshot is empty") but
   * rewrites one down to nothing: this host saves a folder holding one empty
   * folder, rewrites it without that folder and discards the first. */
  private async emptySnapshot(repository: Repository, options: ResticRunOptions & { quota: boolean }): Promise<ResticCapture> {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-empty-'));
    try {
      fs.mkdirSync(path.join(scratch, 'empty'));
      return await this.saving(repository, `host:${options.key}:empty`, options, async () => {
        const saved = await this.onHost(repository, 'append', options.quota, [...backupArgs(), '.'], { key: 'host', cwd: scratch,
          ...(options.checkContinue ? { checkContinue: options.checkContinue } : {}) });
        if (saved.code !== 0) throw resticFailure(saved, 'saving the resource');
        const placeholder = captureOf(saved.stdout).snapshot;
        const empty = await this.rewrite(repository, placeholder, ['--exclude', '/empty'], options.quota, 'saving the resource');
        await this.discard(repository, [placeholder]);
        if (!empty) throw new Error('saving the resource failed: restic did not empty the snapshot');
        options.onProgress?.({ files: 0, totalFiles: 0, bytes: 0, totalBytes: 0 });
        return { snapshot: empty, files: 0, bytes: 0, added: 0 };
      });
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }

  async discard(attachment: Repository, snapshots: string[]): Promise<void> {
    for (const snapshot of new Set(snapshots))
      await this.deps.store.kvSet(`${DISCARD_PREFIX}${attachment.name}:${snapshot}`, String(Date.now()));
  }

  /** Forget what was {@link discard}ed, in every repository no save holds
   * (restic's exclusive lock would wait for it); those still busy go next time.
   * A snapshot some version names by now (on demand: a shared part) stays. */
  async forgetDiscarded(repositoryNamed: (name: string) => Promise<Repository | undefined>): Promise<number> {
    const byRepository = new Map<string, Array<{ key: string; snapshot: string }>>();
    for (const { key } of await this.deps.store.kvEntries(DISCARD_PREFIX)) {
      const rest = key.slice(DISCARD_PREFIX.length);
      const at = rest.lastIndexOf(':');
      if (at < 0) { await this.deps.store.kvDelete(key); continue; }
      const name = rest.slice(0, at);
      byRepository.set(name, [...byRepository.get(name) ?? [], { key, snapshot: rest.slice(at + 1) }]);
    }
    let forgotten = 0;
    for (const [name, entries] of byRepository) {
      const repository = await repositoryNamed(name);
      if (repository && await this.saveInProgress(repository)) continue;
      try {
        if (repository) forgotten += await this.forgetUnreferenced(repository, entries.map((entry) => entry.snapshot));
        for (const entry of entries) await this.deps.store.kvDelete(entry.key);
      } catch (error) {
        console.warn(`resource repository ${name}: discarded versions not forgotten yet: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return forgotten;
  }

  /** Whether a save holds the repository ({@link saving}): upkeep's exclusive
   * forget and prune would only wait for it. */
  async saveInProgress(repository: Repository): Promise<boolean> {
    const current = await this.deps.store.kvGet(`restic-save:${repository.name}`);
    if (current === undefined) return false;
    try { return Date.now() - Number(JSON.parse(current).at ?? 0) < SAVE_STALE_MS; } catch { return false; }
  }

  /** What an agent's own restic needs to fetch parts in a world (`tavya-data`):
   * the binary there and a read grant for the repository. */
  async worldReader(world: World, repository: Repository): Promise<{ binary: string; env: Record<string, string>; expiresAt: number }> {
    const remote = isRemoteWorldKind(world.handle.kind);
    const base = remote ? this.deps.endpoints.world(world.handle) : await this.deps.endpoints.host();
    if (!base) throw new Error('this world cannot reach the resource store (no public URL is configured)');
    const binary = remote ? await this.worldBinary(world, base, repository) : hostResticBinary();
    const expiresAt = Date.now() + TOKEN_HOURS * 3_600_000;
    return { binary, env: await this.env(repository, base, 'read', false), expiresAt };
  }

  /** The repository's fast key (restic-keys.ts), which restic is pointed at. */
  private async fastKey(repository: Repository): Promise<string | undefined> {
    const name = await this.deps.store.kvGet(`${FAST_KEY_PREFIX}${repository.name}`);
    return name && await this.deps.store.repositoryFile(repository.name, 'keys', name) ? name : undefined;
  }

  /** Give the repository a fast key beside the key `restic init` made: the
   * same master key under the same password, at a cost of ~1 ms to open
   * instead of ~0.5 s of CPU (restic-keys.ts says why that is as safe).
   * Opening the existing key costs this host that ~0.5 s once. False when it
   * already has one. */
  async addFastKey(repository: Repository): Promise<boolean> {
    if (await this.fastKey(repository)) return false;
    const password = await repositoryPassword(this.deps.broker, repository.attachment);
    const objects = await this.deps.objects(repository.attachment, repository.storageLocationId);
    const keys: Array<{ name: string; key: ResticKeyFile }> = [];
    for (const file of await this.deps.store.listRepositoryFiles(repository.name, 'keys')) {
      try { keys.push({ name: file.name, key: JSON.parse((await objects.get(repositoryObjectKey(repository.name, 'keys', file.name))).toString('utf8')) }); }
      catch { /* not a key file this can read */ }
    }
    // Cheap ones first: one this host added and lost track of is adopted.
    keys.sort((a, b) => Number(isFastKey(b.key)) - Number(isFastKey(a.key)));
    let master: Buffer | undefined;
    for (const { name, key } of keys) {
      master = await openKeyFile(key, password).catch(() => undefined);
      if (master && isFastKey(key)) { await this.deps.store.kvSet(`${FAST_KEY_PREFIX}${repository.name}`, name); return true; }
      if (master) break;
    }
    if (!master) throw new Error('no key of the repository opens with its password');
    const { name, body } = await fastKeyFile(master, password);
    const key = repositoryObjectKey(repository.name, 'keys', name);
    await objects.put(key, body);
    // As the repository server records an upload: the file row accounts for the object from now on.
    await this.deps.store.transaction(async () => {
      await this.deps.store.recordRepositoryFile({ repository: repository.name, attachmentId: repository.attachment.id,
        organizationId: repository.attachment.organizationId, ...(repository.storageLocationId ? { storageLocationId: repository.storageLocationId } : {}),
        kind: 'keys', name, bytes: body.length });
      await this.deps.store.deletePendingObjectWrite(key);
    });
    await this.deps.store.kvSet(`${FAST_KEY_PREFIX}${repository.name}`, name);
    return true;
  }

  /** Upkeep: a fast key for every repository made before they existed, until
   * `until` (each costs this host ~0.5 s of CPU, once). */
  async addFastKeys(named: (name: string) => Promise<Repository | undefined>, until: number): Promise<number> {
    const keyed = new Set((await this.deps.store.kvEntries(FAST_KEY_PREFIX)).map(({ key }) => key.slice(FAST_KEY_PREFIX.length)));
    let added = 0;
    for (const name of await this.deps.store.resticRepositoryNames()) {
      if (Date.now() >= until) break;
      if (keyed.has(name)) continue;
      const repository = await named(name);
      if (!repository) continue;
      try { if (await this.addFastKey(repository)) added++; }
      catch (error) { console.warn(`resource repository ${name}: no fast key: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return added;
  }

  /**
   * Delete the data no snapshot uses. Upkeep only, when no save holds the
   * repository (ProjectResourceService.pruneRepositories decides when). Its
   * start is recorded before restic runs, so a prune a deploy kills is told
   * from one that finished (src/store/repository-prunes.ts), with `why` (the
   * rule that made it due and the threshold), for its record. `signal` stops
   * it (a shutdown): restic gets SIGTERM and deletes its exclusive lock before
   * it exits; one killed outright leaves its lock to expire on the server
   * (resource-repository.ts STALE_LOCK_MS).
   */
  async prune(attachment: Repository, why: Omit<PruneCause, 'bytesBefore'>, options: { signal?: AbortSignal } = {}): Promise<RepositoryPruneOutcome> {
    const name = attachment.name;
    const bytesBefore = await this.deps.store.repositoryStoredBytes(name);
    const attempt = await this.deps.store.startRepositoryPrune(name, { ...why, bytesBefore });
    let run: { code: number; stdout: string; stderr: string };
    try {
      run = await this.onHost(attachment, 'admin', false, ['prune', '--max-unused', '5%', '--retry-lock', UPKEEP_LOCK_WAIT],
        { key: 'host', ...(options.signal ? { signal: options.signal } : {}) });
    } catch (error) {
      await this.deps.store.interruptRepositoryPrune(attempt, { cause: options.signal?.aborted ? 'stopped' : 'failed',
        error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    if (run.code !== 0) {
      const failure = resticFailure(run, 'pruning the resource');
      // Never ran (a save or another instance holds the lock): as if not started, so it is tried at the next run.
      // Only restic's own exit 11: a backend failing while the lock is written is a failure, and backs off.
      if (run.code === RESTIC_LOCK_FAILED) await this.deps.store.abandonRepositoryPrune(attempt);
      else await this.deps.store.interruptRepositoryPrune(attempt, { cause: options.signal?.aborted ? 'stopped' : 'failed', error: failure.message });
      throw failure;
    }
    const outcome = { bytesBefore, bytesAfter: await this.deps.store.repositoryStoredBytes(name), durationMs: Date.now() - attempt.startedAt };
    await this.deps.store.finishRepositoryPrune(attempt, outcome);
    console.log(`[restic] pruned ${name} in ${Math.round(outcome.durationMs / 1000)} s: ${formatBytes(bytesBefore)} → ${formatBytes(outcome.bytesAfter)}`
      + ` (freed ${formatBytes(Math.max(0, bytesBefore - outcome.bytesAfter))}; rule ${why.rule}, estimate ${formatBytes(attempt.estimateBytes)}`
      + ` + ${attempt.unestimated} unestimated, threshold ${formatBytes(why.thresholdBytes)})`);
    return outcome;
  }

  /** Every repository of the attachment goes, with it. */
  async removeRepositories(attachment: ResourceAttachment): Promise<void> {
    const names = new Set((await this.deps.store.attachmentRepositoryFiles(attachment.id)).map((file) => file.repository));
    for (const name of names) await this.removeRepository(this.repository(attachment, parseRepositoryName(name)?.storageLocationId));
  }

  private async removeRepository(repository: Repository): Promise<void> {
    const objects = await this.deps.objects(repository.attachment, repository.storageLocationId);
    for (const file of await this.deps.store.listRepositoryFiles(repository.name)) {
      if (file.kind !== 'locks') await objects.delete(repositoryObjectKey(repository.name, file.kind, file.name));
      await this.deps.store.deleteRepositoryFile(repository.name, file.kind, file.name);
    }
    this.initialized.delete(repository.name);
    this.opened.evict(repository.name);
    await this.deps.store.deleteRepositoryPruneState(repository.name);
    await this.deps.store.kvDelete(`restic-prune:${repository.name}`);
    await this.deps.store.kvDelete(`${FAST_KEY_PREFIX}${repository.name}`);
  }

  /** Create the repository once. Concurrent saves of a new resource wait for
   * one creator: two `restic init`s would leave the loser's key beside the
   * winner's config, and restic, trying that key first, could not open it. */
  private async ensureRepository(attachment: Repository): Promise<void> {
    if (this.initialized.has(attachment.name)) return;
    const claimKey = `restic-init:${attachment.name}`;
    const owner = crypto.randomUUID();
    const deadline = Date.now() + 5 * 60_000;
    while (!(await this.deps.store.repositoryFile(attachment.name, 'config', 'config'))) {
      if (Date.now() > deadline) throw new Error('creating the resource repository timed out');
      const held = await this.deps.store.kvGet(claimKey);
      const stale = held !== undefined && Date.now() - Number(JSON.parse(held).at ?? 0) > INIT_STALE_MS;
      const mine = JSON.stringify({ owner, at: Date.now() });
      if ((held === undefined || stale) && await this.deps.store.kvCompareAndSet(claimKey, held, mine)) {
        try {
          // restic writes the config last: without one, whatever is there is
          // an init that stopped half-way.
          await this.removeRepository(attachment);
          if (nativeReads()) await this.initNatively(attachment);
          else {
            const run = await this.onHost(attachment, 'admin', false, ['init', '--json'], { key: 'host', create: true });
            if (run.code !== 0) throw resticFailure(run, 'creating the resource repository');
            // Without one it works as well, only every restic opening it is slower (upkeep adds one later).
            await this.addFastKey(attachment).catch((error) => console.warn(`resource repository ${attachment.name}: no fast key: ${error instanceof Error ? error.message : String(error)}`));
          }
        } finally { await this.deps.store.kvCompareAndSet(claimKey, mine, undefined); }
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    this.initialized.add(attachment.name);
  }

  /** Create the repository as `restic init` would, in-process (restic-native/init.ts): its one
   * (fast) key and its config, stored as the repository server stores a file, at once, and
   * recorded key first: a repository without a config is an init that stopped half-way. */
  private async initNatively(repository: Repository): Promise<void> {
    const { attachment, storageLocationId, name } = repository;
    const objects = await this.deps.objects(attachment, storageLocationId);
    const place = { repository: name, attachmentId: attachment.id, organizationId: attachment.organizationId, ...(storageLocationId ? { storageLocationId } : {}) };
    const { key, config } = await newRepositoryFiles(await repositoryPassword(this.deps.broker, attachment, true));
    const [keyRow, configRow] = await Promise.all([
      stageRepositoryFile(this.deps.store, objects, { ...place, kind: 'keys', name: key.name }, key.body, { quota: false }),
      stageRepositoryFile(this.deps.store, objects, { ...place, kind: 'config', name: 'config' }, config, { quota: false })]);
    await keyRow();
    await this.deps.store.kvSet(`${FAST_KEY_PREFIX}${name}`, key.name);
    await configRow();
  }

  /** Run a save holding its repository's save lease. restic deduplicates
   * against the index it loads when it starts, so two saves at once would
   * each upload whatever new data they share (parallel sub-tasks that rebuilt
   * the same file) and the copies would stay until a prune, then 30 days more
   * in the store. Saves to one repository take turns instead; reads, dry runs
   * and saves to other repositories do not wait. */
  private async saving<T>(repository: Repository, owner: string, options: Pick<ResticRunOptions, 'checkContinue'>, run: () => Promise<T>): Promise<T> {
    const key = `restic-save:${repository.name}`;
    let held = await phase('lease.take', async () => {
      for (;;) {
        const current = await this.deps.store.kvGet(key);
        let holder: { owner?: string; at?: number } = {};
        try { holder = JSON.parse(current ?? '{}'); } catch { /* unreadable: stale */ }
        if (current === undefined || holder.owner === owner || !(Date.now() - Number(holder.at ?? 0) < SAVE_STALE_MS)) {
          const mine = JSON.stringify({ owner, at: Date.now() });
          if (await this.deps.store.kvCompareAndSet(key, current, mine)) return mine;
          continue;
        }
        await options.checkContinue?.();
        await new Promise((resolve) => setTimeout(resolve, SAVE_POLL_MS));
      }
    });
    // Renewals run one after another, and the release after the last of them.
    let renewing = Promise.resolve();
    const renew = setInterval(() => {
      renewing = renewing.then(async () => {
        const next = JSON.stringify({ owner, at: Date.now() });
        if (await this.deps.store.kvCompareAndSet(key, held, next)) held = next;
      }).catch(() => undefined);
    }, SAVE_RENEW_MS);
    try { return await run(); } finally {
      clearInterval(renew);
      await renewing;
      await phase('lease.release', () => this.deps.store.kvCompareAndSet(key, held, undefined).catch(() => false));
    }
  }

  private async backupOnce(place: ResticPlace, attachment: Repository, options: ResticRunOptions & { parent?: string;
    quota: boolean; dryRun?: boolean; exclude?: string[]; skipIfUnchanged?: boolean }): Promise<ResticCapture & { changed: boolean }> {
    // A one-file resource is its content: a link is saved as what it points to.
    const file = place.file ? await this.realPath(place) : undefined;
    const directory = file ? path.posix.dirname(file) : place.path;
    const remote = isRemoteWorldKind(place.world.handle.kind);
    // Named entries go in a list (names may start with a dash), written once per key.
    let list: string | undefined;
    if (place.entries) {
      if (!place.entries.length || place.entries.some((entry) => !entry || /[\n\r]/.test(entry) || entry.includes('/')))
        throw new Error('cannot save these entries of the resource');
      list = `.karmax-injection/restic-entries/${crypto.createHash('sha256').update(options.key).digest('hex').slice(0, 16)}`;
      await place.world.writeFile(list, place.entries.map((entry) => `${entry}\n`).join(''));
    }
    const progress = options.dryRun ? {} : { onProgress: options.onProgress };
    /** One restic run: through the edge when `edge` is given, else straight to tavya. */
    const run = async (edge?: ResourceEdge) => {
      const connections = edge && await this.deps.endpoints.direct?.(attachment) ? EDGE_CONNECTIONS : CONNECTIONS;
      const args = [...backupArgs(options.parent, connections), ...(options.dryRun ? ['--dry-run'] : []),
        ...(options.skipIfUnchanged && options.parent && !options.dryRun ? ['--skip-if-unchanged'] : []),
        ...(options.exclude ?? []).flatMap((pattern) => ['--exclude', pattern]),
        ...(list ? ['--files-from-verbatim', path.posix.join(place.world.handle.root, list)] : [file ? path.posix.basename(file) : '.'])];
      return remote
        ? this.inWorld(place.world, attachment, 'append', options.quota, args, { ...options, ...progress, cwd: directory, ...(edge ? { edge } : {}) })
        : this.onHost(attachment, 'append', options.quota, args, { ...options, ...progress, cwd: directory });
    };
    // A save never fails on the edge (resource-edge.ts): one it refuses, or
    // that fails while it does not answer, runs again straight to tavya.
    const edge = remote ? this.deps.endpoints.edge : undefined;
    const save = async (): Promise<ResticRun> => {
      if (!edge?.url()) return run();
      // Counted per save, not per check of one (a dry run).
      const direct = async () => { if (!options.dryRun) await edge.countDirect(); return run(); };
      if (!(await edge.forSaves())) return direct();
      let refused: EdgeRefused | undefined;
      let first: ResticRun | undefined;
      try { first = await run(edge); }
      catch (error) { if (!(error instanceof EdgeRefused)) throw error; refused = error; }
      if (first && first.code === 0) return first;
      if (!refused && !(await edge.check())) return first!;
      return direct();
    };
    // A dry run uploads nothing. A retried activity's save is the same owner
    // as the attempt whose restic may still run in the world.
    const ran = await (options.dryRun ? save() : this.saving(attachment, `${place.world.handle.id}:${options.key}`, options, save))
      .finally(() => list && place.world.exec('rm', ['-f', '--', list], { cwd: place.world.handle.root }).catch(() => undefined));
    if (ran.code !== 0 && /snapshot is empty/.test(`${ran.stdout}\n${ran.stderr}`)) throw new NothingToSave(resticFailure(ran, 'saving the resource'));
    if (ran.code !== 0) throw resticFailure(ran, 'saving the resource');
    const summary = summaryOf(ran.stdout);
    const changed = Number(summary.files_new ?? 0) + Number(summary.files_changed ?? 0) > 0;
    // restic made none: the tree is the parent's (`--skip-if-unchanged`).
    if (options.skipIfUnchanged && options.parent && !options.dryRun && !summary.snapshot_id)
      return { ...captureOf(ran.stdout, true), snapshot: options.parent, added: 0, unchanged: true, changed };
    return { ...captureOf(ran.stdout, options.dryRun), changed };
  }

  private async realPath(place: ResticPlace): Promise<string> {
    if (!isRemoteWorldKind(place.world.handle.kind)) return fs.realpathSync(place.path);
    const resolved = await place.world.exec('readlink', ['-f', '--', place.path], { cwd: place.world.handle.root, timeoutMs: 30_000 });
    if (resolved.code !== 0 || !resolved.stdout.trim()) throw new Error(`could not resolve ${place.path}: ${resolved.stderr.trim()}`);
    return resolved.stdout.trim();
  }

  private async env(repository: Repository, base: string, access: RepositoryAccess, quota: boolean, create = false): Promise<Record<string, string>> {
    const token = await this.deps.tokens.mint({ repository: repository.name, access, quota, expiresAt: Date.now() + TOKEN_HOURS * 3_600_000 });
    const hint = create ? undefined : await this.fastKey(repository);
    return { RESTIC_REPOSITORY: `rest:${base.replace(/\/+$/, '')}${REPOSITORY_ROUTE}${repository.name}/`, RESTIC_REST_USERNAME: 'tavya',
      RESTIC_REST_PASSWORD: token, RESTIC_PASSWORD: await repositoryPassword(this.deps.broker, repository.attachment, create), RESTIC_PROGRESS_FPS: '0.5',
      // Tried first: opening the repository then costs ~1 ms instead of ~0.5 s.
      ...(hint ? { RESTIC_KEY_HINT: hint } : {}) };
  }

  private async onHost(attachment: Repository, access: RepositoryAccess, quota: boolean, args: string[],
    options: ResticRunOptions & { cwd?: string; create?: boolean; signal?: AbortSignal }): Promise<ResticRun> {
    // Half of a small host at most: the app serves everyone meanwhile.
    const env = { ...await this.env(attachment, await this.deps.endpoints.host(), access, quota, options.create),
      ...(this.deps.cacheDir ? { RESTIC_CACHE_DIR: this.deps.cacheDir } : {}), GOMAXPROCS: String(HOST_CORES) };
    const controller = new AbortController();
    let cancelled: unknown;
    const stop = () => { cancelled ??= options.signal!.reason ?? new Error('stopped'); controller.abort(); };
    if (options.signal?.aborted) stop(); else options.signal?.addEventListener('abort', stop, { once: true });
    const watch = options.checkContinue && setInterval(() => {
      options.checkContinue!().catch((error) => { cancelled = error; controller.abort(); });
    }, POLL_MS);
    try {
      // A cache per repository, and old ones removed (unused for 30 days).
      const run = await runHostRestic([...(this.deps.cacheDir ? ['--cleanup-cache'] : ['--no-cache']), ...args], env, { cwd: options.cwd, signal: controller.signal,
        onLine: (line) => { const progress = progressOf(line); if (progress) options.onProgress?.(progress); } })
        .catch((error) => { if (cancelled) throw cancelled; throw error; });
      if (cancelled) throw cancelled;
      return run;
    } finally {
      if (watch) clearInterval(watch);
      options.signal?.removeEventListener('abort', stop);
      this.trimCache();
    }
  }

  /** Restic never bounds a repository's cache while it is in use (src/world/restic-cache.ts). */
  private trimCache(): void {
    if (this.deps.cacheDir) void scheduleResticCacheTrim(this.deps.cacheDir);
  }

  /** Run restic in a remote world as a durable job. An activity retried while
   * the job still runs (a worker restart) waits for that same job, found by
   * `options.key`; one that finds it finished runs restic again, which then
   * has everything already stored. */
  private async inWorld(world: World, attachment: Repository, access: RepositoryAccess, quota: boolean, args: string[],
    options: ResticRunOptions & { cwd?: string; prefix?: string; suffix?: string;
      /** A save through the edge: restic talks to `edge.url()`, and a refusal it retries is checked at once ({@link EdgeRefused}). */
      edge?: ResourceEdge }): Promise<ResticRun> {
    const own = this.deps.endpoints.world(world.handle);
    const edgeUrl = options.edge?.url();
    const base = edgeUrl ?? own;
    if (!base || !own) throw new Error('this world cannot reach the resource store (no public URL is configured)');
    // The binary is a read: from tavya, never through the edge.
    const binary = await this.worldBinary(world, own, attachment);
    const command = `set -e\n${options.prefix ? `${options.prefix}\n` : ''}${options.cwd ? `cd -- ${quote(options.cwd)}\n` : ''}`
      + `${quote(binary)} ${args.map(quote).join(' ')}${options.suffix ?? ''}`;
    const { job, forget } = await this.worldJob(world, options.key, command,
      async () => ({ ...await this.env(attachment, base, access, quota), RESTIC_CACHE_DIR: path.posix.join(world.handle.root, CACHE_DIR) }));
    // When the edge was last asked whether it serves.
    let lastCheck = -Infinity;
    try {
      for (let wait = FIRST_POLL_MS; ; wait = Math.min(wait * 2, POLL_MS)) {
        await options.checkContinue?.();
        const [status] = await jobStatuses(world, [job], { root: SYSTEM_JOB_ROOT, tailLines: options.edge ? EDGE_TAIL_LINES : 4 });
        for (const line of (status?.tail ?? '').split('\n').reverse()) {
          const progress = progressOf(line);
          if (progress) { options.onProgress?.(progress); break; }
        }
        // restic retries a refused request for many minutes (measured: see
        // EDGE_CHECK_EVERY_MS); the edge is asked at the first sign instead.
        if (options.edge && status?.state === 'running' && RESTIC_RETRYING.test(status.tail ?? '')
          && performance.now() - lastCheck >= EDGE_CHECK_EVERY_MS) {
          lastCheck = performance.now();
          const hold = await options.edge.check();
          if (hold) {
            if (await forget()) await stopJobs(world, [job], SYSTEM_JOB_ROOT).catch(() => undefined);
            throw new EdgeRefused(hold);
          }
        }
        if (status?.state === 'exited') {
          const log = await world.exec('bash', ['-c', `tail -c 1048576 ${quote(`${SYSTEM_JOB_ROOT}/${job}/log`)}`],
            { cwd: world.handle.root, timeoutMs: 30_000 });
          await forget();
          return { code: status.exitCode ?? -1, stdout: log.stdout, stderr: log.stdout };
        }
        if (status?.state !== 'running') {
          await forget();
          throw new Error(JOB_LOST);
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    } catch (error) {
      // Cancelled: the job stops with the activity that waited on it.
      if (await forget()) await stopJobs(world, [job], SYSTEM_JOB_ROOT).catch(() => undefined);
      throw error;
    }
  }

  /** Start `command` as a platform job in a remote world, or find the one an
   * earlier attempt started (kv `restic-job:<world>:<key>`): the same command
   * still running is waited for again; another one is stopped, since two
   * would compete for the sandbox and write the same files. `forget` clears
   * the record once the caller is done with the job. */
  private async worldJob(world: World, key: string, command: string, env: () => Promise<Record<string, string>>)
    : Promise<{ job: string; forget: () => Promise<boolean> }> {
    const recordKey = `restic-job:${world.handle.id}:${key}`;
    const digest = crypto.createHash('sha256').update(command).digest('hex');
    let recorded = await this.deps.store.kvGet(recordKey);
    let job: string | undefined;
    let earlier: string | undefined;
    try {
      const value = JSON.parse(recorded ?? '{}') as { job?: string; generation?: number; digest?: string };
      if (value.generation === (world.handle.generation ?? 1) && value.job
        && (await jobStatuses(world, [value.job], { root: SYSTEM_JOB_ROOT }))[0]?.state === 'running') {
        if (value.digest === digest) job = value.job; else earlier = value.job;
      }
    } catch { /* none */ }
    // An attempt whose worker died left its restic running, with other
    // arguments: two would compete for the sandbox and write the same files.
    if (earlier) await stopJobs(world, [earlier], SYSTEM_JOB_ROOT);
    if (!job) {
      job = (await startJob(world, { command, cwd: world.handle.root, env: await env(), root: SYSTEM_JOB_ROOT })).id;
      recorded = JSON.stringify({ job, generation: world.handle.generation ?? 1, digest, at: Date.now() });
      await this.deps.store.kvSet(recordKey, recorded);
    }
    const forget = () => this.deps.store.kvCompareAndSet(recordKey, recorded, undefined).catch(() => false);
    return { job: job!, forget };
  }

  /** restic in a remote world: fetched once from this server, with a grant for
   * the repository it is fetched to use, and checked against its pinned digest.
   * curl's own `--retry` passes over a connection reset (35, 56), so a passing
   * one is retried with `--retry-all-errors` where curl has it (7.71+). A world
   * that never reaches tavya (basic internet) is refused before it is made
   * (tavya-reach.ts). */
  private async worldBinary(world: World, base: string, repository: Repository): Promise<string> {
    const relative = `${BIN_DIR}/restic-${RESTIC_VERSION}`;
    const absolute = path.posix.join(world.handle.root, relative);
    // Finished platform jobs are kept a day (another waiter may still read one).
    const probe = await world.exec('bash', ['-c', `find ${SYSTEM_JOB_ROOT} -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf {} + 2>/dev/null; `
      + `test -x ${quote(relative)} && echo present || uname -m`], { cwd: world.handle.root, timeoutMs: 30_000 });
    if (probe.stdout.trim() === 'present') return absolute;
    const arch = ({ x86_64: 'amd64', amd64: 'amd64', aarch64: 'arm64', arm64: 'arm64' } as Record<string, string>)[probe.stdout.trim()];
    const binary = arch ? worldResticBinary(arch) : undefined;
    if (!binary) throw new Error(`restic is not available for this world (${probe.stdout.trim() || probe.stderr.trim() || 'unknown architecture'})`);
    await ensureWorldExcluded(world, '.karmax-injection').catch(() => undefined);
    const url = `${base.replace(/\/+$/, '')}${REPOSITORY_ROUTE}restic/${RESTIC_VERSION}/linux-${arch}`;
    const token = await this.deps.tokens.mint({ repository: repository.name, access: 'read', quota: false, expiresAt: Date.now() + 10 * 60_000 });
    const authorization = `authorization: Basic ${Buffer.from(`tavya:${token}`).toString('base64')}`;
    const fetched = await world.exec('bash', ['-c', `set -e; mkdir -p ${BIN_DIR}; t=${BIN_DIR}/.restic-$$
if command -v curl >/dev/null; then r=; curl --help all 2>/dev/null | grep -q -- --retry-all-errors && r=--retry-all-errors
  curl -fsSL --connect-timeout 30 --retry 4 $r -H "$3" "$1" -o "$t"
elif command -v wget >/dev/null; then wget -q --header="$3" -O "$t" "$1"
else node -e 'const [u,f,h]=process.argv.slice(1);fetch(u,{headers:{authorization:h.slice(h.indexOf(":")+1).trim()}}).then(async r=>{if(!r.ok)throw new Error(r.status);require("fs").writeFileSync(f,Buffer.from(await r.arrayBuffer()))})' "$1" "$t" "$3"; fi
got=$(sha256sum "$t" 2>/dev/null | cut -d' ' -f1 || node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$t")
[ "$got" = "$2" ] || { rm -f "$t"; echo "restic download does not match its digest" >&2; exit 1; }
chmod +x "$t"; mv -f "$t" ${quote(relative)}`, 'restic-fetch', url, binary.sha256, authorization], { cwd: world.handle.root, timeoutMs: 5 * 60_000 });
    if (fetched.code !== 0) throw new Error(`could not install restic in the world: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`);
    return absolute;
  }
}

/** One place {@link ResticResources.restoreMany} restores: `snapshots` in
 * turn into `path` (an absolute world path), or, `file`, the one file the
 * snapshot holds put at `path`; then made read-only if `readOnly`. */
export interface RestoreItem { repository: Repository; snapshots: string[]; path: string; file?: boolean; readOnly?: boolean;
  /** `path` already holds a copy of this resource (a ready image's, wiki features/ready-images):
   * restore only the files that differ, and delete those the version lacks. */
  overwrite?: boolean }

/** `restore-many DIR RESTIC MAX CONNECTIONS`: restores the items of DIR/plan
 * (bash arrays: repository R, grant T, password P, key hint H, snapshots S,
 * destination D, single file F, read-only W), MAX at a time. Prints
 * `start <i> <epoch ms>`, `error <i> <base64 of restic's last output>` and
 * `done <i> <ms it took> <code>` (a monotonic clock's difference, so never
 * negative: an end is its start plus that); after a failure starts nothing more. */
const RESTORE_MANY = [
  'set -u; d=$1; restic=$2; max=$3; connections=$4',
  '. "$d/plan"; rm -f -- "$d/plan"',
  `trap 'rm -rf -- "$d"' EXIT`,
  WORLD_TICKS_MS,
  // restic's output without its status lines: its first errors, then its last.
  `errors() { grep -v '"message_type":"status"' -- "$1" > "$1.e" 2>/dev/null; if [ "$(wc -c < "$1.e")" -le 4000 ]; then cat -- "$1.e"; else head -c 2000 -- "$1.e"; echo; tail -c 2000 -- "$1.e"; fi; rm -f -- "$1.e"; }`,
  'restore() {',
  '  local i=$1 s=$2 t=$3; shift 3',
  '  ( export RESTIC_REPOSITORY="${R[$i]}" RESTIC_REST_USERNAME=tavya RESTIC_REST_PASSWORD="${T[$i]}" RESTIC_PASSWORD="${P[$i]}"',
  '    [ -z "${H[$i]}" ] || export RESTIC_KEY_HINT="${H[$i]}"',
  '    exec "$restic" restore "$s" --target "$t" "$@" --no-lock --json -o "rest.connections=$connections" ) >> "$d/$i.out" 2>&1',
  '}',
  'one() {',
  '  local i=$1 t s e o=()',
  // Over an existing copy (a ready image's): writable again, then only what
  // differs is written and what the version lacks deleted. A version in parts
  // restores several snapshots into one place, so --delete would remove the
  // earlier parts: such a copy is restored afresh instead.
  '  if [ "${O[$i]}" = 1 ] && [ -e "${D[$i]}" ]; then',
  '    set -- ${S[$i]}',
  '    if [ $# -eq 1 ]; then chmod -R u+w -- "${D[$i]}" || return 1; o=(--overwrite if-changed --delete); else rm -rf -- "${D[$i]}" || return 1; fi',
  '  fi',
  '  if [ "${F[$i]}" = 1 ]; then t="$d/$i.d"; rm -rf -- "$t"; else t=${D[$i]}; mkdir -p -- "$t" || return 1; fi',
  // A restore that fails is resumed once, in place: --overwrite if-changed
  // keeps every file already written whole (size and modification time
  // match; restic sets the time only once a file is complete) and fetches the
  // rest, a half-written file included. Before, a failure destroyed the
  // machine and setup restored everything again on a new one (pramana,
  // 2026-12-14: twelve 204 GB restores redone for three files).
  '  for s in ${S[$i]}; do',
  '    restore "$i" "$s" "$t" "${o[@]}" && continue',
  '    echo "resumed $i $? $(errors "$d/$i.out" | base64 | tr -d \'\\n\')" >&3',
  '    [ ${#o[@]} -gt 0 ] || o=(--overwrite if-changed)',
  '    restore "$i" "$s" "$t" "${o[@]}" || return $?',
  '  done',
  '  if [ "${F[$i]}" = 1 ]; then',
  '    shopt -s dotglob nullglob; e=("$t"/*)',
  '    [ ${#e[@]} -eq 1 ] || { echo "expected one file" >&2; return 3; }',
  '    mkdir -p -- "$(dirname -- "${D[$i]}")" && rm -rf -- "${D[$i]}" && mv -f -- "${e[0]}" "${D[$i]}" && rm -rf -- "$t" || return 1',
  '  fi',
  '  [ "${W[$i]}" = 0 ] || [ ! -e "${D[$i]}" ] || chmod -R a-w -- "${D[$i]}"',
  '}',
  'run() {',
  '  local i=$1 c b t',
  '  echo "start $i $(now_ms)"; b=$(ticks_ms)',
  // fd 3 is the job's own output, where `resumed` goes beside start/done.
  '  : > "$d/$i.out"; one "$i" 3>&1 >> "$d/$i.out" 2>&1; c=$?',
  '  if [ "$c" -ne 0 ]; then : > "$d/failed"; echo "error $i $(errors "$d/$i.out" | base64 | tr -d \'\\n\')"; fi',
  '  rm -f -- "$d/$i.out"',
  '  t=$(( $(ticks_ms) - b )); [ "$t" -ge 0 ] || t=0',
  '  echo "done $i $t $c"',
  '}',
  'running=0',
  'for ((i = 0; i < N; i++)); do',
  '  [ ! -e "$d/failed" ] || break',
  '  if [ "$running" -ge "$max" ]; then wait -n; running=$((running - 1)); fi',
  '  [ ! -e "$d/failed" ] || break',
  '  run "$i" & running=$((running + 1))',
  'done',
  'wait',
  '[ ! -e "$d/failed" ]',
].join('\n');

/** Each running restore of {@link RESTORE_MANY} (`$1/<index>.out`, restic's
 * output) as `<index> <its last line>`. */
const READ_RESTORE_PROGRESS = `for f in "$1"/*.out; do [ -e "$f" ] || continue; n=\${f##*/}; printf '%s ' "\${n%.out}"; tail -n 1 -- "$f"; echo; done`;

/** Move every entry of `$1` that `$2` lacks into it, descending into folders
 * both have: what is already in `$2` stays as it is. */
const MERGE_TREE = `merge() { local s="$1" d="$2" e n; shopt -s dotglob nullglob
  for e in "$s"/*; do n="\${e##*/}"
    if [ ! -e "$d/$n" ] && [ ! -L "$d/$n" ]; then mv -- "$e" "$d/$n" || return 1
    elif [ -d "$e" ] && [ ! -L "$e" ] && [ -d "$d/$n" ] && [ ! -L "$d/$n" ]; then merge "$e" "$d/$n" || return 1
    fi
  done; }`;

/** restic found nothing to save in the place: no snapshot was made. */
class NothingToSave extends Error {
  constructor(readonly failure: Error) { super(failure.message); }
}

function backupArgs(parent?: string, connections = CONNECTIONS): string[] {
  // Inode and ctime differ in every world a resource is restored into; the
  // size and nanosecond mtime restic restores are what say a file is
  // unchanged, so a restored world is not read again in full. (An edit that
  // keeps both, by setting the old mtime back, would go unnoticed.)
  return ['backup', '--json', '--host', 'tavya', '--ignore-inode', '--exclude', '.git', '--exclude', '.karmax-injection',
    '-o', `rest.connections=${connections}`, '--retry-lock', SAVE_LOCK_WAIT, ...(parent ? ['--parent', parent] : [])];
}

/** A restic pattern matching exactly `file`: glob characters escaped, `$`
 * doubled (pattern files expand variables) and spaces in a class (lines are
 * trimmed). */
/** Every directory a relative path is inside, outermost first. */
function ancestors(file: string): string[] {
  const out: string[] = [];
  for (let i = file.indexOf('/'); i > 0; i = file.indexOf('/', i + 1)) out.push(file.slice(0, i));
  return out;
}

/** `files`, each given as the outermost of `directories` it is inside (if
 * any): one restic pattern for a whole tree. Sorted, without repeats. */
function collapse(files: Iterable<string>, directories: Set<string>): string[] {
  const out = new Set<string>();
  for (const file of files) out.add(ancestors(file).find((directory) => directories.has(directory)) ?? file);
  return [...out].sort();
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A restic `--exclude` matching exactly the absolute path `file` (glob characters escaped). */
function exactPattern(file: string): string {
  return file.replace(/[\\*?[]/g, (c) => `\\${c}`);
}

function patternList(files: string[]): string {
  return files.map((file) => `/${includePattern(file)}\n`).join('');
}

function includePattern(file: string): string {
  return file.replace(/[\\*?[]/g, (c) => `\\${c}`).replace(/\$/g, '$$$$').replace(/\s/g, (c) => `[${c}]`);
}

function summaryOf(stdout: string): Record<string, unknown> {
  for (const line of stdout.split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try { const value = JSON.parse(line); if (value.message_type === 'summary') return value; } catch { /* partial line */ }
  }
  throw new Error('restic did not report a summary');
}

function captureOf(stdout: string, dryRun = false): ResticCapture {
  const summary = summaryOf(stdout);
  const snapshot = String(summary.snapshot_id ?? '');
  if (!dryRun && !/^[0-9a-f]{64}$/.test(snapshot)) throw new Error('restic did not report a snapshot');
  return { snapshot, files: Number(summary.total_files_processed ?? 0), bytes: Number(summary.total_bytes_processed ?? 0),
    added: Number(summary.data_added_packed ?? summary.data_added ?? 0) };
}

function progressOf(line: string): ResticProgress | undefined {
  // A restore's summary is its last figures: a short one prints no status at all.
  const summary = line.startsWith('{"message_type":"summary"') && line.includes('"files_restored"');
  if (!summary && !line.startsWith('{"message_type":"status"')) return undefined;
  try {
    const status = JSON.parse(line);
    return { files: Number(status.files_done ?? status.files_restored ?? 0), totalFiles: Number(status.total_files ?? 0),
      bytes: Number(status.bytes_done ?? status.bytes_restored ?? 0), totalBytes: Number(status.total_bytes ?? 0) };
  } catch { return undefined; }
}

function quote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'`; }

/** Remove a restore's scratch folder from a world, whatever modes its files were restored with. */
async function removeScratch(world: World, scratch: string): Promise<void> {
  await world.exec('sh', ['-c', 'chmod -R u+w -- "$1" 2>/dev/null; rm -rf -- "$1"', 'remove-scratch', scratch],
    { cwd: world.handle.root, timeoutMs: 10 * 60_000 }).catch(() => undefined);
}

/**
 * Remove what restores left in a world's `.karmax-injection` to resume
 * (`restore-*`: a part fetched into its scratch folder, a list), each only
 * when nothing in it changed for `idleMinutes`, so a restore still writing
 * keeps its own. For a step that found no room: a fetch cut short keeps its
 * scratch for its retry, and one the disk could never hold kept the disk full
 * (tavya-error 17ae45333697ebd9: 44 GiB of a lexicon fetched before the disk
 * filled stayed, and every later step failed). The names removed.
 */
export async function clearRestoreScratch(world: World, idleMinutes = 2): Promise<string[]> {
  const run = await world.exec('bash', ['-c', [
    'cd -- .karmax-injection 2>/dev/null || exit 0',
    'find . -mindepth 1 -maxdepth 1 -name "restore-*" -print0 | while IFS= read -r -d "" d; do',
    '  [ -n "$(find "$d" -mmin -"$1" -print -quit 2>/dev/null)" ] && continue',
    '  chmod -R u+w -- "$d" 2>/dev/null; rm -rf -- "$d" && printf "%s\\n" "${d#./}"',
    'done; exit 0'].join('\n'), 'clear-scratch', String(idleMinutes)], { cwd: world.handle.root, timeoutMs: 10 * 60_000 }).catch(() => undefined);
  return run?.code === 0 ? run.stdout.split('\n').filter(Boolean) : [];
}

/** Whether the disk that holds `target` has less room than data written into it must leave. */
async function diskNearlyFull(world: World, target: string): Promise<boolean> {
  return (await freeBytes(world, target)) < SYNC_HEADROOM_BYTES;
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/** A native read's failure as the restic path words it ("reading the
 * resource failed: …"), with only the reader's own wording after it. */
function readFailure(error: unknown): Error {
  if (error instanceof Error && error.message.startsWith('reading the resource failed')) return error;
  const known = error instanceof Error && ['RepositoryIntegrityError', 'RepositoryKeyError', 'RepositoryFileMissing'].includes(error.name);
  return new Error(`reading the resource failed: ${known ? (error as Error).message : 'the repository could not be read'}`, { cause: error });
}
