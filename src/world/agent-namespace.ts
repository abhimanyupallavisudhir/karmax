import path from 'node:path';
import { PLATFORM_DIR } from '../domain/changed-files.js';
import { dataPaths } from './share-guard.js';
import { ensureWorldTool, worldToolFile } from './world-tools.js';
import { worldRepos, type World, type WorldHandle } from './types.js';

/**
 * An agent's own mount namespace (wiki planned/concurrent-agents § Decided 7):
 * where the world gives root, a turn of a task whose agents work at once runs
 * with the other agents' trees mounted read only. A called-in agent sees the
 * task's checkout read only — except `.git` (its worktree's objects, refs and
 * index live there), tavya's runtime directory (its own worktree, agent
 * homes, jobs) and project data — and the other called-in agents' worktrees
 * read only; the main agent sees the called-in agents' worktrees read only.
 * The harness is started through `agent-ns` (src/world/tools/agent-ns.c),
 * setuid root, which builds the namespace and runs the harness as its user.
 * Fail-open: when the helper cannot be had, or the mounts cannot be made, the
 * turn runs as before. Only agents live as the turn starts are covered.
 */

/** Where the helper is installed setuid root (a world's own files may be on a nosuid mount). */
const HELPER_DIR = '/usr/local/libexec/tavya';

export interface AgentNamespacePlan {
  /** The participant whose turn it is (`do`, `agent-1`…). */
  agent: string;
  /** Read only: for a called-in agent, the task's checkout (its repositories' roots). */
  checkoutRoots: string[];
  /** Read only: the other agents' worktrees live as the turn starts. */
  peerRoots: string[];
}

function rootOf(handle: WorldHandle): string { return handle.root.replace(/\\/g, '/').replace(/\/+$/, ''); }
const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);

/** The operations, in order (see agent-ns.c): read-only roots, then what is
 * given back writable inside them, then the peers' trees read only again. */
export function agentNamespaceSpec(handle: WorldHandle, plan: AgentNamespacePlan): string[] {
  const root = rootOf(handle);
  const lines: string[] = [];
  // Never the agent's home (its tools' caches and settings live there).
  const home = (handle as { home?: string }).home?.replace(/\/+$/, '');
  const checkoutRoots = plan.checkoutRoots.filter((checkout) => !home || !inside(home, checkout));
  for (const checkout of checkoutRoots) lines.push(`ro ${checkout}`);
  const runtime = path.posix.join(root, PLATFORM_DIR);
  const writable = [
    ...worldRepos(handle).map((repo) => path.posix.join(repo.root.replace(/\\/g, '/'), '.git')),
    runtime,
    // Data is writable, and a mount of its own in every agent's namespace,
    // where the share guard watches it.
    ...dataPaths(handle),
  ];
  const data = new Set(dataPaths(handle));
  for (const where of new Set(writable)) {
    // Writable already unless inside a read-only root; data always gets its own mount.
    if (checkoutRoots.some((checkout) => inside(where, checkout)) || data.has(where)) lines.push(`rw ${where}`);
  }
  for (const peer of plan.peerRoots.filter((peer) => !home || !inside(home, peer))) lines.push(`ro ${peer}`);
  return lines;
}

export type AgentNamespace = { wrapper: string[] } | { reason: string };

const INSTALL = `set -u
src=$1 dst=$2
if [ -u "$dst" ] && [ "$(stat -c %u "$dst" 2>/dev/null)" = 0 ]; then :; else
  s="sudo -n"; [ "$(id -u)" = 0 ] && s=
  $s mkdir -p "$(dirname "$dst")" && $s install -o root -g root -m 4755 "$src" "$dst.tmp" && $s mv -f "$dst.tmp" "$dst" || { echo "no root to install it"; exit 1; }
fi
"$dst" --probe || { echo "cannot make a mount namespace here"; exit 1; }`;

/**
 * The command prefix that starts this turn's harness in its own namespace
 * (`agent-ns <spec> --`), or why there is none.
 */
export async function prepareAgentNamespace(world: World, plan: AgentNamespacePlan): Promise<AgentNamespace> {
  const spec = agentNamespaceSpec(world.handle, plan);
  if (!spec.some((line) => line.startsWith('ro '))) return { reason: 'nothing to make read-only' };
  const built = await ensureWorldTool(world, 'agent-ns');
  if (!built) return { reason: 'no agent-ns for this computer' };
  const helper = path.posix.join(HELPER_DIR, worldToolFile('agent-ns'));
  const installed = await world.exec('sh', ['-c', INSTALL, 'tavya-agent-ns', built, helper], { cwd: world.handle.root, timeoutMs: 60_000 })
    .catch((error: unknown) => ({ code: 1, stdout: error instanceof Error ? error.message : String(error), stderr: '' }));
  if (installed.code !== 0) return { reason: (installed.stdout || installed.stderr).trim().split('\n').at(-1) || 'could not install agent-ns' };
  const file = path.posix.join(PLATFORM_DIR, 'agent-ns', `${plan.agent.replace(/[^A-Za-z0-9_-]/g, '_')}.spec`);
  await world.writeFile(file, `${spec.join('\n')}\n`);
  return { wrapper: [helper, path.posix.join(rootOf(world.handle), file)] };
}
