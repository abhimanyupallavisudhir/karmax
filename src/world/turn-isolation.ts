import { isRemoteAgentWorld } from '../agent/remote-process.js';
import type { AgentCheckout } from '../domain/types.js';
import { prepareAgentNamespace } from './agent-namespace.js';
import { guardedDataPaths, probeShareGuard, SHELF_DIR, worldRelative } from './share-guard.js';
import type { World } from './types.js';

/**
 * What keeps a concurrent agent's turn from writing over the others (wiki
 * planned/concurrent-agents part C), and what its prompt says about it:
 * - its own mount namespace where the world gives root (`wrapper`, for the
 *   harness launcher), with the other agents' trees read only;
 * - the share guard over the task's writable project data.
 * Both fail open: where either cannot be had the turn runs as before and the
 * prompt says the trees are read only by agreement / the data is unguarded.
 */
export interface TurnIsolation {
  wrapper?: string[];
  notice?: string;
}

type Peer = { agent: string; roots: Array<{ root: string }> };

/** A world's share-guard probe, kept a while (two commands with sudo per turn otherwise). */
const probes = new Map<string, { at: number; available: Promise<boolean> }>();
const PROBE_TTL_MS = 10 * 60_000;

export async function turnIsolation(world: World, options: { agent: string; checkout?: AgentCheckout; peers?: Peer[] }): Promise<TurnIsolation> {
  const checkoutRoots = options.checkout ? options.checkout.repos.map((repo) => repo.checkoutRoot) : [];
  // The task's checkout is the main agent's tree: a called-in agent has it as checkoutRoots already.
  const peerRoots = (options.peers ?? []).filter((peer) => peer.agent !== 'do' && peer.agent !== options.agent)
    .flatMap((peer) => peer.roots.map((root) => root.root));
  const notes: string[] = [];
  let wrapper: string[] | undefined;
  if (checkoutRoots.length || peerRoots.length) {
    const what = options.checkout ? 'The task\'s checkout and the other agents\' trees are' : 'The other agents\' trees are';
    if (!isRemoteAgentWorld(world)) notes.push(`${what} read-only by agreement only: agents here run on the host, without mounts of their own.`);
    else {
      const made = await prepareAgentNamespace(world, { agent: options.agent, checkoutRoots, peerRoots }).catch((error: unknown) =>
        ({ reason: error instanceof Error ? error.message : String(error) }));
      if ('wrapper' in made) {
        wrapper = made.wrapper;
        notes.push(`${what} mounted read-only for you this turn (a write there fails${options.checkout ? '; `.git` and your own worktree stay writable' : ''}). `
          + 'An agent that starts after your turn began is read-only by agreement only.');
      } else notes.push(`${what} read-only by agreement only: this computer cannot mount them read-only (${made.reason}).`);
    }
  }
  const data = guardedDataPaths(world.handle);
  if (data.length && (options.checkout || options.peers?.length)) {
    const listed = data.map((path) => `\`${worldRelative(world.handle, path)}\``).join(', ');
    const key = world.handle.id;
    let probe = probes.get(key);
    if (!probe || Date.now() - probe.at > PROBE_TTL_MS) {
      probe = { at: Date.now(), available: probeShareGuard(world).catch(() => false) };
      probes.set(key, probe);
    }
    notes.push(await probe.available
      ? `Project data (${listed}) is shared with the other agents and watched while you work at once: when you open for writing a file another agent wrote, `
        + `its version is first kept in \`${SHELF_DIR}/\` and you both are told.`
      : `Project data (${listed}) is shared with the other agents unguarded (this computer cannot watch it): a write replaces another agent's version, and nothing keeps it.`);
  }
  return { ...(wrapper ? { wrapper } : {}), ...(notes.length ? { notice: notes.join('\n') } : {}) };
}
