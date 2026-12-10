import path from 'node:path';
import { PLATFORM_DIR } from '../domain/changed-files.js';
import { ensureWorldTool } from './world-tools.js';
import type { World, WorldHandle } from './types.js';
import type { ShareGuardOverwrite } from '../domain/types.js';

export type { ShareGuardOverwrite };

/**
 * The share guard (wiki planned/concurrent-agents § Data and other non-Git
 * files, § Decided 4): while two or more agents of a task work at once, a
 * root process in the world watches every open of the task's writable
 * project data (src/world/tools/share-guard.c). When an agent opens for
 * writing a file another agent wrote, the earlier version is copied to the
 * shelf first, and both agents are told. Fail-open throughout: it runs only
 * where fanotify permission events work (probed, never assumed from the
 * provider), it answers every open within the deadline, and its supervisor
 * kills it when its heartbeat stops — a guard that fails lets opens through.
 */

export const SHARE_GUARD_DIR = `${PLATFORM_DIR}/share-guard`;
/** Where overwritten versions are kept; cleared with the task's world. */
export const SHELF_DIR = `${PLATFORM_DIR}/shelf`;
/** Every open is answered within this (§ Decided 4): on time out it is allowed. */
export const SHARE_GUARD_DEADLINE_MS = 2_000;
/** The guard stops by itself when nobody touched its lease for this long. */
export const SHARE_GUARD_LEASE_S = 120;


function rootOf(handle: WorldHandle): string { return handle.root.replace(/\\/g, '/').replace(/\/+$/, ''); }

/** The task's writable project data in the world (absolute paths). */
export function guardedDataPaths(handle: WorldHandle): string[] {
  const root = rootOf(handle);
  const targets = Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string; access?: string }>)
    .filter((projection) => projection.access === 'write' && projection.target && projection.target.replace(/\/+$/, '') !== '.')
    .map((projection) => path.posix.join(root, projection.target!.replace(/\/+$/, '')));
  return [...new Set(targets)].sort();
}

/** Every projected data path, writable or not (absolute). */
export function dataPaths(handle: WorldHandle): string[] {
  const root = rootOf(handle);
  return [...new Set(Object.values((handle.meta?.resourceProjections ?? {}) as Record<string, { target?: string }>)
    .map((projection) => projection.target?.replace(/\/+$/, ''))
    .filter((target): target is string => !!target && target !== '.')
    .map((target) => path.posix.join(root, target)))].sort();
}

const START = `set -u
bin=$1 state=$2 shelf=$3 deadline=$4 lease=$5; shift 5
s="sudo -n"; [ "$(id -u)" = 0 ] && s=
n=$#; for d in "$@"; do [ -e "$d" ] && set -- "$@" "$d"; done; shift $n
[ $# -gt 0 ] || { echo none; exit 0; }
mkdir -p "$state" "$shelf" && touch "$state/lease" || { echo "unavailable cannot write $state"; exit 0; }
pid=$(cat "$state/pid" 2>/dev/null)
if [ -n "$pid" ] && $s kill -0 "$pid" 2>/dev/null; then echo running; exit 0; fi
why=$($s "$bin" probe 2>&1 </dev/null) || { echo "unavailable \${why:-no root}"; exit 0; }
offset=$(wc -c < "$state/events.jsonl" 2>/dev/null || echo 0)
$s env \${SHARE_GUARD_TEST_HANG:+SHARE_GUARD_TEST_HANG=$SHARE_GUARD_TEST_HANG} setsid "$bin" run --state "$state" --shelf "$shelf" --deadline-ms "$deadline" --lease-s "$lease" "$@" </dev/null >>"$state/log" 2>&1 &
tries=0
while [ $tries -lt 50 ]; do
  if tail -c +$((offset + 1)) "$state/events.jsonl" 2>/dev/null | grep -q '"kind":"started"'; then echo running; exit 0; fi
  if tail -c +$((offset + 1)) "$state/events.jsonl" 2>/dev/null | grep -q '"kind":"off"'; then echo "unavailable cannot watch the data"; exit 0; fi
  sleep 0.1; tries=$((tries + 1))
done
echo "unavailable did not start"`;

export type ShareGuardStart = { state: 'running' } | { state: 'none' } | { state: 'unavailable'; reason: string };

/** Start the guard over the task's writable data (idempotent). */
export async function startShareGuard(world: World, options: { deadlineMs?: number; leaseS?: number; paths?: string[];
  /** Tests: a guard whose event loop hangs, or whose copies never finish. */
  testHang?: 'loop' | 'copy' } = {}): Promise<ShareGuardStart> {
  const paths = options.paths ?? guardedDataPaths(world.handle);
  if (!paths.length) return { state: 'none' };
  const bin = await ensureWorldTool(world, 'share-guard');
  if (!bin) return { state: 'unavailable', reason: 'no share-guard for this computer' };
  const root = rootOf(world.handle);
  const result = await world.exec('sh', ['-c', START, 'tavya-share-guard', bin, path.posix.join(root, SHARE_GUARD_DIR), path.posix.join(root, SHELF_DIR),
    String(options.deadlineMs ?? SHARE_GUARD_DEADLINE_MS), String(options.leaseS ?? SHARE_GUARD_LEASE_S), ...paths],
    { cwd: root, timeoutMs: 60_000, ...(options.testHang ? { env: { SHARE_GUARD_TEST_HANG: options.testHang } } : {}) });
  const out = result.stdout.trim().split('\n').at(-1) ?? '';
  if (out === 'running') return { state: 'running' };
  if (out === 'none') return { state: 'none' };
  return { state: 'unavailable', reason: out.replace(/^unavailable\s*/, '') || result.stderr.trim().slice(0, 200) || 'could not start' };
}

/** Whether the guard can run in this world at all (root and fanotify permission events). */
export async function probeShareGuard(world: World): Promise<boolean> {
  const bin = await ensureWorldTool(world, 'share-guard');
  if (!bin) return false;
  const probed = await world.exec('sh', ['-c', 's="sudo -n"; [ "$(id -u)" = 0 ] && s=; $s "$1" probe </dev/null', 'tavya-share-guard', bin],
    { cwd: world.handle.root, timeoutMs: 30_000 }).catch(() => undefined);
  return probed?.code === 0;
}

const READ = `state=$1 offset=$2
touch "$state/lease" 2>/dev/null
pid=$(cat "$state/pid" 2>/dev/null); s="sudo -n"; [ "$(id -u)" = 0 ] && s=
if [ -n "$pid" ] && $s kill -0 "$pid" 2>/dev/null; then echo running; else echo stopped; fi
size=$(wc -c < "$state/events.jsonl" 2>/dev/null || echo 0); echo "$size"
[ "$offset" -ge 0 ] && [ "$offset" -le "$size" ] || offset=$size
echo "$offset"
tail -c +$((offset + 1)) "$state/events.jsonl" 2>/dev/null | head -c 1048576`;

/** What the guard reported since `offset` (bytes of its events file; -1 or
 * past its end: from its end now), and whether it still runs. Keeps its lease. */
export async function readShareGuardEvents(world: World, offset: number): Promise<{ running: boolean; offset: number; overwrites: ShareGuardOverwrite[]; off?: string }> {
  const root = rootOf(world.handle);
  const result = await world.exec('sh', ['-c', READ, 'tavya-share-guard', path.posix.join(root, SHARE_GUARD_DIR), String(Math.trunc(offset))], { cwd: root, timeoutMs: 60_000 });
  const [state = '', , from = '0'] = result.stdout.split('\n', 3);
  const running = state === 'running';
  offset = Number(from) || 0;
  let body = result.stdout;
  for (let i = 0; i < 3; i++) body = body.slice(body.indexOf('\n') + 1);
  // Only whole lines: one being written is read next time.
  const complete = body.slice(0, body.lastIndexOf('\n') + 1);
  const overwrites: ShareGuardOverwrite[] = [];
  let off: string | undefined;
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as { kind?: string; reason?: string };
      if (event.kind === 'overwrite') overwrites.push(event as ShareGuardOverwrite);
      else if (event.kind === 'off') off = event.reason ?? 'off';
    } catch { /* a line it could not finish */ }
  }
  return { running, offset: offset + Buffer.byteLength(complete), overwrites, ...(off ? { off } : {}) };
}

/** Stop the guard (its supervisor unmounts what it bound and exits). */
export async function stopShareGuard(world: World): Promise<void> {
  const root = rootOf(world.handle);
  await world.exec('sh', ['-c', `state=$1; pid=$(cat "$state/pid" 2>/dev/null) || exit 0; s="sudo -n"; [ "$(id -u)" = 0 ] && s=
$s kill -TERM "$pid" 2>/dev/null || exit 0
i=0; while $s kill -0 "$pid" 2>/dev/null && [ $i -lt 30 ]; do sleep 0.1; i=$((i + 1)); done
$s kill -KILL "$pid" 2>/dev/null; exit 0`, 'tavya-share-guard', path.posix.join(root, SHARE_GUARD_DIR)], { cwd: root, timeoutMs: 30_000 });
}

/** A path as the agents know it: relative to the world when inside it. */
export function worldRelative(handle: WorldHandle, absolute: string): string {
  const root = rootOf(handle);
  return absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : absolute;
}
