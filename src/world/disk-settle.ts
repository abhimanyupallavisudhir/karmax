import type { Store } from '../store/db.js';
import { normalizeComputer } from '../domain/computer.js';
import { outgrownDiskGb } from '../domain/disk-growth.js';
import { setupDataNeed } from './data-disk.js';

/**
 * A disk setting no computer will give, settled to what the task needs (wiki
 * features/computers § Out of disk).
 *
 * pramana#231 (2026-12-05): its owner pressed Bigger disk twice after its
 * 217 GB disk filled, which then set Disk to the account's ceiling, 1024 GB.
 * Hetzner's account had ~384 GB of volume space left and refused; no other
 * computer gave 1024 GB within the task's price limit. The lifecycle sweep
 * tried the growth again for five hours, then moved the world to "Any" — where
 * a restore at 1024 GB could only wait for a machine. Each Retry woke the full
 * disk or waited, and looked like it did nothing.
 *
 * So when a disk size is refused (an account's own refusal, or no computer the
 * task may use gives it), and the task's disk filled, its setting comes down
 * to what it measurably needs — the project's data once plus twice the rest
 * (domain/disk-growth.ts), never below the disk it already has — and the
 * caller tries once more at that size. Without a measured need (the disk never
 * filled) the setting is a person's choice and stays; the caller reports the
 * refusal once.
 */

/** The disk a task needs, measured from the disk that filled: only while that
 * fill is the last thing known of its disk (`disk-full:<task>`, cleared at the
 * next turn's start), from the reading taken then (`world-usage:<task>`). */
export async function measuredDiskNeed(store: Pick<Store, 'kvGet' | 'listResourceAttachments' | 'getResourceRevision' | 'getTask'>,
  taskId: string, projectId: string): Promise<{ neededGb: number; filledGb: number } | undefined> {
  if (!(await store.kvGet(`disk-full:${taskId}`))) return undefined;
  let totalMb: number | undefined;
  try { totalMb = Number((JSON.parse((await store.kvGet(`world-usage:${taskId}`)) ?? 'null') as { disk?: { totalMb?: number } } | null)?.disk?.totalMb); }
  catch { totalMb = undefined; }
  if (!totalMb || !Number.isFinite(totalMb) || totalMb <= 0) return undefined;
  const filledGb = Math.round(totalMb / 1024);
  const data = await setupDataNeed(store, projectId, {}, { taskId }).catch(() => undefined);
  return { neededGb: outgrownDiskGb(filledGb, data?.bytes ?? 0), filledGb };
}

export interface SettledDisk { fromGb: number; toGb: number; neededGb: number }

/**
 * Lower the task's own disk setting to its measured need when a disk of the
 * setting's size was refused (`refused`: why), never below `haveGb` (the disk
 * its world has now). Records `world.disk-settled`. Undefined when nothing
 * changed: no own setting, no measured need, or the setting is not above it.
 */
export async function settleDiskSetting(store: Store, taskId: string, refused: string, haveGb = 0): Promise<SettledDisk | undefined> {
  const task = await store.taskMetadataAsync(taskId);
  if (!task) return undefined;
  let own: Record<string, unknown>;
  try { own = { ...normalizeComputer(task.params?.computer) }; } catch { return undefined; }
  const fromGb = Number(own.diskGb);
  if (!Number.isFinite(fromGb) || fromGb <= 0) return undefined;
  const need = await measuredDiskNeed(store, taskId, task.projectId);
  if (!need) return undefined;
  const toGb = Math.max(need.neededGb, Math.ceil(haveGb));
  if (toGb >= fromGb) return undefined;
  await store.patchTaskParams(taskId, { computer: { ...own, diskGb: toGb } });
  await store.appendEvent({ taskId, type: 'world.disk-settled', ts: Date.now(),
    payload: { from: { diskGb: fromGb }, to: { diskGb: toGb }, neededGb: need.neededGb, filledGb: need.filledGb, reason: refused.slice(0, 300) } });
  return { fromGb, toGb, neededGb: need.neededGb };
}

/** What people and the agent read about it, in one sentence. */
export function settledDiskLine(settled: SettledDisk, refused: string): string {
  return `Disk set to ${settled.toGb} GB, what this task needs (~${settled.neededGb} GB): ${settled.fromGb} GB was not available `
    + `(${refused.replace(/\s+/g, ' ').trim().replace(/\.$/, '').slice(0, 240)})`;
}
