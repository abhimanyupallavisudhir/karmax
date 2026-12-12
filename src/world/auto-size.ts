import { AUTO_SIZE, autoDimensions, estimateComputer, fitAuto, sizeUp, type AutoSizeMeta } from '../domain/auto-size.js';
import { LOCAL_WORLD_KINDS, isCloudProvider, machineShape, describeMachine, type MachineShape } from '../domain/computer.js';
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

interface Bump extends MachineShape {
  reason: string; generation: number; at: number;
  /** The memory guard's kills the world had counted when it asked: only more mean it ran out again. */
  kills?: number;
}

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
    // Not swallowed: a lookup that fails must not size the task as if its
    // account had no limits (the rehearsal's E2B task, #1202: a lookup that
    // always threw left Auto unbounded, and the router refused its size).
    const limits = typeof args.limits === 'function' ? await args.limits() : args.limits;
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
  // A runner pool with a fixed capacity (self-hosted) holds no world bigger
  // than itself: Auto never asks for more than it would admit.
  const pool = await poolLimits(store, config.runnerPoolId);
  for (const key of ['cpu', 'memoryMb'] as const)
    if (pool?.[key] != null && filled[key] != null && filled[key]! > pool[key]!) {
      filled[key] = pool[key];
      if (key === 'memoryMb') auto = { ...auto, reason: `${Math.round((pool.memoryMb! / 1024) * 10) / 10} GB, the most its runner pool holds` };
    }
  if (!Object.keys(filled).length) return { config };
  return { config: { ...config, resources: { ...config.resources, ...filled } }, auto };
}

/**
 * `fill` on the account its machine is made on, which allows at most
 * `limits`: each size Auto chose above that is the account's most, and its
 * reason says so (domain fitAuto). Auto's sizes are within what the task may
 * run on as a whole ("Any": each size's most on some account), so only here,
 * on the one account, do they meet its caps: a size nobody set never makes a
 * task unfit for an account (wiki features/auto-computers § Limits).
 */
export function fitAutoFill<T extends Partial<ProjectConfig>>(fill: AutoFill<T>, limits: ComputerLimits | undefined): AutoFill<T> {
  if (!fill.auto || !limits) return fill;
  const fitted = fitAuto(machineShape(fill.config), fill.auto.dimensions, limits, fill.auto.reason);
  if (!fitted.capped.length) return fill;
  const resources = { ...fill.config.resources };
  for (const key of fitted.capped) resources[key] = fitted.shape[key];
  return { config: { ...fill.config, resources }, auto: { ...fill.auto, reason: fitted.reason ?? fill.auto.reason } };
}

/** The most one world may have in a configured runner pool whose capacity is
 * enforced (src/store/db.ts requestWorldLease: not a hosted customer world). */
async function poolLimits(store: Store, runnerPoolId: string | undefined): Promise<ComputerLimits | undefined> {
  if (!runnerPoolId) return undefined;
  const pool = await store.getRunnerPool(runnerPoolId).catch(() => undefined);
  if (!pool?.enabled) return undefined;
  if (store.hosted && !LOCAL_WORLD_KINDS.includes(pool.provider) && (pool.mode === 'customer' || pool.mode === 'managed')) return undefined;
  return { cpu: pool.capacity.cpu, memoryMb: pool.capacity.memoryMb };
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
 * or the sandbox's metrics show it full): the task asks for the next size up
 * from the machine it is on, within `limits`. Returns the change, or undefined
 * when its memory was chosen by someone (that size wins), a move up is already
 * pending (the machine is still smaller than the last ask), the guard has
 * killed nothing since the last ask in this world (`kills`: its running count,
 * which a VM's disk keeps across a resize in place), or it is the largest `limits` allow.
 */
export async function bumpAutoSize(store: Pick<Store, 'kvGet' | 'kvSet'>, taskId: string,
  world: { generation?: number; meta?: Record<string, unknown> }, limits: ComputerLimits = {}, evidence: { kills?: number } = {}):
  Promise<{ from: MachineShape; to: MachineShape; reason: string } | undefined> {
  const auto = world.meta?.autoSize as AutoSizeMeta | undefined;
  if (!auto?.dimensions.includes('memoryMb')) return undefined;
  const from = { ...(world.meta?.computer as MachineShape | undefined) };
  const prior = await readBump(store, taskId);
  const current = from.memoryMb ?? AUTO_SIZE.minimum.memoryMb;
  if (prior?.memoryMb != null && prior.memoryMb > current) return undefined;
  // The count is the world's own (its log): a new world starts again from zero.
  if (prior && evidence.kills != null && prior.generation === (world.generation ?? 1) && evidence.kills <= (prior.kills ?? 0)) return undefined;
  const up = sizeUp(from, limits);
  if (!up) return undefined;
  const to: MachineShape = { ...from, memoryMb: up.memoryMb, ...(auto.dimensions.includes('cpu') ? { cpu: up.cpu } : {}) };
  const gb = (mb: number | undefined) => `${Math.round((mb ?? AUTO_SIZE.minimum.memoryMb) / 1024)} GB`;
  const reason = `${gb(to.memoryMb)}, after running out of memory at ${gb(from.memoryMb)}`;
  await store.kvSet(autoBumpKey(taskId), JSON.stringify({ ...prior, memoryMb: to.memoryMb,
    ...(to.cpu != null ? { cpu: to.cpu } : {}), reason, generation: world.generation ?? 1, at: Date.now(),
    ...(evidence.kills != null ? { kills: evidence.kills } : prior?.kills != null ? { kills: prior.kills } : {}) } satisfies Bump));
  return { from, to, reason };
}

/** What the agent is told when Auto moves its task up a size. */
export function autoBumpNotice(change: { from: MachineShape; to: MachineShape }, brand: string): string {
  return `[${brand} computer change]\n\nThis task ran out of memory on ${describeMachine(change.from)}, so Auto gives it `
    + `${describeMachine(change.to)}. You move to it when this task parks: end your turn with pause(3) without jobs `
    + '(stop any job first). You resume with every tracked file and uncommitted change; Git-ignored files (dependencies, '
    + 'build output) and running processes do not carry over, except on a VM, whose disk keeps everything.';
}
