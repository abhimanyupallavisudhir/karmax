import { setupWait } from './setup-log.js';
import { WorldBusy } from './shared-coordination.js';
import { ComputerInUse, RELEASE_REQUEST_PREFIX, ReleaseNotApplicable, releaseRequestKey, releaseRequested } from './release-request.js';
import { reportError } from '../platform/error-reports.js';
import { branchUnpublished, checkpointStale } from './checkpoint-staleness.js';
import { leavesWorldIdle, lifecyclePublication } from '../domain/view-publication.js';
import { pullRequestOf } from '../domain/pull-requests.js';
import type { SweptParkStarter } from '../temporal/swept-park.js';
import * as __asyncCollections from '../util/async-collections.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { newId } from '../util/id.js';
import type { Store } from '../store/db.js';
import type { Project, RunnerPool, TaskView, WorldHandleRef } from '../domain/types.js';
import type { ProviderSandboxRef, WorldHandle } from './types.js';
import { ANY_PROVIDER, LOCAL_WORLD_KINDS, describeMachine, isAnyProvider, machineShape, sameMachine, type MachineShape } from '../domain/computer.js';
import { assertComputerFits, providerLabel, type AccountPool, type ComputerLimits } from '../domain/computer-limits.js';
import { accountRoom } from './account-room.js';
import { ProviderCapacityFull } from '../agent/limits.js';
import { settleDiskSetting, settledDiskLine, type SettledDisk } from './disk-settle.js';
import { BRAND } from '../domain/brand.js';
import { isOutOfDiskEscalation } from '../domain/escalation.js';
import type { WorldRegistry } from './registry.js';
import type { WorldCheckpointService } from './checkpoint.js';
import type { ObjectStore } from '../store/objects.js';
import { expireConversationExports } from '../store/conversation-exports.js';
import { DeferredDeleteObjectStore } from '../store/deferred-delete.js';
import { taskEnded } from './task-ended.js';
import { taskProvider } from './task-provider.js';
import { sizedTaskConfig } from './auto-size.js';
import { assertComputeCredit, assertManagedRoom } from './managed-compute.js';
import { MANAGED_COMPUTE, worldAccountLimits } from './connections.js';
import { isKeyRefused } from './provider-errors.js';
import { clearSaveFailure, growForSave, saveFailure, stopAfterFailedSave, type SaveFailureDeps } from './save-failure.js';
import { WAKE_RELOCATE_AFTER_MS, wakeFullKey } from './compute-queue.js';
import { MACHINE_WAIT_EVENT, MachineQueued, forgetPlace, keepPlace, keptPlace, machineWaits, type MachineWait } from './machine-wait.js';

/** How often a queued lease re-reads its place, to tell live pages when it moves up. */
const PLACE_CHECK_MS = 10_000;

/** What a machine of this config takes from its account's budget. */
const roomShape = (config: Parameters<typeof machineShape>[0]): { cpu?: number; diskGb?: number } => {
  const shape = machineShape(config);
  return { ...(shape.cpu !== undefined ? { cpu: shape.cpu } : {}), ...(shape.diskGb !== undefined ? { diskGb: shape.diskGb } : {}) };
};

const fits = (shape: MachineShape, limits: ComputerLimits): boolean => {
  try { assertComputerFits(shape, limits, ''); return true; } catch { return false; }
};

/** What the runner service needs to know about managed compute
 * (WorldProviderConnectionService). */
export interface ManagedComputeAccounts {
  funding(organizationId: string | undefined, provider: string): Promise<'managed' | 'own' | undefined>;
  managedConnections(): Promise<Array<{ provider: string; config: { share?: number }; limits: { pool?: AccountPool } }>>;
  /** What a computer on the account the organization runs `provider` on may be, and the account's budget. */
  limits?(organizationId: string | undefined, provider: string): Promise<{ pool?: AccountPool }>;
}

// Private/explicit pools retain physical resource totals. Hosted customer-owned
// pools ignore these totals and derive active worlds from plan concurrency.
const DEFAULT_CAPACITY = { activeWorlds: 20, cpu: 40, memoryMb: 81_920, gpu: 0 };
const STALE_PARKED_LEASE_MS = 2 * 60_000;
/** The disk size a world's own account refused (WorldLifecycleManager.noteRefused). */
const refusedKey = (worldId: string) => `disk-refused:${worldId}`;
/** How long Free computer waits to answer with its result before it answers `freeing`. */
export const RELEASE_ANSWER_MS = 15_000;
type ReleaseOutcome = { state: 'hibernated' | 'released' } | { pending: string } | { error: string };
/** Providers whose own control plane reports billable time (`listUsageEvents`):
 * a runner lease there only reserves capacity, and billing it too would charge twice. */
export const PROVIDER_METERED = new Set(['e2b', 'fly', 'hetzner', 'aws', 'gcp', 'agent37']);

/** The account a world was made on, as its sealed reference records it (connections.ts fundingRef). */
export function worldFunding(world: { meta?: Record<string, unknown> }): 'own' | 'managed' {
  return world.meta?.funding === 'managed' ? 'managed' : 'own';
}

/** Durable admission and cost attribution for execution-plane capacity. The DB
 * queue is the source of truth, so a waiting activity can restart on any worker. */
export class RunnerPoolService {
  constructor(private store: Store, private managed?: ManagedComputeAccounts) {}

  /** `funding`: the account an existing world runs on (its sealed
   * `meta.funding`, worldFunding); left out, the one a new world would get. */
  async ensureDefaultPool(project: Project, provider: string, funding?: 'own' | 'managed'): Promise<RunnerPool> {
    const organizationId = project.organizationId!;
    const requested = (await this.store.effectiveProjectConfig(project)).runnerPoolId;
    if (requested) {
      const pool = (await this.store.getRunnerPool(requested));
      if (!pool || pool.organizationId !== organizationId || !pool.enabled) throw new Error('configured runner pool is unavailable');
      if (pool.provider !== provider) throw new Error(`configured runner pool uses ${pool.provider}, not ${provider}`);
      return pool;
    }
    const remote = !LOCAL_WORLD_KINDS.includes(provider);
    const hostedActiveWorlds = remote && this.store.hosted
      ? (await this.store.getOrganizationUsagePolicy(organizationId)).maxActiveWorlds
      : undefined;
    // Managed compute (the installation's account) has a pool of its own, so
    // its leases are told apart from the organization's own account's: they
    // count toward the installation's concurrency and bill as managed.
    // A world keeps the account it was made on: one on an own account turned
    // off (a Disconnect waiting for it) still wakes on that account, not as
    // tavya's (#1778: it was admitted, counted and held as managed compute).
    if (remote && (funding ?? await this.managed?.funding(organizationId, provider)) === 'managed') {
      const managedId = `${organizationId}:tavya-${provider}`;
      const pool = await this.store.getRunnerPool(managedId);
      const capacity = { ...DEFAULT_CAPACITY, ...(hostedActiveWorlds == null ? {} : { activeWorlds: hostedActiveWorlds }) };
      if (pool && pool.capacity.activeWorlds === capacity.activeWorlds) return pool;
      return this.store.createRunnerPool({ ...pool, id: managedId, organizationId, name: `${provider.toUpperCase()} · managed`,
        provider, mode: 'managed', capacity, enabled: true });
    }
    const id = `${organizationId}:${remote ? `managed-${provider}` : 'local'}`;
    const existing = (await this.store.getRunnerPool(id));
    if (existing) {
      // Older releases named the default remote pool "managed" even though the
      // launch rail is now strictly organization BYOK. The provider connection
      // boundary separately fails closed when that organization has no key.
      if (remote && this.store.hosted && (existing.mode === 'managed'
        || existing.capacity.activeWorlds !== hostedActiveWorlds))
        return (await this.store.createRunnerPool({ ...existing, name: `${provider.toUpperCase()} · organization BYOK`, mode: 'customer',
          capacity: { ...existing.capacity, activeWorlds: hostedActiveWorlds! } }));
      return existing;
    }
    return (await this.store.createRunnerPool({ id, organizationId,
      name: remote ? `${provider.toUpperCase()} · organization BYOK` : 'Local runner', provider,
      // Remote launch credentials are organization-owned by default. Hosted
      // active-world capacity is the plan entitlement, not a second pool product.
      mode: 'customer', capacity: { ...DEFAULT_CAPACITY,
        ...(hostedActiveWorlds == null ? {} : { activeWorlds: hostedActiveWorlds }) }, enabled: true }));
  }

  async acquire(input: { project: Project; taskId: string; worldId: string; provider: string; priority?: number;
    /** The machine's size; by default its task's Computer (the project's
     * default only where the task names none). Waking with the project's
     * asked an account for room for 8 CPUs to wake a 2-CPU world, and was
     * refused there for good (pramana#137). */
    resources?: Project['config']['resources'];
    /** New work (a task's first machine): refused once the organization's
     * managed compute credit is spent. Waking a world to save or publish its
     * work is not. */
    work?: boolean;
    /** The world it runs, when it exists (a wake, a review action, a handoff):
     * the account it is on decides the pool (worldFunding). Left out for a
     * new world, which goes where the organization's connections say now. */
    world?: { meta?: Record<string, unknown> };
    /** Stop waiting at this time (epoch ms) if still queued, with a
     * MachineQueued its workflow shows as a wait for a machine; the place in
     * the queue is kept for the next try (machine-wait.ts). Callers inside an
     * activity pass `leaseWaitDeadline`, so a wait never outlives the activity
     * (2026-11-04: Confirm timed out waking a parked world). */
    waitUntil?: number;
    heartbeat?: () => void; signal?: AbortSignal; pollMs?: number }): Promise<{ leaseId: string; runnerPoolId: string }> {
    if (input.signal?.aborted)
      throw input.signal.reason ?? new Error('runner lease cancelled');
    // Auto's sizes as its world has them (auto-size.ts), so holds and leases count the real machine.
    const taskConfig = (await sizedTaskConfig(this.store, input.project, input.taskId)).config;
    const config = input.resources ? { ...taskConfig, resources: input.resources } : taskConfig;
    const funding = input.world ? worldFunding(input.world) : undefined;
    const pool = (await this.ensureDefaultPool(input.project, input.provider, funding));
    if (pool.mode === 'managed') {
      if (input.work) await assertComputeCredit(this.store, input.project.organizationId!, input.provider, Date.now(),
        { shape: config.resources, taskId: input.taskId });
      const account = (await this.managed?.managedConnections())?.find((value) => value.provider === input.provider);
      if (account) await assertManagedRoom(this.store, input.provider, { pool: account.limits.pool, share: account.config.share },
        input.project.organizationId!, { ...roomShape(config), taskId: input.taskId, worldId: input.worldId });
    } else if (this.managed?.limits && (funding ?? await this.managed.funding(input.project.organizationId, input.provider)) === 'own') {
      // The organization's own account: its budget and its queue (account-room.ts).
      const refusal = await accountRoom(this.store, { provider: input.provider, managed: false,
        pool: (await this.managed.limits(input.project.organizationId, input.provider)).pool },
        { organizationId: input.project.organizationId!, ...roomShape(config), taskId: input.taskId, worldId: input.worldId });
      if (refusal) throw new ProviderCapacityFull(refusal.message);
    }
    const month = monthWindow(Date.now());
    const organizationPolicy = (await this.store.getOrganizationExecutionPolicy(input.project.organizationId!));
    const organizationSpent = (await this.store.usageSummary(input.project.organizationId!, month.from, month.to)).costMicros;
    if (organizationPolicy.monthlyBudgetMicros != null && organizationSpent >= organizationPolicy.monthlyBudgetMicros)
      throw new Error('organization monthly cloud budget is exhausted');
    const projectSpent = (await this.store.usageSummary(input.project.organizationId!, month.from, month.to, input.project.id)).costMicros;
    if (input.project.config.monthlyBudgetMicros != null && projectSpent >= input.project.config.monthlyBudgetMicros)
      throw new Error('project monthly cloud budget is exhausted');
    const kept = await keptPlace(this.store, input.taskId, input.worldId);
    const requested = (await this.store.requestWorldLease({ runnerPoolId: pool.id, organizationId: input.project.organizationId!,
      projectId: input.project.id, taskId: input.taskId, worldId: input.worldId,
      cpu: config.resources?.cpu, memoryMb: config.resources?.memoryMb,
      gpu: config.resources?.gpu, priority: input.priority, ...(kept !== undefined ? { since: kept } : {}) }));
    if (requested.acquired) {
      if (kept !== undefined) await forgetPlace(this.store, input.taskId, input.worldId);
      return { leaseId: requested.id, runnerPoolId: pool.id };
    }
    // Queued: the task says it waits for a machine (machine-wait.ts) until admitted.
    let shown: MachineWait | undefined;
    const show = async (wait: MachineWait | undefined) => {
      if (wait?.ahead === shown?.ahead && Boolean(wait) === Boolean(shown)) return;
      const ended = !wait;
      shown = wait;
      // A setup under way says so in its own steps too (setup-log.ts).
      if (wait) await setupWait('pick', 'Picking a computer', `Waiting for a machine: ${wait.detail}`);
      await this.store.appendEvent({ type: MACHINE_WAIT_EVENT, taskId: input.taskId, ts: Date.now(),
        payload: { projectId: input.project.id, waiting: !ended,
          ...(wait ? { provider: wait.provider, ahead: wait.ahead, detail: wait.detail, runnerPoolId: wait.runnerPoolId } : {}) } }).catch(() => undefined);
    };
    const place = async () => (await machineWaits(this.store).catch(() => undefined))?.get(input.taskId);
    let checked = Date.now();
    await show(await place());
    try {
      for (;;) {
        const lease = (await this.store.worldLease(requested.id));
        if (!lease || lease.state === 'released')
          throw new Error('runner lease was released before admission');
        if (lease.acquiredAt) break;
        if (input.signal?.aborted)
          throw input.signal.reason ?? new Error('runner lease cancelled');
        if (input.waitUntil !== undefined && Date.now() >= input.waitUntil) {
          const wait = await place();
          await keepPlace(this.store, input.taskId, input.worldId, Number(lease.queuedSince ?? lease.createdAt));
          throw new MachineQueued(wait?.detail ?? `Waiting for room in ${pool.name}.`);
        }
        // A heartbeat can throw when Temporal has already timed this activity
        // out. Treat that exactly like cancellation: the retry must not inherit
        // an invisible reservation from an activity that no longer exists.
        input.heartbeat?.();
        await new Promise((resolve) => setTimeout(resolve, Math.max(100, Math.min(input.pollMs ?? 1_000,
          input.waitUntil !== undefined ? Math.max(0, input.waitUntil - Date.now()) : Number.POSITIVE_INFINITY))));
        if (Date.now() - checked >= PLACE_CHECK_MS) { checked = Date.now(); const wait = await place(); if (wait) await show(wait); }
      }
      if (input.signal?.aborted)
        throw input.signal.reason ?? new Error('runner lease cancelled');
      if (kept !== undefined) await forgetPlace(this.store, input.taskId, input.worldId);
      return { leaseId: requested.id, runnerPoolId: pool.id };
    } catch (error) {
      // This reservation has not been published into the durable world handle,
      // so no other lifecycle owner can know to release it. Do not call the
      // billed release path: a failed admission wait never ran a sandbox.
      (await this.store.releaseWorldLease(requested.id));
      throw error;
    } finally {
      await show(undefined);
    }
  }

  async release(leaseId: string, provider: string): Promise<void> {
    const lease = (await this.store.worldLease(leaseId));
    if (!lease || lease.state === 'released') return;
    const billedProvider = (await this.store.getRunnerPool(lease.runnerPoolId))?.provider ?? provider;
    const endedAt = Date.now();
    (await this.store.releaseWorldLease(leaseId));
    const startedAt = Number(lease.acquiredAt ?? lease.createdAt);
    const seconds = Math.max(0, (endedAt - startedAt) / 1000);
    // E2B runner leases reserve concurrency; they are not billing intervals.
    // Its sandboxes auto-pause independently and report exact executions through
    // lifecycle events, reconciled by WorldLifecycleManager below; Fly and
    // Hetzner report their machines' runs and volumes the same way.
    if (PROVIDER_METERED.has(billedProvider)) return;
    (await this.store.recordUsage({ id: `usage:${leaseId}`, organizationId: lease.organizationId, projectId: lease.projectId,
      taskId: lease.taskId, worldId: lease.worldId, provider: billedProvider, kind: 'world.active', quantity: seconds,
      unit: 'second', costMicros: Math.round(seconds * costMicrosPerSecond(billedProvider, lease.cpu, lease.memoryMb, lease.gpu)),
      startedAt, endedAt, fundingSource: (await this.store.getRunnerPool(lease.runnerPoolId))?.mode === 'managed' ? 'managed' : 'byok',
      metadata: { runnerPoolId: lease.runnerPoolId, cpu: lease.cpu, memoryMb: lease.memoryMb, gpu: lease.gpu } }));
  }

  /** Repair reservations whose activity owner disappeared before it could
   * publish or release them. Terminal tasks own no workflow capacity. Likewise,
   * a parked/hibernated/released world cannot own an old active reservation: a
   * genuine wake-up has a short grace period in which to mark the world ready.
   * And a running world's current generation names the one lease its setup
   * took: a lease taken before that generation existed, which it does not name
   * and nothing borrows, is a setup attempt that died with its worker (a
   * deploy). Left active it reads as another user of the world, which then
   * never parks, so never moves to a new size (pramana#39). A live task's
   * lease with no world at all, that nothing holds, is a setup cut short
   * before it registered one (pramana #316).
   *
   * A world's extra lease — one its handle does not name, while the lease it
   * names is live or the world is degraded (a passive world's go by the rule
   * above) — is released once
   * nothing holds it (2026-11-04: task #779's ready world kept a second lease
   * 3.5 days and never parked; task #817's degraded world, 23 that dead
   * restores took). Leases a handle never names are held legitimately by a
   * terminal, review action or command (`executions`), a preview or desktop
   * (`preview_leases`), dedicated or transient access (an access pin), and a
   * setup or restore in flight (the world's operation); `inUse` reports the
   * last two, from every process of the host. No rule releases a lease so held.
   */
  async reconcileWorldLeases(now = Date.now(), inUse: (worldId: string) => Promise<boolean> = async () => true): Promise<number> {
    let released = 0;
    for (const lease of (await this.store.unreleasedWorldLeases())) {
      const worldId = String(lease.worldId);
      const task = (await this.store.taskMetadata(String(lease.taskId)));
      const world = (await this.store.currentWorld(worldId));
      const snapshot = (await this.store.worldStateSnapshot(worldId));
      const passiveWorld = ['parked', 'hibernated', 'released'].includes(snapshot?.state ?? '');
      const terminal = !task || ['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? 'active');
      const stale = Number(lease.acquiredAt ?? lease.createdAt) <= now - STALE_PARKED_LEASE_MS;
      const named = world?.meta?.worldLeaseId;
      const unnamed = !!world && named !== lease.id;
      // Asked last, once, and only of a candidate: it reads the host's lock table.
      let held: Promise<boolean> | undefined;
      const unheld = async () => !(await (held ??= (async () => (await this.store.worldLeaseHasLiveAccessor(String(lease.id), now))
        || (await inUse(worldId)))()));
      const terminalWorkflowLease = terminal
        && (!world || named === lease.id || (lease.state === 'active' && stale && await unheld()));
      const stalePassiveLease = lease.state === 'active'
        && passiveWorld
        && stale
        && await unheld();
      const deadSetupLease = unnamed && !!snapshot
        && Number(lease.createdAt) < snapshot.createdAt
        && stale
        && await unheld();
      // A live task's lease with no world at all: a setup admitted, then cut
      // short (a deploy, a dead worker) before it registered a world or gave
      // the lease back (pramana #316: two such leases active for days). A
      // setup in flight holds its task's operation from just after admission
      // until it registers or releases (createWorld), so `unheld` spares it.
      const abandonedSetupLease = lease.state === 'active' && !terminal && !world && stale && await unheld();
      const extraLease = lease.state === 'active' && unnamed && stale
        && (snapshot?.state === 'degraded'
          || (typeof named === 'string' && (await this.store.worldLease(named))?.state === 'active'))
        && await unheld();
      if (!terminalWorkflowLease && !stalePassiveLease && !deadSetupLease && !abandonedSetupLease && !extraLease) continue;
      // Reconciliation fixes an internal reservation leak; it must not bill the
      // tenant for wall time in which the provider world was already parked.
      (await this.store.releaseWorldLease(String(lease.id)));
      released++;
    }
    return released;
  }
}

/** Turns old parked provider state into cheap object/Git state. */
export class WorldLifecycleManager {
  private timer?: NodeJS.Timeout;
  private sweeping?: Promise<number>;
  /** Last provider probe per world generation, so reconciliation does not hit
   * the provider control plane on every sweep tick. */
  private probedAt = new Map<string, number>();
  /** Parked VM worlds a probe found running, and when it first did. */
  private strayRunning = new Map<string, number>();
  /** Failed hibernation attempts of one parked snapshot (generation and
   * updatedAt). Each attempt reopens, and so resumes and bills, the provider
   * sandbox, so a persistent failure must not repeat on every sweep (WD-2).
   * Touching the world starts a fresh idle period and so a fresh schedule. */
  private hibernateFailures = new Map<string, { generation: number; updatedAt: number; attempts: number; retryAt: number }>();
  constructor(private store: Store, private worlds: WorldRegistry, private checkpoints: WorldCheckpointService,
    private intervalMs = 60_000, private objects?: ObjectStore, private runners?: RunnerPoolService,
    private access?: import('./access.js').WorldAccessService) {}

  /** The sandboxes subscription-login turns of tasks without a computer run in
   * (src/agent/login-sandbox.ts): parked when idle, gone with their task, and
   * spared by the orphan reaper while their task lives. Set where they are made. */
  loginSandboxes?: import('../agent/login-sandbox.js').LoginSandboxes;

  /** Each project's ready image (wiki features/ready-images): its builds start
   * and end here, and the orphan reaper spares a builder's machine. */
  readyImages?: import('./ready-images.js').ReadyImages;
  /** Runs the task's own park for a wait it missed (parkMissedWaits); src/main.ts sets it. */
  parkWaiting?: SweptParkStarter;
  /** Finishes a Disconnect that waited for its last computer (finishDisconnects); src/main.ts sets it. */
  providerConnections?: Pick<import('./connections.js').WorldProviderConnectionService, 'finishDisconnects'>;

  /** Ask a task waiting for a machine to try again now (its workflow's Retry);
   * false when it is not waiting for one. Set where the workflow client is. */
  retry?: (taskId: string) => Promise<boolean>;

  /** Say this in the conversation of a task that stopped Out of disk, which
   * the message resumes (its disk was grown or it is moving to a bigger one);
   * false when it is not stopped so. Set where the workflow client is. */
  resumeOutOfDisk?: (taskId: string, text: string) => Promise<boolean>;

  start(): void {
    if (this.timer) return;
    // Recover capacity during boot, before new setup activities spend another
    // poll interval queued behind stale state from the previous process.
    void this.sweep().catch(() => undefined);
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), this.intervalMs);
    this.timer.unref();
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.sweeping?.catch(() => {});
  }

  sweep(now = Date.now()): Promise<number> {
    return this.sweeping ??= this.sweepOnce(now).finally(() => { this.sweeping = undefined; });
  }

  /** One step of a sweep, or one world within it, failing on its own: the
   * rest of the sweep still runs (pramana#3: one world whose operation lock
   * stayed held made every sweep throw before hibernating anything, for hours,
   * unseen). A failure is logged when it starts or changes, not every minute. */
  private async step(name: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
      this.failing.delete(name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.failing.get(name) !== message) {
        console.warn(`[world lifecycle] ${name}: ${message}`);
        // Another operation holding the world is a wait, not a fault.
        if (!(error instanceof WorldBusy)) reportError({ kind: 'sweep', error, where: `lifecycle ${name.replace(/ (task|kx)[-_]\S+/g, ' <world>')}`,
          ...(/ (task_[a-z0-9]+)/.exec(name) ? { taskId: / (task_[a-z0-9]+)/.exec(name)![1] } : {}) });
      }
      this.failing.set(name, message);
    }
  }
  private failing = new Map<string, string>();

  private async sweepOnce(now: number): Promise<number> {
    await this.step('runner leases', async () => this.runners?.reconcileWorldLeases(now, (worldId) => this.worlds.inUse(worldId)));
    await this.step('checkpoint garbage', async () => this.checkpoints.collectGarbage?.());
    if (this.objects instanceof DeferredDeleteObjectStore) await this.objects.purgeDue(now).catch(() => undefined);
    await this.step('provider usage', () => this.reconcileProviderUsage(now));
    await this.step('stuck wakes', () => this.relocateStuckWakes(now));
    await this.step('cheaper computers', () => this.returnToCheaperComputers(now));
    if (this.providerConnections) await this.step('disconnects', () => this.providerConnections!.finishDisconnects(
      async (organizationId, provider) => (await this.store.worldsOnOwnConnection(organizationId, provider)).length));
    await this.step('promoted artifacts', async () => {
      for (const artifact of (await this.store.expiredPromotedArtifacts(now))) {
        (await this.store.deletePromotedArtifact(artifact.id));
        await this.objects?.delete(artifact.objectKey).catch(() => undefined);
      }
    });
    if (this.objects) await this.step('conversation exports', () => expireConversationExports(this.store, this.objects!, now));
    for (const preview of (await this.store.expiredPreviewLeases(now))) {
      await this.step(`preview ${preview.id}`, async () => {
        (await this.store.revokePreviewLease(preview.id));
        const handle = (await this.store.currentWorld(preview.worldId)) as any;
        if (handle && this.access) await this.access.releaseLeaseAndParkIfIdle(handle, preview.runnerLeaseId);
        else if (preview.runnerLeaseId) (await this.runners?.release(preview.runnerLeaseId, preview.provider));
      });
    }
    for (const id of (await this.store.markLostExecutions(now - 2 * 60_000))) {
      await this.step(`lost execution ${id}`, async () => {
        const execution = (await this.store.execution(id));
        if (!execution?.runnerLeaseId) return;
        const world = (await this.store.currentWorld(execution.worldId));
        if (world && this.access) await this.access.releaseLeaseAndParkIfIdle(world as any, execution.runnerLeaseId);
        else (await this.runners?.release(execution.runnerLeaseId, world?.provider ?? world?.kind ?? 'unknown'));
      });
    }
    // Reconciliation: an active remote world whose sandbox disappeared
    // out-of-band (manual deletion, provider eviction) should surface as
    // degraded now, not as an opaque failure on the task's next operation.
    // Local providers have no probe and are skipped.
    const reconcileAfter = reconcileAfterMs();
    if (reconcileAfter > 0) {
      for (const candidate of (await this.store.listWorldInstances('ready', now - reconcileAfter))) {
        const key = `${candidate.handle.id}:${candidate.handle.generation ?? 1}`;
        if ((this.probedAt.get(key) ?? 0) > now - reconcileAfter) continue;
        await this.step(`probe ${candidate.handle.id}`, () => this.worlds.withOperation(candidate.handle.id, async () => {
          const unchanged = async () => {
            const current = await this.store.worldStateSnapshot(candidate.handle.id);
            return current?.state === 'ready'
              && current.generation === (candidate.handle.generation ?? 1)
              && current.updatedAt === Number(candidate.updatedAt);
          };
          if (!(await unchanged())) return;
          this.probedAt.set(key, now);
          const state = await this.worlds.probe(candidate.handle as any).catch(() => undefined);
          // A VM the provider has stopped, that nothing holds or uses, is
          // parked whatever the store says: a wake that failed before its
          // undo existed left such worlds ready, so they never hibernated and
          // kept their volumes (pramana#60). An E2B pause keeps processes and
          // is left alone.
          if (state === 'parked' && this.worlds.get(candidate.handle.kind).parkStopsProcesses && (await unchanged())
            && !(await this.worlds.hasActiveAccess?.(candidate.handle.id))) {
            const leaseId = candidate.handle.meta?.worldLeaseId;
            if (typeof leaseId === 'string' && (await this.store.worldLease(leaseId))?.state === 'active') return;
            await this.store.setWorldState(candidate.handle, 'parked');
            await this.recordLifecycle(candidate.handle, 'world.parked', { reason: 'reconciled' });
            return;
          }
          if (state !== 'missing' || !(await unchanged())) return;
          await this.store.setWorldState(candidate.handle, 'degraded');
          await this.recordLifecycle(candidate.handle, 'world.providerLost', {});
        }));
      }
    }
    for (const candidate of await this.store.listWorldInstances('degraded')) {
      // A failed teardown is marked; a finished task's world revived and left
      // degraded (task #552) is not, and is torn down all the same.
      if (!candidate.handle.meta?.teardownPending && !(await taskEnded(this.store, candidate.handle.id))) continue;
      await this.step(`teardown ${candidate.handle.id}`, () => this.worlds.withOperation(candidate.handle.id, () => this.worlds.withoutRecovery(async () => {
        const eligible = async () => {
          const current = await this.store.worldStateSnapshot(candidate.handle.id);
          const task = await this.store.taskMetadata(candidate.handle.id);
          return current?.state === 'degraded' && current.generation === (candidate.handle.generation ?? 1)
            && (!task || ['done', 'failed', 'cancelled'].includes(task.lastView?.status ?? 'active'))
            && !(await this.worlds.hasActiveAccess(candidate.handle.id))
            && await this.store.activeWorldLeaseCount(candidate.handle.id) === 0;
        };
        if (!(await eligible())) return;
        try {
          const provider = this.worlds.get(candidate.handle.kind);
          if (provider.destroy) await provider.destroy(candidate.handle as any);
          else {
            const world = await this.worlds.open(candidate.handle as any);
            if (!(await eligible())) return;
            await world.destroy();
          }
        } catch {
          if (await this.worlds.probe(candidate.handle as any).catch(() => undefined) !== 'missing') return;
        }
        if (!(await eligible())) return;
        await this.store.setWorldState(candidate.handle, 'released');
        await this.recordLifecycle(candidate.handle, 'world.destroyed', { retried: true });
      })));
    }
    // The other way round: a VM world recorded as parked whose machine runs.
    // Something woke it and nothing parked it again (production, 2026-10-31:
    // a managed AWS world ran ten hours after its task had parked it, with no
    // lease, turn or compute hold). Seen running by two probes a reconcile
    // period apart while nothing holds or uses it, it is stopped again.
    if (reconcileAfter > 0) {
      for (const candidate of (await this.store.listWorldInstances('parked', now - reconcileAfter))) {
        let provider: ReturnType<WorldRegistry['get']> | undefined;
        try { provider = this.worlds.get(candidate.handle.kind); } catch { continue; }
        if (!provider?.stopStray) continue;
        const id = candidate.handle.id;
        const key = `parked:${id}:${candidate.handle.generation ?? 1}`;
        if ((this.probedAt.get(key) ?? 0) > now - reconcileAfter) continue;
        await this.step(`probe parked ${id}`, () => this.worlds.withOperation(id, async () => {
          const unchanged = async () => {
            const current = await this.store.worldStateSnapshot(id);
            return current?.state === 'parked' && current.generation === (candidate.handle.generation ?? 1)
              && current.updatedAt === Number(candidate.updatedAt);
          };
          const held = async () => (await this.store.activeWorldLeaseCount(id)) > 0 || (await this.worlds.hasActiveAccess(id));
          if (!(await unchanged())) return;
          this.probedAt.set(key, now);
          if (await held() || (await this.worlds.probe(candidate.handle as any).catch(() => undefined)) !== 'ready') {
            this.strayRunning.delete(key);
            return;
          }
          const since = this.strayRunning.get(key);
          if (since === undefined) { this.strayRunning.set(key, now); return; }
          if (await held() || !(await unchanged())) return;
          await provider.stopStray!(candidate.handle as any);
          this.strayRunning.delete(key);
          await this.recordLifecycle(candidate.handle, 'world.parked', { reason: 'stray-wake', seenRunningAt: since });
        }));
      }
    }
    for (const [key, probedAt] of this.probedAt)
      if (probedAt < now - Math.max(2 * reconcileAfter, 60_000)) { this.probedAt.delete(key); this.strayRunning.delete(key); }
    await this.step('missed parks', () => this.parkMissedWaits(now));
    await this.step('requested releases', () => this.resumeReleases());
    if (this.loginSandboxes) await this.step('login sandboxes', async () => { await this.loginSandboxes!.housekeep(); });
    await this.step('orphan sandboxes', () => this.reapOrphanSandboxes());
    if (this.readyImages) await this.step('ready images', () => this.readyImages!.housekeep());
    await this.step('provider upkeep', () => this.housekeepProviders());
    let hibernated = 0;
    const parked = await this.store.listWorldInstances('parked');
    // A world still ready under a task that ended — marked Done by hand, or a
    // teardown that never happened (the open item of wiki features/computers)
    // — is a machine nothing will use: it is freed like a parked one.
    const abandoned = [];
    for (const candidate of await this.store.listWorldInstances('ready', now - ENDED_TASK_GRACE_MS))
      if (await taskEnded(this.store, candidate.handle.id)) abandoned.push(candidate);
    const candidateIds = new Set([...parked, ...abandoned].map(candidate => candidate.handle.id));
    for (const id of this.hibernateFailures.keys()) if (!candidateIds.has(id)) this.hibernateFailures.delete(id);
    /** The failure schedule of one candidate snapshot: undefined while it waits out its backoff. */
    const attempt = (candidate: { handle: WorldHandleRef; updatedAt: number }) => {
      const failed = this.hibernateFailures.get(candidate.handle.id);
      const sameSnapshot = failed?.generation === (candidate.handle.generation ?? 1)
        && failed.updatedAt === Number(candidate.updatedAt);
      if (failed && sameSnapshot && now < failed.retryAt) return undefined;
      const attempts = sameSnapshot ? failed!.attempts + 1 : 1;
      return (error: unknown) => {
        const retryAt = now + Math.min(HIBERNATE_RETRY_MS * 2 ** (attempts - 1), HIBERNATE_RETRY_MAX_MS);
        this.hibernateFailures.set(candidate.handle.id, { generation: candidate.handle.generation ?? 1,
          updatedAt: Number(candidate.updatedAt), attempts, retryAt });
        return this.recordLifecycle(candidate.handle, 'world.hibernate_failed', {
          error: error instanceof Error ? error.message : String(error), attempts, retryAt,
        });
      };
    };
    for (const candidate of abandoned) {
      const hibernateFailed = attempt(candidate);
      if (!hibernateFailed) continue;
      await this.step(`release ${candidate.handle.id}`, async () => {
        if (await this.hibernate(candidate, { expect: 'ready', onFailure: hibernateFailed })) hibernated++;
      });
    }
    for (const candidate of parked) {
      const hibernateFailed = attempt(candidate);
      if (!hibernateFailed) continue;
      try {
      const projectId = String(candidate.handle.meta?.projectId ?? '');
      const project = (await this.store.getProject(projectId));
      // Auto's sizes are the ones this world was given, raised when it ran out
      // of memory (auto-size.ts): then the resize below moves it up a size.
      const config = project ? (await sizedTaskConfig(this.store, project, candidate.handle.id, { world: candidate.handle })).config : undefined;
      // A task that ended keeps nothing for long (wiki features/computers): its
      // disk and machine count against the provider's limits, and a Retry
      // restores the checkpoint.
      const ended = await taskEnded(this.store, candidate.handle.id);
      const after = Math.min(config?.hibernateAfterMs ?? 7 * 24 * 60 * 60 * 1000, ended ? ENDED_TASK_GRACE_MS : Infinity);
      // A task whose Computer now asks for another size moves to a machine of
      // that size: hibernate now, and the next wake restores the checkpoint onto
      // it (checkpoint.ts restore). Worlds made before sizes were recorded are
      // left alone until their task's Computer is edited (api.ts updateParams).
      const recorded = candidate.handle.meta?.computer as MachineShape | undefined;
      let resize = recorded && config && !sameMachine(recorded, machineShape(config))
        ? { from: recorded, to: machineShape(config) } : undefined;
      // A task whose own Computer names another provider moves there the same
      // way: hibernate now, and the wake restores the checkpoint on that provider
      // (checkpoint.ts restoreWhereTaskRuns). An organization default never moves
      // a running task; only the task's own choice does.
      const target = await taskProvider(this.store, candidate.handle.id);
      let move = target && target !== candidate.handle.kind ? { from: candidate.handle.kind, to: target } : undefined;
      // "Any" leaves a world where it is until its new size is more than that
      // account allows; then the wake routes it to one that fits (compute-router.ts).
      // A disk bigger than the account allows that the task does not need comes
      // down to its measured need first (disk-settle.ts), and may then stay.
      let settledLine = '';
      if (!move && !target && resize && project && isAnyProvider(config?.worldProvider)) {
        const limits = await worldAccountLimits(this.store, candidate.handle, project.organizationId ?? 'org_personal');
        if (!fits(resize.to, limits) && resize.to.diskGb && limits.diskGb && resize.to.diskGb > limits.diskGb) {
          const refused = `${providerLabel(candidate.handle.kind)} gives at most ${limits.diskGb} GB here`;
          const settled = await settleDiskSetting(this.store, candidate.handle.id, refused,
            Number((candidate.handle.meta?.machine as MachineShape | undefined)?.diskGb ?? resize.from.diskGb ?? 0));
          if (settled) {
            await this.checkpoints.addNotice?.(candidate.handle.id, `${settledDiskLine(settled, refused)}.`);
            settledLine = `${settledDiskLine(settled, refused)}. `;
            resize = { ...resize, to: { ...resize.to, diskGb: settled.toGb } };
          }
        }
        if (!fits(resize.to, limits)) move = { from: candidate.handle.kind, to: ANY_PROVIDER };
      }
      if (!project || (!resize && !move && candidate.updatedAt > now - after)) continue;
      // A VM world keeps its disk across any size: grow it in place, never
      // hibernate it for a new size (which would drop its ignored files).
      const provider = this.worlds.get(candidate.handle.kind);
      if (resize && !move && provider.resize) {
        // A size its own account refused, on a provider the task named: said
        // once (resize-refused), never tried again until the setting changes.
        if (await this.refusedBefore(candidate.handle, resize.to)) continue;
        const outcome = await this.growInPlace(candidate.handle, provider, resize);
        if (outcome.grown) {
          if (outcome.said) await this.resumeOutOfDisk?.(candidate.handle.id, `[${BRAND} bigger disk] ${settledLine}${outcome.said}: every file is where `
            + 'it was, so the task carries on.').catch(() => false);
          continue;
        }
        // Its account has no room for the bigger disk (a Hetzner project's
        // volume space, pramana#231): on "Any" the world moves to an account
        // that has, rather than waiting here for room that may never come.
        if (target || !isAnyProvider(config?.worldProvider)) {
          await this.noteRefused(candidate.handle, resize.to, outcome.refused);
          continue;
        }
        move = { from: candidate.handle.kind, to: ANY_PROVIDER };
        if (outcome.settled) {
          resize = { ...resize, to: { ...resize.to, diskGb: outcome.settled.toGb } };
          settledLine = `${settledDiskLine(outcome.settled, outcome.refused)}. `;
        }
      }
      if (await this.hibernate(candidate, { resize, move, onFailure: hibernateFailed })) {
        hibernated++;
        // A task stopped Out of disk goes on as soon as it can: its next turn restores the world on the bigger computer.
        if (move && resize?.to.diskGb) await this.resumeOutOfDisk?.(candidate.handle.id, `[${BRAND} bigger disk] ${settledLine}`
          + `Moving to a computer with a ${resize.to.diskGb} GB disk, which ${providerLabel(candidate.handle.kind)} could not give here: tracked files `
          + 'and uncommitted changes come along; Git-ignored files (dependencies, build output) and running processes do not.').catch(() => false);
      }
      } catch (error) {
        await hibernateFailed(error);
      }
    }
    return hibernated;
  }

  /**
   * Grow a parked VM world's disk to `resize.to` where it is. Refused by its
   * account for room, the task's disk setting comes down to what it
   * measurably needs (disk-settle.ts), which is grown instead (or kept, when
   * the disk already holds it). `said`: what people should hear of it.
   */
  private async growInPlace(handle: WorldHandleRef, provider: { resize?: NonNullable<import('./types.js').WorldProvider['resize']> },
    resize: { from: MachineShape; to: MachineShape }): Promise<
    { grown: true; said?: string } | { grown: false; refused: string; settled?: SettledDisk }> {
    return this.worlds.withOperation(handle.id, async () => {
      const current = await this.store.worldStateSnapshot(handle.id);
      if (current?.state !== 'parked' || current.generation !== (handle.generation ?? 1)) return { grown: true as const };
      const grow = async (to: MachineShape) => {
        const result = await provider.resize!(handle as WorldHandle, to);
        await this.store.updateWorldMeta(handle, { computer: to, machine: result.machine });
        await this.recordLifecycle(handle, 'world.resized', { from: resize.from, to, inPlace: true });
        await this.checkpoints.addNotice?.(handle.id, inPlaceResizeNotice(to));
        return result.machine.diskGb ?? to.diskGb;
      };
      const view = (await this.store.taskMetadata(handle.id))?.lastView;
      const outOfDisk = view?.status === 'blocked' && !!(view.outOfDisk || isOutOfDiskEscalation(view.error));
      let refused: string;
      try {
        const diskGb = await grow(resize.to);
        return { grown: true as const, ...(outOfDisk && diskGb ? { said: `The disk is now ${diskGb} GB, grown in place` } : {}) };
      } catch (error) {
        if (!(error instanceof ProviderCapacityFull)) throw error;
        refused = error.message;
      }
      const have = Number((handle.meta?.machine as MachineShape | undefined)?.diskGb ?? resize.from.diskGb ?? 0);
      const settled = resize.to.diskGb ? await settleDiskSetting(this.store, handle.id, refused, have) : undefined;
      if (!settled) return { grown: false as const, refused };
      await this.checkpoints.addNotice?.(handle.id, `${settledDiskLine(settled, refused)}.`);
      const to = { ...resize.to, diskGb: settled.toGb };
      const said = settledDiskLine(settled, refused);
      if (settled.toGb <= have) {
        // The disk it has already holds what it needs.
        await this.store.updateWorldMeta(handle, { computer: to });
        return { grown: true as const, ...(outOfDisk ? { said } : {}) };
      }
      try {
        await grow(to);
        return { grown: true as const, ...(outOfDisk ? { said: `${said}; grown in place` } : {}) };
      } catch (error) {
        if (!(error instanceof ProviderCapacityFull)) throw error;
        return { grown: false as const, refused: error.message, settled };
      }
    });
  }

  /** Whether the disk the world is asked for now was refused by its account before. */
  private async refusedBefore(handle: WorldHandleRef, to: MachineShape): Promise<boolean> {
    try {
      const refused = JSON.parse((await this.store.kvGet(refusedKey(handle.id))) ?? 'null') as { generation: number; diskGb?: number } | null;
      return !!refused && refused.generation === (handle.generation ?? 1) && refused.diskGb === to.diskGb;
    } catch { return false; }
  }

  /** Its own account refused the disk (a provider the task named): said once,
   * to the task's events and its agent, and not asked again until the task's
   * disk setting or its world changes. */
  private async noteRefused(handle: WorldHandleRef, to: MachineShape, refused: string): Promise<void> {
    await this.store.kvSet(refusedKey(handle.id), JSON.stringify({ generation: handle.generation ?? 1, diskGb: to.diskGb, at: Date.now() }));
    await this.recordLifecycle(handle, 'world.resize-refused', { to, error: refused.slice(0, 500) });
    const have = (handle.meta?.machine as MachineShape | undefined)?.diskGb;
    await this.checkpoints.addNotice?.(handle.id, `This task's disk could not grow to ${to.diskGb} GB: ${refused.replace(/\.$/, '')}. `
      + `It keeps its ${have ? `${have} GB ` : ''}disk; a smaller Disk in Parameters, or another Computer, would apply.`);
  }

  /**
   * Free a task's computer now (POST /api/tasks/:id/release-computer): its
   * world is checkpointed and its machine and disk deleted, so it holds
   * nothing at its provider until it next runs, which restores the checkpoint
   * (Git-ignored files and processes do not come back). A task that finished
   * normally needs no checkpoint: its world is just deleted. Refused while
   * the task works or something uses its world.
   */
  async release(taskId: string): Promise<{ state: 'hibernated' | 'released' }> {
    const { handle, snapshot } = await this.releasable(taskId);
    const lost = async () => {
      // Already lost at its provider; whatever is left is deleted.
      const comesBackFrom = await this.freedComesBackFrom(handle);
      const world = handle as WorldHandle;
      await this.worlds.get(world.kind).destroy?.(world).catch(() => undefined);
      const state = await this.settleFreed(handle, comesBackFrom, true);
      await this.recordLifecycle(handle, state === 'hibernated' ? 'world.hibernated' : 'world.destroyed',
        { reason: 'released', ...(comesBackFrom ? { checkpointId: comesBackFrom.id } : {}) });
      return { state };
    };
    if (snapshot.state === 'degraded') return lost();
    // Its last save failed and its machine was stopped for it (save-failure.ts):
    // freeing it is the person's choice to let what was not saved go. It comes
    // back, if it runs again, from its last save that worked.
    const failed = await saveFailure(this.store, handle);
    if (failed && snapshot.state === 'parked') return this.worlds.withOperation(taskId, async () => {
      if (await this.worlds.hasActiveAccess(taskId) || (await this.store.activeWorldLeaseCount(taskId)) > 0)
        throw new ComputerInUse();
      const comesBackFrom = await this.freedComesBackFrom(handle);
      const world = handle as WorldHandle;
      const provider = this.worlds.get(world.kind);
      if (provider.destroy) await provider.destroy(world);
      else await (await this.worlds.open(world)).destroy();
      const state = await this.settleFreed(handle, comesBackFrom, true);
      await clearSaveFailure(this.store, taskId);
      await this.recordLifecycle(handle, state === 'hibernated' ? 'world.hibernated' : 'world.destroyed',
        { reason: 'released', unsaved: failed.error, ...(comesBackFrom ? { checkpointId: comesBackFrom.id } : {}) });
      return { state };
    });
    let failure: unknown;
    const freed = await this.hibernate({ handle, updatedAt: snapshot.updatedAt },
      { expect: snapshot.state as 'ready' | 'parked', released: true, onFailure: async (error) => { failure = error; } });
    if (!freed && (await this.store.worldState(taskId)) === 'degraded') return lost();
    if (!freed && failure instanceof WorldBusy) throw failure;
    if (!freed && failure !== undefined) throw new Error(`could not free it: ${failure instanceof Error ? failure.message : String(failure)}`);
    if (!freed) {
      // Its state moved under the save (the task woke, or something else freed it) or something holds it.
      await this.releasable(taskId);
      throw new ComputerInUse();
    }
    return { state: (await this.store.worldState(taskId)) === 'released' ? 'released' : 'hibernated' };
  }

  /**
   * The save a world freed without a save of its own comes back from: its
   * task's latest, whichever generation took it. `released` is only for a
   * world whose task ended — every opener refuses it for good — so a live
   * task's world is never released: freed, it is hibernated on that save, and
   * Free computer is refused when there is none (tavya-error fdf6bf34930fa682:
   * a waiting task's computer freed after its save failed was released because
   * its only save was its previous generation's, and its next turn, six days
   * later, could never open it).
   */
  private async freedComesBackFrom(handle: WorldHandleRef) {
    const saved = await this.store.latestWorldCheckpoint(handle.id);
    if (!saved && !(await taskEnded(this.store, handle.id)))
      throw new ReleaseNotApplicable('none of its files were ever saved, so freeing it would lose them for good');
    return saved;
  }

  /** A freed world's state: hibernated on its save, else (its task ended)
   * released. `unsaved`: what it held since that save is lost, which its agent is told. */
  private async settleFreed(handle: WorldHandleRef, saved: Awaited<ReturnType<Store['latestWorldCheckpoint']>>,
    unsaved: boolean): Promise<'hibernated' | 'released'> {
    if (!saved) {
      await this.store.setWorldState(handle, 'released');
      return 'released';
    }
    const current = await this.store.currentWorld(handle.id);
    if (current && (current.generation ?? 1) === (handle.generation ?? 1) && current.checkpointId !== saved.id)
      await this.store.attachWorldCheckpoint(handle, saved.id);
    await this.store.setWorldState(handle, 'hibernated');
    if (unsaved && !(await taskEnded(this.store, handle.id)))
      await this.checkpoints.addNotice?.(handle.id, `This task's computer was freed before its latest files could be saved. `
        + `It comes back from its last save (${new Date(saved.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC): `
        + 'commits pushed since then are on their remote branches, but changes made since that were not pushed are gone.');
    return 'hibernated';
  }

  /** The task and the world Free computer would free, or why it does not apply. */
  private async releasable(taskId: string) {
    const task = await this.store.taskMetadata(taskId);
    if (!task) throw new ReleaseNotApplicable(`no task ${taskId}`);
    if (task.lastView?.status === 'active') throw new ReleaseNotApplicable('the task is working; stop it or wait until it pauses');
    const handle = await this.store.currentWorld(taskId);
    const snapshot = await this.store.worldStateSnapshot(taskId);
    if (!handle || !snapshot || !['ready', 'parked', 'degraded'].includes(snapshot.state))
      throw new ReleaseNotApplicable('this task holds no computer');
    return { task, handle, snapshot };
  }

  /** Releases running in this process, one per task. */
  private releasing = new Map<string, Promise<ReleaseOutcome>>();

  /**
   * Free computer (POST /api/tasks/:id/release-computer) as a standing
   * request (src/world/release-request.ts): recorded, then carried out in the
   * background — now, and by every sweep after — until the computer is freed.
   * Answers with the result when it comes within `answerWithinMs`, else
   * `freeing`: a running world's save may take an hour, and another
   * operation (the task's own park saving it) may hold the world meanwhile.
   * Refused at once only when it does not apply (no computer, task working)
   * or its first try failed for good.
   */
  async requestRelease(taskId: string, options: { answerWithinMs?: number } = {}): Promise<{ state: 'hibernated' | 'released' | 'freeing' }> {
    let handle: WorldHandleRef;
    try { ({ handle } = await this.releasable(taskId)); }
    catch (error) {
      // Asked again after it lapsed: nothing stands.
      await this.store.kvDelete(releaseRequestKey(taskId));
      throw error;
    }
    const generation = handle.generation ?? 1;
    if ((await releaseRequested(this.store, taskId))?.generation !== generation) {
      await this.store.kvSet(releaseRequestKey(taskId), JSON.stringify({ generation, at: Date.now() }));
      await this.recordLifecycle(handle, 'world.release-requested', {});
    }
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([this.releaseNow(taskId),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), options.answerWithinMs ?? RELEASE_ANSWER_MS); })])
      .finally(() => clearTimeout(timer));
    if (outcome && 'state' in outcome) return { state: outcome.state };
    if (outcome && 'error' in outcome) throw new Error(outcome.error);
    return { state: 'freeing' };
  }

  /** The standing release of a task, started here unless one runs already. */
  private releaseNow(taskId: string): Promise<ReleaseOutcome> {
    let running = this.releasing.get(taskId);
    if (!running) {
      running = this.tryRelease(taskId).finally(() => this.releasing.delete(taskId));
      this.releasing.set(taskId, running);
    }
    return running;
  }

  private async tryRelease(taskId: string): Promise<ReleaseOutcome> {
    const request = await releaseRequested(this.store, taskId);
    if (!request) return { error: 'nobody asked to free this computer' };
    const handle = await this.store.currentWorld(taskId);
    const lapse = async (why: string) => {
      await this.store.kvDelete(releaseRequestKey(taskId));
      if (handle) await this.recordLifecycle(handle, 'world.release-lapsed', { why });
      return { error: why };
    };
    // Restored since (the task woke): a computer it uses again, not the one freed.
    if (!handle || (handle.generation ?? 1) !== request.generation) return lapse('its computer was replaced since');
    try {
      const freed = await this.release(taskId);
      await this.store.kvDelete(releaseRequestKey(taskId));
      return freed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ReleaseNotApplicable) return lapse(message);
      // Another operation holds the world (its park saving it) or something uses it: the next sweep tries again.
      if (error instanceof WorldBusy || error instanceof ComputerInUse) return { pending: message };
      await this.store.kvDelete(releaseRequestKey(taskId));
      await this.recordLifecycle(handle, 'world.release-failed', { error: message.slice(0, 500) });
      return { error: message };
    }
  }

  /** Carry on every standing Free computer of this installation that no
   * release in this process works on: started, never awaited, so a long save
   * holds up no other step of the sweep. */
  private async resumeReleases(): Promise<void> {
    for (const { key } of await this.store.kvEntries(RELEASE_REQUEST_PREFIX)) {
      const taskId = key.slice(RELEASE_REQUEST_PREFIX.length);
      if (this.releasing.has(taskId)) continue;
      void this.releaseNow(taskId).then((outcome) => {
        if ('error' in outcome) console.warn(`[world lifecycle] free computer ${taskId}: ${outcome.error}`);
      }, (error) => console.warn(`[world lifecycle] free computer ${taskId}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /** Settle the releases running in this process (tests; a stop does not wait for them). */
  async releasesSettled(): Promise<void> {
    await Promise.allSettled(this.releasing.values());
  }

  /**
   * Hibernate parked managed computers of an organization whose compute
   * credit is spent (src/world/compute-notices.ts): each is checkpointed and
   * its machine and disk deleted, so its disk stops costing what the credit
   * no longer covers. Its task restores the checkpoint when it next runs,
   * without Git-ignored files, and its agent is told so. Returns how many
   * were freed.
   */
  async hibernateForCompute(worlds: Array<{ handle: WorldHandleRef; updatedAt: number }>): Promise<number> {
    let freed = 0;
    for (const candidate of worlds) {
      const done = await this.hibernate(candidate, { reason: 'compute-spent', onFailure: (error) =>
        this.recordLifecycle(candidate.handle, 'world.hibernate_failed', { error: error instanceof Error ? error.message : String(error), reason: 'compute-spent' }),
      }).catch(() => false);
      if (!done) continue;
      freed++;
      if ((await this.store.worldState(candidate.handle.id)) === 'hibernated')
        await this.checkpoints.addNotice?.(candidate.handle.id, COMPUTE_HIBERNATED_NOTICE);
    }
    return freed;
  }

  /**
   * A parked world its account had no room to wake (its disk's host, zone or
   * location full, or the account at its limit) is hibernated: its park
   * checkpoint is kept and its machine and disk freed, so its task restores it
   * where it can run now — on "Any", any provider with room; on a named
   * provider, a new machine there (wiki features/managed-compute § Queue).
   * Its agent is told what did not carry over, and its task tries again at
   * once (`retry`) rather than at its next scheduled try, minutes later.
   *
   * It moves at the first sweep after the refusal when another account fits
   * it and has room now, whatever the move costs (owner, 2026-12-18: a
   * refused wake moves at once — pramana #231 waited 15 minutes for Hetzner
   * to free CPUs it never freed, with Google Cloud free all along). The cost
   * is what a new machine fetches or rebuilds: its Git-ignored files and the
   * project data it restores. Without room elsewhere it waits
   * WAKE_RELOCATE_AFTER_MS for room where its disk is, then moves anyway, so
   * it restores wherever room comes first.
   */
  async relocateStuckWakes(now = Date.now()): Promise<number> {
    let moved = 0;
    for (const candidate of await this.store.listWorldInstances('parked')) {
      const raw = await this.store.kvGet(wakeFullKey(candidate.handle.id));
      if (!raw) continue;
      let since = 0; let generation = 0;
      try { ({ since, generation } = JSON.parse(raw) as { since: number; generation: number }); } catch { /* malformed: drop it */ }
      if (generation !== (candidate.handle.generation ?? 1)) { await this.store.kvDelete(wakeFullKey(candidate.handle.id)); continue; }
      const waited = now - since >= WAKE_RELOCATE_AFTER_MS;
      const elsewhere = !waited && await this.checkpoints.roomElsewhere?.(candidate.handle as WorldHandle).catch(() => false);
      if (!waited && !elsewhere) continue;
      const reason = elsewhere ? 'room-elsewhere' : 'no-room';
      const done = await this.hibernate(candidate, { reason, onFailure: (error) =>
        this.recordLifecycle(candidate.handle, 'world.hibernate_failed', { error: error instanceof Error ? error.message : String(error), reason }),
      }).catch(() => false);
      if (!done) continue;
      moved++;
      await this.store.kvDelete(wakeFullKey(candidate.handle.id));
      if ((await this.store.worldState(candidate.handle.id)) !== 'hibernated') continue;
      await this.checkpoints.addNotice?.(candidate.handle.id, STUCK_WAKE_NOTICE);
      await this.retry?.(candidate.handle.id).catch(() => false);
    }
    return moved;
  }

  /**
   * A parked "Any" world whose task fell over to a dearer provider (the
   * cheapest was full when it last got a machine) is hibernated once a
   * computer at most half its price has room, so its next wake restores it
   * there (checkpoint.ts cheaperElsewhere, restoreRouted). Without this a
   * VM world parks and wakes where it is for the rest of its task: CEO #11
   * of DharmaArtha ran on Google Cloud at 3.6× Agent37's price for days after
   * Agent37 was full for an afternoon (2026-12-12).
   *
   * Only a world parked RETURN_AFTER_MS (a short pause's next turn is not
   * made to wait for a restore), not one waiting to wake for room
   * (relocateStuckWakes has it), and only a cheap move: what the new machine
   * fetches or rebuilds is at most CHEAP_MOVE_BYTES. Its task is not woken:
   * the move happens at its next wake, and its agent is told then.
   */
  async returnToCheaperComputers(now = Date.now()): Promise<number> {
    let moved = 0;
    for (const candidate of await this.store.listWorldInstances('parked')) {
      if (Number(candidate.updatedAt) > now - RETURN_AFTER_MS) continue;
      if (await this.store.kvGet(wakeFullKey(candidate.handle.id))) continue;
      if (!this.checkpoints.cheaperElsewhere || (await this.movedBytes(candidate.handle)) === undefined) continue;
      const cheaper = await this.checkpoints.cheaperElsewhere(candidate.handle as WorldHandle).catch(() => undefined);
      if (!cheaper) continue;
      const reason = 'cheaper-elsewhere';
      const done = await this.hibernate(candidate, { reason, cheaper, onFailure: (error) =>
        this.recordLifecycle(candidate.handle, 'world.hibernate_failed', { error: error instanceof Error ? error.message : String(error), reason }),
      }).catch(() => false);
      if (done) moved++;
    }
    return moved;
  }

  /** The bytes a move of this parked world would fetch or rebuild (its
   * Git-ignored files and project data), when that is at most
   * CHEAP_MOVE_BYTES; else undefined. Unknown counts as costly: a park
   * checkpoint that could not list its ignored files, or listed only some,
   * never moves early. */
  private async movedBytes(handle: WorldHandleRef): Promise<number | undefined> {
    const checkpoint = await this.store.latestWorldCheckpoint(handle.id);
    if (!checkpoint || checkpoint.generation !== (handle.generation ?? 1) || checkpoint.ignoredUnknown || checkpoint.ignored?.truncated) return undefined;
    let bytes = (checkpoint.ignored?.entries ?? []).reduce((sum, entry) => sum + entry.bytes, 0);
    for (const ref of checkpoint.resources ?? []) {
      if (bytes > CHEAP_MOVE_BYTES) return undefined;
      const revision = await this.store.getResourceRevision(ref.revisionId);
      if (!revision) return undefined;
      bytes += revision.bytes;
    }
    return bytes > CHEAP_MOVE_BYTES ? undefined : bytes;
  }

  /** Checkpoint a parked (or idle ready) world and delete it at its provider;
   * a world whose task finished normally is deleted without a checkpoint.
   * True when it was freed. Selection is only a hint: a gateway or activity
   * can resume this world while the sweep awaits another provider, so the
   * whole destructive transition is owned, and rechecked after every
   * potentially slow preparation step. */
  private async hibernate(candidate: { handle: WorldHandleRef; updatedAt: number }, options: {
    expect?: 'ready' | 'parked'; resize?: { from: MachineShape; to: MachineShape }; move?: { from: string; to: string };
    released?: boolean; onFailure?: (error: unknown) => Promise<unknown>;
    /** Why, when not the sweep's own reasons (a spent compute credit). */
    reason?: string;
    /** Where its task would run for less (returnToCheaperComputers), recorded with it. */
    cheaper?: Record<string, unknown>;
  } = {}): Promise<boolean> {
    const { resize, move } = options;
    const expected = options.expect ?? 'parked';
    return this.worlds.withOperation(candidate.handle.id, () => this.worlds.withoutRecovery(async () => {
      const eligible = async (checkSelection = false) => {
        const current = await this.store.worldStateSnapshot(candidate.handle.id);
        return !!current && current.generation === (candidate.handle.generation ?? 1)
          && current.state === expected
          && (!checkSelection || current.updatedAt === Number(candidate.updatedAt))
          && await this.store.activeWorldLeaseCount(candidate.handle.id) === 0
          && !(await this.worlds.hasActiveAccess(candidate.handle.id))
          && (await this.store.taskMetadata(candidate.handle.id))?.lastView?.status !== 'active'
          // Hibernating keeps only the checkpoint, never ignored output: a world
          // holding proposed output that is not saved yet stays as it is.
          && !(await holdsUnsavedOutput(this.store, candidate.handle.id));
      };
      if (!(await eligible(true))) return false;
      const reason = options.released ? { reason: 'released' } : (await taskEnded(this.store, candidate.handle.id)) ? { reason: 'task-ended' }
        : options.reason ? { reason: options.reason } : {};
      // Its work landed: nothing in the world is needed again.
      if (!resize && !move && await finishedNormally(this.store, candidate.handle.id)) {
        try { if (!(await this.destroyAtProvider(candidate.handle, eligible))) return false; }
        catch (error) {
          if (await this.worlds.probe(candidate.handle as WorldHandle).catch(() => undefined) !== 'missing' || !(await eligible())) {
            await options.onFailure?.(error);
            return false;
          }
        }
        if (!(await eligible())) return false;
        await this.store.setWorldState(candidate.handle, 'released');
        await this.recordLifecycle(candidate.handle, 'world.destroyed', reason);
        return true;
      }
      // Commits its remote refused live only in this sandbox: keep it (under
      // the sweep's backoff) until a park pushes them. Only an ended task, or
      // a person freeing its computer, lets them go.
      const unpublished = !['released', 'task-ended'].includes(reason.reason ?? '')
        && await branchUnpublished(this.store, candidate.handle);
      if (unpublished) {
        await options.onFailure?.(new Error(`its commits are not on their remote yet (${unpublished})`));
        return false;
      }
      try {
        let checkpoint = await this.store.latestWorldCheckpoint(candidate.handle.id);
        // A failed park checkpoint leaves newer work only in the sandbox, and a
        // ready world may have changed since: capture it first. If that fails
        // too the sandbox stays, under the sweep's backoff (WD-2), rather than
        // being destroyed against the older one (audit R-6).
        if (!checkpoint || checkpoint.generation !== (candidate.handle.generation ?? 1) || expected === 'ready'
          || await checkpointStale(this.store, candidate.handle)) {
          try { checkpoint = await this.checkpoints.checkpoint(candidate.handle); }
          catch (error) {
            // A full disk is grown once, and the save tried again (save-failure.ts).
            const organizationId = (await this.store.getProject(String(candidate.handle.meta?.projectId ?? '')))?.organizationId ?? 'org_personal';
            if (!(await growForSave(this.saveDeps(candidate.handle), candidate.handle as WorldHandle, error, organizationId))) throw error;
            checkpoint = await this.checkpoints.checkpoint(((await this.store.currentWorld(candidate.handle.id)) ?? candidate.handle) as WorldHandle);
          }
        }
        if (!checkpoint || checkpoint.generation !== (candidate.handle.generation ?? 1) || !(await eligible())) return false;
        let providerEvicted = false;
        try { if (!(await this.destroyAtProvider(candidate.handle, eligible))) return false; }
        catch (error) {
          // A timeout/5xx is not proof of eviction. Preserve the recoverable
          // state and let the next sweep retry unless the provider proves loss.
          const state = await this.worlds.probe(candidate.handle as any).catch(() => undefined);
          if (state !== 'missing' || !(await eligible())) {
            await options.onFailure?.(error);
            return false;
          }
          providerEvicted = true;
        }
        await this.store.setWorldState(candidate.handle, 'hibernated');
        await clearSaveFailure(this.store, candidate.handle.id);
        await this.recordLifecycle(candidate.handle, 'world.hibernated', { checkpointId: checkpoint.id,
          ...(providerEvicted ? { providerEvicted: true } : {}), ...reason,
          ...(resize ? { resize } : {}), ...(move ? { move } : {}), ...(options.cheaper ? { cheaper: options.cheaper } : {}) });
        // A move is told when it lands (or fails), by the restore.
        if (resize && !move) await this.checkpoints.addNotice?.(candidate.handle.id, resizeNotice(resize.to));
        return true;
      } catch (error) {
        // A sandbox its provider already deleted cannot be checkpointed, ever:
        // it is lost, not failing (degraded worlds of ended tasks are released).
        if (await this.worlds.probe(candidate.handle as WorldHandle).catch(() => undefined) === 'missing' && await eligible()) {
          await this.store.setWorldState(candidate.handle, 'degraded');
          await this.recordLifecycle(candidate.handle, 'world.providerLost', {});
          return false;
        }
        // Saving it woke its machine (or it was running): never left running
        // with nothing holding it. Stopped, its disk kept, until a retry or
        // Free computer (save-failure.ts; pramana #204, #227).
        if (await eligible()) {
          const current = ((await this.store.currentWorld(candidate.handle.id)) ?? candidate.handle) as WorldHandle;
          await stopAfterFailedSave(this.saveDeps(candidate.handle), current, error).catch(() => false);
        }
        await options.onFailure?.(error);
        return false;
      }
    }));
  }

  /** Delete a world at its provider, through the world itself when the
   * provider has no direct delete. */
  private async destroyAtProvider(ref: WorldHandleRef, eligible: () => Promise<boolean>): Promise<boolean> {
    const handle = ref as WorldHandle;
    const provider = this.worlds.get(handle.kind);
    if (provider.destroy) await provider.destroy(handle);
    else {
      // Opening may restore another generation: then nothing is destroyed.
      const world = await this.worlds.open(handle);
      if (!(await eligible())) return false;
      await world.destroy();
    }
    return true;
  }

  private async reconcileProviderUsage(now: number): Promise<void> {
    const organizations = (await this.store.listOrganizations());
    const organizationIds = new Set(organizations.map((organization) => organization.id));
    for (const provider of this.worlds.metered()) {
      // The installation's managed compute account first: its feed reports
      // every organization's managed machines, booked as managed (charged to
      // their compute credit). Should an organization connect the very same
      // account as its own, that feed also reports the organization's own
      // machines: those are booked as its own (production, 2026-10-30: an
      // organization's own E2B sandboxes took half its compute credit).
      const funding = new Map<string, 'managed' | 'byok'>();
      const managedFunding = async (owner: string, taskId: string | undefined): Promise<'managed' | 'byok'> => {
        const key = `${owner}:${taskId ?? ''}`;
        if (!funding.has(key)) {
          const world = taskId ? (await this.store.currentWorld(taskId)) : undefined;
          funding.set(key, world && (world.kind ?? world.provider) === provider.kind
            ? world.meta?.funding === 'managed' ? 'managed' : 'byok'
            : (await this.store.getWorldProviderConnection(owner, provider.kind))?.enabled ? 'byok' : 'managed');
        }
        return funding.get(key)!;
      };
      for (const organization of [{ id: MANAGED_COMPUTE }, ...organizations]) {
        // Each tenant key sees its own E2B project feed. Environment credentials
        // are imported into org_personal on boot, so an absent connection means
        // this organization must not be polled through another tenant's fallback.
        const connection = (await this.store.getWorldProviderConnection(organization.id, provider.kind));
        if (!connection?.enabled) continue;
        const managedFeed = organization.id === MANAGED_COMPUTE;
        const syncKey = `usage-sync:${organization.id}:${provider.kind}`;
        let previous: Record<string, unknown> = {};
        try { previous = JSON.parse((await this.store.kvGet(syncKey)) ?? '{}'); } catch {}
        try {
          const lastFullScanAt = Number(previous.lastFullScanAt ?? 0);
          // A read that stopped at the provider's per-sweep bound continues
          // where it stopped, so a huge feed still makes progress every sweep.
          const pending = previous.scan as { since?: number; resumeAt: number; startedAt: number } | undefined;
          const fullScan = pending ? pending.since === undefined : !lastFullScanAt || now - lastFullScanAt >= 24 * 60 * 60_000;
          const cursor = Number(previous.lastSuccessfulAt);
          const since = pending ? pending.since : !fullScan && Number.isFinite(cursor) ? cursor - 60 * 60_000 : undefined;
          const page = await this.keyCheck(organization.id, provider.kind, () => provider.listUsageEvents!(organization.id, since, pending?.resumeAt));
          // The organization's key was refused: recorded on its connection; its feed is read once a key works.
          if (!page) continue;
          const { events, resumeAt } = page;
          // Providers return a rolling history. Check immutable execution IDs
          // in batches before doing attribution or writes, including after a
          // restart. A timestamp cursor would lose late-arriving executions.
          const attribution = new Map<string, Awaited<ReturnType<Store['taskAttribution']>>>();
          for (let offset = 0; offset < events.length; offset += 100) {
            const batch = events.slice(offset, offset + 100);
            const recorded = (await this.store.recordedUsageEvents([...new Set(batch.flatMap(event =>
              [`usage:${provider.kind}:${event.id}`, ...(event.partOf ? [`usage:${provider.kind}:${event.partOf}`] : [])]))]));
            for (const event of batch) {
              const id = `usage:${provider.kind}:${event.id}`;
              // A slice of a run an earlier release booked whole is booked already.
              if (event.partOf && !recorded.has(id) && recorded.has(`usage:${provider.kind}:${event.partOf}`)) continue;
              const existing = recorded.get(id);
              if (existing?.taskId) {
                if (managedFeed && existing.fundingSource === 'managed'
                  && (await managedFunding(existing.organizationId, existing.taskId)) === 'byok')
                  (await this.store.rebookUsageAsOwn(id));
                continue;
              }
              if (event.taskId && !attribution.has(event.taskId))
                attribution.set(event.taskId, (await this.store.taskAttribution(event.taskId)));
              const task = event.taskId ? attribution.get(event.taskId) : undefined;
              // One provider account may be connected to several organizations,
              // and its feed then reports all of their executions to each. Book
              // an execution to the organization that created the sandbox,
              // whichever organization's key read it; skip one nobody can be
              // shown to own (an unlabelled sandbox whose task was deleted).
              const owner = event.organizationId ?? task?.organizationId;
              if (!owner || !organizationIds.has(owner)) continue;
              const attributed = task?.organizationId === owner
                ? { projectId: task.projectId, taskId: event.taskId, worldId: event.taskId } : {};
              if (existing) {
                // Repairs rows an earlier sync booked to whoever read them first.
                if (existing.organizationId !== owner || attributed.taskId)
                  (await this.store.reattributeUsageEvent(id, { organizationId: owner, ...attributed }));
                if (managedFeed && existing.fundingSource === 'managed' && (await managedFunding(owner, attributed.taskId)) === 'byok')
                  (await this.store.rebookUsageAsOwn(id));
                continue;
              }
              const seconds = event.activeMs / 1000;
              const disk = event.kind === 'disk';
              (await this.store.recordUsage({ id,
                organizationId: owner,
                ...attributed,
                provider: provider.kind, kind: disk ? 'world.disk' : 'world.active', quantity: seconds, unit: 'second',
                fundingSource: managedFeed ? (await managedFunding(owner, attributed.taskId)) : 'byok',
                // The provider's own price when it reports one (Fly, Hetzner); karmax's rates otherwise.
                costMicros: event.costMicros ?? Math.round(seconds * costMicrosPerSecond(provider.kind,
                  event.cpu, event.memoryMb, event.gpu ?? 0)),
                startedAt: event.startedAt, endedAt: event.endedAt,
                metadata: { source: 'provider-lifecycle', executionId: event.id,
                  sandboxId: event.sandboxId, cpu: event.cpu, memoryMb: event.memoryMb, gpu: event.gpu ?? 0,
                  ...(event.diskGb !== undefined ? { diskGb: event.diskGb } : {}) },
              }));
              recorded.set(id, { organizationId: owner, ...(attributed.taskId ? { taskId: attributed.taskId } : {}) });
            }
            // The PostgreSQL adapter is synchronous. Even a first-time catchup
            // must let HTTP requests and activity heartbeats make progress.
            await yieldToEventLoop();
          }
          // The events read are recorded; the cursor moves only once the scan
          // completes, to when it began (anything newer is read next time).
          const startedAt = pending?.startedAt ?? now;
          if (resumeAt !== undefined) {
            (await this.store.kvSet(syncKey, JSON.stringify({ ...previous, status: 'catching-up', at: now, error: undefined,
              scan: { ...(since !== undefined ? { since } : {}), resumeAt, startedAt } })));
            continue;
          }
          const retentionMs = 7 * 24 * 60 * 60_000;
          const lastSuccessfulAt = Number(previous.lastSuccessfulAt ?? previous.at);
          const coverageFrom = Number(previous.coverageFrom);
          (await this.store.kvSet(syncKey, JSON.stringify({ status: 'ready', at: now, lastSuccessfulAt: startedAt,
            coverageFrom: Number.isFinite(coverageFrom) ? coverageFrom : startedAt - retentionMs,
            retentionDays: 7, lastFullScanAt: fullScan ? startedAt : lastFullScanAt,
            ...(previous.gap === true || (Number.isFinite(lastSuccessfulAt) && now - lastSuccessfulAt > retentionMs)
              ? { gap: true } : {}) })));
        } catch (error) {
          (await this.store.kvSet(syncKey,
            JSON.stringify({ ...previous, status: 'error', at: now,
              error: (error instanceof Error ? error.message : String(error)).slice(0, 500) })));
        }
      }
    }
  }

  /**
   * Destroy remote sandboxes this deployment owns whose task no longer exists,
   * plus duplicate allocations that are not the task's registered world.
   *
   * This is the reaper the providers are written to depend on: Daytona creates
   * with `autoDeleteInterval: -1` (see `src/world/daytona.ts`), which turns the
   * provider's own reaper OFF on the promise that karmax reaps instead. Without
   * this pass that promise was unkept — `listSandboxes` had no caller at all —
   * so any sandbox whose task was deleted before `destroyWorld` ran billed
   * forever, with nothing on either side ever collecting it.
   *
   * A setup makes its machine and registers it in one operation on its task
   * (createWorld, a restore: `WorldRegistry.withOperation`), which every
   * process of the host sees (`inUse`). So a task anything works on is left
   * alone, unwaited for (back-to-back setups held it for hours, and each wait
   * cost the sweep 30 s). Otherwise, under that operation, nothing is making a
   * machine for it: a live task with no registered world has none of its own,
   * so any machine labelled with it is one a setup cut short left behind (a
   * deploy, a dead worker: pramana #316's 16-CPU Google Cloud machine billed
   * ~8 h while later setups ran on AWS). With a durable handle, the provider
   * compares its sealed id: exactly that object is live and any sibling with
   * the same task label is a duplicate, on any provider. A provider without
   * the comparison hook keeps a registered world's siblings: a reaper must
   * never guess at an opaque provider id.
   */
  private async reapOrphanSandboxes(): Promise<void> {
    for (const provider of this.worlds.enumerable()) {
      // Provider credentials are organization-scoped. Hosted deployments often
      // have no ambient fallback key at all, so an unscoped list silently sees
      // nothing. Query every enabled tenant connection; retain one unscoped pass
      // only for legacy/custom providers that have no durable connection row.
      const organizationIds = (await __asyncCollections.filter([{ id: MANAGED_COMPUTE }, ...(await this.store.listOrganizations())],
        async (organization) => (await this.store.getWorldProviderConnection(organization.id, provider.kind))?.enabled))
        .map((organization) => organization.id);
      const scopes: Array<string | undefined> = organizationIds.length ? organizationIds : [undefined];
      const seen = new Set<string>();
      for (const organizationId of scopes) {
        const sandboxes = await provider.listSandboxes!(organizationId).catch(() => [] as ProviderSandboxRef[]);
        for (const sandbox of sandboxes) {
          // The same provider account can be connected to multiple organizations.
          // Never destroy/audit one object twice when their inventories overlap.
          if (seen.has(sandbox.sandboxId)) continue;
          seen.add(sandbox.sandboxId);
          // No task id means karmax cannot attribute it — never destroy blind.
          if (!sandbox.taskId) continue;
          const taskId = sandbox.taskId;
          // A setup, restore or access under way: its machine, or one it may adopt. The next sweep looks again.
          if (await this.worlds.inUse(taskId)) continue;
          await this.step(`orphan ${sandbox.sandboxId}`, () => this.worlds.withOperation(taskId, async () => {
            const task = (await this.store.taskMetadata(taskId));
            const current = task ? (await this.store.currentWorld(taskId)) : undefined;
            const duplicate = Boolean(task && current && sandbox.matches && sandbox.matches(current) === false);
            const interrupted = Boolean(task && !current);
            if (task && !duplicate && !interrupted) return;
            // A task without a computer's login sandbox, or one pooled for the next, is no world of its own (login-sandbox.ts).
            if (await this.loginSandboxes?.protects(taskId, sandbox.matches)) return;
            // A ready image's builder while its build runs (ready-images.ts); a lost build's is reaped.
            if (await this.readyImages?.protects(taskId)) return;
            try {
              await sandbox.destroy();
              (await this.store.appendAudit({ principalId: 'system:lifecycle', action: 'world.orphanReaped',
                detail: { provider: provider.kind, sandboxId: sandbox.sandboxId, taskId: sandbox.taskId,
                  reason: duplicate ? 'duplicate' : interrupted ? 'setup-interrupted' : 'task-deleted' } }));
            } catch {
              // Transient control-plane failure — the next sweep tries again.
            }
          }));
        }
      }
    }
  }

  /** Each provider's own periodic upkeep, once per connected organization. */
  private async housekeepProviders(): Promise<void> {
    for (const provider of this.worlds.housekept()) {
      for (const organization of [{ id: MANAGED_COMPUTE }, ...(await this.store.listOrganizations())]) {
        if (!(await this.store.getWorldProviderConnection(organization.id, provider.kind))?.enabled) continue;
        await this.step(`upkeep ${provider.kind} ${organization.id}`, () => this.keyCheck(organization.id, provider.kind,
          () => provider.housekeep!(organization.id)));
      }
    }
  }

  /**
   * `work` with an organization's own provider key, its outcome kept on the
   * connection: a key the provider no longer accepts (revoked, expired,
   * deleted with its project) is the organization's to replace, so it marks
   * the connection failing, with the provider's words (Settings → Computers
   * shows it, Any ranks it last), once, instead of failing the sweep step and
   * reporting a bug of tavya's (tavya-error 75a4ffded305f588). A call that
   * works again marks it working. The installation's managed account is
   * tavya's own key: its refusal is thrown, and reported.
   */
  private async keyCheck<T>(organizationId: string, provider: string, work: () => Promise<T>): Promise<T | undefined> {
    let result: T;
    try { result = await work(); } catch (error) {
      if (organizationId === MANAGED_COMPUTE || !isKeyRefused(error)) throw error;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      const connection = await this.store.getWorldProviderConnection(organizationId, provider);
      if (connection?.status === 'error' && connection.lastError === message) return undefined;
      console.warn(`[world lifecycle] ${provider} refused ${organizationId}'s key: ${message}`);
      await this.store.setWorldProviderConnectionStatus(organizationId, provider, 'error', message);
      await this.store.appendAudit({ principalId: 'system:lifecycle', action: 'world-provider.key-refused',
        scopeKey: organizationId, detail: { organizationId, provider, error: message.slice(0, 500) } });
      return undefined;
    }
    if (organizationId !== MANAGED_COMPUTE && (await this.store.getWorldProviderConnection(organizationId, provider))?.status === 'error')
      await this.store.setWorldProviderConnectionStatus(organizationId, provider, 'ready');
    return result;
  }

  /** What a failed save of `handle` needs (save-failure.ts). */
  private saveDeps(handle: WorldHandleRef): SaveFailureDeps {
    return { store: this.store, worlds: this.worlds, record: (_id, type, payload) => this.recordLifecycle(handle, type, payload),
      release: async (leaseId, provider) => this.runners?.release(leaseId, provider) };
  }

  /**
   * The safety net under the waiting-world park (tavya#1599): a ready world
   * whose task has left it idle for `MISSED_PARK.idleMs` since it published
   * its wait (waiting, with no
   * turn, job or retry due in it, and no agent of its own or of a pull request
   * in it working) that nothing uses (no access, no operation, no runner lease
   * but its own) is handed to the task's own park, run outside the task's
   * workflow (`parkWaiting`: the `parkWaitingTaskWorld` workflow). That park
   * re-checks everything under the world's operation lock, checkpoints and
   * pushes as any park does, and records `world.park-swept`, so a park missed
   * for any reason shows instead of being hidden. This is where a world an
   * access held past the task's own park (PARK_IN_USE_WAIT) is parked. A wait
   * for a model login is left to the task's park, which knows whether jobs
   * still run there.
   */
  async parkMissedWaits(now = Date.now()): Promise<number> {
    if (!this.parkWaiting) return 0;
    let started = 0;
    for (const candidate of await this.store.listWorldInstances('ready', now - MISSED_PARK.idleMs)) {
      const handle = candidate.handle as WorldHandle;
      let provider: ReturnType<WorldRegistry['get']>;
      try { provider = this.worlds.get(handle.kind); } catch { continue; }
      if (!provider.parkable) continue;
      const view = (await this.store.taskMetadata(handle.id))?.lastView;
      if (!view || !idleInWorld(view) || view.waitingFor?.kind === 'account' || view.world?.id !== handle.id) continue;
      // Idle since the wait was published (the `view.updated` event its fence
      // names: a view's own updatedAt counts workflow history, not time) or
      // the world last changed, whichever is later: the task's own park has
      // had its chance by then.
      let fence = await this.store.kvGet(`view-lifecycle:${handle.id}`);
      let published = 0;
      if (typeof fence === 'string') {
        const publication = await this.store.eventBySeq(handle.id, Number(fence.split(':')[0]));
        if (publication?.type !== 'view.updated') continue;
        published = Number(publication.ts);
      }
      // No fence: the wait was published before fences existed, and nothing
      // has published since, so its own park will never come. Its world's
      // last change is the idle clock (takehomev2, 2026-11-05: a world
      // restored under a task waiting since August stayed ready for weeks and
      // held its own E2B account's Disconnect open: worldsOnOwnConnection).
      const idleMs = now - Math.max(published, Number(candidate.updatedAt));
      if (idleMs < MISSED_PARK.idleMs) continue;
      const current = (await this.store.currentWorld(handle.id)) as WorldHandle | undefined;
      if (!current || (current.generation ?? 1) !== (handle.generation ?? 1)) continue;
      const ownLease = typeof current.meta?.worldLeaseId === 'string'
        && (await this.store.worldLease(current.meta.worldLeaseId))?.state === 'active' ? 1 : 0;
      if ((await this.store.activeWorldLeaseCount(handle.id)) > ownLease || (await this.worlds.inUse(handle.id))) continue;
      // A pull request of the task (SPEC §11.1) works in this same world.
      let shared = false;
      for (const child of await this.store.childTasks(handle.id)) {
        if (!pullRequestOf(child)) continue;
        const pr = (await this.store.taskMetadata(child.id))?.lastView;
        if (pr && !['done', 'cancelled', 'failed'].includes(pr.status) && !idleInWorld(pr)) { shared = true; break; }
      }
      if (shared) continue;
      if (typeof fence !== 'string') {
        // A fence of the sweep's own, claimed only while none exists: any
        // publication replaces it, which voids this park (parkWaitingWorld's
        // valid()), and its cursor defers the park for anything said after now.
        const claimed = `${await this.store.latestTaskEventSeq(handle.id)}:${newId('swept')}`;
        if (!(await this.store.kvClaim(`view-lifecycle:${handle.id}`, claimed))) continue;
        fence = claimed;
      }
      const sweptFence = fence;
      await this.step(`missed park ${handle.id}`, async () => {
        await this.parkWaiting!(handle.id, lifecyclePublication(view), sweptFence, { idleMs });
        started++;
      });
    }
    return started;
  }

  private async recordLifecycle(handle: WorldHandleRef, type: string, payload: Record<string, unknown>): Promise<void> {
    if (!(await this.store.taskMetadata(handle.id))) return;
    (await this.store.appendEvent({ taskId: handle.id, type, ts: Date.now(), payload: {
      provider: handle.provider ?? handle.kind, generation: handle.generation ?? 1, ...payload,
    } }));
  }
}

/** How long a waiting task's ready world may stay idle before the sweep parks
 * it (`parkMissedWaits`): past the task's own park (a 15 s grace, at most a
 * minute's wait for an access, PARK_IN_USE_WAIT, then its checkpoint, under
 * the operation lock the sweep sees), so a world an access held parks about
 * this long after its wait began, or within a sweep of the access ending.
 * Mutable for tests. */
export const MISSED_PARK = { idleMs: 5 * 60_000 };

/** Whether a task leaves its world idle and no agent of it is in a turn. */
function idleInWorld(view: TaskView): boolean {
  return leavesWorldIdle(view) && !view.agentTurn
    && !(view.participants ?? []).some((p) => p.turn || p.state === 'running' || p.state === 'queued');
}

/** First retry delay after a failed hibernation; doubles per failure up to the cap. */
/** What the agent hears on its first turn on the resized computer. */
function resizeNotice(shape: MachineShape): string {
  return `This task's computer was resized to ${describeMachine(shape)}. You are on a new machine with the same files your `
    + 'repositories track, and the same uncommitted changes. Git-ignored files (installed dependencies, build output, caches) and '
    + 'running processes did not carry over: reinstall or restart what you need.';
}

/** What the agent hears after its VM world was resized in place. */
function inPlaceResizeNotice(shape: MachineShape): string {
  return `This task's computer was resized to ${describeMachine(shape)}, in place: every file is where you left it, `
    + 'including Git-ignored ones (dependencies, build output, caches). Only running processes did not carry over.';
}

/** What the agent hears when its task next runs after its parked computer
 * was hibernated because the organization's compute credit was spent. */
export const COMPUTE_HIBERNATED_NOTICE = 'While this task waited, the organization ran out of tavya credits, so its parked computer '
  + 'was hibernated: it was saved and its machine and disk deleted. You are on a new machine with the same files your repositories '
  + 'track, and the same uncommitted changes. Git-ignored files (installed dependencies, build output, caches) and running processes '
  + 'did not carry over: reinstall or restart what you need.';

/** A parked world whose move to a cheaper computer would fetch or rebuild at
 * most this much (its Git-ignored files and project data) moves there
 * (returnToCheaperComputers). A refused wake moves whatever it costs (relocateStuckWakes). */
export const CHEAP_MOVE_BYTES = 1024 ** 3;

/** How long a world stays parked before it moves to a cheaper computer (returnToCheaperComputers). */
export const RETURN_AFTER_MS = 30 * 60_000;

/** Told to the agent whose parked computer could not wake where its disk was (relocateStuckWakes). */
export const STUCK_WAKE_NOTICE = 'This task\'s parked computer could not start again where its disk was (no room there), so it was restored from '
  + 'its last checkpoint on a new machine. You have the same files your repositories track, the same uncommitted changes and the same '
  + 'project data. Git-ignored files (installed dependencies, build output, caches) and running processes did not carry over: '
  + 'reinstall or restart what you need.';
const HIBERNATE_RETRY_MS = 5 * 60_000;
/** How long the world of a task that ended (done, cancelled, failed) is kept
 * before its machine and disk are freed: long enough for an accidental cancel
 * to be retried without a restore. */
const ENDED_TASK_GRACE_MS = 30 * 60_000;
const HIBERNATE_RETRY_MAX_MS = 6 * 60 * 60_000;

/** How long a ready world may go untouched before its provider is probed.
 * `0` disables reconciliation entirely. */
function reconcileAfterMs(): number {
  const value = Number(process.env.KARMAX_WORLD_RECONCILE_AFTER_MS);
  return Number.isFinite(value) && value >= 0 ? value : 10 * 60_000;
}

export function costMicrosPerSecond(provider: string, cpu: number, memoryMb: number, gpu: number): number {
  if (LOCAL_WORLD_KINDS.includes(provider)) return 0;
  const prefix = `KARMAX_${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const meteredDefault = provider === 'e2b' || provider === 'daytona';
  const cpuDollars = Number(process.env[`${prefix}_CPU_DOLLARS_SECOND`] ?? (meteredDefault ? 0.000014 : 0)) * cpu;
  const memoryDollars = Number(process.env[`${prefix}_GB_DOLLARS_SECOND`] ?? (meteredDefault ? 0.0000045 : 0)) * (memoryMb / 1024);
  const gpuDollars = Number(process.env[`${prefix}_GPU_DOLLARS_SECOND`] ?? 0) * gpu;
  return (cpuDollars + memoryDollars + gpuDollars) * 1_000_000;
}

function monthWindow(now: number): { from: number; to: number } {
  const date = new Date(now);
  return { from: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
    to: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) };
}

/** Proposed output of this world's task that has no snapshot yet. */
/** A task that finished normally (not marked Done by hand): its work landed. */
async function finishedNormally(store: Store, taskId: string): Promise<boolean> {
  const view = (await store.taskMetadata(taskId))?.lastView;
  return view?.status === 'done' && !view.state?.manuallyDoneFrom;
}

async function holdsUnsavedOutput(store: Store, taskId: string): Promise<boolean> {
  for (const candidate of await store.listResourceCandidates(taskId, false)) {
    if (candidate.state !== 'pending' || candidate.sourceKind !== 'path') continue;
    if (!(await store.getResourceAttachment(candidate.attachmentId))?.currentRevisionId) return true;
  }
  return false;
}
