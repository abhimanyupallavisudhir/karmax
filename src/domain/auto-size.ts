import type { ComputerLimits } from './computer-limits.js';
import type { MachineShape } from './computer.js';

/**
 * Auto computer size (wiki features/auto-computers): a task whose Computer
 * names no CPU, memory or disk gets a machine sized from what the recent tasks
 * of its project actually used, plus headroom; a project without history gets
 * the floor. A size anybody chose (the task, its project or its organization)
 * always wins, dimension by dimension.
 *
 * Measured on tavya.io, 2026-11-04 … 12-04 (wiki features/auto-computers §
 * Before): of 402 tasks on 2 GB outside the smoke checks, 158 (39%) had a
 * command killed by the memory guard or were moved to a bigger machine; on
 * 4 GB 12 of 347 had a kill, on 8 GB 6 of 140. Hence the floor of 4 GB.
 *
 * Pure: the records come from `world_usage` (src/store/world-usage.ts), the
 * limits from the account(s) the task may run on.
 */

/** One world's measured use: its machine and the most it used. */
export interface UsageRecord {
  /** When it was last measured (ms). */
  at: number;
  /** The machine as asked (total disk, GB; memory, MiB). */
  machine: MachineShape;
  /** The most memory in use at once (MemTotal − MemAvailable, or the cgroup's), MiB. */
  peakMemoryMb?: number;
  /** The most disk in use at once, MB. */
  peakDiskMb?: number;
  /** The highest 1-minute load average seen. */
  peakLoad?: number;
  /** A command was killed for memory, or the sandbox ran out of it. */
  outOfMemory?: boolean;
  /** Its disk filled up. */
  outOfDisk?: boolean;
}

export interface AutoChoice {
  shape: Required<Pick<MachineShape, 'cpu' | 'memoryMb'>> & Pick<MachineShape, 'diskGb'>;
  /** How many records it was estimated from (0: the floor). */
  basis: number;
  /** "8 GB, from the last 20 tasks" — what people and agents read after "Auto: ". */
  reason: string;
}

export const AUTO_SIZE = {
  /** The newest records considered, and how old they may be. */
  recent: 20,
  windowMs: 30 * 86_400_000,
  /** Fewer measured tasks than this and the floor still applies. */
  trusted: 5,
  /** Peak × headroom is what a task is given room for. */
  headroom: 1.25,
  /** A project without (enough) history. */
  floor: { cpu: 2, memoryMb: 4096 },
  /** The least Auto ever gives. */
  minimum: { cpu: 2, memoryMb: 2048 },
  /** Below this a disk is the provider's default (E2B 22 GB, VMs 20 GB). */
  defaultDiskGb: 20,
} as const;

/** Memory comes in these steps (MiB): one step up is what "a size up" means. */
export const MEMORY_STEPS = [2048, 4096, 8192, 16_384, 32_768, 65_536, 131_072, 262_144] as const;

function stepUp(mb: number): number {
  return MEMORY_STEPS.find((step) => step >= mb) ?? MEMORY_STEPS.at(-1)!;
}
const pow2 = (value: number) => 2 ** Math.ceil(Math.log2(Math.max(1, value)));
const gbText = (mb: number) => `${Number.isInteger(mb / 1024) ? mb / 1024 : (mb / 1024).toFixed(1)} GB`;

/** What one record says the project needs: its peak with headroom, or — when
 * it ran out — the next size up from the machine it ran out on. */
function memoryNeed(record: UsageRecord): number | undefined {
  const machine = record.machine.memoryMb ?? AUTO_SIZE.minimum.memoryMb;
  if (record.outOfMemory) return stepUp(machine + 1);
  return record.peakMemoryMb != null ? record.peakMemoryMb * AUTO_SIZE.headroom : undefined;
}
function diskNeedGb(record: UsageRecord): number | undefined {
  if (record.outOfDisk && record.machine.diskGb) return record.machine.diskGb * 2;
  return record.peakDiskMb != null ? (record.peakDiskMb / 1024) * AUTO_SIZE.headroom : undefined;
}

/** The records that count: measured, within the window, the newest first. */
export function recentRecords(records: UsageRecord[], now = Date.now()): UsageRecord[] {
  return records.filter((record) => record.at >= now - AUTO_SIZE.windowMs
    && (record.peakMemoryMb != null || record.outOfMemory || record.peakDiskMb != null))
    .sort((a, b) => b.at - a.at).slice(0, AUTO_SIZE.recent);
}

/**
 * The machine Auto gives a new task of a project with these records, within
 * `limits` (the account it will run on; for "Any", the largest any reachable
 * account allows). The highest need of the recent tasks wins, not a
 * percentile: a run out of memory costs a restart, the agent's time and its
 * model's tokens, far more than a bigger machine's minutes (stated trade-off:
 * one hungry task raises the size of the next twenty).
 */
export function estimateComputer(all: UsageRecord[], options: { limits?: ComputerLimits; now?: number } = {}): AutoChoice {
  const records = recentRecords(all, options.now);
  const memoryNeeds = records.map(memoryNeed).filter((value): value is number => value != null);
  const loads = records.map((record) => record.peakLoad).filter((value): value is number => value != null);
  const disks = records.map(diskNeedGb).filter((value): value is number => value != null);
  const trusted = memoryNeeds.length >= AUTO_SIZE.trusted;
  const floor = trusted ? AUTO_SIZE.minimum : AUTO_SIZE.floor;
  let memoryMb = stepUp(Math.max(floor.memoryMb, ...memoryNeeds));
  const limited: string[] = [];
  const limits = options.limits ?? {};
  if (limits.memoryMb != null && memoryMb > limits.memoryMb) { memoryMb = limits.memoryMb; limited.push('memory'); }
  // CPUs: the busiest recent task's load, in powers of two; never fewer than
  // one per 4 GB it is given (a machine that needs the memory usually builds with it).
  let cpu = pow2(Math.max(floor.cpu, pow2(Math.max(0, ...loads)), Math.floor(memoryMb / 4096)));
  if (limits.cpu != null && cpu > limits.cpu) cpu = limits.cpu;
  const disk = disks.length ? Math.max(...disks) : 0;
  let diskGb = disk > AUTO_SIZE.defaultDiskGb ? Math.ceil(disk / 10) * 10 : undefined;
  if (limits.diskGb != null && diskGb != null && diskGb > limits.diskGb) { diskGb = limits.diskGb; limited.push('disk'); }
  const basis = records.length;
  const why = limited.includes('memory') ? MOST_ALLOWED
    : basis === 0 ? 'no history yet'
      : !trusted ? `at least ${gbText(AUTO_SIZE.floor.memoryMb)} until ${AUTO_SIZE.trusted} tasks are measured`
        : `from the last ${basis} task${basis === 1 ? '' : 's'}`;
  const reason = `${gbText(memoryMb)}, ${why}${limited.includes('disk') ? diskNote(diskGb!) : ''}`;
  return { shape: { cpu, memoryMb, ...(diskGb != null ? { diskGb } : {}) }, basis, reason };
}

const MOST_ALLOWED = 'the most this account allows';
const diskNote = (diskGb: number) => `; ${diskGb} GB disk, ${MOST_ALLOWED}`;
const DISK_NOTE = new RegExp(`; \\d+ GB disk, ${MOST_ALLOWED}$`);

export type AutoDimension = 'cpu' | 'memoryMb' | 'diskGb';

/**
 * `shape` on an account that allows at most `limits`: each size Auto chose
 * (`dimensions`) above it becomes the account's most — never a reason to
 * refuse the account. A size someone set is left alone: that one may still
 * not fit, and people are told so. `reason` (what Auto said) says what the
 * account cut, as estimateComputer does.
 */
export function fitAuto<T extends MachineShape>(shape: T, dimensions: readonly AutoDimension[], limits: ComputerLimits | undefined,
  reason?: string): { shape: T; capped: AutoDimension[]; reason?: string } {
  const capped: AutoDimension[] = [];
  const out = { ...shape };
  for (const key of dimensions) {
    const most = limits?.[key];
    if (most != null && out[key] != null && out[key]! > most) { out[key] = most as T[typeof key]; capped.push(key); }
  }
  if (!capped.length || reason == null) return { shape: capped.length ? out : shape, capped, ...(reason != null ? { reason } : {}) };
  let said = capped.includes('memoryMb') ? `${gbText(out.memoryMb!)}, ${MOST_ALLOWED}${DISK_NOTE.exec(reason)?.[0] ?? ''}` : reason;
  if (capped.includes('diskGb')) said = said.replace(DISK_NOTE, '') + diskNote(out.diskGb!);
  return { shape: out, capped, reason: said };
}

/** The next size up for a task that ran out of memory on `machine`, or
 * undefined when it is already the largest `limits` allow. CPU follows memory
 * (one per 4 GB), never down. */
export function sizeUp(machine: MachineShape, limits: ComputerLimits = {}): (Required<Pick<MachineShape, 'cpu' | 'memoryMb'>>) | undefined {
  const current = machine.memoryMb ?? AUTO_SIZE.minimum.memoryMb;
  let memoryMb = stepUp(current + 1);
  if (limits.memoryMb != null) memoryMb = Math.min(memoryMb, limits.memoryMb);
  if (memoryMb <= current) return undefined;
  let cpu = Math.max(machine.cpu ?? AUTO_SIZE.minimum.cpu, Math.floor(memoryMb / 4096));
  if (limits.cpu != null) cpu = Math.min(cpu, limits.cpu);
  return { cpu, memoryMb };
}

/** Which of a Computer's sizes Auto chooses: those nobody set. */
export function autoDimensions(asked: MachineShape | undefined): AutoDimension[] {
  return (['cpu', 'memoryMb', 'diskGb'] as const).filter((key) => asked?.[key] == null);
}

/** What Auto decided for a world, recorded on its handle (`meta.autoSize`)
 * and shown on the task page: "Auto: 8 GB, from the last 20 tasks". */
export interface AutoSizeMeta {
  /** The dimensions Auto chose (the rest were set by someone). */
  dimensions: AutoDimension[];
  reason: string;
  basis: number;
}

/** The reason recorded on a world's handle, if Auto chose its memory or CPU
 * (a disk alone is not worth naming). */
export function autoReason(meta: Record<string, unknown> | undefined): string | undefined {
  const auto = meta?.autoSize as AutoSizeMeta | undefined;
  return auto?.reason && auto.dimensions?.some((key) => key !== 'diskGb') ? auto.reason : undefined;
}

export function autoSizeLabel(meta: AutoSizeMeta | undefined): string | undefined {
  return meta?.reason ? `Auto: ${meta.reason}` : undefined;
}
