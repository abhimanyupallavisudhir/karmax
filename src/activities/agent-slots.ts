import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from '../config/paths.js';

/**
 * Worker-side live-resource checks for concurrent agent turns (SPEC §12 "RAM is
 * consumed strictly during turns"). Current executions get their configured,
 * ordered capacity lease from the agent-queue workflow; memory/load can only be
 * observed here, immediately before the model subprocess starts.
 *
 * The file-slot path is retained for replay compatibility with historical task
 * workflows that have no stable agent-turn id/coordinator enrollment. Those
 * slots are atomic lease files under the shared KARMAX_HOME. Every holder is
 * tied to its worker pid + Linux process-start identity, so another worker can
 * reclaim the lease after a crash without mistaking a reused pid for the old
 * owner. On platforms without procfs, signal-0 liveness is the conservative
 * fallback. Waiter files make diagnostics global too; they are admission hints,
 * not correctness locks. The numbered slot files are the only authority.
 */

function envInt(name: string, dflt: number): number {
  const raw = process.env[name];
  if (!raw) return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

function envNonNegativeInt(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

function envFloat(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// Read configuration at admission time. Besides making diagnostics reflect a
// deliberate runtime env change, this prevents a utility import during startup
// from permanently freezing legacy admission settings before configuration is
// loaded. Stable turn IDs use the durable agent-queue coordinator; this file
// remains the replay-compatible fallback for historical executions.
const capacity = () => envInt('KARMAX_MAX_AGENT_SLOTS', 3);
const minFreeMb = () => envNonNegativeInt('KARMAX_AGENT_MIN_FREE_MB', 512);
const maxLoadFactor = () => envFloat('KARMAX_AGENT_MAX_LOAD_FACTOR', 1.0);
const MEM_POLL_MS = 1000;
const SLOT_POLL_MS = 100;
// How long admission waits under pressure before backing off (retryable). Env-
// configurable so an operator can lengthen it on a memory-constrained host.
const memWaitMaxMs = () => envNonNegativeInt('KARMAX_AGENT_MEM_WAIT_MS', 5 * 60 * 1000);
const HEARTBEAT_MS = 10_000;
const PARTIAL_FILE_GRACE_MS = 5_000;

interface LeaseRecord {
  token: string;
  owner: number;
  ownerStart?: string;
  createdAt: number;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Effective free memory in MB, cgroup-aware. On a containerized host `os.freemem()`
// reports the whole MACHINE (MemAvailable), not this container's limit — so an
// agent can be admitted "with 8 GB free" and then OOM-killed because the container
// itself is out of memory. We also read the cgroup's own headroom and take the
// smaller of the two; any read error falls back to the host figure.
function readCgroupInt(file: string): number | undefined {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (raw === 'max') return undefined; // cgroup v2 "unlimited"
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}
function readCgroupStat(file: string, key: string): number {
  try {
    const line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${key} `));
    const n = Number(line?.slice(key.length + 1));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}
/** A cgroup's free memory in MB: its limit less its working set, or undefined
 * when it has no limit below host RAM (then the host figure is the constraint).
 * `memory.current` (v2) and `memory.usage_in_bytes` (v1) count the page cache,
 * which grows to the limit on any file I/O and which the kernel reclaims before
 * it OOM-kills anything: limit − usage read 500 MiB of a 7 GiB container that
 * held 1.5 GiB of process memory (tavya-error 4b4c72ad37e1d771). The working set
 * excludes the inactive file cache, as the kubelet's eviction signal and
 * `docker stats` do; active file pages stay counted, so this errs on the tight
 * side. */
export function cgroupFreeMb(root = '/sys/fs/cgroup', hostTotalBytes = os.totalmem()): number | undefined {
  const v2 = fs.existsSync(path.join(root, 'memory.max'));
  const dir = v2 ? root : path.join(root, 'memory');
  const limit = readCgroupInt(path.join(dir, v2 ? 'memory.max' : 'memory.limit_in_bytes'));
  const usage = readCgroupInt(path.join(dir, v2 ? 'memory.current' : 'memory.usage_in_bytes'));
  if (limit === undefined || usage === undefined) return undefined;
  // v1's hierarchical total includes child cgroups, like its usage does.
  const inactiveFile = readCgroupStat(path.join(dir, 'memory.stat'), v2 ? 'inactive_file' : 'total_inactive_file');
  return cgroupHeadroomMb(limit, usage, inactiveFile, hostTotalBytes);
}
/** The pure part of {@link cgroupFreeMb}, from the cgroup's own numbers (also
 * what a world's free memory is read from, src/world/agent-checkout.ts). */
export function cgroupHeadroomMb(limit: number, usage: number, inactiveFile: number, hostTotalBytes?: number): number | undefined {
  if (!Number.isFinite(limit) || !Number.isFinite(usage) || (hostTotalBytes !== undefined && limit >= hostTotalBytes)) return undefined;
  const workingSet = Math.max(0, usage - (Number.isFinite(inactiveFile) ? inactiveFile : 0));
  return Math.max(0, limit - workingSet) / (1024 * 1024);
}
/** The tighter of host and cgroup free memory. Pure part, factored for testing. */
export function tighterFreeMb(hostFreeMb: number, cgroupFreeMb: number | undefined): number {
  return cgroupFreeMb === undefined ? hostFreeMb : Math.min(hostFreeMb, cgroupFreeMb);
}
const freeMemMb = () => {
  let cg: number | undefined;
  try { cg = cgroupFreeMb(); } catch { cg = undefined; }
  return tighterFreeMb(os.freemem() / (1024 * 1024), cg);
};
const coreCount = () => os.cpus().length || 1;
const leaseRoot = () => path.join(paths().state, 'agent-slots');
const slotsDir = () => path.join(leaseRoot(), 'held');
const waitersDir = () => path.join(leaseRoot(), 'waiting');

function ensureLeaseDirs(): void {
  fs.mkdirSync(slotsDir(), { recursive: true });
  fs.mkdirSync(waitersDir(), { recursive: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** Linux field 22 is the process start tick. It disambiguates pid reuse. */
function processStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return afterComm[19]; // array begins at field 3; index 19 is field 22
  } catch {
    return undefined;
  }
}

const SELF_START = processStart(process.pid);

function ownerAlive(rec: LeaseRecord): boolean {
  if (!rec.owner || !alive(rec.owner)) return false;
  if (!rec.ownerStart) return true;
  const now = processStart(rec.owner);
  return now === undefined || now === rec.ownerStart;
}

function readRecord(file: string): LeaseRecord | undefined {
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as LeaseRecord;
    return rec?.token && Number.isFinite(rec.owner) ? rec : undefined;
  } catch {
    return undefined;
  }
}

/** Return live records and prune files whose owning worker is gone. A just-created
 * empty/partial file is conservatively counted for a few seconds so a scanner
 * cannot unlink it between another process's O_EXCL open and write. */
function liveRecords(dir: string): Array<{ file: string; rec?: LeaseRecord }> {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ file: string; rec?: LeaseRecord }> = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const rec = readRecord(file);
    if (rec && ownerAlive(rec)) {
      out.push({ file, rec });
      continue;
    }
    if (!rec) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs < PARTIAL_FILE_GRACE_MS) {
          out.push({ file });
          continue;
        }
      } catch {
        continue;
      }
    }
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* raced another scanner */
    }
  }
  return out;
}

function writeExclusive(file: string, rec: LeaseRecord): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(rec));
    return true;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function removeOwned(file: string, token: string): void {
  try {
    if (readRecord(file)?.token === token) fs.rmSync(file, { force: true });
  } catch {
    /* already gone */
  }
}

export function admissionDecision(
  host: { freeMemMb: number; loadavg1: number; cores: number },
  thresholds: { minFreeMb: number; maxLoadFactor: number },
): { memoryTight: boolean; loadHigh: boolean; backpressure: boolean } {
  const memoryTight = thresholds.minFreeMb > 0 && host.freeMemMb < thresholds.minFreeMb;
  const loadHigh = thresholds.maxLoadFactor > 0 && host.loadavg1 > host.cores * thresholds.maxLoadFactor;
  return { memoryTight, loadHigh, backpressure: memoryTight || loadHigh };
}

const pressure = () =>
  admissionDecision(
    { freeMemMb: freeMemMb(), loadavg1: os.loadavg()[0]!, cores: coreCount() },
    { minFreeMb: minFreeMb(), maxLoadFactor: maxLoadFactor() },
  );
const memoryTight = () => pressure().memoryTight;
const loadHigh = () => pressure().loadHigh;

export function hostMemoryTight(): boolean {
  if (minFreeMb() > 0) return memoryTight();
  const total = os.totalmem() / (1024 * 1024);
  return freeMemMb() < total * 0.05;
}

export function hostStats() {
  const load = os.loadavg();
  const cores = coreCount();
  const total = os.totalmem();
  const free = os.freemem();
  return {
    loadavg: load as [number, number, number],
    cores,
    loadPerCore: Math.round((load[0]! / cores) * 100) / 100,
    freeMemMb: Math.round(free / (1024 * 1024)),
    totalMemMb: Math.round(total / (1024 * 1024)),
    usedMemPct: Math.round((1 - free / total) * 100),
  };
}

/** Thrown when the host is still under memory/load pressure after the admission
 * wait. Classified as a retryable `agent-infra` failure so Temporal backs off and
 * reschedules the turn, instead of forcing a model subprocess into a starved host
 * where the OOM killer would SIGKILL it (which would just retry into the same gate). */
export class AgentResourcesUnavailableError extends Error {
  constructor(state: { memoryTight: boolean; loadHigh: boolean }) {
    const why = state.memoryTight && state.loadHigh ? 'low free memory and high load'
      : state.memoryTight ? 'low free memory' : 'high load';
    super(`host still under ${why} after the admission wait — backing off so the turn retries when there is capacity`);
    this.name = 'AgentResourcesUnavailableError';
  }
}

export async function awaitAgentResources(
  onWait?: () => void,
  signal?: AbortSignal,
  onPressure?: (state: { memoryTight: boolean; loadHigh: boolean }) => void | Promise<void>,
): Promise<void> {
  if (minFreeMb() <= 0 && maxLoadFactor() <= 0) return;
  const deadline = Date.now() + memWaitMaxMs();
  for (;;) {
    const state = pressure();
    if (!state.backpressure) return; // capacity available → admit the turn
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('agent slot wait cancelled');
    // Still under pressure at the deadline: back off rather than admit into a
    // starved host (the SIGKILL that would follow just re-enters this same gate).
    if (Date.now() >= deadline) throw new AgentResourcesUnavailableError(state);
    await onPressure?.(state);
    onWait?.();
    await delay(MEM_POLL_MS);
  }
}

function tryAcquire(rec: LeaseRecord): string | undefined {
  ensureLeaseDirs();
  liveRecords(slotsDir());
  for (let i = 0; i < capacity(); i++) {
    const file = path.join(slotsDir(), `${i}.json`);
    if (writeExclusive(file, rec)) return file;
  }
  return undefined;
}

export async function acquireAgentSlot(onWait?: () => void, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('agent slot wait cancelled');
  ensureLeaseDirs();
  const rec: LeaseRecord = { token: crypto.randomUUID(), owner: process.pid, ownerStart: SELF_START, createdAt: Date.now() };
  const waiterFile = path.join(waitersDir(), `${rec.createdAt}-${process.pid}-${rec.token}.json`);
  let slotFile = tryAcquire(rec);
  if (!slotFile) writeExclusive(waiterFile, rec);
  let lastHeartbeat = Date.now();
  try {
    while (!slotFile) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('agent slot wait cancelled');
      if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
        onWait?.();
        lastHeartbeat = Date.now();
      }
      await delay(SLOT_POLL_MS);
      slotFile = tryAcquire(rec);
    }
  } finally {
    removeOwned(waiterFile, rec.token);
  }

  try {
    await awaitAgentResources(onWait, signal);
  } catch (e) {
    removeOwned(slotFile, rec.token);
    throw e;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    removeOwned(slotFile!, rec.token);
  };
}

export function agentSlotStats() {
  ensureLeaseDirs();
  return {
    capacity: capacity(),
    inUse: liveRecords(slotsDir()).length,
    waiting: liveRecords(waitersDir()).length,
    minFreeMb: minFreeMb(),
    maxLoadFactor: maxLoadFactor(),
    memoryTight: memoryTight(),
    loadHigh: loadHigh(),
    host: hostStats(),
  };
}
