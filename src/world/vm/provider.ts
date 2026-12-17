import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { WorldReferenceKeys } from '../reference-keys.js';
import { connectionScope, fundingRef, type ResolvedWorldProviderConnection } from '../connections.js';
import type { MachineShape } from '../../domain/computer.js';
import { diskGrowsAtStart, providerFeatures } from '../../domain/computer-limits.js';
import type { ProviderSandboxRef, ProviderUsagePage, ProviderUsageEvent, World, WorldDiagnosis, WorldHandle,
  WorldLifecycleState, WorldOpenOptions, WorldProvider, WorldSpec } from '../types.js';
import { ReadyImageUnusable, WorldNotRunningError } from '../types.js';
import { serviceHomeLabel } from '../services.js';
import { provisionGitCredentials, provisionGitRepos, runOrThrow, provisionTimeoutMs, type ProvisionTarget } from '../provision-git.js';
import { taskBranch } from '../../domain/brand.js';
import { timed } from '../../timing/index.js';
import { ProviderOutage } from '../../agent/limits.js';
import { generateSshKeyPair, quote, SshTransport, VmTransportError, type SshEndpoint, type SshRecovery } from './ssh.js';
import { VmWorld } from './world.js';
import { VM_BOOT_MARKER, VM_HOME, VM_USER, bootedProbe, vmProvisionFailure, vmProvisionScript, vmProvisionStamp, volumeTmpScript } from './provision.js';
import type { FinalUsage } from './runs.js';

/** What a VM world's machine is: CPU, memory, and the size of its volume. */
export interface VmShape { cpu: number; memoryMb: number; diskGb: number }

/** What karmax delivers to a machine at every boot (`vm/provision.ts`). */
export interface VmBootKeys {
  /** OpenSSH private key the machine presents as its host key. */
  hostPrivateKey: string;
  /** The world's client key, the only one sshd accepts. */
  authorizedKey: string;
}

export interface VmAllocation {
  /** Driver-owned identity of the machine and its volume, sealed into the handle. */
  ref: Record<string, string>;
  warnings?: string[];
}

export interface VmListing {
  id: string;
  taskId?: string;
  generation?: string;
  ref: Record<string, string>;
  destroy(): Promise<void>;
}

/**
 * A cloud's control plane for VM worlds: machines and their volumes. The
 * generic `VmWorldProvider` owns keys, SSH, provisioning, Git, and the World;
 * a driver only creates, starts, stops and deletes things, and reports them.
 */
export interface VmDriver {
  readonly kind: string;
  readonly name: string;
  /** The machine for a Computer: the provider's nearest size that covers it.
   * Throws (a message for people) when the account cannot provide it. */
  shape(resources: MachineShape | undefined, connection: ResolvedWorldProviderConnection): VmShape | Promise<VmShape>;
  /** Create the volume and the machine, booted with `keys`. Labels name the
   * world (`karmaxHome`, `karmaxTaskId`, `karmaxGeneration`, …). `image`: a
   * ready image `captureImage` made, whose disks the machine starts with. */
  allocate(connection: ResolvedWorldProviderConnection, request: {
    labels: Record<string, string>; shape: VmShape; keys: VmBootKeys; image?: string; signal?: AbortSignal;
  }): Promise<VmAllocation>;
  /** Ready images (wiki features/ready-images), for a cloud that can save a
   * running machine's disks as an image: save it as `name`; its ref is what
   * `allocate` takes as `image`. */
  captureImage?(connection: ResolvedWorldProviderConnection, ref: Record<string, string>, name: string, signal?: AbortSignal): Promise<{ ref: string }>;
  /** Delete an image `captureImage` made; a missing one is not an error. */
  deleteImage?(connection: ResolvedWorldProviderConnection, image: string): Promise<void>;
  /** The account's images whose names start with `prefix`. */
  listImages?(connection: ResolvedWorldProviderConnection, prefix: string): Promise<Array<{ ref: string; name: string }>>;
  /** Where sshd answers for this machine now (an address can change on wake). */
  endpoint(connection: ResolvedWorldProviderConnection, ref: Record<string, string>): Promise<Pick<SshEndpoint, 'host' | 'port' | 'tls'>>;
  /** A byte stream to sshd, for a machine with no address of its own to dial
   * (Agent37: through the provider's SSH tunnel). Absent: TCP (or TLS) to `endpoint`. */
  socket?(connection: ResolvedWorldProviderConnection, ref: Record<string, string>): Promise<Duplex>;
  /** Wake a parked machine at `shape` (CPU and memory may have changed). */
  start(connection: ResolvedWorldProviderConnection, ref: Record<string, string>, shape: VmShape, keys: VmBootKeys): Promise<void>;
  /** A new machine on the same volume, for one that started but never answers SSH. */
  replace?(connection: ResolvedWorldProviderConnection, ref: Record<string, string>, shape: VmShape, keys: VmBootKeys): Promise<void>;
  /** Stop paying for compute; keep the volume. */
  stop(connection: ResolvedWorldProviderConnection, ref: Record<string, string>): Promise<void>;
  /** Delete the machine and its volume. A missing one is already gone. */
  destroy(connection: ResolvedWorldProviderConnection, ref: Record<string, string>): Promise<void>;
  /** Grow the volume to `diskGb`, in place; false when it is already that large. Never shrinks. */
  growDisk(connection: ResolvedWorldProviderConnection, ref: Record<string, string>, diskGb: number): Promise<boolean>;
  state(connection: ResolvedWorldProviderConnection, ref: Record<string, string>): Promise<WorldLifecycleState | undefined>;
  /** Machines carrying this deployment's `karmaxHome` label. */
  list(connection: ResolvedWorldProviderConnection, home: string): Promise<VmListing[]>;
  /** Whether two references name the same world (its volume). */
  same(a: Record<string, string>, b: Record<string, string>): boolean;
  /** What the cloud bills, as rows the feed books once each (stable ids).
   * `final`: only that world, about to be deleted, with what it still does
   * ending at `final.at` (a deleted disk or machine is never listed again).
   * `deleted`: the rows `final` read for worlds deleted lately, for a cloud
   * whose ledger settles after the delete (Agent37) to book the rest. */
  usage?(connection: ResolvedWorldProviderConnection, home: string, since?: number, final?: FinalUsage, deleted?: ProviderUsageEvent[]): Promise<ProviderUsageEvent[]>;
  /** Periodic upkeep (deferred deletes, stale builders), once per sweep. */
  housekeep?(connection: ResolvedWorldProviderConnection, home: string): Promise<void>;
  diagnose?(connection: ResolvedWorldProviderConnection, ref: Record<string, string>, window: { since: number; now: number }): Promise<WorldDiagnosis | undefined>;
  /** Check the credential without creating anything billable. */
  test(connection: ResolvedWorldProviderConnection): Promise<void>;
}

/** The account for an organization's computers; `new` for one about to be made (src/world/connections.ts resolve). */
type Resolver = (organizationId: string | undefined, provider: string, options?: { new?: boolean }) => ResolvedWorldProviderConnection | Promise<ResolvedWorldProviderConnection>;

/** Where a deleted world's last usage waits for the feed (the store's kv). */
export interface VmUsageLedger {
  kvEntries(prefix: string): Promise<Array<{ key: string; value: string }>>;
  kvSet(key: string, value: string): void | Promise<void>;
  kvDelete(key: string): void | Promise<void>;
}

/** What a VM provider asks of the platform before it starts a machine on its own (`heal`). */
export interface VmCoordination {
  /** Run a world transition exclusively, as every open and park is (WorldRegistry.withOperation). */
  operation?: <T>(worldId: string, work: () => Promise<T>) => Promise<T>;
  /** Whether anyone is meant to be using the world: a machine stopped under a
   * world nobody uses stays stopped (it was parked; a leftover caller must not
   * wake it). Unset: always. */
  wanted?: (worldId: string) => Promise<boolean>;
}

/** How long a deleted world's last usage is offered to the feed: every sweep
 * books it (by id, once) well within this, even after a provider outage. */
const FINAL_USAGE_KEPT_MS = 3 * 86_400_000;

/** How long a new or woken machine may take to answer SSH (a stock image installs sshd first). */
const REACHABLE_MS = 6 * 60_000;
const PROVISION_MS = 25 * 60_000;

/**
 * A World provider over any cloud that rents Linux VMs with attachable
 * volumes (SPEC §11.1). The world's files live on the volume, mounted as the
 * VM user's home: parking stops the machine (no compute billing) and keeps
 * the volume, so waking needs no checkpoint restore and keeps everything —
 * Git-ignored files, caches, data — and the disk grows in place. Checkpoints
 * remain for forks and recovery, as on every provider.
 */
export class VmWorldProvider implements WorldProvider {
  readonly kind: string;
  readonly parkable = true;
  readonly parkStopsProcesses = true;
  // No network policy: the VM user has root (as on E2B), so an in-VM firewall
  // would be advisory. Restricted networks are refused up front instead.
  readonly capabilities = { remote: true, pty: true, snapshots: true, ports: true, networkPolicy: false } as const;
  private states = new Map<string, WorldLifecycleState>();
  private transports = new Map<string, SshTransport>();
  private destroyed = new WeakSet<WorldHandle>();
  /** The latest handle each world was opened with: what a heal wakes it as. */
  private handles = new Map<string, WorldHandle>();
  /** One heal per world at a time; every failing call waits for it. */
  private healing = new Map<string, Promise<boolean>>();
  /** The world whose heal this async context runs: its own commands never heal. */
  private healScope = new AsyncLocalStorage<string>();
  private coordination: VmCoordination = {};
  /** Ready images, on a cloud whose driver can make them (WorldProvider; absent otherwise, so none is ever chosen). */
  readonly captureImage?: (world: World, name: string) => Promise<{ ref: string }>;
  readonly deleteImage?: (ref: string, organizationId?: string) => Promise<void>;
  readonly listImages?: (prefix: string, organizationId?: string) => Promise<Array<{ ref: string; name: string }>>;

  constructor(readonly driver: VmDriver, private resolveConnection: Resolver, private referenceKeys?: WorldReferenceKeys,
    private options: {
      reachableMs?: number;
      /** Test seams: how SSH reaches a machine, and the machine's user, home and provisioning. */
      socket?: (endpoint: SshEndpoint) => Promise<Duplex>;
      user?: string;
      home?: string;
      provision?: { stamp: string; script: string; sudo: boolean };
      /** Test seam: where the machine's boot script records the boot it finished
       * (`bootedProbe`); null for a fake machine that runs none. */
      bootMarker?: string | null;
      /** Test seams: SSH's handshake timeout and reconnect waits (ssh.ts). */
      connectTimeoutMs?: number;
      reconnectDelaysMs?: number[];
      /** Keeps what a world used last, read just before it is deleted, until the usage feed books it. */
      ledger?: VmUsageLedger;
    } = {}) {
    this.kind = driver.kind;
    if (driver.captureImage && driver.deleteImage && driver.listImages) {
      // What is on its disks is the image: written out first.
      this.captureImage = async (world, name) => {
        const sync = await world.exec('sync', [], { timeoutMs: 10 * 60_000 });
        if (sync.code !== 0) throw new Error(`could not flush the machine's disks before saving it: ${sync.stderr.slice(-300)}`);
        const sealed = this.reference(world.handle);
        return driver.captureImage!(await this.connection(connectionScope(sealed)), sealed, name);
      };
      this.deleteImage = async (ref, organizationId) => driver.deleteImage!(await this.connection(organizationId), ref);
      this.listImages = async (prefix, organizationId) => driver.listImages!(await this.connection(organizationId), prefix);
    }
  }

  /** How a heal fits with the rest of the platform (execution-services.ts). */
  coordinate(coordination: VmCoordination): void {
    this.coordination = coordination;
  }

  async create(spec: WorldSpec): Promise<World> {
    spec.signal?.throwIfAborted();
    const features = providerFeatures(this.kind);
    if (!features.allowlist && spec.network && !spec.network.unrestricted)
      throw new Error(`${this.driver.name} computers have unrestricted outbound network. Choose E2B or Daytona for an allowlist.`);
    if (!features.desktop && spec.environment?.flavor === 'desktop')
      throw new Error(`${this.driver.name} computers are headless. Choose E2B or Daytona for a desktop.`);
    // A ready image (wiki features/ready-images): the machine starts with its
    // disks, so provisioning finds itself done and the checkouts are fetched
    // into, not cloned (provisionGitRepos). Anything it lacks is ReadyImageUnusable.
    const image = spec.readyImage ? spec.environment?.snapshot : undefined;
    if (spec.readyImage && (!image || !this.captureImage)) throw new ReadyImageUnusable(`${this.driver.name} has no ready image to start this world from`);
    const connection = await this.connection(spec.organizationId, { new: true });
    const shape = await this.driver.shape(spec.resources, connection);
    const labels = { karmaxHome: serviceHomeLabel(), karmaxTaskId: spec.taskId, karmaxGeneration: String(spec.generation ?? 1),
      ...(spec.organizationId ? { karmaxOrganizationId: spec.organizationId } : {}) };
    // An earlier attempt of this create (a retried activity) may have left a
    // machine. Its keys died with that attempt and it never held user work:
    // delete it rather than adopt it, so one task never bills for two.
    for (const stale of await this.driver.list(connection, labels.karmaxHome))
      if (stale.taskId === spec.taskId && stale.generation === labels.karmaxGeneration) await stale.destroy();
    // Nor reach the new machine through a connection an earlier attempt or
    // generation left in this process: it has the old machine's keys.
    this.dropTransport(spec.taskId);
    this.handles.delete(spec.taskId);
    const host = generateSshKeyPair('karmax-host');
    const client = generateSshKeyPair(`karmax-${spec.taskId}`);
    const keys: VmBootKeys = { hostPrivateKey: host.privateKey, authorizedKey: client.publicKey };
    const allocation = await timed(`${this.kind}.allocate`, () => this.driver.allocate(connection, { labels, shape, keys, signal: spec.signal,
      ...(image ? { image } : {}) }));
    const sealed = { ...allocation.ref, generation: labels.karmaxGeneration, sshKey: client.privateKey, clientKey: client.publicKey, hostKey: host.publicKey,
      hostPrivateKey: host.privateKey, ...(spec.organizationId ? { organizationId: spec.organizationId } : {}), ...fundingRef(connection) };
    try {
      const transport = this.transportFor(spec.taskId, connection, sealed);
      await timed(`${this.kind}.reachable`, () => waitReachable(transport, this.readiness(), spec.signal));
      // On a ready image, provisioning ran when it was built, unless tavya's own changed since.
      const provisioned = await this.ensureProvisioned(transport, spec.signal);
      // The platform runs the project's setup and boot hooks on this boot, right after.
      await this.markHooksRan(transport);
      const target = provisionTarget(transport, spec.signal);
      const home = this.home();
      const root = path.posix.join(home, 'karmax');
      await runOrThrow(target, `mkdir -p ${quote(root)}`);
      await provisionGitCredentials(target, spec, home);
      const checkouts = await provisionGitRepos(target, spec, {
        root, home,
        sshUrlError: `${this.driver.name} worlds require repositories as SSH Git URLs, not local paths or HTTPS URLs`,
        copyGlobsWarning: `copyGlobs are host-local and were not copied into the ${this.driver.name} world`,
      });
      await runOrThrow(target, `rm -f ${quote(home)}/.ssh/karmax-auth*`);
      spec.signal?.throwIfAborted();
      const handle: WorldHandle = {
        version: 2, kind: this.kind, provider: this.kind, id: spec.taskId, root: checkouts.root ?? root, workspaceRoot: checkouts.root ?? root,
        branch: spec.branch ?? taskBranch(spec.taskId), base: checkouts.repos[0]?.base ?? spec.base,
        target: checkouts.repos[0]?.target ?? spec.target, repo: checkouts.repos[0]?.repo, repos: checkouts.repos,
        ...(checkouts.workdir ? { workdir: checkouts.workdir } : {}),
        sealedProviderRef: this.seal(sealed),
        meta: { releaseOnCompletion: true, environmentFlavor: 'headless', machine: shape, ...fundingRef(connection),
          ...(checkouts.ephemeralPaths.length ? { ephemeralPaths: checkouts.ephemeralPaths } : {}),
          // Its image predates tavya's provisioning: a new one is due (ReadyImages.used).
          ...(image && provisioned ? { reprovisioned: true } : {}) },
        ...([...(allocation.warnings ?? []), ...checkouts.warnings].length
          ? { warnings: [...(allocation.warnings ?? []), ...checkouts.warnings] } : {}),
      };
      this.states.set(spec.taskId, 'ready');
      this.handles.set(spec.taskId, handle);
      return this.world(handle, connection, sealed, transport);
    } catch (error) {
      this.dropTransport(spec.taskId);
      await this.driver.destroy(connection, allocation.ref).catch(() => undefined);
      throw error;
    }
  }

  async open(handle: WorldHandle, options?: WorldOpenOptions): Promise<World> {
    const sealed = this.reference(handle);
    const connection = await this.connection(connectionScope(sealed));
    this.handles.set(handle.id, handle);
    const cached = this.transports.get(handle.id);
    // Only a live connection vouches for a machine. What this process
    // remembers does not: another one (the lifecycle sweep, a park, the
    // console) may have stopped it since, and a world opened on that memory
    // failed every turn for hours (pramana#137, 2026-11-08).
    if (cached?.connected && this.states.get(handle.id) !== 'parked') {
      this.states.set(handle.id, 'ready');
      return this.world(handle, connection, sealed, cached);
    }
    const state = await this.driver.state(connection, sealed);
    if (state === 'missing') throw this.gone();
    if (state !== 'ready' && options?.wake === false) throw new WorldNotRunningError();
    const transport = this.transportFor(handle.id, connection, sealed);
    // Who wakes a stopped machine, for when one is found running while its
    // world is parked (the lifecycle sweep's stray-wake check).
    if (state !== 'ready') console.info(`[${this.kind}] waking ${handle.id} from ${state}: ${wakeCaller()}`);
    await this.bringUp(handle, connection, sealed, transport, state);
    const world = this.world(handle, connection, sealed, transport);
    await this.replayHooks(world, transport);
    return world;
  }

  /**
   * Make the machine answer SSH: start a stopped one; wait for a running one
   * (another process may have just woken it, and it is still booting) and
   * restart it if it never answers — a machine that runs but does not answer
   * is broken, not busy, and the world is its volume. A start that fails
   * leaves the world as it found it, parked: not a machine billing for
   * nothing until someone notices.
   */
  private async bringUp(handle: WorldHandle, connection: ResolvedWorldProviderConnection, sealed: Record<string, string>,
    transport: SshTransport, state: WorldLifecycleState | undefined): Promise<void> {
    const reachable = () => timed(`${this.kind}.reachable`, () => waitReachable(transport, this.readiness()));
    let started = state !== 'ready';
    try {
      if (started) {
        const shape = await this.shapeOf(handle, connection);
        await timed(`${this.kind}.start`, () => this.driver.start(connection, sealed, shape, keysOf(sealed)));
        transport.reset();
      }
      try { await reachable(); }
      catch (error) {
        if (!(error instanceof MachineUnreachable)) throw error;
        console.warn(`[${this.kind}] ${handle.id}: the ${started ? 'woken' : 'running'} machine never answered SSH, so it is ${this.driver.replace ? 'replaced' : 'restarted'}`);
        started = true;
        await this.restart(handle, connection, sealed);
        transport.reset();
        await reachable();
      }
      if (started) {
        await this.volumeTmp(transport);
        await this.ensureProvisioned(transport);
      }
    } catch (error) {
      // Only a machine this call started is stopped again: a running one may
      // be another process's, and failing to reach it once proves nothing.
      if (started) {
        this.dropTransport(handle.id);
        await this.driver.stop(connection, sealed).catch(() => undefined);
        this.states.set(handle.id, 'parked');
      }
      throw error;
    }
    this.states.set(handle.id, 'ready');
  }

  /** A new machine on the volume where the driver can make one, else a stop and start. */
  private async restart(handle: WorldHandle, connection: ResolvedWorldProviderConnection, sealed: Record<string, string>): Promise<void> {
    const shape = await this.shapeOf(handle, connection);
    if (this.driver.replace) {
      await timed(`${this.kind}.replace`, () => this.driver.replace!(connection, sealed, shape, keysOf(sealed)));
      return;
    }
    await timed(`${this.kind}.stop`, () => this.driver.stop(connection, sealed));
    await timed(`${this.kind}.start`, () => this.driver.start(connection, sealed, shape, keysOf(sealed)));
  }

  /**
   * The answer to a transport that cannot reach its machine (`SshRecovery`):
   * ask the cloud what the machine is, rather than retrying blind or trusting
   * this process's memory. Stopped under a world someone uses (the sweep
   * stopped it in the same second a turn leased it, pramana#137; a provider
   * stopped it for maintenance; it crashed): start it, as an open would.
   * Gone: say so, so the world is recovered from its checkpoint. Running but
   * deaf through every reconnect: restart it. The same rule for every caller
   * — a turn, a checkpoint, a review, a sub-task's branch — and every cloud.
   */
  private heal(id: string, connection: ResolvedWorldProviderConnection, sealed: Record<string, string>,
    transport: SshTransport): SshRecovery {
    return async ({ error, exhausted }) => {
      const handle = this.handles.get(id);
      // A world still being made, or a heal's own commands: the caller's retries decide.
      if (!handle || this.healScope.getStore() === id) return false;
      const operation = this.coordination.operation ?? (<T>(_id: string, work: () => Promise<T>) => work());
      // Exclusive with every other transition of the world (an open, a park,
      // the sweep's stop); joined only once inside it, so a caller that holds
      // the transition never waits for a heal that waits for it.
      return operation(id, async () => {
        const running = this.healing.get(id);
        if (running) return running;
        const healed = this.healScope.run(id, async () => {
          if (this.transports.get(id) !== transport) return false; // parked or destroyed meanwhile
          const state = await this.driver.state(connection, sealed).catch(() => undefined);
          if (state === 'missing') throw this.gone({ cause: error });
          if (state === undefined) return false; // the cloud does not answer either: the caller's waits, then world-infra
          if (state !== 'ready') {
            if (this.coordination.wanted && !(await this.coordination.wanted(id))) {
              this.states.set(id, 'parked');
              throw Object.assign(new WorldNotRunningError(), { cause: error });
            }
            console.warn(`[${this.kind}] ${id}: its machine stopped while in use (${error.message}), so it is started again: ${wakeCaller()}`);
          } else {
            if (!exhausted) return false;
            console.warn(`[${this.kind}] ${id}: its running machine has not answered SSH through every reconnect (${error.message})`);
          }
          await this.bringUp(handle, connection, sealed, transport, state);
          await this.replayHooks(this.world(handle, connection, sealed, transport), transport);
          return true;
        });
        this.healing.set(id, healed);
        try { return await healed; }
        finally { if (this.healing.get(id) === healed) this.healing.delete(id); }
      });
    };
  }

  private gone(options?: { cause?: unknown }): Error {
    return Object.assign(new Error(`the ${this.driver.name} machine of this world no longer exists`, options), { status: 404 });
  }

  async park(handle: WorldHandle): Promise<WorldHandle> {
    const sealed = this.reference(handle);
    if (this.states.get(handle.id) === 'parked') return handle;
    const connection = await this.connection(connectionScope(sealed));
    this.dropTransport(handle.id);
    await timed(`${this.kind}.stop`, () => this.driver.stop(connection, sealed));
    this.states.set(handle.id, 'parked');
    return handle;
  }

  async stopStray(handle: WorldHandle): Promise<void> {
    // Another process may have woken it: what this one remembers says nothing.
    this.states.delete(handle.id);
    await this.park(handle);
  }

  async destroy(handle: WorldHandle): Promise<void> {
    const sealed = this.reference(handle);
    const scope = connectionScope(sealed);
    const connection = await this.connection(scope);
    this.dropTransport(handle.id);
    await this.destroyBooked(connection, scope, sealed, () => this.driver.destroy(connection, sealed));
    this.states.delete(handle.id);
    this.handles.delete(handle.id);
    this.destroyed.add(handle);
  }

  /**
   * Delete a world without losing what it used last. The feed books a disk
   * hour, or a run's slice, once it is over and only while the cloud still
   * lists it; a deleted disk is never listed again, so the part-hour it lived
   * last (and on some clouds the last run) would never be booked. Read them
   * just before deleting, and keep them for the feed (`listUsageEvents`).
   */
  private async destroyBooked(connection: ResolvedWorldProviderConnection, scope: string | undefined,
    ref: Record<string, string>, destroy: () => Promise<void>): Promise<void> {
    const ledger = this.options.ledger;
    const at = Date.now();
    const name = ref.world ?? ref.app;
    const final = ledger && this.driver.usage && name !== undefined
      ? await this.driver.usage(connection, serviceHomeLabel(), undefined, { ref, at }).catch((error) => {
        console.warn(`[${this.kind}] could not read the last usage of ${name} before deleting it: ${(error as Error).message}`);
        return [];
      })
      : [];
    await destroy();
    if (!final.length) return;
    try { await ledger!.kvSet(`${finalUsageKey(this.kind, scope)}${name}`, JSON.stringify({ at, events: final })); }
    catch (error) { console.warn(`[${this.kind}] could not keep the last usage of ${name}: ${(error as Error).message}`); }
  }

  async status(handle: WorldHandle): Promise<WorldLifecycleState> {
    if (this.destroyed.has(handle)) return 'missing';
    this.reference(handle); // an unreadable reference must fail here, as on E2B
    const known = this.states.get(handle.id);
    if (known) return known;
    // A process that has not touched this world since it started knows
    // nothing of its machine: ask the cloud, never assume it runs. Taking a
    // parked world for a running one woke it to be parked again, after every
    // restart (production, 2026-11-03: each of an organization's parked VM
    // worlds, out of compute, booted after a deploy, on Hetzner a billed hour).
    const probed = await this.probe(handle);
    if (probed === 'ready' || probed === 'parked') this.states.set(handle.id, probed);
    return probed ?? 'ready';
  }

  openReference(handle: WorldHandle): void {
    this.reference(handle);
  }

  async probe(handle: WorldHandle): Promise<WorldLifecycleState | undefined> {
    const sealed = this.reference(handle);
    try { return await this.driver.state(await this.connection(connectionScope(sealed)), sealed); }
    catch { return undefined; }
  }

  /**
   * Resize in place. The volume grows now, even under a running agent, and
   * its filesystem with it; CPU and memory take effect at the machine's next
   * start (a park and wake), with nothing lost — everything is on the volume.
   */
  async resize(handle: WorldHandle, to: MachineShape): Promise<{ disk: 'grown' | 'unchanged'; restart: boolean; machine: VmShape }> {
    const sealed = this.reference(handle);
    const connection = await this.connection(connectionScope(sealed));
    const made = (handle.meta?.machine as VmShape | undefined) ?? await this.driver.shape(handle.meta?.computer as MachineShape | undefined, connection);
    const next = await this.driver.shape({ cpu: to.cpu ?? made.cpu, memoryMb: to.memoryMb ?? made.memoryMb, diskGb: Math.max(to.diskGb ?? 0, made.diskGb) }, connection);
    const bigger = next.diskGb > made.diskGb;
    // A disk that grows only at a start (Agent37) waits for the next one: shapeOf asks for it then.
    const deferred = bigger && diskGrowsAtStart(this.kind);
    // The volume's own size decides: an earlier resize may already have grown it.
    const grown = bigger && !deferred && await this.driver.growDisk(connection, sealed, next.diskGb);
    // A running machine grows its filesystem now (the boot script does it on a stopped one).
    if (grown && await this.driver.state(connection, sealed).catch(() => undefined) === 'ready')
      await growFilesystem(this.transportFor(handle.id, connection, sealed), this.home()).catch(() => undefined);
    // Every start from now on is at this size (shapeOf), and nothing records
    // it again: holds, the World prompt and the task's chip read it.
    return { disk: grown ? 'grown' : 'unchanged', restart: deferred || next.cpu !== made.cpu || next.memoryMb !== made.memoryMb,
      machine: { cpu: next.cpu, memoryMb: next.memoryMb, diskGb: next.diskGb } };
  }

  async listSandboxes(organizationId?: string): Promise<ProviderSandboxRef[]> {
    const connection = await this.connection(organizationId);
    return (await this.driver.list(connection, serviceHomeLabel())).map((listing) => ({
      sandboxId: listing.id,
      ...(listing.taskId ? { taskId: listing.taskId } : {}),
      matches: (handle) => {
        try { return handle.kind === this.kind && this.driver.same(this.reference(handle as WorldHandle), listing.ref); }
        catch { return undefined; }
      },
      destroy: async () => {
        await this.destroyBooked(connection, organizationId, listing.ref, () => listing.destroy());
        if (listing.taskId) this.dropTransport(listing.taskId);
      },
    }));
  }

  async listUsageEvents(organizationId: string, since?: number): Promise<ProviderUsagePage> {
    if (!this.driver.usage) return { events: [] };
    const ledger = this.options.ledger;
    // Deleted worlds' last usage, read just before each delete.
    const deleted: ProviderUsageEvent[] = [];
    for (const { key, value } of ledger ? await ledger.kvEntries(finalUsageKey(this.kind, organizationId)) : []) {
      let entry: { at?: number; events?: ProviderUsageEvent[] } = {};
      try { entry = JSON.parse(value); } catch {}
      if (!(Number(entry.at) > Date.now() - FINAL_USAGE_KEPT_MS)) { await ledger!.kvDelete(key); continue; }
      deleted.push(...(entry.events ?? []));
    }
    const events = await this.driver.usage(await this.connection(organizationId), serviceHomeLabel(), since, undefined, deleted);
    // The feed books each row once, by its id.
    const seen = new Set(events.map((event) => event.id));
    for (const event of deleted) if (!event.record && !seen.has(event.id)) { seen.add(event.id); events.push(event); }
    return { events };
  }

  async housekeep(organizationId?: string): Promise<void> {
    await this.driver.housekeep?.(await this.connection(organizationId), serviceHomeLabel());
  }

  private world(handle: WorldHandle, connection: ResolvedWorldProviderConnection, sealed: Record<string, string>, transport: SshTransport): World {
    return new VmWorld(handle, transport, this.home(), {
      // Like `destroy(handle)`: a world deleted while open (a task ending
      // awake) keeps its last reading too, or a provider whose ledger lags
      // (Agent37) never books what the machine used (production, 2026-11-17:
      // three such worlds, 105,195 µ$, booked nothing).
      destroy: async () => {
        this.dropTransport(handle.id);
        await this.destroyBooked(connection, connectionScope(sealed), sealed, () => this.driver.destroy(connection, sealed));
        this.states.delete(handle.id);
        this.destroyed.add(handle);
      },
      ...(this.driver.diagnose ? { diagnose: (window) => this.driver.diagnose!(connection, sealed, window) } : {}),
    });
  }

  /** Provision a machine that has not run this exact provisioning yet (true when it ran): a
   * stock image does it once, an image or snapshot built with it never. The
   * script runs detached and is polled: minutes of package installs must not
   * hang on one SSH channel (on Fly a dropped connection killed it). */
  private async ensureProvisioned(transport: SshTransport, signal?: AbortSignal): Promise<boolean> {
    const provision = this.options.provision ?? { stamp: vmProvisionStamp(), script: vmProvisionScript(), sudo: true };
    if ((await transport.exec(`test -f ${quote(provision.stamp)}`, { timeoutMs: 30_000 })).code === 0) return false;
    await timed(`${this.kind}.provision`, () => runDetached(transport, provision.script, provision.sudo, PROVISION_MS, signal)
      .catch((error) => { throw new Error(`provisioning the ${this.driver.name} machine failed: ${error instanceof Error ? error.message : String(error)}`); }));
    return true;
  }

  /** When a machine is ready: it answers SSH and its boot script has finished this boot. */
  private readiness(): Readiness {
    const marker = this.options.bootMarker === undefined ? VM_BOOT_MARKER : this.options.bootMarker;
    return { ms: this.options.reachableMs ?? REACHABLE_MS, probe: marker === null ? 'true' : `sh -c ${quote(bootedProbe(marker))}` };
  }

  /** /tmp on the world's volume (`volumeTmpScript`) on a machine whose boot
   * script predates it: each keeps the one it was made with. Right after a
   * start, before anything runs in it; idempotent. The first one may delete
   * gigabytes of an old /tmp (f53f650e6ca76f9f: 3.9 GB), hence the time. */
  private async volumeTmp(transport: SshTransport): Promise<void> {
    if (!(this.options.provision ?? { sudo: true }).sudo) return;
    const result = await transport.exec(`sudo -n sh -c ${quote(volumeTmpScript(this.home()))}`, { timeoutMs: 5 * 60_000 }).catch((error) => error as Error);
    const problem = result instanceof Error ? result.message : result.code !== 0 ? result.stderr.toString().trim() : '';
    if (problem) console.warn(`[${this.kind}] could not put /tmp on the world's volume: ${problem}`);
  }

  /**
   * A VM keeps its files across a park, not its processes, and a Hetzner
   * server parked past its paid hour comes back as a new server: everything
   * outside the volume (the project's apt packages, say) is the snapshot's
   * again. So, as E2B's resume keeps a sandbox as it was, a woken machine
   * replays what the platform ran when the world was made (`machineHooks`,
   * project-runtime.ts): the boot hooks after every restart, and setup too on
   * a root disk that never ran it. A marker on the root disk holds the boot id
   * they last ran under; it is written after they finish, so an interrupted
   * replay runs again at the next open. Failures are warnings, as at create.
   */
  private async replayHooks(world: World, transport: SshTransport): Promise<void> {
    const hooks = world.handle.meta?.machineHooks as { setup?: string[]; boot?: string[] } | undefined;
    const probe = await transport.exec(`cat /proc/sys/kernel/random/boot_id; cat ${quote(this.hooksMark())} 2> /dev/null || true`, { timeoutMs: 30_000 });
    const [boot = '', ran = ''] = probe.stdout.toString().split('\n').map((line) => line.trim());
    if (ran === boot) return;
    const commands = [...(ran ? [] : hooks?.setup ?? []), ...(hooks?.boot ?? [])];
    for (const command of commands) {
      const result = await timed(`${this.kind}.hooks`, () => world.exec('bash', ['-lc', command], { timeoutMs: 30 * 60_000 }));
      if (result.code !== 0)
        console.warn(`[${this.kind}] ${world.handle.id}: environment command "${command}" failed after a restart: ${(result.stderr || result.stdout).slice(-300)}`);
    }
    await this.markHooksRan(transport);
  }

  private async markHooksRan(transport: SshTransport): Promise<void> {
    const mark = this.hooksMark();
    const write = `mkdir -p ${quote(path.posix.dirname(mark))} && cat /proc/sys/kernel/random/boot_id > ${quote(mark)}`;
    const sudo = (this.options.provision ?? { sudo: true }).sudo;
    const result = await transport.exec(sudo ? `sudo -n sh -c ${quote(write)}` : write, { timeoutMs: 30_000 });
    if (result.code !== 0) throw new Error(`could not record the machine's boot: ${result.stderr.toString().slice(-300)}`);
  }

  /** On the root disk, beside the provisioning stamp: a new root disk has none. */
  private hooksMark(): string {
    return path.posix.join(path.posix.dirname((this.options.provision ?? { stamp: vmProvisionStamp() }).stamp), '.world-hooks-boot');
  }

  private async shapeOf(handle: WorldHandle, connection: ResolvedWorldProviderConnection): Promise<VmShape> {
    const made = handle.meta?.machine as VmShape | undefined;
    const wanted = handle.meta?.computer as MachineShape | undefined;
    // Never shrink the disk; CPU and memory follow the Computer, in a size
    // that takes the disk (a provider's smaller sizes may hold less).
    const asked = wanted ?? made;
    return this.driver.shape(made ? { ...asked, diskGb: Math.max(asked?.diskGb ?? 0, made.diskGb) } : asked, connection);
  }

  private transportFor(id: string, connection: ResolvedWorldProviderConnection, sealed: Record<string, string>): SshTransport {
    let transport = this.transports.get(id);
    if (!transport) {
      let recover: SshRecovery = async () => false;
      transport = new SshTransport(async () => ({ ...(await this.driver.endpoint(connection, sealed)),
        hostKey: sealed.hostKey!, username: this.options.user ?? VM_USER, privateKey: sealed.sshKey! }), {
        ...(this.options.socket ? { socket: this.options.socket }
          : this.driver.socket ? { socket: () => this.driver.socket!(connection, sealed) } : {}),
        ...(this.options.connectTimeoutMs ? { connectTimeoutMs: this.options.connectTimeoutMs } : {}),
        ...(this.options.reconnectDelaysMs ? { reconnectDelaysMs: this.options.reconnectDelaysMs } : {}),
        recover: (failure) => recover(failure),
      });
      recover = this.heal(id, connection, sealed, transport);
      this.transports.set(id, transport);
    }
    return transport;
  }

  private dropTransport(id: string): void {
    this.transports.get(id)?.close();
    this.transports.delete(id);
  }

  private home(): string { return this.options.home ?? VM_HOME; }

  private async connection(organizationId: string | undefined, options?: { new?: boolean }): Promise<ResolvedWorldProviderConnection> {
    return this.resolveConnection(organizationId, this.kind, options);
  }

  private seal(value: Record<string, string>): string {
    if (!this.referenceKeys) {
      // Tests only: production always boots with the vault's reference key.
      if (process.env.NODE_ENV === 'production') throw new Error('VM world references need the world reference key');
      return `KVMT.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
    }
    return this.referenceKeys.seal(value);
  }

  private reference(handle: WorldHandle): Record<string, string> {
    const sealed = handle.sealedProviderRef;
    if (!sealed) throw new Error(`invalid ${this.driver.name} world handle`);
    const value = sealed.startsWith('KVMT.') && !this.referenceKeys
      ? JSON.parse(Buffer.from(sealed.slice(5), 'base64url').toString('utf8')) as Record<string, string>
      : this.referenceKeys?.open(sealed);
    if (!value?.sshKey || !value.hostKey) throw new Error(`invalid ${this.driver.name} world handle`);
    return value;
  }
}

function keysOf(sealed: Record<string, string>): VmBootKeys {
  return { hostPrivateKey: sealed.hostPrivateKey!, authorizedKey: sealed.clientKey! };
}

/** Run a root script detached from the SSH connection and wait for its exit
 * status, riding out dropped connections and an sshd restart. */
export async function runDetached(transport: SshTransport, script: string, sudo: boolean, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const file = `/tmp/karmax-run-${crypto.randomBytes(6).toString('hex')}.sh`;
  await transport.writeFile(file, Buffer.from(script), 0o700);
  const started = await transport.exec(`${sudo ? 'sudo -n ' : ''}setsid sh -c 'bash "$0" > "$0.log" 2>&1; echo $? > "$0.exit"' ${quote(file)} < /dev/null > /dev/null 2>&1 &`,
    { timeoutMs: 60_000 });
  if (started.code !== 0) throw new Error(`could not start (status ${started.code})`);
  const until = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    try {
      const status = await transport.exec(`cat ${quote(`${file}.exit`)} 2>/dev/null`, { timeoutMs: 30_000 });
      const code = status.stdout.toString().trim();
      if (code !== '') {
        if (code === '0') { await transport.exec(`${sudo ? 'sudo -n ' : ''}rm -f ${quote(file)} ${quote(`${file}.log`)} ${quote(`${file}.exit`)}`, { timeoutMs: 30_000 }).catch(() => undefined); return; }
        const log = await transport.exec(`tail -n 400 ${quote(`${file}.log`)}`, { timeoutMs: 30_000 }).catch(() => undefined);
        throw new Error(vmProvisionFailure(log?.stdout.toString() ?? '', code));
      }
    } catch (error) {
      if (!(error instanceof VmTransportError)) throw error;
      transport.reset(); // the machine may be restarting sshd; ask again
    }
    if (Date.now() > until) throw new Error(`still running after ${Math.round(timeoutMs / 60_000)} minutes`);
  }
}

async function growFilesystem(transport: SshTransport, home: string): Promise<void> {
  // Nothing kept back for root (provision.ts): the agent is not root.
  await transport.exec(`source="$(findmnt -no SOURCE ${quote(home)})" && sudo -n resize2fs "$source" && { sudo -n tune2fs -m 0 "$source" > /dev/null 2>&1 || true; }`, { timeoutMs: 120_000 });
}

/** A machine that never answered SSH: retried as infrastructure (a new machine, or a later try). */
export class MachineUnreachable extends ProviderOutage {
  constructor(message: string) { super(message); this.name = 'MachineUnreachable'; }
}

/** Wait for sshd: a booting machine refuses or resets connections for a while. */
interface Readiness { ms: number; probe: string }

/**
 * Wait until the machine is ready for a world: it answers SSH and the probe
 * passes (its boot has finished). A machine that never gets there is broken,
 * not busy (`MachineUnreachable`): its boot script failed before the end (its
 * volume never appeared), and nothing may run on it.
 */
async function waitReachable(transport: SshTransport, { ms, probe }: Readiness, signal?: AbortSignal): Promise<void> {
  const until = Date.now() + ms;
  let last: unknown;
  let booting = false;
  for (let attempt = 0; Date.now() < until; attempt++) {
    signal?.throwIfAborted();
    try {
      const result = await transport.exec(probe, { timeoutMs: 20_000, retry: false });
      if (result.code === 0) return;
      booting = true;
    } catch (error) { last = error; booting = false; transport.reset(); }
    await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, 500 * (attempt + 1))));
  }
  const within = `within ${Math.max(1, Math.round(ms / 60_000))} minute${ms > 90_000 ? 's' : ''}`;
  throw new MachineUnreachable(booting ? `the machine answered SSH but did not finish booting ${within}`
    : `the machine did not answer SSH ${within}: ${last instanceof Error ? last.message : String(last)}`);
}

/** Trusted provisioning over the world's own SSH connection. */
function provisionTarget(transport: SshTransport, signal?: AbortSignal): ProvisionTarget {
  return {
    async run(command, timeoutMs) {
      signal?.throwIfAborted();
      const result = await transport.exec(`bash -c ${quote(command)}`, { timeoutMs: timeoutMs ?? provisionTimeoutMs(), ...(signal ? { signal } : {}) });
      return { stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8'), code: result.code };
    },
    async writeFile(remotePath, content) {
      signal?.throwIfAborted();
      await transport.writeFile(remotePath, Buffer.isBuffer(content) ? content : Buffer.from(content), 0o600);
    },
  };
}

/** The ledger keys of a provider account's deleted worlds (`…:<world>`). */
function finalUsageKey(kind: string, scope: string | undefined): string {
  return `vm-final-usage:${kind}:${scope ?? '-'}:`;
}

/** The callers of a wake, nearest first, without this file's frames. */
function wakeCaller(): string {
  return (new Error().stack ?? '').split('\n').slice(1).map((line) => line.trim().replace(/^at /, ''))
    .filter((line) => !line.includes('/world/vm/provider.') && !line.includes('node:internal')).slice(0, 6).join(' < ');
}
