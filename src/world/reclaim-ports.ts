import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { World } from './types.js';
import { VM_SSH_PORT } from './vm/provision.js';

const SCRIPT = fs.readFileSync(fileURLToPath(new URL('./reclaim-ports.sh', import.meta.url)), 'utf8');

/**
 * Runs the script as root when the world's user may become root without a
 * password (E2B, Daytona and every VM world's `user`), so a listener of another
 * user is seen and stopped: as that user, `ls /proc/<pid>/fd` of a root process
 * is refused and the port looks held by nobody. Otherwise as the world's user.
 */
const AS_ROOT = 'script=$1; shift; '
  + 'if [ "$(id -u)" != 0 ] && command -v sudo > /dev/null 2>&1 && sudo -n true 2> /dev/null; '
  + 'then exec sudo -n sh -c "$script" reclaim-ports "$@"; fi; '
  + 'exec sh -c "$script" reclaim-ports "$@"';

/** Ports the world itself serves on: never a review server's to take. SSH
 * (and the VM worlds' own sshd), E2B's envd, and the agent's browser. */
export const WORLD_SERVICE_PORTS: ReadonlySet<number> = new Set([22, VM_SSH_PORT, 49983, 19222]);

export interface ReclaimedPort { port: number; pid: number; command: string }
/** A port still held after SIGKILL, or held by a process this world's user cannot see. */
export interface BusyPort { port: number; pid?: number; command?: string }
export interface ReclaimResult { stopped: ReclaimedPort[]; busy: BusyPort[] }

/** Stop stale listeners on `ports` inside an isolated world (src/world/reclaim-ports.sh).
 * The script is passed inline, so nothing is written into the task's tree. A
 * failed exec throws: its caller says so, it never passes for "nothing to stop". */
export async function reclaimPorts(world: Pick<World, 'exec'>, ports: Iterable<number>): Promise<ReclaimResult> {
  const wanted = [...new Set(ports)].filter((port) => Number.isInteger(port) && port > 0 && port < 65_536
    && !WORLD_SERVICE_PORTS.has(port));
  if (!wanted.length) return { stopped: [], busy: [] };
  const result = await world.exec('sh', ['-c', AS_ROOT, 'reclaim-ports', SCRIPT, ...wanted.map(String)], { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().split('\n').at(-1) || `exit ${result.code}`);
  const stopped: ReclaimedPort[] = [];
  const busy: BusyPort[] = [];
  for (const line of result.stdout.split('\n')) {
    const held = /^busy (\d+) (-|\d+) ?(.*)$/.exec(line.trim());
    if (held) {
      busy.push({ port: Number(held[1]), ...(held[2] !== '-' ? { pid: Number(held[2]), command: held[3] ?? '' } : {}) });
      continue;
    }
    const match = /^(\d+) (\d+) ?(.*)$/.exec(line.trim());
    if (match) stopped.push({ port: Number(match[1]), pid: Number(match[2]), command: match[3] ?? '' });
  }
  return { stopped, busy };
}
