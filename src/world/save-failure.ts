import { diskGrowsAtStart } from '../domain/computer-limits.js';
import type { MachineShape } from '../domain/computer.js';
import type { WorldHandleRef } from '../domain/types.js';
import { outgrownDiskGb } from '../domain/disk-growth.js';
import type { Store } from '../store/db.js';
import type { WorldRegistry } from './registry.js';
import type { WorldHandle } from './types.js';
import { worldAccountLimits } from './connections.js';
import { setupDataNeed } from './data-disk.js';

/**
 * A world whose save failed (wiki features/computers § A save that fails).
 *
 * Saving a world — its checkpoint at a cancel, a park or a hibernation —
 * needs its machine running, so whatever saves it wakes it. When the save
 * fails, nothing used to stop it again: pramana #204's 16-CPU Fly machine ran
 * on after its cancel's save hit a full disk (2026-12-07, task #1297), with no
 * lease, until a person stopped it; #227's hibernations failed seven times the
 * same way. A failed save now never leaves a machine running that nothing
 * holds: it is stopped and its disk kept (the files are all there), the
 * failure is remembered for the task's page, and Free computer is the one
 * step that ends it. A full disk is grown first, once, the way an agent's
 * full disk is (#1268, domain/disk-growth.ts), and the save tried again.
 */

/** Why the last save of a world failed, while its machine is stopped for it. */
export interface SaveFailure { generation: number; error: string; at: number }

const key = (worldId: string) => `world-save-failed:${worldId}`;

export async function saveFailure(store: Store, handle: WorldHandleRef): Promise<SaveFailure | undefined> {
  const raw = await store.kvGet(key(handle.id));
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as SaveFailure;
    return value.generation === (handle.generation ?? 1) ? value : undefined;
  } catch { return undefined; }
}

/** A save went through (or the world is gone): nothing failed any more. */
export async function clearSaveFailure(store: Store, worldId: string): Promise<void> {
  if (await store.kvGet(key(worldId))) await store.kvDelete(key(worldId));
}

/** A disk that filled, however the tool said it. */
export function outOfDisk(error: unknown): boolean {
  return /no space left on device|ENOSPC|disk quota exceeded|not enough space on the disk/i.test(error instanceof Error ? error.message : String(error));
}

export interface SaveFailureDeps {
  store: Store;
  worlds: Pick<WorldRegistry, 'get' | 'park' | 'status' | 'hasActiveAccess'>;
  /** Frees a lease the world still records (RunnerPoolService.release). */
  release?: (leaseId: string, provider: string) => Promise<unknown>;
  record: (worldId: string, type: string, payload: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Grow a world's disk for a save that found it full, once: to what
 * `outgrownDiskGb` says it needs, within its account, in place. True when it
 * grew (the caller tries the save again); false when it can't here.
 */
export async function growForSave(deps: SaveFailureDeps, handle: WorldHandle, error: unknown, organizationId: string): Promise<boolean> {
  if (!outOfDisk(error)) return false;
  let provider;
  try { provider = deps.worlds.get(handle.kind); } catch { return false; }
  if (!provider.resize || diskGrowsAtStart(handle.kind)) return false;
  const machine = (handle.meta?.machine as MachineShape | undefined) ?? (handle.meta?.computer as MachineShape | undefined);
  const fromGb = Number(machine?.diskGb ?? 0);
  if (!fromGb) return false;
  const projectId = String(handle.meta?.projectId ?? '');
  const data = projectId ? await setupDataNeed(deps.store, projectId, {}, { taskId: handle.id }).catch(() => undefined) : undefined;
  const maxGb = (await worldAccountLimits(deps.store, handle, organizationId).catch(() => undefined))?.diskGb;
  const diskGb = Math.min(outgrownDiskGb(fromGb, data?.bytes ?? 0), maxGb ?? Number.POSITIVE_INFINITY);
  if (!(diskGb > fromGb)) return false;
  try {
    const result = await provider.resize(handle, { ...(handle.meta?.computer as MachineShape | undefined), diskGb });
    if (result.disk !== 'grown' && Number(result.machine.diskGb) < diskGb) return false;
    await deps.store.updateWorldMeta(handle, { machine: result.machine,
      computer: { ...(handle.meta?.computer as MachineShape | undefined), diskGb } });
    await deps.record(handle.id, 'world.resized', { provider: handle.kind, generation: handle.generation ?? 1,
      from: { diskGb: fromGb }, to: { diskGb }, inPlace: true, reason: 'save-out-of-disk' });
    return true;
  } catch { return false; }
}

/**
 * The save of `handle` failed with `error`: stop its machine and keep its disk
 * (a park), unless something holds or uses it, and remember why for its task's
 * page. The caller holds the world's transition lock. True when it stopped.
 */
export async function stopAfterFailedSave(deps: SaveFailureDeps, handle: WorldHandle, error: unknown): Promise<boolean> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  let provider;
  try { provider = deps.worlds.get(handle.kind); } catch { return false; }
  // Only a park that keeps every file: a VM's volume, a paused sandbox.
  if (!provider.parkable || !provider.park) return false;
  // A task at work, or anyone in its world (a terminal, a preview), keeps it.
  if (await deps.worlds.hasActiveAccess?.(handle.id)) return false;
  if ((await deps.store.taskMetadata(handle.id))?.lastView?.status === 'active') return false;
  const leaseId = typeof handle.meta?.worldLeaseId === 'string' ? handle.meta.worldLeaseId : undefined;
  await deps.worlds.park(handle);
  if ((await deps.worlds.status(handle)) !== 'parked') return false;
  if (leaseId) {
    await deps.release?.(leaseId, handle.kind);
    await deps.store.updateWorldMeta(handle, { worldLeaseId: null });
  }
  await deps.store.setWorldState(((await deps.store.currentWorld(handle.id)) ?? handle) as WorldHandle, 'parked');
  const failure: SaveFailure = { generation: handle.generation ?? 1, error: message, at: Date.now() };
  await deps.store.kvSet(key(handle.id), JSON.stringify(failure));
  await deps.record(handle.id, 'world.parked', { provider: handle.kind, reason: 'save-failed', error: message });
  return true;
}
