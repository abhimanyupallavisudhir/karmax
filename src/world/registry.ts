import { AsyncLocalStorage } from 'node:async_hooks';
import { WorldOperationLock } from './operation-lock.js';
import { SharedWorldCoordination } from './shared-coordination.js';
import { accessCaller } from './access-holders.js';
import { World, WorldHandle, WorldKind, WorldLifecycleState, WorldOpenOptions, WorldProvider, WorldSpec, WorldNotRunningError } from './types.js';
import { WorktreeProvider } from './worktree.js';
import { MemoryWorldProvider } from './memory.js';
import { NoneWorldProvider } from './none.js';
import { ContainerWorldProvider } from './container.js';
import { E2BWorldProvider } from './e2b.js';
import { DaytonaWorldProvider } from './daytona.js';
import { agent37WorldProvider, awsWorldProvider, flyWorldProvider, gcpWorldProvider, hetznerWorldProvider } from './vm/providers.js';

/**
 * Selects a world provider by kind. `createWorld` dispatches to the configured
 * provider (SPEC §11.1); the workflow talks only to the WorldHandle, so
 * worktree → container → remote is a config change, not a code change.
 */
export class WorldRegistry {
  private readonly recoveryDisabled = new AsyncLocalStorage<boolean>();
  private readonly operations: WorldOperationLock;
  private readonly shared?: SharedWorldCoordination;
  private readonly accessors = new Map<string, number>();
  /** Who holds each world's access in this process: label → count. */
  private readonly holderLabels = new Map<string, Map<string, number>>();
  private providers = new Map<WorldKind, WorldProvider>();
  private resolveHandle?: (handle: WorldHandle) => WorldHandle | undefined | Promise<WorldHandle | undefined>;
  private recover?: (handle: WorldHandle, error: unknown) => Promise<WorldHandle | undefined>;

  constructor(options: { coordinationDirectory?: string } = {}) {
    if (options.coordinationDirectory) this.shared = new SharedWorldCoordination(options.coordinationDirectory);
    this.operations = new WorldOperationLock(this.shared);
    this.register(new WorktreeProvider());
    this.register(new MemoryWorldProvider());
    this.register(new NoneWorldProvider());
    this.register(new ContainerWorldProvider());
    this.register(new E2BWorldProvider());
    this.register(new DaytonaWorldProvider());
    this.register(flyWorldProvider());
    this.register(hetznerWorldProvider());
    this.register(awsWorldProvider());
    this.register(gcpWorldProvider());
    this.register(agent37WorldProvider());
  }

  register(p: WorldProvider) {
    this.providers.set(p.kind, p);
  }

  setHandleResolver(resolve: (handle: WorldHandle) => WorldHandle | undefined | Promise<WorldHandle | undefined>): void {
    this.resolveHandle = resolve;
  }

  setRecoveryHandler(recover: (handle: WorldHandle, error: unknown) => Promise<WorldHandle | undefined>): void {
    this.recover = recover;
  }

  get(kind: WorldKind): WorldProvider {
    const p = this.providers.get(kind);
    if (!p) throw new Error(`no world provider for kind "${kind}"`);
    return p;
  }

  catalog(): Array<{ provider: string; parkable: boolean; capabilities?: WorldProvider['capabilities'] }> {
    return [...this.providers.values()].map((provider) => ({ provider: provider.kind,
      parkable: provider.parkable, capabilities: provider.capabilities }));
  }

  /** Providers that can enumerate the sandboxes this deployment owns, for the
   *  lifecycle sweep's orphan reaper (`WorldLifecycleManager.sweep`). */
  enumerable(): WorldProvider[] {
    return [...this.providers.values()].filter((provider) => typeof provider.listSandboxes === 'function');
  }

  /** Providers with periodic upkeep of their own (`WorldProvider.housekeep`). */
  housekept(): WorldProvider[] {
    return [...this.providers.values()].filter((provider) => typeof provider.housekeep === 'function');
  }

  /** Providers whose control plane exposes completed billable executions. */
  metered(): WorldProvider[] {
    return [...this.providers.values()].filter((provider) => typeof provider.listUsageEvents === 'function');
  }

  async create(kind: WorldKind, spec: WorldSpec): Promise<World> {
    return this.withOperation(spec.taskId, () => {
      spec.signal?.throwIfAborted();
      return this.get(kind).create(spec);
    });
  }

  withOperation<T>(worldId: string, operation: () => Promise<T>): Promise<T> {
    return this.operations.run(worldId, operation);
  }

  /** Pin `worldId` until the returned release. `holder` names who holds it
   * (default: the request's route or the activity, src/world/access-holders.ts),
   * which `accessHolders` reports to a park that waits for it. */
  async holdAccess(worldId: string, holder = accessCaller()): Promise<() => void> {
    const releaseShared = await this.shared?.holdAccess(worldId, holder);
    this.accessors.set(worldId, this.activeAccessCount(worldId) + 1);
    const labels = this.holderLabels.get(worldId) ?? new Map<string, number>();
    labels.set(holder, (labels.get(holder) ?? 0) + 1);
    this.holderLabels.set(worldId, labels);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseShared?.();
      const count = this.activeAccessCount(worldId) - 1;
      if (count > 0) this.accessors.set(worldId, count);
      else this.accessors.delete(worldId);
      const left = (labels.get(holder) ?? 1) - 1;
      if (left > 0) labels.set(holder, left); else labels.delete(holder);
      if (!labels.size && this.holderLabels.get(worldId) === labels) this.holderLabels.delete(worldId);
    };
  }
  activeAccessCount(worldId: string): number { return this.accessors.get(worldId) ?? 0; }

  /** Who holds `worldId`'s access now: in this process or, with shared
   * coordination, any process (`<label> (pid N)`). For events and logs only:
   * whether it is held is `hasActiveAccess`. */
  async accessHolders(worldId: string): Promise<string[]> {
    if (this.shared) return this.shared.accessHolders(worldId);
    return [...(this.holderLabels.get(worldId)?.keys() ?? [])];
  }

  async hasActiveAccess(worldId: string): Promise<boolean> {
    return this.shared ? this.shared.hasAccess(worldId) : this.activeAccessCount(worldId) > 0;
  }

  /** Whether anything on this host still works in `worldId`: an operation
   * (a setup, restore, wake or park) running or waiting, or an access pinned
   * to it, in this process or, with shared coordination, any other. What
   * holds a runner lease its world's handle does not name (runners.ts). */
  async inUse(worldId: string): Promise<boolean> {
    if (this.operations.busy(worldId) || this.activeAccessCount(worldId) > 0) return true;
    return this.shared ? (await this.shared.hasOperation(worldId)) || (await this.shared.hasAccess(worldId)) : false;
  }

  withoutRecovery<T>(operation: () => Promise<T>): Promise<T> {
    return this.recoveryDisabled.run(true, operation);
  }

  async open(handle: WorldHandle, options?: WorldOpenOptions): Promise<World> {
    return this.withOperation(handle.id, async () => {
      const current = (await this.resolveHandle?.(handle)) ?? handle;
      try {
        const provider = this.get(current.kind);
        // Connecting to a paused sandbox resumes it (E2B does): ask its control plane first.
        if (options?.wake === false && provider.probe) {
          const probed = await provider.probe(current).catch(() => undefined);
          if (probed && probed !== 'ready') throw new WorldNotRunningError();
        }
        return await (options ? provider.open(current, options) : provider.open(current));
      } catch (error) {
        // Not waking it means not making it anew either.
        if (this.recoveryDisabled.getStore() || options?.wake === false) throw error;
        const restored = await this.recover?.(current, error);
        if (!restored) throw error;
        return this.get(restored.kind).open(restored);
      }
    });
  }

  async park(handle: WorldHandle): Promise<WorldHandle> {
    return this.withOperation(handle.id, async () => {
      const current = (await this.resolveHandle?.(handle)) ?? handle;
      const provider = this.get(current.kind);
      return provider.park ? provider.park(current) : current;
    });
  }

  async status(handle: WorldHandle): Promise<WorldLifecycleState> {
    const current = (await this.resolveHandle?.(handle)) ?? handle;
    const provider = this.get(current.kind);
    return provider.status ? provider.status(current) : 'ready';
  }

  /** Provider-authoritative liveness for reconciliation; undefined = unknown. */
  async probe(handle: WorldHandle): Promise<WorldLifecycleState | undefined> {
    const current = (await this.resolveHandle?.(handle)) ?? handle;
    return this.get(current.kind).probe?.(current);
  }
}
