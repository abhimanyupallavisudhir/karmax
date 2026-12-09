import type { WorldHandle } from '../world/types.js';
import type { AgentCheckout, AgentLanded, AgentSettle } from '../domain/types.js';

/**
 * Concurrent agents' own checkouts (wiki planned/concurrent-agents § Files and
 * § Decided). Every call is idempotent and safe to retry: the workflow calls
 * them around a called-in agent's turn, and lands its branch into the task's
 * checkout only while no main-line turn is live.
 *
 * CONTRACT (#1357): the workflow (software-dev) calls exactly these; the
 * implementation is task #1357's "agent checkouts" part (B).
 */
export interface PrepareAgentCheckoutArgs {
  taskId: string;
  worldHandle: WorldHandle;
  /** Participant key, e.g. `agent-1`. */
  agent: string;
  /** Only when its worktree is first made: `working-tree` (the main line is
   * not live) starts it from a snapshot commit of the checkout's working tree,
   * `head` from the checkout's HEAD (§ Decided 2). Later turns reuse it. */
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

export function makeAgentCheckoutActivities(deps: { openWorld?: (handle: WorldHandle, taskId?: string) => Promise<unknown> } = {}) {
  const unbuilt = (name: string, args: { taskId: string; agent?: string }) =>
    new Error(`${name} (${args.agent ?? args.taskId}): concurrent agents' checkouts are not built yet (#1357 part B${deps.openWorld ? '' : ', no world registry'})`);
  return {
    /** Make (first turn) or refresh (later turns: overlay snapshots, data
     * links) the agent's own checkout, and say where it works. */
    async prepareAgentCheckout(args: PrepareAgentCheckoutArgs): Promise<AgentCheckout> { throw unbuilt('prepareAgentCheckout', args); },
    /** After its turn: commit what it left, then check its branch against the
     * checkout's HEAD; a conflict is left as a merge in progress in its worktree. */
    async settleAgentCheckout(args: SettleAgentCheckoutArgs): Promise<AgentSettle> { throw unbuilt('settleAgentCheckout', args); },
    /** Merge its branch into the checkout, never leaving conflict markers there. */
    async landAgentCheckout(args: LandAgentCheckoutArgs): Promise<AgentLanded> { throw unbuilt('landAgentCheckout', args); },
    /** Unmount its overlays and remove its worktree (its branch stays). */
    async releaseAgentCheckout(args: AgentCheckoutArgs): Promise<void> { throw unbuilt('releaseAgentCheckout', args); },
    /** The world's free memory, cgroup-aware (§ Decided 3); undefined when unknown. */
    async worldFreeMemory(args: { taskId: string; worldHandle: WorldHandle }): Promise<{ freeMb?: number }> { throw unbuilt('worldFreeMemory', args); },
  };
}
export type AgentCheckoutActivities = ReturnType<typeof makeAgentCheckoutActivities>;
