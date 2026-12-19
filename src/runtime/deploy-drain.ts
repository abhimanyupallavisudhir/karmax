import fs from 'node:fs';
import path from 'node:path';
import { acquireFileLock } from '../util/file-lock.js';
import { paths } from '../config/paths.js';
import { holdProcessAnchor } from '../util/process-liveness.js';

/**
 * A deploy drain (wiki planned/deploy-drain): the old app keeps running its
 * in-flight agent turns beside the new release instead of dying with them.
 *
 * deploy/karmax asks through files in this app's own container (`KARMAX_DRAIN_CONTROL`,
 * written with `docker exec -u 0`, so only the host's operator can ask):
 *
 * - `drain` (`{"minutes": 30}`): stop every background loop, scheduler and sweep
 *   and the worker's polling; give up this home's app and worker locks to the
 *   new release (holding `drain.lock`, one drainer at a time); keep serving
 *   requests, people's until the new release is ready and this app's own
 *   turns' tool calls until the end. Acknowledged in `state.json` within
 *   seconds; an app too old to read the file never acknowledges, and the
 *   script stops it as before.
 * - `handoff`: the new release is ready; the edge's health check stops sending
 *   requests here and every socket moves over (also by itself after
 *   `handoffBackstopMs`, should the script die before saying so).
 *
 * The drain ends when the last activity finishes, at the deadline (what still
 * runs stops and is retried on the new worker at once, cause `deploy`), or on
 * SIGTERM (the next deploy, `compose up`, or the operator): then the app exits.
 */
export type DrainPhase = 'serving' | 'draining' | 'handed-off' | 'ending' | 'refused';

export interface DrainState {
  phase: DrainPhase;
  at: number;
  /** Activities running when polling stopped. */
  inFlight?: number;
  deadlineAt?: number;
  reason?: string;
}

export interface DrainHooks {
  /** Stop every background loop, scheduler, sweep, relay and singleton role; requests go on. */
  stopBackground(): Promise<void>;
  /** Stop the worker's polling; its activities go on. */
  drainWorker(): Promise<{ inFlight: number }>;
  /** Stop what still runs (it is retried on the new worker). */
  endWorkerDrain(): void;
  /** Resolves when the worker has nothing left (its process exited). */
  workerDone(): Promise<void>;
  /** Give up this home's app and worker locks: the new release may start. */
  releaseLocks(): void;
  /** The new release serves people now (gateway hand-off, smaller database pool). */
  handOff(): void;
  /** Shut down for good. */
  exit(reason: string): Promise<void>;
  log(line: string): void;
}

/** The longest drain accepted: inside the worker's 45-minute shutdown grace (src/temporal/worker-pool.ts). */
export const MAX_DRAIN_MINUTES = 40;
/**
 * The drain's time bounds. A stop (SIGTERM) gives the container `stop_grace_period`
 * (60 s, deploy/compose.*.yml) before SIGKILL; a drain's end must exit inside it:
 *
 * - its start (stopping the background, then the worker's polling) answers
 *   within `START_BUDGET_MS`, inside the 30 s deploy/karmax waits for an answer,
 *   or the drain fails and the app stops as before;
 * - its end waits for the worker at most `END_WAIT_MS` (the worker process
 *   itself gives up after `DRAIN_END_WAIT_MS` and is dead 3 s later), and not
 *   at all for a worker that never started draining;
 * - then shutdown exits within `SHUTDOWN_BACKSTOP_MS` (src/main.ts).
 */
export const START_BUDGET_MS = 25_000;
export const END_WAIT_MS = 35_000;
export const SHUTDOWN_BACKSTOP_MS = 4_500;

export class DeployDrain {
  phase: DrainPhase = 'serving';
  private timers: NodeJS.Timeout[] = [];
  private watch?: NodeJS.Timeout;
  private lock?: () => void;
  private ended?: Promise<void>;
  /** The worker stopped polling: its end is worth waiting for. */
  private workerDraining = false;
  /** Resolves at the hand-off: until then this app still serves people. */
  private handedOff!: () => void;
  private readonly handOver = new Promise<void>((resolve) => { this.handedOff = resolve; });

  constructor(private dir: string, private home: string, private hooks: DrainHooks, private options: {
    pollMs?: number; handoffBackstopMs?: number; requestOwners?: number[]; now?: () => number;
  } = {}) {}

  private now(): number { return (this.options.now ?? Date.now)(); }

  /** Watch for requests. */
  start(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o755 });
    for (const name of ['drain', 'handoff', 'state.json']) fs.rmSync(path.join(this.dir, name), { force: true });
    this.write({ phase: 'serving', at: this.now() });
    this.watch = setInterval(() => { void this.poll(); }, this.options.pollMs ?? 1_000);
    this.watch.unref();
  }

  stop(): void { if (this.watch) clearInterval(this.watch); for (const timer of this.timers) clearTimeout(timer); }

  /** A request the operator wrote: owned by root (or, in tests, an allowed uid). */
  private request(name: string): Record<string, unknown> | undefined {
    const file = path.join(this.dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || !(this.options.requestOwners ?? [0]).includes(stat.uid)) return undefined;
      const text = fs.readFileSync(file, 'utf8').trim();
      return text ? JSON.parse(text) as Record<string, unknown> : {};
    } catch { return undefined; }
  }

  private async poll(): Promise<void> {
    if (this.phase === 'serving') {
      const asked = this.request('drain');
      if (asked) await this.drain(Number(asked.minutes));
    } else if (this.phase === 'draining' && this.request('handoff')) this.handOff();
  }

  private write(state: DrainState): void {
    try {
      const file = path.join(this.dir, 'state.json');
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
      fs.renameSync(`${file}.tmp`, file);
    } catch (error) { this.hooks.log(`could not write the drain state: ${(error as Error).message}`); }
  }

  /** Start draining for `minutes` (clamped to 1–40). */
  async drain(minutes: number): Promise<void> {
    if (this.phase !== 'serving') return;
    const window = Math.min(MAX_DRAIN_MINUTES, Math.max(1, Number.isFinite(minutes) ? minutes : 30));
    this.phase = 'draining';
    fs.mkdirSync(path.join(paths(this.home).state, 'instances'), { recursive: true });
    this.lock = await acquireFileLock(path.join(paths(this.home).state, 'instances', 'drain.lock'), { waitMs: 0 }).catch(() => undefined);
    if (!this.lock) {
      // Another app of this home still drains: it must end first (the script stops it).
      // The answer is final: the request goes, or the next poll would try again
      // and could drain after the script, told no, has stopped waiting.
      fs.rmSync(path.join(this.dir, 'drain'), { force: true });
      this.phase = 'serving';
      this.write({ phase: 'refused', at: this.now(), reason: 'another app of this data home is draining' });
      this.hooks.log('drain refused: another app of this data home is draining');
      return;
    }
    // Others now judge this process's records by its anchor (src/util/process-liveness.ts).
    holdProcessAnchor(this.home);
    try {
      let budget: NodeJS.Timeout | undefined;
      const { inFlight } = await Promise.race([
        (async () => {
          await this.hooks.stopBackground();
          if (this.phase !== 'draining') throw new Error('stopped while starting');
          const drained = await this.hooks.drainWorker();
          this.workerDraining = true;
          return drained;
        })(),
        new Promise<never>((_, reject) => {
          budget = setTimeout(() => reject(new Error(`not ready to drain within ${START_BUDGET_MS / 1000} s`)), START_BUDGET_MS);
        }),
      ]).finally(() => clearTimeout(budget));
      if (this.phase !== 'draining') return;
      this.hooks.releaseLocks();
      const deadlineAt = this.now() + window * 60_000;
      this.write({ phase: 'draining', at: this.now(), inFlight, deadlineAt });
      this.hooks.log(`draining: ${inFlight} activit${inFlight === 1 ? 'y' : 'ies'} running, at most ${window} min; the new release may start`);
      this.timers.push(setTimeout(() => { void this.end('deadline'); }, window * 60_000));
      this.timers.push(setTimeout(() => this.handOff(), this.options.handoffBackstopMs ?? 10 * 60_000));
      for (const timer of this.timers) timer.unref();
      // Its work done, it still serves people until the new release takes them.
      void this.hooks.workerDone().then(() => this.handOver).then(() => this.end('done'));
    } catch (error) {
      // A drain that fails ends like a stop: what runs is retried on the new release.
      if (this.phase !== 'draining') return;
      this.hooks.log(`drain failed: ${error instanceof Error ? error.message : String(error)}`);
      void this.end('failed');
    }
  }

  handOff(): void {
    if (this.phase !== 'draining') return;
    this.phase = 'handed-off';
    this.hooks.handOff();
    this.handedOff();
    this.write({ phase: 'handed-off', at: this.now() });
    this.hooks.log('handed off: the new release serves people');
  }

  /** Whether a SIGTERM belongs to the drain (it ends the drain at once). */
  draining(): boolean { return this.phase === 'draining' || this.phase === 'handed-off' || this.phase === 'ending'; }

  /** End the drain: stop what still runs, let the worker report it, exit. */
  end(reason: string): Promise<void> {
    return this.ended ??= (async () => {
      this.phase = 'ending';
      this.stop();
      this.write({ phase: 'ending', at: this.now(), reason });
      this.hooks.log(`drain ending (${reason})`);
      // A worker that never stopped polling has no drain to end: shutdown stops it.
      if (this.workerDraining) {
        this.hooks.endWorkerDrain();
        let waited: NodeJS.Timeout | undefined;
        await Promise.race([this.hooks.workerDone(), new Promise<void>((resolve) => { waited = setTimeout(resolve, END_WAIT_MS); })]);
        if (waited) clearTimeout(waited);
      }
      await this.hooks.exit(`drain-${reason}`);
    })();
  }
}
