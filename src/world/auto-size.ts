import { AUTO_SIZE, autoDimensions, estimateComputer, sizeUp, type AutoSizeMeta } from '../domain/auto-size.js';
import { isCloudProvider, machineShape, describeMachine, type MachineShape } from '../domain/computer.js';
import type { ComputerLimits } from '../domain/computer-limits.js';
import type { Project, ProjectConfig } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { projectUsage } from '../store/world-usage.js';

/**
 * Auto computer size, applied (wiki features/auto-computers). The pure rule
 * is src/domain/auto-size.ts; this reads its inputs and remembers its outputs.
 *
 * A Computer whose CPU, memory or disk nobody set (task, project, organization)
 * gets that size from Auto:
 * - a new world (createWorld): from the project's recent `world_usage` rows;
 * - a world that exists, or one restored from it (a resize, a move, a wake):
 *   the size its world was given (`meta.computer`), so history moving on never
 *   resizes a running task;
 * - raised by the task's own bump (kv `auto-size-bump:<task>`), set when it
 *   ran out of memory: the sweep then moves it to the bigger machine at its
 *   next park, as a person's resize does, and the project learns from the row.
 */

export const autoBumpKey = (taskId: string) => `auto-size-bump:${taskId}`;

interface Bump extends MachineShape { reason: string; generation: number; at: number }

async function readBump(store: Pick<Store, 'kvGet'>, taskId: string): Promise<Bump | undefined> {
  const raw = await store.kvGet(autoBumpKey(taskId));
  if (!raw) return undefined;
  try { return JSON.parse(raw) as Bump; } catch { return undefined; }
}

export interface AutoFill<T extends Partial<ProjectConfig>> {
  config: T;
  /** Present when Auto chose some size. */
  auto?: AutoSizeMeta;
}

/**
 * `config` with the sizes Auto chooses filled in. `world` is the task's
 * current (or last) world: its recorded size is kept. `limits` bounds a new
 * estimate (the account it runs on; for "Any", the largest any reachable one
 * allows). A config on this machine, or with no computer, is returned as is.
 */
export async function fillAutoSize<T extends Partial<ProjectConfig>>(store: Store, args: {
  project: Project | { id: string }; taskId: string; config: T; limits?: ComputerLimits | (() => Promise<ComputerLimits | undefined>);
  world?: { meta?: Record<string, unknown> } | undefined; now?: number;
}): Promise<AutoFill<T>> {
  const { config } = args;
  if (!isCloudProvider(config.worldProvider)) return { config };
  const dimensions = autoDimensions(machineShape(config));
  if (!dimensions.length) return { config };
  const filled: MachineShape = {};
  let auto: AutoSizeMeta;
  const recorded = args.world?.meta?.computer as MachineShape | undefined;
  if (recorded) {
    for (const key of dimensions) if (recorded[key] != null) filled[key] = recorded[key];
    const before = args.world?.meta?.autoSize as AutoSizeMeta | undefined;
    // A world made before Auto keeps the provider's default: it is not resized.
    auto = before ?? { dimensions, reason: 'kept from when its computer was made', basis: 0 };
  } else {
    const now = args.now ?? Date.now();
    const records = await projectUsage(store.db, args.project.id,
      { since: now - AUTO_SIZE.windowMs, limit: AUTO_SIZE.recent, excludeTaskId: args.taskId });
    const limits = typeof args.limits === 'function' ? await args.limits().catch(() => undefined) : args.limits;
    const choice = estimateComputer(records, { ...(limits ? { limits } : {}), now });
    for (const key of dimensions) if (choice.shape[key] != null) filled[key] = choice.shape[key];
    auto = { dimensions, reason: choice.reason, basis: choice.basis };
  }
  const bump = await readBump(store, args.taskId);
  if (bump) {
    let raised = false;
    for (const key of dimensions) {
      const value = bump[key];
      if (value != null && value > (filled[key] ?? 0)) { filled[key] = value; raised = true; }
    }
    if (raised) auto = { ...auto, reason: bump.reason };
  }
  if (!Object.keys(filled).length) return { config };
  return { config: { ...config, resources: { ...config.resources, ...filled } }, auto };
}

/**
 * A task's effective config with its Auto sizes: what its next machine is made
 * as (a restore, a move) and what the sweep compares its world with. `world`
 * defaults to the task's current (or last) world.
 */
export async function sizedTaskConfig(store: Store, project: Project, taskId: string, options: {
  limits?: ComputerLimits | (() => Promise<ComputerLimits | undefined>); world?: { meta?: Record<string, unknown> } | null;
} = {}): Promise<AutoFill<ProjectConfig>> {
  const config = await store.effectiveTaskConfig(project, taskId);
  const world = options.world === undefined ? await store.currentWorld(taskId) : options.world ?? undefined;
  return fillAutoSize(store, { project, taskId, config, world, ...(options.limits ? { limits: options.limits } : {}) });
}

/**
 * A world whose Auto-sized memory ran out (the memory guard killed a command,
 * or the sandbox's metrics show it full): the task asks for the next size up,
 * once per world generation. Returns the change, or undefined when its memory
 * was chosen by someone (that size wins), it already moved up from this world,
 * or it is the largest `limits` allow.
 */
export async function bumpAutoSize(store: Pick<Store, 'kvGet' | 'kvSet'>, taskId: string,
  world: { generation?: number; meta?: Record<string, unknown> }, limits: ComputerLimits = {}):
  Promise<{ from: MachineShape; to: MachineShape; reason: string } | undefined> {
  const auto = world.meta?.autoSize as AutoSizeMeta | undefined;
  if (!auto?.dimensions.includes('memoryMb')) return undefined;
  const generation = world.generation ?? 1;
  const prior = await readBump(store, taskId);
  if (prior && prior.generation >= generation) return undefined;
  const from = { ...(world.meta?.computer as MachineShape | undefined) };
  const up = sizeUp(from, limits);
  if (!up) return undefined;
  const to: MachineShape = { ...from, memoryMb: up.memoryMb, ...(auto.dimensions.includes('cpu') ? { cpu: up.cpu } : {}) };
  const gb = (mb: number | undefined) => `${Math.round((mb ?? AUTO_SIZE.minimum.memoryMb) / 1024)} GB`;
  const reason = `${gb(to.memoryMb)}, after running out of memory at ${gb(from.memoryMb)}`;
  await store.kvSet(autoBumpKey(taskId), JSON.stringify({ ...(prior ?? {}), memoryMb: to.memoryMb,
    ...(to.cpu != null ? { cpu: to.cpu } : {}), reason, generation, at: Date.now() } satisfies Bump));
  return { from, to, reason };
}

/** What the agent is told when Auto moves its task up a size. */
export function autoBumpNotice(change: { from: MachineShape; to: MachineShape }, brand: string): string {
  return `[${brand} computer change]\n\nThis task ran out of memory on ${describeMachine(change.from)}, so Auto gives it `
    + `${describeMachine(change.to)}. You move to it when this task parks: end your turn with pause(3) without jobs `
    + '(stop any job first). You resume with every tracked file and uncommitted change; Git-ignored files (dependencies, '
    + 'build output) and running processes do not carry over, except on a VM, whose disk keeps everything.';
}
