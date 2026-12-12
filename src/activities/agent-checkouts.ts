import { Context as activityContext } from '@temporalio/activity';
import type { World, WorldHandle } from '../world/types.js';
import type { AgentCheckout, AgentLanded, AgentSettle, ShareGuardOverwrite } from '../domain/types.js';
import { readShareGuardEvents, startShareGuard, stopShareGuard } from '../world/share-guard.js';
import {
  landAgentWorktrees, prepareAgentWorktrees, releaseAgentWorktrees, settleAgentWorktrees, worldFreeMemoryMb,
  type PrepareOptions,
} from '../world/agent-checkout.js';

/**
 * Concurrent agents' own checkouts (wiki planned/concurrent-agents § Files and
 * § Decided). Every call is idempotent and safe to retry: the workflow calls
 * them around a called-in agent's turn, and lands its branch into the task's
 * checkout only while no main-line turn is live. The Git and mount work is in
 * src/world/agent-checkout.ts and runs through the world's `exec`.
 */
export interface PrepareAgentCheckoutArgs {
  taskId: string;
  worldHandle: WorldHandle;
  /** Participant key, e.g. `agent-1`. */
  agent: string;
  /** `working-tree` (the main line is not live) starts it from a snapshot
   * commit of the checkout's working tree, `head` from the checkout's HEAD
   * (§ Decided 2): when its worktree is first made, and at a later turn when
   * its branch has nothing unlanded (it then starts where a new one would). */
  from: 'working-tree' | 'head';
}

export interface AgentCheckoutArgs {
  taskId: string;
  worldHandle: WorldHandle;
  agent: string;
}

export interface SettleAgentCheckoutArgs extends AgentCheckoutArgs {
  /** The commit message of what it leaves uncommitted, e.g. "Agent 1: <first line of its reply>". */
  message: string;
}

export interface LandAgentCheckoutArgs extends AgentCheckoutArgs {
  /** "Agent 1": names the merge and a commit of the checkout's own edits. */
  label: string;
}

export interface ShareGuardWatchArgs extends AgentCheckoutArgsBase {
  /** Bytes of the guard's events already reported; -1 at a new stretch (from the end now). */
  offset: number;
  /** Return with nothing new after this long (default 5 minutes). */
  maxWaitMs?: number;
}
interface AgentCheckoutArgsBase { taskId: string; worldHandle: WorldHandle }

/** What the share guard did: `running` with what it saw, `none` (no writable
 * project data), or `unavailable` (no root or no fanotify here: data is
 * shared unguarded). */
export interface ShareGuardWatch {
  state: 'running' | 'none' | 'unavailable';
  offset: number;
  overwrites: ShareGuardOverwrite[];
  reason?: string;
}

export interface AgentCheckoutDeps {
  /** Opens (wakes, leases) the task's world, as the task's own turns do. */
  openWorld?: (handle: WorldHandle, taskId?: string) => Promise<World>;
  /** Tests: the no-root fallback and its copy limit. */
  prepare?: PrepareOptions;
  /** Tests: the guard's deadline, and how often it is read. */
  shareGuard?: { deadlineMs?: number; pollMs?: number };
}

/** One change at a time per world and agent within this worker; landings of
 * one world one at a time (they write its checkout). */
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  const tail = next.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return next;
}

/** Heartbeat while a long copy (the no-root fallback) or snapshot runs. */
async function heartbeating<T>(work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const ctx = activityContext.current();
    timer = setInterval(() => { try { ctx.heartbeat(); } catch { /* cancellation surfaces through the activity */ } }, 5_000);
    timer.unref();
  } catch { /* direct calls (tests) have no activity context */ }
  try { return await work(); } finally { if (timer) clearInterval(timer); }
}

export function makeAgentCheckoutActivities(deps: AgentCheckoutDeps = {}) {
  const open = async (args: { worldHandle: WorldHandle; taskId: string }): Promise<World> => {
    if (!deps.openWorld) throw new Error('agent checkouts need the world registry');
    return deps.openWorld(args.worldHandle, args.taskId);
  };
  const perAgent = (args: AgentCheckoutArgs) => `${args.worldHandle.id}:${args.agent}`;
  return {
    /** Make (first turn) or refresh (later turns: overlay snapshots, data
     * links) the agent's own checkout, and say where it works. */
    async prepareAgentCheckout(args: PrepareAgentCheckoutArgs): Promise<AgentCheckout> {
      return serialized(perAgent(args), () => heartbeating(async () => {
        const { timings: _timings, mode: _mode, ...checkout } = await prepareAgentWorktrees(await open(args), args.agent, args.from, deps.prepare);
        return checkout;
      }));
    },
    /** After its turn: commit what it left, then check its branch against the
     * checkout's HEAD; a conflict is left as a merge in progress in its worktree. */
    async settleAgentCheckout(args: SettleAgentCheckoutArgs): Promise<AgentSettle> {
      return serialized(perAgent(args), () => heartbeating(async () => settleAgentWorktrees(await open(args), args.agent, args.message)));
    },
    /** Merge its branch into the checkout, never leaving conflict markers there. */
    async landAgentCheckout(args: LandAgentCheckoutArgs): Promise<AgentLanded> {
      return serialized(`${args.worldHandle.id}:landing`, () => serialized(perAgent(args),
        () => heartbeating(async () => landAgentWorktrees(await open(args), args.agent, args.label))));
    },
    /** Unmount its overlays and remove its worktree (its branch stays). */
    async releaseAgentCheckout(args: AgentCheckoutArgs): Promise<void> {
      return serialized(perAgent(args), () => heartbeating(async () => releaseAgentWorktrees(await open(args), args.agent)));
    },
    /** Start the share guard over the task's writable data (while two or
     * more agents work at once; idempotent) and wait for what it sees: returns
     * as soon as an agent overwrote another's file, or after `maxWaitMs`. */
    async watchShareGuard(args: ShareGuardWatchArgs): Promise<ShareGuardWatch> {
      const world = await open(args);
      let offset = args.offset < 0 ? (await readShareGuardEvents(world, -1)).offset : args.offset;
      const started = await startShareGuard(world, deps.shareGuard?.deadlineMs ? { deadlineMs: deps.shareGuard.deadlineMs } : {});
      if (started.state !== 'running') return { state: started.state, offset, overwrites: [], ...(started.state === 'unavailable' ? { reason: started.reason } : {}) };
      // A new stretch: say at once where its events begin, then watch.
      if (args.offset < 0) return { state: 'running', offset, overwrites: [] };
      const until = Date.now() + (args.maxWaitMs ?? 5 * 60_000);
      let ctx: ReturnType<typeof activityContext.current> | undefined;
      try { ctx = activityContext.current(); } catch { ctx = undefined; }
      for (;;) {
        const read = await readShareGuardEvents(world, offset);
        offset = read.offset;
        if (read.overwrites.length) return { state: 'running', offset, overwrites: read.overwrites };
        if (read.off) return { state: 'unavailable', offset, overwrites: [], reason: read.off };
        // Stopped (its lease ran out, the world slept): the next call starts it again.
        if (!read.running || Date.now() >= until) return { state: 'running', offset, overwrites: [] };
        const pollMs = deps.shareGuard?.pollMs ?? 2_000;
        if (ctx) { ctx.heartbeat(); await ctx.sleep(pollMs); }
        else await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
    /** Stop the share guard (fewer than two agents work now), with what it
     * saw after `offset` that no watch reported yet. */
    async stopShareGuard(args: AgentCheckoutArgsBase & { offset?: number }): Promise<{ overwrites: ShareGuardOverwrite[] }> {
      const world = await open(args);
      const last = args.offset !== undefined && args.offset >= 0 ? (await readShareGuardEvents(world, args.offset).catch(() => undefined))?.overwrites ?? [] : [];
      await stopShareGuard(world);
      return { overwrites: last };
    },
    /** The world's free memory, cgroup-aware (§ Decided 3); undefined when unknown. */
    async worldFreeMemory(args: { taskId: string; worldHandle: WorldHandle }): Promise<{ freeMb?: number }> {
      const freeMb = await worldFreeMemoryMb(await open(args)).catch(() => undefined);
      return freeMb === undefined ? {} : { freeMb };
    },
  };
}
export type AgentCheckoutActivities = ReturnType<typeof makeAgentCheckoutActivities>;
