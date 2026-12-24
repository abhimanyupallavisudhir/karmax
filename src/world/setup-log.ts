import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { describeMachine, type MachineShape } from '../domain/computer.js';
import { providerLabel } from '../domain/computer-limits.js';
import { SETUP_WAIT_KEY, setupMachineMs, type SetupSummary } from '../domain/metrics.js';

/**
 * A task's setup, step by step, in its conversation (wiki features/setup-steps).
 *
 * Each time tavya makes a task's computer (createWorld) or brings one back
 * from its checkpoint (WorldCheckpointService.restoreWhereTaskRuns), it writes
 * what it does as the phases happen: picking a computer, starting it,
 * checking out the repositories, restoring the project's data, each of the
 * environment's commands, starting services. They are ordinary agent steps
 * (`agent.activity` events) of a turn of their own, role `setup`, so the step
 * tables, the page's step window, history search and secret scrubbing treat
 * them as any other step, and the console folds each run into one group.
 *
 * pramana#231 (2026-12-05): setup copied 207 GB in, then a setup command
 * failed with "No space left on device". The conversation showed the owner's
 * message and then errors, and of its two retries nothing said whether they
 * died in setup or as the agent started.
 *
 * Phases are sequential: one starts when the one before it ends. Deep code
 * (a provider's create, the Git checkout, the data restore) marks its phase
 * through the run's ambient log (`setupPhase`), as `timed()` traces; outside
 * a setup they do nothing. Nothing here may fail setup: a write that fails is
 * dropped.
 */

/** The role of a setup's steps: a turn of tavya's, not an agent's. */
export const SETUP_ROLE = 'setup';
/** The step that stands for the whole run: its start, and how it ended. */
export const SETUP_STEP_ID = 'setup';
/** Lines of a failed command's output kept with it. */
export const SETUP_OUTPUT_LINES = 20;
const OUTPUT_MAX_CHARS = 4_000;
const TITLE_MAX_CHARS = 200;
/** How often a phase's progress is written at most. */
export const SETUP_PROGRESS_MS = 15_000;

export type SetupRun = 'setup' | 'restore';
export const SETUP_TITLES: Record<SetupRun, string> = { setup: 'Setting up computer', restore: 'Restoring computer' };

export interface SetupScrubber { scrub(text: string): string }
export interface SetupLogDeps {
  /** Writes one `agent.activity` event of the task. */
  record(payload: Record<string, unknown>): Promise<unknown>;
  /** The task's current scrubber (TaskSecrets.refresh): read before each write of text a command printed. */
  scrubber?(): Promise<SetupScrubber>;
  /** The run ended: how long it took, phase by phase (wiki features/metrics § Setup time). Written once, as a `setup.ended` event. */
  ended?(summary: SetupSummary): Promise<unknown>;
  now?(): number;
}

export interface SetupFailure { cause: string; output?: string }

interface Phase { id: string; key: string; title: string; kind: 'status' | 'command'; detail?: string;
  /** It waits for room, not works: the console shows no spinner (`SetupLog.wait`). */
  waiting?: boolean;
  /** When it started (wall clock: a phase carried on by the next attempt spans both). */
  startedAt?: number;
  /** Since when it waits for room (`waiting`), and how long it waited before: time that is no machine's work, whatever the phase. */
  waitingSince?: number;
  waitedMs?: number }

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

/** A command's output as people read it: no colour codes, a progress bar's last frame, the last lines. */
export function outputTail(text: string, lines = SETUP_OUTPUT_LINES): string {
  const clean = String(text ?? '').replace(ANSI, '').split('\n')
    .map((line) => line.split('\r').filter(Boolean).at(-1) ?? '')
    .map((line) => line.trimEnd());
  while (clean.length && !clean.at(-1)) clean.pop();
  const kept = clean.slice(-lines).join('\n').replace(/^\n+/, '');
  return kept.length > OUTPUT_MAX_CHARS ? `…${kept.slice(-OUTPUT_MAX_CHARS)}` : kept;
}

/** Causes people know by name, from what a command printed or an error said. */
const KNOWN_CAUSES: Array<[RegExp, string]> = [
  [/no space left on device|\bENOSPC\b|disk quota exceeded/i, 'no space left on device'],
  [/cannot allocate memory|out of memory|\bENOMEM\b|\bOOM\b/i, 'out of memory'],
  [/could not resolve host|temporary failure in name resolution|\bENOTFOUND\b|network is unreachable/i, 'the network could not be reached'],
  [/permission denied \(publickey\)|authentication failed|repository not found/i, 'the repository refused access'],
];

/** One line saying why something failed: a cause people know by name, else
 * the last thing it printed (or the error's first line), else its exit code. */
export function failureLine(text: string, exitCode?: number): string {
  const raw = String(text ?? '').replace(ANSI, '');
  for (const [pattern, cause] of KNOWN_CAUSES) if (pattern.test(raw)) return cause;
  const lines = raw.split('\n').map((line) => (line.split('\r').filter(Boolean).at(-1) ?? '').trim()).filter(Boolean);
  // An error says what happened first; a command's output, last.
  const said = (exitCode !== undefined ? lines.at(-1) : lines[0]) ?? '';
  const line = said.replace(/^(?:error|fatal|E):\s*/i, '');
  if (line) return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  return exitCode !== undefined ? `exit code ${exitCode}` : 'failed';
}

const short = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1)}…` : line;
};

/** What a failed phase's step says: its cause on the first line, then what it printed. */
export function failureDetail(failure: SetupFailure): string {
  return failure.output ? `${failure.cause}\n\n${failure.output}` : failure.cause;
}

/** A run that stopped to wait for room (a full provider, tavya's machines
 * all in use) and is carried on by the next attempt: its group and its open
 * phase go on, rather than a new group per attempt for every hour it waits. */
export interface SetupSuspended { run?: SetupRun; turnId: string; count: number; current?: Phase; failures?: Array<SetupPhaseFailure>; at: number;
  /** When the run began, and the time of each phase that ended so far: the run's timing goes on with it. */
  startedAt?: number; phaseMs?: Record<string, number> }
/** A phase that failed: its key (`checkout`, `data`, `command`, …), title and cause. */
export interface SetupPhaseFailure { key?: string; title: string; cause: string }
/** A suspended run older than this is not carried on: its attempt is long gone. */
const RESUME_WITHIN_MS = 24 * 3_600_000;

export class SetupLog {
  /** The turn its steps belong to: one per run, so each retry is a group of its own. */
  readonly turnId: string;
  private count = 0;
  private current?: Phase;
  private lastProgress = 0;
  private begun = false;
  private finished = false;
  /** The phases that failed, in order: the run's end names the last. */
  private failures: Array<SetupPhaseFailure> = [];
  /** What the run failed with, once it ended failed (`failed`). */
  private endedWith?: SetupPhaseFailure;
  private writes: Promise<unknown> = Promise.resolve();
  private hidden = new Set<string>();
  /** When the run began, and ms per phase key (a key seen twice — each setup command — adds up). */
  private startedAt?: number;
  private phaseMs: Record<string, number> = {};

  constructor(private deps: SetupLogDeps, readonly run: SetupRun = 'setup', resumed?: SetupSuspended) {
    const fresh = resumed && typeof resumed.turnId === 'string' && (resumed.run ?? 'setup') === run && (this.deps.now?.() ?? Date.now()) - Number(resumed.at) < RESUME_WITHIN_MS;
    this.turnId = fresh ? resumed!.turnId : `setup-${randomUUID()}`;
    if (fresh) {
      this.begun = true;
      this.count = Number(resumed!.count) || 0;
      this.current = resumed!.current;
      this.failures = resumed!.failures ?? [];
      if (Number.isFinite(Number(resumed!.startedAt))) this.startedAt = Number(resumed!.startedAt);
      this.phaseMs = { ...resumed!.phaseMs };
    }
  }

  /** The run stops here to wait for room; `SetupSuspended` carries it on. */
  async suspend(): Promise<SetupSuspended | undefined> {
    await this.writes;
    if (!this.begun || this.finished) return undefined;
    this.finished = true;
    return { run: this.run, turnId: this.turnId, count: this.count, ...(this.current ? { current: this.current } : {}),
      ...(this.failures.length ? { failures: this.failures } : {}), at: this.deps.now?.() ?? Date.now(),
      ...(this.startedAt != null ? { startedAt: this.startedAt } : {}), phaseMs: this.phaseMs };
  }

  private now() { return this.deps.now?.() ?? Date.now(); }

  /** Also never shown: values only setup held (a clone token). */
  hide(...values: Array<string | undefined>): void {
    for (const value of values) if (value && value.length >= 8) this.hidden.add(value);
  }

  private async scrub(text: string): Promise<string> {
    let out = text;
    for (const value of this.hidden) if (out.includes(value)) out = out.split(value).join('[redacted]');
    try { if (this.deps.scrubber) out = (await this.deps.scrubber()).scrub(out); } catch { /* the hidden values are still out */ }
    return out;
  }

  private write(activity: Record<string, unknown>): Promise<void> {
    const payload = { ...activity, role: SETUP_ROLE, turnId: this.turnId, attempt: 1 };
    // In order, and never failing setup.
    const next = this.writes.then(async () => {
      const scrubbed = { ...payload } as Record<string, unknown>;
      for (const key of ['title', 'detail'] as const)
        if (typeof scrubbed[key] === 'string') scrubbed[key] = await this.scrub(scrubbed[key] as string);
      await this.deps.record(scrubbed);
    }).catch(() => undefined);
    this.writes = next;
    return next;
  }

  /** The run starts: its group opens in the conversation. */
  begin(): Promise<void> {
    if (this.begun) return this.writes.then(() => undefined);
    this.begun = true;
    this.startedAt = this.now();
    return this.write({ id: SETUP_STEP_ID, kind: 'setup', phase: 'started', title: SETUP_TITLES[this.run] });
  }

  private async close(phase: 'completed' | 'failed' | 'stopped', detail?: string): Promise<void> {
    const open = this.current;
    if (!open) return;
    this.current = undefined;
    if (open.startedAt != null) {
      // Waiting for room is timed by state, not by phase: a provider refusing while the computer starts (or a restore
      // waits) leaves `start` waiting for as long as it takes, and that is capacity, not setup's work (SETUP_WAIT_KEY).
      this.endWait(open);
      const all = Math.max(0, this.now() - open.startedAt), waited = Math.min(all, open.waitedMs ?? 0);
      this.phaseMs[open.key] = (this.phaseMs[open.key] ?? 0) + all - waited;
      if (waited > 0) this.phaseMs[SETUP_WAIT_KEY] = (this.phaseMs[SETUP_WAIT_KEY] ?? 0) + waited;
    }
    await this.write({ id: open.id, kind: open.kind, phase, title: open.title, ...(detail ?? open.detail ? { detail: detail ?? open.detail } : {}),
      ...(open.waiting ? { waiting: false } : {}) });
  }

  /** The next phase starts; the one before it is done. A phase already under
   * way with the same key only says more (`detail`). */
  async phase(key: string, title: string, detail?: string, kind: Phase['kind'] = 'status'): Promise<void> {
    if (this.finished || !this.begun) return;
    if (this.current?.key === key && kind === 'status') {
      if (detail && detail !== this.current.detail) await this.progress(detail, true);
      return;
    }
    await this.close('completed');
    this.current = { id: `${++this.count}-${key}`.slice(0, 120), key, title: short(title), kind, ...(detail ? { detail } : {}), startedAt: this.now() };
    this.lastProgress = this.now();
    await this.write({ id: this.current.id, kind, phase: 'started', title: this.current.title, ...(detail ? { detail } : {}) });
  }

  /** A phase's wait for room ends now: its span joins what it waited. */
  private endWait(open: Phase): void {
    if (open.waitingSince == null) return;
    open.waitedMs = (open.waitedMs ?? 0) + Math.max(0, this.now() - open.waitingSince);
    open.waitingSince = undefined;
  }

  /** How far the current phase has got: written at most every SETUP_PROGRESS_MS. */
  async progress(detail: string, force = false): Promise<void> {
    const open = this.current;
    if (!open || this.finished) return;
    // Under way again after a wait: said at once.
    const waited = !!open.waiting;
    this.endWait(open);
    open.waiting = false;
    open.detail = detail;
    if (!force && !waited && this.now() - this.lastProgress < SETUP_PROGRESS_MS) return;
    this.lastProgress = this.now();
    await this.write({ id: open.id, kind: open.kind, phase: 'updated', title: open.title, detail, ...(waited ? { waiting: false } : {}) });
  }

  /** The phase `key` (opened if another is under way) waits for room — a
   * full provider, a queue for a machine — and says why (`detail`), marked
   * `waiting` so it does not read as work under way (pramana #231,
   * 2026-12-13: "Picking a computer" spun for as long as it waited). */
  async wait(key: string, title: string, detail: string): Promise<void> {
    if (this.finished || !this.begun) return;
    if (this.current?.key !== key) await this.phase(key, title);
    const open = this.current;
    if (!open || open.waiting && open.detail === detail) return;
    open.detail = detail;
    if (!open.waiting) open.waitingSince = this.now();
    open.waiting = true;
    this.lastProgress = this.now();
    await this.write({ id: open.id, kind: open.kind, phase: 'updated', title: open.title, detail, waiting: true });
  }

  /** The current phase failed, and setup goes on without it (a setup command
   * that exited non-zero, a ready image that could not be used). */
  async failPhase(failure: SetupFailure, options: { counted?: boolean } = {}): Promise<void> {
    const open = this.current;
    if (!open) return;
    // A refusal the run waits out (a full provider) is not what the run is remembered for.
    if (options.counted !== false) this.failures.push({ key: open.key, title: open.title, cause: failure.cause });
    await this.close('failed', failureDetail({ cause: failure.cause, ...(failure.output ? { output: failure.output } : {}) }));
  }

  /** Run one of the environment's commands as a phase of its own; a non-zero
   * exit fails that phase with its cause and the last lines it printed. */
  async command<R extends { code: number; stdout: string; stderr: string }>(command: string, run: () => Promise<R>): Promise<R> {
    await this.phase(`command`, command, undefined, 'command');
    let result: R;
    try { result = await run(); }
    catch (error) { await this.failPhase(errorFailure(error)); throw error; }
    if (result.code !== 0) {
      const printed = [result.stdout, result.stderr].map((text) => String(text ?? '').trimEnd()).filter(Boolean).join('\n');
      await this.failPhase({ cause: failureLine(printed, result.code), output: outputTail(printed) || undefined });
    } else await this.close('completed');
    return result;
  }

  /** The run ends: done, or failed with `error` (or stopped, when cancelled). */
  async end(error?: unknown, stopped = false): Promise<void> {
    if (this.finished || !this.begun) return;
    if (error !== undefined && stopped) {
      await this.close('stopped');
      this.finished = true;
      await this.write({ id: SETUP_STEP_ID, kind: 'setup', phase: 'stopped', title: SETUP_TITLES[this.run] });
    } else if (error !== undefined) {
      // The phase it was in failed with it; if that phase had already said
      // why (a machine refused, then no other), that is what the run names.
      if (this.current) await this.failPhase(errorFailure(error));
      const last = this.failures.at(-1);
      this.endedWith = last ?? { title: SETUP_TITLES[this.run], cause: errorFailure(error).cause };
      this.finished = true;
      await this.write({ id: SETUP_STEP_ID, kind: 'setup', phase: 'failed', title: SETUP_TITLES[this.run],
        detail: last ? `${last.title} — ${last.cause}` : errorFailure(error).cause });
    } else {
      await this.close('completed');
      this.finished = true;
      // Done, but a phase failed on the way (a setup command): the group says which.
      const first = this.failures[0];
      await this.write({ id: SETUP_STEP_ID, kind: 'setup', phase: 'completed', title: SETUP_TITLES[this.run],
        ...(first ? { detail: `${first.title} — ${first.cause}` } : {}) });
    }
    await this.writes;
    await this.summarize(error === undefined ? 'completed' : stopped ? 'stopped' : 'failed');
  }

  /** How long the run took, phase by phase: one `setup.ended` event, written when it ends (never failing setup). */
  private async summarize(outcome: SetupSummary['outcome']): Promise<void> {
    // A run carried on from before runs kept their start (a release ago) cannot say how long it took.
    if (!this.deps.ended || this.startedAt == null) return;
    const endedAt = this.now(), startedAt = this.startedAt;
    const ms = Math.max(0, endedAt - startedAt);
    // Every phase that ran, 0 ms too (setupFacts counts only time spent; the summary from steps lists them the same).
    const phases = Object.fromEntries(Object.entries(this.phaseMs).map(([key, value]) => [key, Math.round(value)]));
    try {
      await this.deps.ended({ run: this.run, turnId: this.turnId, outcome, startedAt, endedAt, ms, machineMs: setupMachineMs(ms, phases), phases });
    } catch { /* never fails what it records */ }
  }

  /** What the run failed with (the phase it names and why), once it ended failed; else undefined. */
  get failed(): SetupPhaseFailure | undefined { return this.endedWith; }

  /** The phase under way, by its key. */
  get phaseKey(): string | undefined { return this.current?.key; }
  /** The phase under way, by its title. */
  get phaseTitle(): string | undefined { return this.current?.title; }
  /** Whether the phase under way waits for room (`wait`). */
  get phaseWaiting(): boolean { return !!this.current?.waiting; }

  /** Every write so far is recorded. */
  settled(): Promise<unknown> { return this.writes; }
}

/** What an error that ended a phase says: its cause, and the rest of its text when it carries a command's output. */
export function errorFailure(error: unknown): SetupFailure {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lines = message.split('\n');
  const output = lines.length > 1 ? outputTail(lines.slice(1).join('\n')) : '';
  return { cause: failureLine(message), ...(output ? { output } : {}) };
}

const ambient = new AsyncLocalStorage<SetupLog>();

/** Run `work` as `log`'s setup: phases marked inside it (setupPhase, …) are its. */
export function withSetupLog<T>(log: SetupLog, work: () => Promise<T>): Promise<T> {
  return ambient.run(log, work);
}
/** The setup under way in this context, if any. */
export function currentSetupLog(): SetupLog | undefined { return ambient.getStore(); }

/** The setup under way moves to its next phase (nothing outside a setup). */
export async function setupPhase(key: string, title: string, detail?: string): Promise<void> {
  await ambient.getStore()?.phase(key, title, detail);
}
/** The setup's phase `key` waits for room, saying why (SetupLog.wait). */
export async function setupWait(key: string, title: string, detail: string): Promise<void> {
  await ambient.getStore()?.wait(key, title, detail);
}
/** How far the setup's current phase has got. */
export async function setupProgress(detail: string): Promise<void> {
  await ambient.getStore()?.progress(detail);
}
/** Run an environment command as a phase of the setup under way, if any. */
export function setupCommand<R extends { code: number; stdout: string; stderr: string }>(command: string, run: () => Promise<R>): Promise<R> {
  const log = ambient.getStore();
  return log ? log.command(command, run) : run();
}

/** "207 GB", "850 MB": an amount of data as people read it. */
export function dataSize(bytes: number): string {
  if (bytes >= 1e9) return `${bytes >= 1e11 ? Math.round(bytes / 1e9) : (bytes / 1e9).toFixed(1).replace(/\.0$/, '')} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** What "Any" picked, as setup's first phase says it: "Hetzner · 8 CPU · 32 GB · 217 GB disk · $0.12/h".
 * The price is what an hour takes from the organization's credit, else the provider's own. */
export function candidatePick(candidate: { provider: string; machine?: MachineShape; size?: MachineShape;
  chargeMicrosPerHour?: number; costMicrosPerHour?: number; priceMicrosPerHour?: number }): string {
  const machine = candidate.machine ?? candidate.size;
  const micros = candidate.chargeMicrosPerHour || candidate.costMicrosPerHour || candidate.priceMicrosPerHour;
  return [providerLabel(candidate.provider), ...(machine ? [describeMachine(machine)] : []),
    ...(micros ? [`$${(micros / 1e6).toFixed(micros < 1e5 ? 3 : 2)}/h`] : [])].join(' · ');
}

type SetupStore = { kvGet(key: string): Promise<string | undefined> | string | undefined;
  kvSet(key: string, value: string): Promise<void> | void; kvDelete(key: string): Promise<unknown> | unknown };
const suspendedKey = (taskId: string) => `setup-suspended:${taskId}`;

/** A task's next setup run: the one that stopped to wait for room, carried on, else a new one. */
export async function openSetupLog(store: SetupStore, taskId: string, run: SetupRun, deps: SetupLogDeps): Promise<SetupLog> {
  let suspended: SetupSuspended | undefined;
  try {
    const raw = await store.kvGet(suspendedKey(taskId));
    if (raw) { suspended = JSON.parse(raw) as SetupSuspended; await store.kvDelete(suspendedKey(taskId)); }
  } catch { suspended = undefined; }
  return new SetupLog(deps, run, suspended);
}

/** "Waiting for a machine: <why>", the way a wait for a runner lease says it
 * (runners.ts): the first sentence of the refusal that made it wait — "Every
 * computer this task can use at up to $0.357/h is full (Hetzner (tavya's):
 * 872 of its 1024 GB of disk taken)." —, not what to do about it (the wait's
 * notice offers that). */
export function machineWaitLine(refusal: string): string {
  const said = String(refusal ?? '').replace(/\s+/g, ' ').trim();
  const first = said.split(/(?<=[.!?])\s+(?=[A-Z])/)[0] ?? '';
  return short(first ? `Waiting for a machine: ${first}` : 'Waiting for a machine');
}

/** How a run ends: done; stopped to wait for room (`waits`, with the refusal
 * `room` that made it wait), carried on by the next; stopped by a person
 * (`stopped`); or failed with `error`. */
export async function finishSetupLog(store: SetupStore, taskId: string, log: SetupLog,
  outcome: { error?: unknown; waits?: boolean; room?: string; stopped?: boolean } = {}): Promise<void> {
  try {
    if (outcome.error !== undefined && outcome.waits && !outcome.stopped) {
      // Its phase says why it waits, unless it already does (a runner queue's
      // place, runners.ts); none open (a machine refused at its start failed
      // that phase), picking one again is what it waits to do.
      if (!log.phaseWaiting) await log.wait(log.phaseKey ?? 'pick', log.phaseTitle ?? 'Picking a computer', machineWaitLine(outcome.room
        ?? (outcome.error instanceof Error ? outcome.error.message : String(outcome.error))));
      const kept = await log.suspend();
      if (kept) { await store.kvSet(suspendedKey(taskId), JSON.stringify(kept)); return; }
    }
    await log.end(outcome.error, outcome.stopped);
  } catch { /* never fails what it records */ }
}

/** An error that means someone stopped the run (the activity was cancelled), not that it failed. */
export function stoppedBy(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name;
  return name === 'AbortError' || name === 'CancelledFailure' || name === 'Cancelled';
}
