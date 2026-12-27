import { agentBundlePath, bundleAgentBranches, restoreAgentBranches } from './agent-checkout.js';
import { hostedCloneCredential, isHostedRepository } from './hosted-git.js';
import { describeMachine, isAnyProvider, machineShape, normalizeComputer } from '../domain/computer.js';
import { SETUP_ENDED_EVENT } from '../domain/metrics.js';
import { candidatePick, currentSetupLog, errorFailure, finishSetupLog, openSetupLog, setupPhase, stoppedBy, withSetupLog } from './setup-log.js';
import { TaskSecrets, secretScope } from '../autonomy/task-secrets.js';
import { diskHolding, listPriceMicrosPerHour, providerLabel } from '../domain/computer-limits.js';
import { BRAND } from '../domain/brand.js';
import { taskProvider } from './task-provider.js';
import * as __asyncCollections from '../util/async-collections.js';
import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { Context as activityContext } from '@temporalio/activity';
import type { CredentialBroker } from '../autonomy/broker.js';
import { INSTALLATION_SCOPE } from '../autonomy/vault-keys.js';
import type { WorldCheckpoint, WorldHandleRef } from '../domain/types.js';
import type { ObjectStore } from '../store/objects.js';
import type { Store } from '../store/db.js';
import type { World, WorldHandle, WorldKind, WorldRepo } from './types.js';
import { recordedBase, sharesHostRefDatabase, worldRepos, worldRepoSource } from './types.js';
import type { WorldRegistry } from './registry.js';
import { newId } from '../util/id.js';
import { activateProjectRuntime, selectProjectEnvironment, snapshotProjectRuntime } from './project-runtime.js';
import { destroyWorldServices } from './services.js';
import { RunnerPoolService } from './runners.js';
import { leaseWaitDeadline } from './machine-wait.js';
import { capacityCause, customerCost, type ComputeRouter } from './compute-router.js';
import { sameRepository } from './repository-identity.js';
import { clearCheckpointStale } from './checkpoint-staleness.js';
import { ChunkedCheckpointStore, CheckpointRefusedError, formatBytes, type CaptureEntry } from './checkpoint-chunks.js';
import { transferResourceChunk } from './resource-transfer.js';
import { isPullRequestView, proposalCheckouts } from './pr-view.js';
import { reachesTavya } from './tavya-reach.js';
import { setupDataNeed } from './data-disk.js';
import { settleDiskSetting, settledDiskLine } from './disk-settle.js';
import { RESTORE_ENDED_EVENT, RESTORING_EVENT, clearRestoring, markRestoring } from './restoring.js';
import { fitAutoFill, sizedTaskConfig } from './auto-size.js';
import { isPlatformPath, PLATFORM_DIR } from '../domain/changed-files.js';

import type { PortableDelta } from './checkpoint-encoding.js';

/** The resource versions a world restored from `checkpoint` gets: those it held. */
const checkpointRevisions = (checkpoint: WorldCheckpoint): Record<string, string> =>
  Object.fromEntries((checkpoint.resources ?? []).map((resource) => [resource.attachmentId, resource.revisionId]));

const gunzip = promisify(zlib.gunzip);
/** Legacy whole-document checkpoints (KMX1) remain readable up to this size. */
const MAX_CHECKPOINT_JSON_BYTES = 192 * 1024 * 1024;
export const CHECKPOINT_KEY_HANDLE = 'checkpoint:encryption-key';


/** How a restoring activity keeps its runner-lease wait alive and cancellable. */
export interface RestoreOptions { signal?: AbortSignal; heartbeat?: () => void;
  /** When to stop waiting for a runner lease (machine-wait.ts leaseWaitDeadline). */
  waitUntil?: number;
  /** Why "Any" chose this provider, recorded on the restored world. */
  routed?: string;
  /** What it picked, as the restore's first phase says it (setup-log.ts candidatePick). */
  pick?: string }

/**
 * `restore` is only ever reached from inside an activity (the openWorld recovery
 * path, the registry recovery handler installed in main.ts, the hibernation wake),
 * so it resolves the runner-lease wait's signal/heartbeat from the **ambient**
 * activity context it already runs in. Outside an activity (tests, CLI)
 * `Context.current()` throws and we simply get no hooks — as before.
 *
 * Callers may override via `RestoreOptions`, but `recoverVanishedWorld`
 * deliberately does NOT thread its activity's signal in explicitly. Doing that
 * made `tests/pipeline.test.ts`'s parent/child cancellation test fail ~2 runs in
 * 3: the child was terminated "by parent close policy" instead of winding down as
 * `cancelled`. Recovery runs on teardown paths where that signal is *already
 * aborted*, and feeding an aborted signal into cleanup changes shutdown ordering.
 * The ambient lookup reaches the same context without that hazard — prefer it.
 * The parameter exists for tests and for any caller with a genuinely different
 * lifetime; measure before adding another explicit call site.
 */
function ambientActivityHooks(): RestoreOptions {
  try {
    const ctx = activityContext.current();
    return { signal: ctx.cancellationSignal, heartbeat: () => ctx.heartbeat({ waitingFor: 'world-capacity' }),
      waitUntil: leaseWaitDeadline(ctx.info) };
  } catch {
    return {};
  }
}

/** Provider-independent disaster-recovery layer. Provider snapshots remain the
 * fast path; this encrypted delta plus the broker-pushed branch is portable. */
export class WorldCheckpointService {
  /** Restoring re-provisions a real (billable) sandbox, so it must pass through
   * the same durable admission as `createWorld`. `RunnerPoolService` is a thin
   * facade over the store — the lease queue in SQLite is the source of truth —
   * so it is constructed here by default rather than threaded through every
   * caller; tests may inject one. */
  private runners: RunnerPoolService;

  constructor(private store: Store, private worlds: WorldRegistry, private objects: ObjectStore,
    private broker: CredentialBroker, private githubApp?: import('../integrations/github-app.js').GitHubAppService,
    private resources?: import('./resources.js').ProjectResourceService, runners?: RunnerPoolService,
    /** Where a world whose task says provider "Any" comes back (compute-router.ts). */
    private router?: ComputeRouter) {
    this.runners = runners ?? new RunnerPoolService(store);
    this.chunks = new ChunkedCheckpointStore(store, broker, objects, resources?.storageLocationService?.());
  }
  private chunks: ChunkedCheckpointStore;

  /** How data sizing reads a restored task's choice and what it held (data-disk.ts). */
  private dataOptions(taskId: string): { taskId: string; sizer?: import('./data-disk.js').DataSizer } {
    return { taskId, ...(this.resources ? { sizer: this.resources.dataSizer() } : {}) };
  }

  /** A checkpoint's saved files, read on the host without its world (the
   * Files page and the wiki show a parked task this way): the manifest's
   * entries, and one entry's verified bytes. */
  async savedFiles(checkpoint: WorldCheckpoint): Promise<{ files: import('./checkpoint-chunks.js').ManifestEntry[];
    read(entry: import('./checkpoint-chunks.js').ManifestEntry): AsyncIterable<Buffer> }> {
    const organizationId = (await this.store.getProject(checkpoint.projectId))?.organizationId;
    if (!organizationId) throw new Error('checkpoint has no owning organization');
    const manifest = await this.chunks.manifest(checkpoint, organizationId);
    const chunks = this.chunks;
    return { files: manifest.files, read: async function* (wanted) {
      for await (const entry of chunks.entries(checkpoint, organizationId, manifest)) {
        if (entry.repo !== wanted.repo || entry.path !== wanted.path) continue;
        if (entry.content) yield* entry.content();
        return;
      }
    } };
  }

  async checkpoint(handleInput: WorldHandleRef, options: { scrubSecrets?: boolean; checkContinue?: () => Promise<void>; reuseClean?: boolean } = {}): Promise<WorldCheckpoint> {
    return this.worlds.withOperation(handleInput.id, async () => {
    await this.store.pruneWorldCheckpoints(handleInput.id);
    await options.checkContinue?.();
    const handle = ((await this.store.currentWorld(handleInput.id)) ?? handleInput) as WorldHandle;
    (await this.store.assertCurrentWorld(handle));
    const projectId = String(handle.meta?.projectId ?? '');
    const project = (await this.store.getProject(projectId));
    if (!project?.organizationId) throw new Error('world checkpoint has no owning project');
    const world = await this.worlds.open(handle);
    const linked = (await this.store.listProjectRepositories(projectId));
    const organizationRepositories = (await this.store.listRepositories(project.organizationId));
    const files: Array<{ repo: string; path: string; deleted?: boolean; readPath?: string }> = [];
    /** Agent-branch bundles: regenerated each time, so not what makes a world dirty. */
    const bundles = new Set<string>();
    const repos: WorldCheckpoint['repos'] = [];
    const resourceRefs = await this.resources?.checkpoint(handle, options.checkContinue) ?? [];
    await options.checkContinue?.();
    const ignored = await this.resources?.ignoredInventory(handle.id, 100, options.checkContinue).catch(async () => {
      await options.checkContinue?.();
      return undefined;
    });
    const resourcePaths = Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string }>)
      .map((projection) => projection.target).filter((value): value is string => Boolean(value));
    const ephemeralPaths = new Set(Array.isArray(handle.meta?.ephemeralPaths)
      ? handle.meta.ephemeralPaths.filter((value): value is string => typeof value === 'string')
      : []);
    for (const repo of worldRepos(world.handle)) {
      await options.checkContinue?.();
      const status = await world.exec('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: repo.root });
      if (status.code !== 0) throw new Error(`could not inspect ${repo.name}: ${status.stderr || status.stdout}`);
      for (const change of parseStatus(status.stdout)) {
        const relative = repo.root === world.handle.root ? change.path : `${repo.name}/${change.path}`;
        // Legacy copyGlobs and broker materializations are inputs, never project
        // data. Do not make them portable merely because they are untracked.
        if (change.path === '.env' || isPlatformPath(change.path) || ephemeralPaths.has(relative)
          || resourcePaths.some((target) => relative === target || relative.startsWith(`${target}/`))) continue;
        if (change.deleted) files.push({ repo: repo.name, path: change.path, deleted: true });
        else {
          files.push({ repo: repo.name, path: change.path, readPath: relative });
        }
      }
      const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: repo.root });
      // Concurrent agents' branches travel with the world (their unlanded work).
      const checkoutPath = repo.root === world.handle.root ? '.' : repo.name;
      const carried = await bundleAgentBranches(world, repo, agentBundlePath(checkoutPath));
      if (carried.bundled) {
        bundles.add(agentBundlePath(checkoutPath));
        files.push({ repo: '', path: agentBundlePath(checkoutPath), readPath: agentBundlePath(checkoutPath) });
      }
      const source = worldRepoSource(repo);
      const name = await world.exec('git', ['config', 'user.name'], { cwd: repo.root });
      const email = await world.exec('git', ['config', 'user.email'], { cwd: repo.root });
      const repository = linked.find((candidate) => sameRepository(candidate.repository.sshUrl, source))?.repository
        ?? organizationRepositories.find((candidate) => sameRepository(candidate.sshUrl, source));
      repos.push({ repositoryId: repository?.id ?? `local:${sha256(Buffer.from(source)).slice(0, 24)}`, source,
        checkoutPath: repo.root === world.handle.root ? '.' : repo.name,
        ...(repo.localPath ? { localPath: repo.localPath } : {}),
        ...(repo.sourceAuthority ? { sourceAuthority: repo.sourceAuthority } : {}),
        ...(name.code === 0 && email.code === 0 ? { gitIdentity: { name: name.stdout.trim(), email: email.stdout.trim() } } : {}),
        ...(recordedBase(repo) ? { baseSha: recordedBase(repo) } : {}),
        branch: repo.branch, headSha: head.code === 0 ? head.stdout.trim() : undefined,
        base: repo.base, ...(repo.target ? { target: repo.target } : {}),
        ...(repo.targetPinned !== undefined ? { targetPinned: repo.targetPinned } : {}),
        ...(repo.role ? { role: repo.role } : {}),
        ...(carried.branches.length ? { agentBranches: carried.branches } : {}),
        ...(carried.bundled ? { agentBundle: agentBundlePath(checkoutPath) } : {}) });
    }
    // Files outside every checkout are task output too: all of a world without
    // repositories, and whatever sits beside nested checkouts (a world that
    // gained a repository mid-task keeps its earlier work there). Resource-backed
    // paths have their own revisions; injected credentials are never outputs.
    {
      for (const file of await filesOutsideCheckouts(world)) {
        if (!safeDeltaPath(file) || file === '.env' || isPlatformPath(file)
          || ephemeralPaths.has(file)
          || resourcePaths.some((target) => target === '.' || file === target || file.startsWith(`${target}/`))) continue;
        files.push({ repo: '', path: file, readPath: file });
      }
    }
    const manifest = {
      worldId: handle.id, generation: handle.generation ?? 1, projectId,
      runnerPoolId: handle.runnerPoolId ?? 'local', environmentDigest: handle.environmentDigest ?? 'karmax-local',
      repos, ...(resourceRefs.length ? { resources: resourceRefs } : {}),
      ...(ignored === undefined ? { ignoredUnknown: true } : ignored.entries.length || ignored.truncated ? { ignored } : {}),
      ...(await snapshotProjectRuntime(this.store, projectId)),
    };
    // Git cleanliness alone is insufficient: resources, runtime settings and a
    // previous dirty delta must also agree before reusing portable recovery data.
    const cleanFingerprint = files.every((file) => bundles.has(file.path)) ? sha256(Buffer.from(JSON.stringify(manifest))) : undefined;
    const clean = handle.meta?.cleanCheckpoint as { id?: string; fingerprint?: string } | undefined;
    if (options.reuseClean && cleanFingerprint && clean?.id === handle.checkpointId && clean?.fingerprint === cleanFingerprint) {
      const previous = await this.store.getWorldCheckpoint(clean.id!);
      if (previous?.filesystemDelta) {
        await options.checkContinue?.();
        if (options.scrubSecrets !== false) await this.resources?.scrubSecrets(handle);
        await clearCheckpointStale(this.store, handle.id); // unchanged since `previous`
        return previous;
      }
    }
    await options.checkContinue?.();
    const checkpointId = newId('checkpoint');
    const objectKey = `checkpoints/${project.organizationId}/${projectId}/${handle.id}/${checkpointId}.bin`;
    let captured: Awaited<ReturnType<ChunkedCheckpointStore['capture']>>;
    try {
      captured = await this.chunks.capture({ world, organizationId: project.organizationId, worldId: handle.id,
        generation: handle.generation ?? 1, objectKey, entries: files, checkContinue: options.checkContinue,
        baseline: await this.store.latestWorldCheckpoint(handle.id) });
    } catch (error) {
      if (error instanceof CheckpointRefusedError) await this.store.kvSet(noticeKey(handle.id), refusalNotice(error));
      throw error;
    }
    const { delta, omitted, uploadedBytes } = captured;
    const checkpoint: WorldCheckpoint = {
      id: checkpointId, ...manifest, filesystemDelta: delta,
      ...(omitted.length ? { omitted: omitted.slice(0, 100) } : {}),
      createdAt: Date.now(),
    };
    try { (await this.store.saveWorldCheckpoint(checkpoint)); }
    catch (error) { await captured.rollback().catch(() => undefined); throw error; }
    (await this.store.attachWorldCheckpoint(handle, checkpoint.id));
    await clearCheckpointStale(this.store, handle.id);
    await this.store.updateWorldMeta(handle, { cleanCheckpoint: cleanFingerprint
      ? { id: checkpoint.id, fingerprint: cleanFingerprint } : null });
    (await this.store.recordUsage({ organizationId: project.organizationId, projectId, taskId: handle.id, worldId: handle.id,
      provider: handle.kind, kind: 'checkpoint.storage', quantity: uploadedBytes, unit: 'byte', costMicros: 0,
      fundingSource: 'managed',
      startedAt: checkpoint.createdAt, endedAt: checkpoint.createdAt,
      metadata: { checkpointId, generation: checkpoint.generation, files: delta.files, contentBytes: delta.contentBytes } }));
    await options.checkContinue?.();
    if (options.scrubSecrets !== false) await this.resources?.scrubSecrets(handle);
    await this.store.pruneWorldCheckpoints(handle.id);
    await this.collectGarbage(handle.id);
    // Judged after pruning, so the notice reflects what is still stored.
    const usage = delta.storageLocationId ? await this.store.storageLocationUsage(delta.storageLocationId) : undefined;
    const overQuota = usage?.quotaBytes != null && usage.retainedBytes > usage.quotaBytes
      ? { retainedBytes: usage.retainedBytes, quotaBytes: usage.quotaBytes, largest: captured.largest } : undefined;
    const notices = [...overQuota ? [overQuotaNotice(overQuota)] : [], ...omitted.length ? [omittedNotice(omitted)] : []];
    if (notices.length) await this.store.kvSet(noticeKey(handle.id), notices.join('\n\n'));
    else await this.store.kvDelete(noticeKey(handle.id));
    return checkpoint;
    });
  }

  async collectGarbage(onlyWorldId?: string): Promise<void> {
    for (const pending of (await this.store.kvEntries('checkpoint-gc:')).slice(0, 100)) {
      try {
        const { worldId, objectKey, projectId, filesystemDelta } = JSON.parse(pending.value);
        if (onlyWorldId && worldId !== onlyWorldId) continue;
        const checkpointId = pending.key.slice('checkpoint-gc:'.length);
        await this.worlds.withOperation(worldId, async () => {
          if (filesystemDelta?.format === 2) {
            const organizationId = (await this.store.getProject(projectId))?.organizationId;
            if (organizationId) await this.chunks.release({ id: checkpointId, worldId, filesystemDelta } as WorldCheckpoint,
              organizationId, () => this.store.completeCheckpointDeletion(checkpointId));
            else await this.store.completeCheckpointDeletion(checkpointId);
            return;
          }
          await this.objects.delete(objectKey);
          await this.store.completeCheckpointDeletion(checkpointId);
        });
      } catch { /* retry from the lifecycle sweep */ }
    }
  }

  /** Release every chunked checkpoint of a project being deleted. Legacy
   * checkpoint objects are deleted with the project's other object keys. */
  async deleteProject(projectId: string): Promise<void> {
    const organizationId = (await this.store.getProject(projectId))?.organizationId;
    if (!organizationId) return;
    for (const checkpoint of await this.store.listProjectCheckpoints(projectId)) {
      if (checkpoint.filesystemDelta?.format !== 2) continue;
      await this.chunks.release(checkpoint, organizationId, () => this.store.completeCheckpointDeletion(checkpoint.id));
    }
  }

  /** A restore's setup log: its steps are the task's, scrubbed of every secret it received. */
  private async openSetupLog(taskId: string) {
    const secrets = new TaskSecrets({ store: this.store, broker: this.broker }, await secretScope(this.store, taskId).catch(() => [taskId]));
    return openSetupLog(this.store, taskId, 'restore', {
      record: (payload) => this.store.appendEvent({ taskId, type: 'agent.activity', ts: Date.now(), payload }),
      scrubber: () => secrets.refresh(),
      ended: (summary) => this.store.appendEvent({ taskId, type: SETUP_ENDED_EVENT, ts: Date.now(), payload: { ...summary } }),
    });
  }

  /**
   * Restore a world that is gone (hibernated or lost) where its task now runs:
   * on the provider its own Computer names when that differs (a move, wiki
   * features/computers), else where it ran. If the new provider cannot take it
   * (an account limit, an outage), the world comes back where it was, the task's
   * Computer goes back to that provider so the next park does not try again,
   * and the agent and the task's events say why.
   */
  async restoreWhereTaskRuns(checkpointId: string, handle: WorldHandle): Promise<WorldHandle> {
    // People see the restore, not "Starting agent" (restoring.ts).
    const checkpoint = await this.store.getWorldCheckpoint(checkpointId).catch(() => undefined);
    const data = checkpoint ? await setupDataNeed(this.store, checkpoint.projectId, checkpointRevisions(checkpoint), this.dataOptions(handle.id)).catch(() => undefined) : undefined;
    const current = ((await this.store.currentWorld(handle.id).catch(() => undefined)) ?? handle) as WorldHandleRef;
    await markRestoring(this.store, handle.id, current.generation ?? 1, data?.bytes).catch(() => undefined);
    const told = (type: string, payload: Record<string, unknown> = {}) =>
      this.store.appendEvent({ taskId: handle.id, type, ts: Date.now(), payload }).then(() => undefined, () => undefined);
    await told(RESTORING_EVENT, { checkpointId, ...(data ? { dataBytes: data.bytes } : {}) });
    // Its phases, as they happen, in the task's conversation (setup-log.ts).
    const setup = await this.openSetupLog(handle.id);
    await setup.begin();
    await setup.phase('pick', 'Picking a computer');
    try {
      const restored = await withSetupLog(setup, async () => {
        try { return await this.restoreWhereTaskRunsAt(checkpointId, handle); }
        catch (error) {
          // A disk no computer gives (pramana#231: 1024 GB, set by Bigger disk
          // before tavya sized it by need) comes down to what the task needs,
          // once, and the restore tries again at that size (disk-settle.ts).
          if (!diskSizeMayBeWhy(error)) throw error;
          const refused = error instanceof Error ? error.message : String(error);
          const settled = await settleDiskSetting(this.store, handle.id, refused).catch(() => undefined);
          if (!settled) throw error;
          await this.addNotice(handle.id, `${settledDiskLine(settled, refused)}.`);
          await setup.failPhase(errorFailure(error), { counted: false });
          return await this.restoreWhereTaskRunsAt(checkpointId, handle);
        }
      });
      await finishSetupLog(this.store, handle.id, setup);
      return restored;
    } catch (error) {
      const room = capacityCause(error);
      await finishSetupLog(this.store, handle.id, setup, { error, waits: Boolean(room) && room!.name !== 'ComputeCreditExhausted', room: room?.message,
        stopped: stoppedBy(error) });
      throw error;
    } finally {
      await clearRestoring(this.store, handle.id).catch(() => undefined);
      await told(RESTORE_ENDED_EVENT);
    }
  }

  private async restoreWhereTaskRunsAt(checkpointId: string, handle: WorldHandle): Promise<WorldHandle> {
    const target = await taskProvider(this.store, handle.id);
    if (!target && this.router) {
      const routed = await this.restoreRouted(checkpointId, handle);
      if (routed) return routed;
    }
    if (!target || target === handle.kind) {
      await this.assertWithinCeiling(checkpointId, handle.id, handle.kind);
      return this.restore(checkpointId, handle.kind);
    }
    const event = (type: string, payload: Record<string, unknown>) => this.store.appendEvent({ taskId: handle.id, type, ts: Date.now(),
      payload: { from: handle.kind, to: target, checkpointId, ...payload } });
    try {
      // A move dearer than the task's ceiling is refused like a full provider: it stays where it was.
      await this.assertWithinCeiling(checkpointId, handle.id, target);
      const restored = await this.restore(checkpointId, target as WorldKind);
      await event('world.moved', { generation: restored.generation });
      await this.addNotice(handle.id, `This task moved to ${providerLabel(target)}. You are on a new machine with the same files your `
        + 'repositories track, the same uncommitted changes and the same project data. Git-ignored files (installed dependencies, '
        + 'build output, caches) and running processes did not carry over: reinstall or restart what you need.');
      return restored;
    } catch (error) {
      // It comes back where it was instead: the phase that failed says why.
      await currentSetupLog()?.failPhase(errorFailure(error), { counted: false });
      const reason = (error instanceof Error ? error.message : String(error)).trim().slice(0, 300);
      const task = await this.store.taskMetadataAsync(handle.id);
      let own: Record<string, unknown> = {};
      try { own = { ...normalizeComputer(task?.params?.computer) }; } catch { own = {}; }
      await this.store.patchTaskParams(handle.id, { computer: { ...own, provider: handle.kind } });
      await event('world.move_failed', { error: reason });
      await this.addNotice(handle.id, `This task could not move to ${providerLabel(target)} (${reason}), so it stays on `
        + `${providerLabel(handle.kind)}, restored from its last checkpoint. Its Computer is set back to ${providerLabel(handle.kind)}.`);
      await this.assertWithinCeiling(checkpointId, handle.id, handle.kind);
      return this.restore(checkpointId, handle.kind);
    }
  }

  /** What routing a world restored from `checkpoint` judges: its task's
   * Computer as sized now, and what its project needs of the machine (tavya
   * reached for its data, a disk that holds it). */
  private async routingOf(checkpoint: WorldCheckpoint, taskId: string) {
    const project = await this.store.getProject(checkpoint.projectId);
    if (!project?.organizationId) return undefined;
    const sized = await sizedTaskConfig(this.store, project, taskId);
    const tavyaNeed = await reachesTavya(this.store, checkpoint.projectId);
    const dataNeed = await setupDataNeed(this.store, checkpoint.projectId, checkpointRevisions(checkpoint), this.dataOptions(checkpoint.worldId));
    const more = { ...(tavyaNeed ? { reachesTavya: tavyaNeed } : {}), ...(dataNeed ? { holdsData: dataNeed } : {}) };
    // Auto's sizes (its world's own) never keep it off an account that allows less: that one gives its most.
    const autoNeeds = { ...more, ...(sized.auto ? { auto: sized.auto.dimensions } : {}) };
    return { organizationId: project.organizationId, config: sized.config, more, autoNeeds };
  }

  /**
   * A task whose Computer says "Any" comes back on the cheapest computer that
   * fits and has room (compute-router.ts), not where it ran: a restore builds
   * a new machine from the checkpoint wherever it lands, so the provider it
   * ran on saves nothing, and preferring it kept tasks that once fell over
   * to a dearer provider there for good (CEO #11, 2026-12-12: Agent37 full,
   * Google Cloud at 3.6× its price ever after). So does one whose provider
   * is only inherited (its project's or organization's default) once that
   * provider can never serve its world: it can't reach tavya for the
   * project's data, or hold it. Undefined when the task stays on its provider.
   */
  private async restoreRouted(checkpointId: string, handle: WorldHandle): Promise<WorldHandle | undefined> {
    const checkpoint = await this.store.getWorldCheckpoint(checkpointId);
    const routing = checkpoint ? await this.routingOf(checkpoint, handle.id) : undefined;
    if (!routing) return undefined;
    const { organizationId, config, more, autoNeeds } = routing;
    const gaveWay = isAnyProvider(config.worldProvider) ? undefined : await this.router!.cannotServe(organizationId, handle.kind, more);
    if (!isAnyProvider(config.worldProvider) && !gaveWay) return undefined;
    const route = await this.router!.route(organizationId, config, undefined, { taskId: handle.id, worldId: handle.id }, autoNeeds);
    const { value: restored } = await this.router!.run(organizationId, route,
      (candidate, reason) => this.restore(checkpointId, candidate.provider as WorldKind, { ...ambientActivityHooks(), routed: reason, pick: candidatePick(candidate) })
        .catch(async (error) => {
          // A machine refused for room: the next candidate is tried, in the same phase if it was still picking.
          const log = currentSetupLog();
          if (!capacityCause(error) || log?.phaseKey !== 'pick') await log?.failPhase(errorFailure(error), { counted: !capacityCause(error) });
          throw error;
        }),
      (decision) => this.store.appendEvent({ taskId: handle.id, type: 'world.routed', ts: Date.now(),
        payload: { ...decision, restore: true, from: handle.kind, checkpointId, ...(gaveWay ? { gaveWay: { provider: handle.kind, reason: gaveWay } } : {}) } })
        .then(() => undefined));
    if (restored.kind !== handle.kind) {
      await this.store.appendEvent({ taskId: handle.id, type: 'world.moved', ts: Date.now(),
        payload: { from: handle.kind, to: restored.kind, checkpointId, generation: restored.generation, routed: true } });
      const order = route.candidates.map((candidate) => candidate.provider);
      const was = order.indexOf(handle.kind);
      await this.addNotice(handle.id, `This task now runs on ${providerLabel(restored.kind)} (`
        + (gaveWay ? `${providerLabel(handle.kind)}, its default computer, can't serve it: ${gaveWay}). `
          : `its Computer lets ${BRAND} choose, and ${providerLabel(handle.kind)} `
          + `${was < 0 ? 'no longer fits it' : was > order.indexOf(restored.kind) && !route.candidates[was]!.doubt ? 'costs more' : 'had no room'}). `)
        + 'You are on a new machine with the same files your repositories track, the same uncommitted changes and the same project data. '
        + 'Git-ignored files (installed dependencies, build output, caches) and running processes did not carry over: reinstall or restart what you need.');
    }
    return restored;
  }

  /** A world restored on `provider` (the task's own, not routed) must not
   * cost more an hour than the task's price ceiling (wiki
   * features/compute-routing § Quote): it waits for a machine instead, as
   * on a full provider, until a person raises it. */
  private async assertWithinCeiling(checkpointId: string, taskId: string, provider: string): Promise<void> {
    if (!this.router) return;
    const checkpoint = await this.store.getWorldCheckpoint(checkpointId);
    const project = checkpoint ? await this.store.getProject(checkpoint.projectId) : undefined;
    if (!project?.organizationId) return;
    const sized = await sizedTaskConfig(this.store, project, taskId);
    const config = sized.config;
    if (config.maxPriceMicrosPerHour == null) return;
    const dataNeed = await setupDataNeed(this.store, checkpoint!.projectId, checkpointRevisions(checkpoint!), this.dataOptions(checkpoint!.worldId));
    const above = await this.router.aboveCeiling(project.organizationId, provider, config,
      { ...(dataNeed ? { holdsData: dataNeed } : {}), ...(sized.auto ? { auto: sized.auto.dimensions } : {}) });
    if (above) throw above;
  }

  /** Whether this world's task could run on another account now: its
   * Computer says "Any" and an account other than the world's fits it, has
   * room and is within its max price — as its restore would route it
   * (compute-router.ts). Only looks: it joins no account's queue. */
  async roomElsewhere(handle: WorldHandle): Promise<boolean> {
    return (await this.whereElsewhere(handle)) !== undefined;
  }

  /** The provider `roomElsewhere` would move this world's task to (the
   * cheapest with room), or undefined. */
  async whereElsewhere(handle: WorldHandle): Promise<string | undefined> {
    if (!this.router || await taskProvider(this.store, handle.id)) return undefined;
    const checkpoint = await this.store.latestWorldCheckpoint(handle.id);
    const routing = checkpoint ? await this.routingOf(checkpoint, handle.id) : undefined;
    if (!routing || !isAnyProvider(routing.config.worldProvider)) return undefined;
    const route = await this.router.route(routing.organizationId, routing.config, undefined,
      { taskId: handle.id, worldId: handle.id, peek: true }, routing.autoNeeds);
    return route.candidates.find((candidate) => candidate.provider !== handle.kind && !candidate.doubt)?.provider;
  }

  /**
   * Where this parked world's task would run for at most half of what an
   * hour of it costs the organization where it is (compute-router.ts
   * customerCost: its own account's list price, tavya's at its price), when its
   * Computer says "Any" and that account fits it and has room now; else
   * undefined. A task routed to a dearer provider because the cheapest was
   * full stays there while its world parks and wakes in place; this is what
   * tells the lifecycle sweep to move it back (runners.ts
   * returnToCheaperComputers). Half, not any saving: a move costs a restore
   * and the agent's Git-ignored files, and list prices are estimates, so a
   * small difference never moves a world, nor two prices that swap back and
   * forth. Only looks: it joins no account's queue.
   */
  async cheaperElsewhere(handle: WorldHandle): Promise<{ provider: string; priceMicrosPerHour: number; currentMicrosPerHour: number } | undefined> {
    if (!this.router || await taskProvider(this.store, handle.id)) return undefined;
    const checkpoint = await this.store.latestWorldCheckpoint(handle.id);
    const routing = checkpoint ? await this.routingOf(checkpoint, handle.id) : undefined;
    if (!routing || !isAnyProvider(routing.config.worldProvider)) return undefined;
    const route = await this.router.route(routing.organizationId, routing.config, undefined,
      { taskId: handle.id, worldId: handle.id, peek: true }, routing.autoNeeds);
    const best = route.candidates[0];
    if (!best || best.provider === handle.kind || best.doubt || best.priceMicrosPerHour == null) return undefined;
    const funding = handle.meta?.funding === 'managed' ? 'managed' as const : 'own' as const;
    // An own account set to "Always use first" is the organization's choice of
    // what to pay: never left. One that competes on price is left like any
    // other (#1778; until then no own account ever was), as is one turned off.
    const here = route.candidates.find((candidate) => candidate.provider === handle.kind && candidate.funding === funding);
    if (here?.first) return undefined;
    // Both at what an hour costs the organization (compute-router.ts customerCost).
    const pricing = await this.router.pricing(routing.organizationId);
    const machine = (handle.meta?.machine ?? handle.meta?.computer ?? {}) as { cpu?: number; memoryMb?: number; diskGb?: number };
    const current = customerCost(here ?? { funding, priceMicrosPerHour: listPriceMicrosPerHour(handle.kind, machine) }, pricing);
    const price = customerCost(best, pricing)!;
    if (current == null || price * 2 > current) return undefined;
    return { provider: best.provider, priceMicrosPerHour: price, currentMicrosPerHour: current };
  }

  /** Tell the agent something about its world on its next turn, once. */
  async addNotice(taskId: string, notice: string): Promise<void> {
    // Kept apart from the checkpoint's own notice, which each checkpoint
    // replaces: a later checkpoint must not drop what happened before it.
    const existing = await this.store.kvGet(taskNoticeKey(taskId));
    await this.store.kvSet(taskNoticeKey(taskId), existing ? `${existing}\n\n${notice}` : notice);
  }

  /** What the agent should know about its last checkpoint, once. */
  async takeNotice(taskId: string): Promise<string | undefined> {
    const notices = [];
    for (const key of [taskNoticeKey(taskId), noticeKey(taskId)]) {
      const notice = await this.store.kvGet(key);
      if (notice) { notices.push(notice); await this.store.kvDelete(key); }
    }
    return notices.length ? notices.join('\n\n') : undefined;
  }

  async restore(checkpointId: string, provider?: WorldKind, options?: RestoreOptions): Promise<WorldHandle> {
    const checkpoint = (await this.store.getWorldCheckpoint(checkpointId));
    if (!checkpoint?.filesystemDelta) throw new Error('checkpoint has no portable filesystem delta');
    const filesystemDelta = checkpoint.filesystemDelta;
    // A restore is the recovery: nothing inside it may start another. Its
    // cleanup once opened the world it replaces, found it gone, and so restored
    // it again, each failure nesting one more restore holding one more lease
    // (task #817, 2026-11-04: 23 of its organization's 25 machines in 4 min).
    return this.worlds.withOperation(checkpoint.worldId, () => this.worlds.withoutRecovery(async () => {
    const project = (await this.store.getProject(checkpoint.projectId));
    if (!project?.organizationId) throw new Error('checkpoint project no longer exists');
    // The task's Computer as it is now: a resize requested while the world was
    // away (or the reason it went away) applies to the restored machine.
    // Auto's sizes are the ones its world was given, raised by a bump when it
    // ran out of memory (auto-size.ts): history never resizes a running task.
    const unfitted = await sizedTaskConfig(this.store, project, checkpoint.worldId);
    const selected = provider ?? unfitted.config.worldProvider ?? 'worktree';
    // On the account it comes back on, each size Auto chose is at most what
    // that account allows (a move, or "Any" routing it elsewhere), as createWorld fits it.
    const sized = unfitted.auto && this.router ? fitAutoFill(unfitted, await this.router.limits(project.organizationId, selected)) : unfitted;
    const executionConfig = sized.config;
    // Read (and verify) the manifest before provisioning a billable sandbox.
    const delta = await this.deltaFiles(checkpoint, project.organizationId);
    // A checkpoint must be restorable after its sandbox disappears even when a
    // checkout is not a normal project enrollment (the project wiki is the
    // important example), or when project repository settings change later.
    // New manifests pin their source directly. For manifests written before
    // that field existed, the durable handle still contains the exact checkout
    // list used to create the vanished generation; project config is the final
    // compatibility fallback for still older single-repo handles.
    const previousHandle = (await this.store.currentWorld(checkpoint.worldId)) as WorldHandle | undefined;
    const previousRepos = previousHandle ? worldRepos(previousHandle) : [];
    const previousFor = (repo: WorldCheckpoint['repos'][number], index: number) =>
      repo.checkoutPath === '.' ? previousRepos[index]
        : previousRepos.find((candidate) => candidate.name === repo.checkoutPath) ?? previousRepos[index];
    const sources = (await __asyncCollections.map(checkpoint.repos, async (repo, index) => repo.source ?? (await this.store.getRepository(repo.repositoryId))?.sshUrl ?? (previousFor(repo, index) ? worldRepoSource(previousFor(repo, index)!) : undefined)
      ?? project.config.repos?.[index]));
    if (sources.some((source) => !source)) throw new Error('checkpoint repository enrollment is missing');
    const organizationRepositories = (await this.store.listRepositories(project.organizationId));
    const repositories = (await __asyncCollections.map(checkpoint.repos, async (repo, index) => (await this.store.getRepository(repo.repositoryId))
      ?? organizationRepositories.find((candidate) => sameRepository(candidate.sshUrl, sources[index]!))));
    const remote = this.worlds.get(selected).capabilities?.remote === true;
    // A disk that holds the project data it restores (data-disk.ts), as createWorld asks.
    const revisions = checkpointRevisions(checkpoint);
    const dataNeed = remote ? await setupDataNeed(this.store, checkpoint.projectId, revisions, this.dataOptions(checkpoint.worldId)) : undefined;
    const diskGb = diskHolding(selected, executionConfig.resources?.diskGb, dataNeed?.diskGb);
    const resources = diskGb === executionConfig.resources?.diskGb ? executionConfig.resources : { ...executionConfig.resources, diskGb };
    const environment = (await selectProjectEnvironment(this.store, checkpoint.projectId, selected,
      executionConfig.environment, checkpoint.environment, resources));
    const primary = checkpoint.repos[0];
    // An idle checkpoint may never have published its task refs, which a fresh
    // remote clone cannot fetch: provision it from base, then check out each
    // captured commit (LT-8). Host checkouts already share the task's refs, and
    // two checkouts of one repository need their distinct branches (WD-11).
    const pinnedHeads = !sharesHostRefDatabase(selected)
      && checkpoint.repos.every(repo => /^[0-9a-f]{40,64}$/i.test(repo.headSha ?? ''));
    const linked = (await this.store.listProjectRepositories(checkpoint.projectId));
    const repositoryBranches = Object.fromEntries(checkpoint.repos.map((repo, index) => {
      const source = sources[index]!;
      const previous = previousFor(repo, index);
      const enrolled = linked.find((candidate) => sameRepository(candidate.repository.sshUrl, source));
      const base = repo.base ?? previous?.base ?? enrolled?.baseBranch
        ?? enrolled?.repository.defaultBranch ?? project.config.defaultBase ?? 'main';
      return [source, { base, target: repo.target ?? previous?.target ?? enrolled?.targetBranch ?? base }];
    }));
    // A repository tavya hosts is cloned with a read grant of its own, at the public address its `tavya:` URL means.
    let hostedGitBase: string | undefined;
    const credentialEntries = await Promise.all(repositories.flatMap((repository, index) => !repository ? []
      : isHostedRepository(repository)
        ? [hostedCloneCredential(repository).then(({ token, base }) => { hostedGitBase = base; return [sources[index]!, token] as const; })]
        : this.githubApp ? [this.githubApp.repositoryCloneToken(repository).then((token) => [sources[index]!, token] as const)] : []));
    const cloneCredentials = credentialEntries.length ? Object.fromEntries(credentialEntries) : undefined;
    // Restoring PROVISIONS A REAL SANDBOX, so it must pass through the same
    // durable admission as createWorld (activities/core.ts): the runner lease is
    // what enforces the organization/project `monthlyBudgetMicros`, what produces
    // the `world.active` usage row cost attribution reads, and — via
    // `meta.worldLeaseId` — what `destroyWorld` later releases. Restore is reached
    // from the registry recovery handler (main.ts) and the hibernation wake, i.e.
    // exactly when a world is silently re-provisioned, so without this a
    // provider-billed sandbox was invisible to karmax and its capacity was never
    // returned. Local providers are unmetered and take no lease, matching
    // createWorld's `remote &&` guard.
    //
    // The lease acquisition polls until the pool has room, so it MUST carry the
    // caller's cancellation signal and heartbeat, exactly as the two call sites in
    // activities/core.ts do. Without the heartbeat a saturated pool blocks past the
    // activity heartbeat timeout; without the signal the killed activity strands a
    // `queued` lease row that nothing ever releases, permanently eating capacity.
    const hooks = options ?? ambientActivityHooks();
    // After the generation it replaces, which may be newer than the checkpoint
    // (task #552: a resize restored generation 1's checkpoint as generation 2,
    // which vanished uncheckpointed; restoring it again as "2" was refused).
    const generation = Math.max(checkpoint.generation, previousHandle?.generation ?? 0) + 1;
    const previousLeaseId = previousHandle?.meta?.worldLeaseId;
    if (remote && typeof previousLeaseId === 'string') {
      const previousLease = await this.store.worldLease(previousLeaseId);
      if (previousLease?.worldId === checkpoint.worldId && previousLease.taskId === checkpoint.worldId)
        await this.runners.release(previousLeaseId, previousHandle!.provider ?? previousHandle!.kind);
    }
    const pick = options?.pick ?? `${providerLabel(selected)} · ${describeMachine(machineShape({ resources }))}`;
    await setupPhase('pick', 'Picking a computer', pick);
    const acquired = remote
      ? await this.runners.acquire({ project, taskId: checkpoint.worldId, worldId: checkpoint.worldId,
        provider: selected, priority: Number((await this.store.getTask(checkpoint.worldId))?.params.priority ?? 0),
        resources,
        signal: hooks.signal, heartbeat: hooks.heartbeat, waitUntil: hooks.waitUntil ?? ambientActivityHooks().waitUntil })
      : undefined;
    // Admitted: what it picked, not the wait it had.
    await setupPhase('pick', 'Picking a computer', pick);
    currentSetupLog()?.hide(...Object.values(cloneCredentials ?? {}));
    let world: World;
    try {
      await setupPhase('start', 'Starting the computer');
      // Recovery is a new provider allocation, just like createWorld: tenant
      // identity selects the organization-owned credential, while generation
      // keeps the provider's idempotency lookup away from the vanished sandbox.
      world = await this.worlds.create(selected, { taskId: checkpoint.worldId,
        generation, organizationId: project.organizationId,
        repos: sources as string[],
        ...(checkpoint.repos.some(repo => repo.checkoutPath !== '.') ? { layout: 'nested' } : {}),
        copySources: checkpoint.repos.map((repo, index) => repo.localPath ?? previousFor(repo, index)?.localPath),
        checkouts: checkpoint.repos.map((repo, index) => ({
          name: repo.checkoutPath === '.' ? previousFor(repo, index)?.name ?? 'repo' : repo.checkoutPath,
          branch: pinnedHeads ? undefined : repo.branch, base: repo.base ?? previousFor(repo, index)?.base ?? project.config.defaultBase ?? 'main',
          target: repo.target ?? previousFor(repo, index)?.target,
          sourceAuthority: repo.sourceAuthority ?? previousFor(repo, index)?.sourceAuthority,
          gitIdentity: repo.gitIdentity,
        })), base: project.config.defaultBase ?? 'main', target: project.config.defaultTarget,
        branch: pinnedHeads ? undefined : primary?.branch, ...(cloneCredentials ? { gitCredentials: { httpsTokens: cloneCredentials, ...(hostedGitBase ? { hostedGitBase } : {}) } } : {}),
        ...(Object.keys(repositoryBranches).length ? { repositoryBranches } : {}),
        network: executionConfig.network, environment: environment.environment, resources });
    } catch (error) {
      if (acquired) (await this.runners.release(acquired.leaseId, selected));
      throw error;
    }
    try {
      for (const [index, restoredRepo] of worldRepos(world.handle).entries()) {
        const manifestRepo = checkpoint.repos[index];
        const previous = manifestRepo ? previousFor(manifestRepo, index) : undefined;
        // An idle checkpoint at the provisioned base need not publish a task ref.
        // Clone normally, then restore the exact captured commit before its delta.
        if (pinnedHeads && manifestRepo) {
          const lost = await checkoutPinnedHead(world, restoredRepo.root, manifestRepo.branch, manifestRepo.headSha!);
          if (lost) world.handle.warnings = [...(world.handle.warnings ?? []), `Commit ${manifestRepo.headSha!.slice(0, 12)} of `
            + `${manifestRepo.checkoutPath === '.' ? 'the repository' : manifestRepo.checkoutPath} was never saved to its remote, so it `
            + `could not be restored: ${manifestRepo.branch} starts from ${lost} here, with this checkpoint's uncommitted files on top. `
            + 'Commits made after its last successful push are lost; redo them if they mattered.'];
          restoredRepo.branch = manifestRepo.branch;
          // The provisioned commit carries over. A checkpoint that does not
          // know it (or saved a base's name) restores a world provisioned from
          // the commit it restored; this clone's own base is newer than the
          // branch and would refuse its publication.
          const restoredHead = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: restoredRepo.root });
          restoredRepo.baseSha = recordedBase(manifestRepo)
            ?? (restoredHead.code === 0 ? restoredHead.stdout.trim() : undefined);
          if (!restoredRepo.baseSha) delete restoredRepo.baseSha;
        }
        const role = manifestRepo?.role ?? previous?.role;
        if (role) restoredRepo.role = role;
        const targetPinned = manifestRepo?.targetPinned ?? previous?.targetPinned;
        if (targetPinned !== undefined) restoredRepo.targetPinned = targetPinned;
        // That a requested branch was missing stays known after the restore
        // that no longer meets it, so the checkout keeps off it (worldRepoTarget).
        const adjustment = restoredRepo.branchAdjustment ?? previous?.branchAdjustment;
        if (adjustment) restoredRepo.branchAdjustment = adjustment;
      }
      if (pinnedHeads && primary) world.handle.branch = primary.branch;
      const developmentRepos = worldRepos(world.handle).filter((repo) => repo.role !== 'project-wiki');
      // A world that kept its root as the working directory while it had a
      // nested checkout (it began without repositories) keeps it there.
      const rootWorkdir = previousHandle?.workdir !== undefined && previousHandle.workdir === previousHandle.root;
      world.handle.workdir = developmentRepos.length === 1 && !rootWorkdir ? developmentRepos[0]!.root : world.handle.root;
      if (this.resources) {
        world.handle = await this.resources.materialize(checkpoint.projectId, checkpoint.worldId, world,
          generation, revisions);
      }
      await setupPhase('files', 'Restoring its files');
      const writes: Array<[string, RestoredFile]> = [];
      for await (const file of delta) {
        // `repo: ''` is a file outside every checkout, relative to the world root.
        const checkout = file.repo === '' ? undefined
          : checkpoint.repos.find(repo => repo.checkoutPath === file.repo) ?? checkpoint.repos[0];
        const relative = checkout && checkout.checkoutPath !== '.' ? `${checkout.checkoutPath}/${file.path}` : file.path;
        if (file.deleted) {
          const removed = await world.exec('rm', ['-f', '--', file.path], { cwd: worldRepos(world.handle).find((repo) => repo.name === file.repo)?.root });
          if (removed.code !== 0) throw new Error(`could not restore deletion: ${file.path}`);
        }
        else writes.push([relative, file]);
      }
      await writeDeltaFiles(world, writes);
      for (const [index, manifestRepo] of checkpoint.repos.entries()) {
        const restoredRepo = worldRepos(world.handle)[index];
        if (!manifestRepo.agentBranches?.length || !restoredRepo) continue;
        const lost = await restoreAgentBranches(world, restoredRepo, manifestRepo.agentBranches, manifestRepo.agentBundle);
        if (lost.length) world.handle.warnings = [...(world.handle.warnings ?? []), agentBranchesLost(lost)];
      }
      const runtime = await activateProjectRuntime({ world, store: this.store, projectId: checkpoint.projectId,
        taskId: checkpoint.worldId, selection: environment, resources: this.resources,
        services: checkpoint.services, runSetupIfUnbuilt: true });
      world.handle = runtime.handle;
      if (runtime.warnings.length)
        world.handle.warnings = [...(world.handle.warnings ?? []), ...runtime.warnings];
      // Stamped exactly as createWorld does, so `destroyWorld` finds the lease to
      // release and the world's cost is attributed to the right pool.
      if (acquired) world.handle.meta = { ...world.handle.meta, worldLeaseId: acquired.leaseId };
      if (remote) world.handle.meta = { ...world.handle.meta, computer: machineShape(executionConfig) };
      if (remote && sized.auto) world.handle.meta = { ...world.handle.meta, autoSize: sized.auto };
      if (options?.routed) world.handle.meta = { ...world.handle.meta, routed: options.routed };
      const registered = (await this.store.registerWorld({ ...world.handle, checkpointId }, checkpoint.projectId,
        { runnerPoolId: acquired?.runnerPoolId ?? checkpoint.runnerPoolId,
          environmentDigest: environment.digest ?? checkpoint.environmentDigest })) as WorldHandle;
      world.handle = registered;
      // What the new machine could not give (Daytona at a smaller snapshot than
      // asked, a setup step that failed) is said, as createWorld says it.
      for (const warning of registered.warnings ?? [])
        await this.store.appendEvent({ taskId: checkpoint.worldId, type: 'world.warning', ts: Date.now(), payload: { warning } });
      if (registered.warnings?.length) await this.addNotice(checkpoint.worldId, registered.warnings.join('\n\n'));
      return registered;
    } catch (error) {
      await this.resources?.release(world.handle, world).catch(() => undefined);
      await destroyWorldServices(checkpoint.worldId).catch(() => undefined);
      await world.destroy().catch(() => undefined);
      if (acquired) (await this.runners.release(acquired.leaseId, selected));
      throw error;
    }
    }));
  }

  /** Apply saved work to a freshly provisioned, independent task. Never registers
   * a new generation of the source world or reuses its branches/resource leases. */
  async applyFork(checkpointId: string, world: World, projectId: string,
    options: { signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted();
    const checkpoint = (await this.store.getWorldCheckpoint(checkpointId));
    if (!checkpoint?.filesystemDelta || checkpoint.projectId !== projectId)
      throw new Error('fork checkpoint is unavailable in this project');
    if (checkpoint.worldId === world.handle.id) throw new Error('fork requires an independent world');
    const organizationId = (await this.store.getProject(projectId))?.organizationId;
    if (!organizationId) throw new Error('fork checkpoint project no longer exists');
    const files: RestoredFile[] = [];
    for await (const file of await this.deltaFiles(checkpoint, organizationId)) files.push(file);
    const destinations = new Map<string, WorldRepo>();
    for (const repo of checkpoint.repos) {
      options.signal?.throwIfAborted();
      let destination = worldRepos(world.handle).find((candidate) =>
        repo.source && sameRepository(worldRepoSource(candidate), repo.source)
        && (repo.checkoutPath === '.' || candidate.name === repo.checkoutPath));
      if (!destination && repo.headSha && repo.checkoutPath !== '.' && world.addCheckout) {
        const from = worldRepos(world.handle).find(candidate => repo.source && sameRepository(worldRepoSource(candidate), repo.source));
        if (from) {
          world.handle = await world.addCheckout({ name: repo.checkoutPath, from: from.name,
            base: repo.headSha, target: repo.target });
          destination = worldRepos(world.handle).find(candidate => candidate.name === repo.checkoutPath);
          if (destination) {
            destination.base = repo.branch;
            destination.role = repo.role;
            destination.targetPinned = repo.targetPinned;
            destination.sourceAuthority = repo.sourceAuthority ?? from.sourceAuthority;
          }
        }
      }
      if (!destination || !repo.headSha) throw new Error(`fork checkout is unavailable: ${repo.checkoutPath}`);
      if (destination.branch === repo.branch) throw new Error('fork cannot reuse a source branch');
      const reset = await world.exec('git', ['reset', '--hard', repo.headSha], { cwd: destination.root });
      if (reset.code !== 0) throw new Error(`fork commit ${repo.headSha} is unavailable: ${reset.stderr}`);
      destination.baseSha = repo.headSha;
      destinations.set(repo.checkoutPath === '.' ? worldRepos(world.handle)[0]!.name : repo.checkoutPath, destination);
      // Single-repo legacy deltas store the checkout name even though the manifest says '.'.
      if (checkpoint.repos.length === 1) for (const file of files) if (file.repo !== '') destinations.set(file.repo, destination);
    }
    const writes: Array<[string, RestoredFile]> = [];
    for (const file of files) {
      options.signal?.throwIfAborted();
      const repo = destinations.get(file.repo);
      // Outside every checkout: relative to the world root.
      const plain = file.repo === '';
      if ((!repo && !plain) || !safeDeltaPath(file.path)) throw new Error('invalid fork delta path');
      const relative = repo && repo.root !== world.handle.root ? `${repo.name}/${file.path}` : file.path;
      if (file.deleted) {
        const removed = await world.exec('rm', ['-f', '--', file.path], { cwd: repo?.root ?? world.handle.root });
        if (removed.code !== 0) throw new Error(`could not restore deletion: ${file.path}`);
      } else writes.push([relative, file]);
    }
    await writeDeltaFiles(world, writes, options.signal);
    options.signal?.throwIfAborted();
    // Concurrent agents' unlanded work, on the fork's own branches.
    for (const repo of checkpoint.repos) {
      const destination = destinations.get(repo.checkoutPath === '.' ? worldRepos(world.handle)[0]!.name : repo.checkoutPath);
      if (!repo.agentBranches?.length || !destination) continue;
      const lost = await restoreAgentBranches(world, destination, repo.agentBranches, repo.agentBundle);
      if (lost.length) world.handle.warnings = [...(world.handle.warnings ?? []), agentBranchesLost(lost)];
    }
  }

  /** A checkpoint's files in order, chunked or legacy. Each file's bytes are
   * fetched only when written, so a restore holds one chunk at a time. */
  private async deltaFiles(checkpoint: WorldCheckpoint, organizationId: string): Promise<AsyncIterable<RestoredFile>> {
    const filesystemDelta = checkpoint.filesystemDelta!;
    if (filesystemDelta.format === 2) {
      // Opening it here verifies the manifest before the caller does any work.
      const entries = this.chunks.entries(checkpoint, organizationId, await this.chunks.manifest(checkpoint, organizationId));
      return (async function* () {
        for await (const entry of entries) {
          if ('deleted' in entry) yield { repo: entry.repo, path: entry.path, deleted: true };
          else if ('link' in entry) yield { repo: entry.repo, path: entry.path, link: entry.link };
          else yield { repo: entry.repo, path: entry.path, content: entry.content!, ...('executable' in entry && entry.executable ? { executable: true } : {}) };
        }
      })();
    }
    if (filesystemDelta.bytes > MAX_CHECKPOINT_JSON_BYTES) throw new Error('checkpoint object size limit exceeded');
    const encrypted = await this.objects.get(filesystemDelta.objectKey);
    if (sha256(encrypted) !== filesystemDelta.sha256) throw new Error('checkpoint object hash mismatch');
    const delta = JSON.parse((await gunzip(await this.decrypt(encrypted), { maxOutputLength: MAX_CHECKPOINT_JSON_BYTES })).toString('utf8')) as PortableDelta;
    if (delta.version !== 1) throw new Error('unsupported checkpoint delta version');
    return (async function* () {
      for (const file of delta.files) {
        if (file.deleted) yield { repo: file.repo, path: file.path, deleted: true };
        else if (file.symlink) yield { repo: file.repo, path: file.path, link: file.data ?? '' };
        else {
          const data = Buffer.from(file.data ?? '', 'base64');
          yield { repo: file.repo, path: file.path, content: async function* () { yield data; } };
        }
      }
    })();
  }

  private async key(): Promise<Buffer> {
    if (!await this.broker.hasHandle(CHECKPOINT_KEY_HANDLE))
      await this.broker.ensureHandle(CHECKPOINT_KEY_HANDLE, crypto.randomBytes(32).toString('base64'), INSTALLATION_SCOPE);
    return Buffer.from(await this.broker.resolve(CHECKPOINT_KEY_HANDLE, { caps: [`use-credential:${CHECKPOINT_KEY_HANDLE}`] }), 'base64');
  }

  private async decrypt(blob: Buffer): Promise<Buffer> {
    if (blob.subarray(0, 4).toString() !== 'KMX1') throw new Error('invalid checkpoint envelope');
    const decipher = crypto.createDecipheriv('aes-256-gcm', await this.key(), blob.subarray(4, 16));
    decipher.setAuthTag(blob.subarray(16, 32));
    return Buffer.concat([decipher.update(blob.subarray(32)), decipher.final()]);
  }
}

/** One file to put back: deleted, a link (`link` is its base64 target) or bytes. */
interface RestoredFile { repo: string; path: string; deleted?: true; link?: string; executable?: true; content?: () => AsyncIterable<Buffer> }

const noticeKey = (taskId: string) => `checkpoint-notice:${taskId}`;

function agentBranchesLost(branches: string[]): string {
  return `Unlanded work of called-in agents could not be restored: ${branches.join(', ')}. Their branches start again from the task's branch.`;
}
const taskNoticeKey = (taskId: string) => `task-notice:${taskId}`;

function refusalNotice(error: CheckpointRefusedError): string {
  const files = error.files.map(file => `- ${file.path}${file.bytes !== undefined ? ` (${formatBytes(file.bytes)})` : ''}${file.reason ? ` — ${file.reason}` : ''}`);
  return [`Your uncommitted work could not be checkpointed: ${error.message}.`,
    ...(files.length ? ['', ...files, ''] : []),
    'Until it can be, this task\'s sandbox cannot hibernate and its uncommitted work exists only there. Commit what belongs in the repository, add generated or downloaded files to .gitignore, or move large data out of the task world (for example into a project resource).'].join('\n');
}

function overQuotaNotice(over: { retainedBytes: number; quotaBytes: number; largest: Array<{ path: string; bytes: number }> }): string {
  return [`Your organization's storage is over its quota (${formatBytes(over.retainedBytes)} of ${formatBytes(over.quotaBytes)}). This checkpoint was kept, but new uploads are refused until data is deleted or storage is added in Plan & billing. Largest uncommitted files:`,
    ...over.largest.map(file => `- ${file.path} (${formatBytes(file.bytes)})`),
    'Commit what belongs in the repository, add generated or downloaded files to .gitignore, or delete what is no longer needed.'].join('\n');
}

function omittedNotice(omitted: Array<{ path: string; reason: string }>): string {
  return ['These paths were left out of the last checkpoint because they have no portable contents, so they would be lost if the sandbox is lost:',
    ...omitted.slice(0, 20).map(file => `- ${file.path} — ${file.reason}`),
    'Commit their contents, or move them out of the task world if they matter.'].join('\n');
}

// Replaces whatever is at the path; the target bytes are never resolved.
const SYMLINK = `const fs = require('node:fs'), path = require('node:path');
const [target, file] = process.argv.slice(1);
fs.rmSync(file, { recursive: true, force: true });
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.symlinkSync(Buffer.from(target, 'base64'), file);`;

// Removes only links, never following them, so a regular file is not written
// through a tracked link the task turned into a file.
const UNLINK = `const fs = require('node:fs');
for (const file of JSON.parse(process.argv[1])) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
  if (stat.isSymbolicLink()) fs.unlinkSync(file);
}`;

// Adds execute permission wherever read permission is set, like `chmod +x`.
const EXECUTABLE = `const fs = require('node:fs');
for (const file of JSON.parse(process.argv[1])) {
  const stat = fs.lstatSync(file);
  if (stat.isFile()) fs.chmodSync(file, stat.mode | ((stat.mode & 0o444) >> 2));
}`;

async function batchedExec(world: World, script: string, paths: string[], signal?: AbortSignal): Promise<void> {
  for (let index = 0; index < paths.length;) {
    const batch: string[] = [];
    let names = 0;
    while (index < paths.length && (!batch.length || (batch.length < 128 && names + paths[index]!.length <= 8192))) {
      names += paths[index]!.length; batch.push(paths[index++]!);
    }
    signal?.throwIfAborted();
    const result = await world.exec('node', ['-e', script, JSON.stringify(batch)], { cwd: world.handle.root });
    if (result.code !== 0) throw new Error(`could not restore checkpoint files: ${result.stderr}`);
  }
}

/** Deletions are already applied. One bounded exec per batch replaces links at
 * regular-file paths before any content is written (WD-33). A file streams in
 * chunk by chunk, appended in place. */
async function writeDeltaFiles(world: World, writes: Array<[string, RestoredFile]>, signal?: AbortSignal): Promise<void> {
  await batchedExec(world, UNLINK, writes.flatMap(([relative, file]) => file.link !== undefined ? [] : [relative]), signal);
  let compress: boolean | undefined;
  for (const [relative, file] of writes) {
    signal?.throwIfAborted();
    if (file.link !== undefined) {
      const linked = await world.exec('node', ['-e', SYMLINK, file.link, relative], { cwd: world.handle.root });
      if (linked.code !== 0) throw new Error(`could not restore link: ${file.path}`);
      continue;
    }
    let offset = 0;
    for await (const data of file.content!()) {
      if (compress === undefined && data.length >= 256 * 1024) compress = world.handle.kind === 'e2b'
        && (await world.exec('bash', ['-lc', 'command -v gzip >/dev/null'], { cwd: world.handle.root })).code === 0;
      await transferResourceChunk(world, relative, data, offset, { compress, signal });
      offset += data.length;
    }
  }
  await batchedExec(world, EXECUTABLE, writes.flatMap(([relative, file]) => file.executable ? [relative] : []), signal);
}

function parseStatus(value: string): Array<{ path: string; deleted: boolean }> {
  const parts = value.split('\0').filter(Boolean);
  const out: Array<{ path: string; deleted: boolean }> = [];
  for (let i = 0; i < parts.length; i++) {
    const row = parts[i]!;
    const status = row.slice(0, 2);
    const path = row.slice(3);
    const original = status.includes('R') || status.includes('C') ? parts[++i] : undefined;
    if (status.includes('R') && safeDeltaPath(original)) out.push({ path: original!, deleted: true });
    if (safeDeltaPath(path)) out.push({ path, deleted: status.includes('D') });
  }
  return out;
}

/** Root-relative paths of every file and link outside the world's checkouts.
 * A world whose root is itself a checkout has none; a narrowed view (one pull
 * request, or the checkouts a proposal still covers) is not the whole world. */
async function filesOutsideCheckouts(world: World): Promise<string[]> {
  const repos = worldRepos(world.handle);
  if (!repos.length) return world.listFiles();
  const root = world.handle.root;
  if (isPullRequestView(world.handle) || proposalCheckouts(world.handle)
    || repos.some((repo) => repo.root === root || !repo.root.startsWith(`${root}/`))) return [];
  const pruned = repos.map((repo) => `./${path.posix.relative(root, repo.root)}`);
  const listed = await world.exec('find', ['.', '(', '-name', '.git', '-o', '-name', PLATFORM_DIR, ...pruned.flatMap((entry) => ['-o', '-path', entry]), ')',
    '-prune', '-o', '(', '-type', 'f', '-o', '-type', 'l', ')', '-print0'], { cwd: root, timeoutMs: 120_000 });
  if (listed.code !== 0) throw new Error(`could not list the files beside the checkouts: ${listed.stderr || listed.stdout}`);
  return listed.stdout.split('\0').filter(Boolean).map((entry) => entry.replace(/^\.\//, ''));
}

function safeDeltaPath(value: string | undefined): value is string {
  return Boolean(value && !value.split('/').includes('..') && !value.startsWith('/'));
}

function sha256(value: Buffer): string { return crypto.createHash('sha256').update(value).digest('hex'); }

/** Check out a checkpoint's commit on its branch. A commit its remote never
 * received (a refused push, then hibernation: task #817) cannot come back:
 * the branch then starts from what the remote has of it, else from where the
 * clone is, and the place it started from is returned. Failing instead left
 * the world unrestorable for good. */
async function checkoutPinnedHead(world: World, root: string, branch: string, headSha: string): Promise<string | undefined> {
  const exact = () => world.exec('git', ['checkout', '-B', branch, headSha], { cwd: root });
  if ((await exact()).code === 0) return undefined;
  if ((await world.exec('git', ['fetch', '-q', 'origin', headSha], { cwd: root })).code === 0 && (await exact()).code === 0) return undefined;
  const remote = `refs/remotes/origin/${branch}`;
  await world.exec('git', ['fetch', '-q', 'origin', `+refs/heads/${branch}:${remote}`], { cwd: root });
  if ((await world.exec('git', ['checkout', '-B', branch, remote], { cwd: root })).code === 0) return `origin/${branch}`;
  const here = await world.exec('git', ['checkout', '-B', branch], { cwd: root });
  if (here.code !== 0) throw new Error(`checkpoint commit ${headSha} is unavailable and ${branch} cannot be recreated: ${here.stderr}`);
  return 'its base';
}

/** A refusal a smaller disk could end: an account with no room for it, none
 * within the task's price limit, or none whose disks are that big. Not an
 * outage, spent credit or a full concurrency budget. */
function diskSizeMayBeWhy(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 8; cause = (cause as { cause?: unknown }).cause, depth++) {
    const name = (cause as { name?: string }).name;
    if (name === 'ProviderCapacityFull' || name === 'ComputeAboveCeiling' || name === 'ComputerUnfit') return true;
    if (name === 'ManagedComputeBusy' || name === 'ComputeCreditExhausted' || name === 'MachineQueued') return false;
    if (String((cause as { message?: string }).message ?? '').startsWith('No computer this organization can use fits this task')) return true;
  }
  return false;
}
