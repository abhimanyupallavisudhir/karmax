import crypto from 'node:crypto';
import os from 'node:os';
import type { ProjectEvent, ProjectEventRecord } from '../domain/project-events.js';
import { buildHistory, buildRevision, namesCommit } from '../util/build-revision.js';
import { BRAND } from '../domain/brand.js';

/**
 * Error reports — every unexpected error is one counted event per bug in the
 * project the installation's operators chose (Installation → Error reports),
 * where a repeatable task keeps one task per bug (wiki features/error-reports).
 *
 * What counts as unexpected: a task stopped for a person by a failure its
 * workflow could not recover from, a console/API request answered 500, a
 * rejection nothing caught, a lifecycle sweep step that failed, a process
 * whose event loop stood still for seconds (src/runtime/stall-watch.ts), and
 * an error a person reported from the console, and a console page that ran
 * without its own stylesheet (console-reports.ts). Expected outcomes — a refusal (4xx), a
 * quota or credential the organization must fix, waiting for a machine — are
 * not errors here.
 *
 * One bug is one event: its key is the error's fingerprint, so every further
 * occurrence is counted on it (how often, when last, in which organizations
 * and revisions, its latest occurrences) instead of starting anything. The
 * fingerprint is where the error was thrown (its frames in tavya's own code)
 * when that is known, else its message with what varies taken out. Nothing is
 * thrown away to bound volume: a process counts repeats in memory and writes
 * them every few seconds, so an outage of ten thousand occurrences is a
 * handful of writes to one row.
 *
 * Events come from source `tavya`, which no caller of the events API can
 * claim (an emitted event's source is the caller: `user:…`, `task:…`), so only
 * the platform can start the task that fixes them.
 */

export const ERROR_EVENT_TYPE = 'tavya.error';
export const DEPLOY_EVENT_TYPE = 'tavya.deployed';
export const ERROR_EVENT_SOURCE = 'tavya';
/** kv: `{"projectId": …}` — where reports go; absent = off. */
export const ERROR_REPORTS_KEY = 'installation:error-reports';
/** kv: the fingerprint a task's current error was reported under, so a person's report of it counts on the same bug. */
export const taskErrorKey = (taskId: string) => `error-reports:task:${taskId}`;

/** `stall`: a process's event loop stood still (src/runtime/stall-watch.ts). */
export type ErrorReportKind = 'escalation' | 'request' | 'rejection' | 'sweep' | 'stall' | 'reported' | 'console' | 'feedback';

export interface ErrorReportInput {
  kind: ErrorReportKind;
  error: unknown;
  /** Where it happened: a route, a sweep step, a task stage. */
  where?: string;
  taskId?: string;
  projectId?: string;
  organizationId?: string;
  /** Anything else worth knowing, small (it is stored with the event). */
  detail?: Record<string, unknown>;
  /** Count it on this bug (a person reporting an error already reported). */
  fingerprint?: string;
  /** When it happened, if not now: a person reporting what a task showed days ago. */
  occurredAt?: number;
  /** The revision that was running when it happened, if not this process's; null: not known. */
  revision?: string | null;
}

interface ReportsStore {
  kvGet(key: string): Promise<string | undefined>;
  kvSet?(key: string, value: string): Promise<void> | void;
  kvEntries?(prefix: string): Promise<Array<{ key: string; value: string }>>;
  getProject(id: string): Promise<{ id: string; organizationId?: string } | undefined>;
  recordProjectEvent(input: ProjectEventRecord): Promise<{ event: ProjectEvent; created: boolean }>;
}

/** How long a process counts repeats of a bug in memory before writing them. */
const FLUSH_MS = 5_000;
/** Bugs a process may hold repeats of between writes; beyond it, repeats of further bugs are written at once. */
const MAX_BUFFERED = 500;
const SETTING_CACHE_MS = 30_000;
/** Own frames that say where an error came from; deeper ones say who asked. */
const FINGERPRINT_FRAMES = 3;
/** Payload paths tallied across a bug's occurrences. */
const TALLIED = ['organizationId', 'revision', 'kind'];

/** The error's message with what varies between occurrences of one bug taken out. */
export function normalizeErrorMessage(message: string): string {
  return scrubSecrets(message)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b[a-z]{2,12}_[a-z0-9]{10,}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** The frames of tavya's own code in a stack, innermost first, without line
 *  numbers (they move with every edit): `src/world/vm/ssh.ts SshTransport.exec`. */
export function ownFrames(stack: string | undefined, limit = FINGERPRINT_FRAMES): string[] {
  const frames: string[] = [];
  for (const line of (stack ?? '').split('\n')) {
    const match = /\/(src\/[^\s:()]+\.[cm]?[jt]s)/.exec(line);
    if (!match || match[1]!.endsWith('platform/error-reports.ts')) continue;
    const fn = /at (?:async )?([\w.$<>]+) \(/.exec(line)?.[1];
    frames.push(fn ? `${match[1]} ${fn}` : match[1]!);
    if (frames.length >= limit) break;
  }
  return frames;
}

/** The first frame of tavya's own code. */
export function ownFrame(stack: string | undefined): string | undefined { return ownFrames(stack, 1)[0]; }

/** Errors that say only what state a service tavya needs was in (tavya's
 * database out of reach, or full), which every call site running then meets
 * alike: each is one bug by its name, wherever and however it surfaced. */
const CONDITIONS = new Set(['DatabaseUnavailableError', 'DatabaseCapacityError', 'DatabaseQueueTimeoutError']);

/** Errors that relay another service's words: an adapter passing on a model
 * provider's refusal raises every refusal that provider sends from one line,
 * so only what the provider said tells them apart (f09e12b58cece40d: a 413
 * for 30 MB of images and Google's "invalid argument" for a fake PDF were
 * one key). */
const RELAYED = new Set(['ProviderStreamError', 'ProviderFailure', 'HarnessError']);

/**
 * One bug, one fingerprint. Where the error was thrown says which bug it is
 * better than what it said: one throw site words its message per case ("the
 * api-key …", "the ssh-key …"), and one bug surfaces as a failed request here
 * and a stopped task there. So an error whose stack names tavya's own code is
 * its name and those frames; only one without is its kind, name and message.
 * An error that relays a provider's words (RELAYED) adds what the provider
 * said: the innermost of a chain of causes.
 */
export function errorFingerprint(kind: string, name: string, message: string, stack?: string): string {
  if (CONDITIONS.has(name)) return crypto.createHash('sha256').update(`condition\n${name}`).digest('hex').slice(0, 16);
  const frames = ownFrames(stack);
  const parts = !frames.length ? [kind, name, normalizeErrorMessage(message)]
    : RELAYED.has(name) ? [name, ...frames, normalizeErrorMessage(message.split(' → ').pop()!)]
    : [name, ...frames];
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/** Credentials that error text sometimes carries (a URL with its token, a header). */
export function scrubSecrets(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:ant-|proj-|or-)?|xox[abpr]-|tv[aprs]_|AKIA)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [redacted]')
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1[redacted]@')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]');
}

function described(error: unknown): { name: string; message: string; stack?: string } {
  if (error instanceof Error) {
    // An activity failure wraps the real error: name the innermost one, and
    // keep its stack (the wrapper's says only who caught it).
    let inner: unknown = error;
    for (let depth = 0; depth < 5 && inner instanceof Error && inner.cause instanceof Error; depth++) inner = inner.cause;
    const root = inner as Error;
    const stack = ownFrames(root.stack).length ? root.stack : error.stack ?? root.stack;
    return { name: root.name || error.name || 'Error', message: error.message || root.message || String(error), ...(stack ? { stack } : {}) };
  }
  return { name: 'Error', message: typeof error === 'string' ? error : JSON.stringify(error) ?? String(error) };
}

// ─── Where a task's failure came from ────────────────────────────────────────

interface Failure { name: string; message: string; stack: string; at: number }
const FAILURE_MEMORY_MS = 30 * 60_000;
const failures = new Map<string, Failure[]>();

/**
 * Remember an activity's failure for its task (the worker's activity
 * interceptor). A task that stops for a person says only what failed, in its
 * workflow's words; the stack of the activity that failed says where, which
 * is what tells one bug from another.
 */
export function rememberTaskFailure(taskId: string, error: unknown, now = Date.now()): void {
  const { name, message, stack } = described(error);
  if (!stack || !ownFrames(stack).length) return;
  const kept = (failures.get(taskId) ?? []).filter((failure) => now - failure.at < FAILURE_MEMORY_MS).slice(-4);
  kept.push({ name, message, stack, at: now });
  failures.delete(taskId);
  failures.set(taskId, kept);
  if (failures.size > 2_000) failures.delete(failures.keys().next().value!);
}

/** The remembered failure a task's error text came from: the latest whose message it carries, else none. */
export function taskFailure(taskId: string, errorText: string, now = Date.now()): Failure | undefined {
  const text = errorText.replace(/\s+/g, ' ');
  return [...(failures.get(taskId) ?? [])].reverse().find((failure) => now - failure.at < FAILURE_MEMORY_MS
    && text.includes(failure.message.replace(/\s+/g, ' ').slice(0, 200)));
}

// ─── The reporter ────────────────────────────────────────────────────────────

interface Buffered { input: ErrorReportInput; described: { name: string; message: string; stack?: string }; occurrences: number; at: number;
  /** What the occurrences counted here differed in (who, which kind): only the latest is written out in full. */
  tally: Record<string, string[]> }

/** Add an occurrence's tallied values (its organization, its kind) to what a buffer has seen. */
function tallied(tally: Record<string, string[]>, input: ErrorReportInput): Record<string, string[]> {
  for (const [path, value] of [['organizationId', input.organizationId], ['kind', input.kind]] as const) {
    if (!value) continue;
    const values = (tally[path] ??= []);
    if (values.length < 20 && !values.includes(value)) values.push(value);
  }
  return tally;
}

export class ErrorReporter {
  /** Bugs this process has written: a further occurrence waits for the next flush. */
  private known = new Set<string>();
  private buffered = new Map<string, Buffered>();
  private timer?: ReturnType<typeof setTimeout>;
  private setting?: { at: number; projectId?: string };
  private lookup?: Promise<string | undefined>;

  /** Since when this process has run its revision. */
  private readonly startedAt: number;

  constructor(private store: ReportsStore, private options: { now?: () => number; revision?: string; role?: string; flushMs?: number; startedAt?: number } = {}) {
    this.startedAt = options.startedAt ?? (options.now ? options.now() : Date.now() - process.uptime() * 1000);
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  /** The revision that was running at `at` as far as this process knows: its own since it started, else not known. */
  revisionAt(at: number): string | null { return at >= this.startedAt ? (this.options.revision ?? null) : null; }

  /** The project reports go to, if they are on. One lookup at a time, however
   *  many errors ask at once (a storm must not queue a read per error), and a
   *  lookup that fails keeps the last answer instead of turning reports off. */
  async destination(): Promise<string | undefined> {
    if (this.setting && this.now() - this.setting.at < SETTING_CACHE_MS) return this.setting.projectId;
    this.lookup ??= (async () => {
      try {
        const projectId = (JSON.parse((await this.store.kvGet(ERROR_REPORTS_KEY)) ?? '{}') as { projectId?: unknown }).projectId;
        this.setting = { at: this.now(), ...(typeof projectId === 'string' && projectId ? { projectId } : {}) };
      } catch {
        this.setting = { at: this.now(), ...(this.setting?.projectId ? { projectId: this.setting.projectId } : {}) };
      } finally { this.lookup = undefined; }
      return this.setting!.projectId;
    })();
    return this.lookup;
  }

  /** Forget the cached destination (the setting just changed in this process). */
  invalidate(): void { this.setting = undefined; this.lookup = undefined; }

  /**
   * Count one occurrence. The first of a bug in this process is written at
   * once (the event it returns); a repeat is counted in memory and written
   * with the next flush (undefined), as is everything when reports are off.
   */
  async report(input: ErrorReportInput): Promise<ProjectEvent | undefined> {
    const projectId = await this.destination();
    if (!projectId) return undefined;
    const error = described(input.error);
    const fingerprint = input.fingerprint ?? errorFingerprint(input.kind, error.name, error.message, error.stack);
    const at = Math.min(input.occurredAt ?? this.now(), this.now());
    const held = this.buffered.get(fingerprint);
    if (held) { held.occurrences++; held.input = input; held.described = error; held.at = Math.max(held.at, at); tallied(held.tally, input); return undefined; }
    if (this.known.has(fingerprint) && this.buffered.size < MAX_BUFFERED) {
      this.buffered.set(fingerprint, { input, described: error, occurrences: 1, at, tally: tallied({}, input) });
      this.schedule();
      return undefined;
    }
    this.known.add(fingerprint);
    if (this.known.size > 20_000) this.known.clear();
    try {
      return await this.write(projectId, fingerprint, input, error, 1, at);
    } catch (failure) {
      this.keep(fingerprint, { input, described: error, occurrences: 1, at, tally: tallied({}, input) });
      throw failure;
    }
  }

  /** Put occurrences that could not be written back with what was counted
   *  since, to be written by the next flush (a database restarting must not
   *  lose them; at most MAX_BUFFERED bugs are held). */
  private keep(fingerprint: string, unwritten: Buffered): void {
    const held = this.buffered.get(fingerprint);
    if (held) {
      held.occurrences += unwritten.occurrences;
      held.at = Math.max(held.at, unwritten.at);
      for (const [path, values] of Object.entries(unwritten.tally))
        for (const value of values) if (!(held.tally[path] ??= []).includes(value) && held.tally[path]!.length < 20) held.tally[path]!.push(value);
    } else if (this.buffered.size < MAX_BUFFERED) this.buffered.set(fingerprint, unwritten);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch((error) =>
      console.warn(`[error-reports] could not write counted errors: ${error instanceof Error ? error.message : String(error)}`)); }, this.options.flushMs ?? FLUSH_MS);
    this.timer.unref?.();
  }

  /** Write the repeats counted since the last flush (also at shutdown, and by tests). */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const pending = [...this.buffered];
    this.buffered.clear();
    const projectId = pending.length ? await this.destination() : undefined;
    if (!projectId) return;
    let failed: unknown;
    for (const [fingerprint, held] of pending) {
      try {
        await this.write(projectId, fingerprint, held.input, held.described, held.occurrences, held.at, held.tally);
      } catch (error) {
        failed ??= error;
        this.keep(fingerprint, held);
      }
    }
    if (failed !== undefined) throw failed;
  }

  private async write(projectId: string, fingerprint: string, input: ErrorReportInput, error: { name: string; message: string; stack?: string },
    occurrences: number, at: number, tally?: Record<string, string[]>): Promise<ProjectEvent | undefined> {
    const project = await this.store.getProject(projectId);
    if (!project) return undefined;
    const text = scrubSecrets(error.message);
    const revision = input.revision === undefined ? this.options.revision : input.revision ?? undefined;
    const summary = `${error.name === 'Error' ? '' : `${error.name}: `}${text.split('\n')[0]!}`.replace(/\s+/g, ' ').trim().slice(0, 120);
    const payload: Record<string, unknown> = {
      fingerprint, kind: input.kind, summary, name: error.name, message: text.slice(0, 4_000),
      ...(error.stack ? { stack: scrubSecrets(error.stack).slice(0, 8_000) } : {}),
      ...(input.where ? { where: input.where } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      ...(revision ? { revision } : {}),
      host: os.hostname(), ...(this.options.role ? { process: this.options.role } : {}),
      occurredAt: new Date(at).toISOString(),
    };
    // `at` is when it happened, which a person's report of a task's error puts in the past.
    const { event, created } = await this.store.recordProjectEvent({
      organizationId: project.organizationId ?? 'org_personal', projectId, source: ERROR_EVENT_SOURCE,
      type: input.kind === 'feedback' ? FEEDBACK_EVENT_TYPE : ERROR_EVENT_TYPE,
      key: fingerprint, subject: `tavya-error:${fingerprint}`, occurredAt: at, receivedAt: this.now(), payload, origin: 'external', hops: 0,
      occurrences, distinct: TALLIED, ...(tally ? { tally } : {}),
    });
    // A person's report of this task's error counts on the same bug.
    if (input.taskId && input.kind === 'escalation')
      await Promise.resolve(this.store.kvSet?.(taskErrorKey(input.taskId), JSON.stringify({ fingerprint, error: text.slice(0, 500), at,
        ...(revision ? { revision } : {}) }))).catch(() => undefined);
    return created ? event : undefined;
  }
}

let reporter: ErrorReporter | undefined;

/** This process reports through `store` from now on (execution-services.ts). */
export function configureErrorReports(store: ReportsStore, options: { revision?: string; role?: string } = {}): ErrorReporter {
  reporter = new ErrorReporter(store, { revision: options.revision ?? buildRevision(), ...(options.role ? { role: options.role } : {}) });
  return reporter;
}

export function errorReporter(): ErrorReporter | undefined { return reporter; }

/** Report an unexpected error. Never throws, never waits: a failure to report is logged, not reported. */
export function reportError(input: ErrorReportInput): void {
  const current = reporter;
  if (!current) return;
  void current.report(input).catch((error) => {
    console.warn(`[error-reports] could not report ${input.kind}${input.where ? ` at ${input.where}` : ''}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

// ─── A person's report ───────────────────────────────────────────────────────

/** Event type of feedback (a wish, not a bug): counted like an error, heard by no fixer. */
export const FEEDBACK_EVENT_TYPE = 'tavya.feedback';
/** What a person or agent sends: a bug of tavya's, or feedback. */
export type ReportKind = 'bug' | 'feedback';
/** kv: a report's receipt, owned by whoever sent it. */
export const reportReceiptKey = (id: string) => `error-report:${id}`;
/** kv: the reports counted under one bug's key (the value is the report's id), so its fixer can answer each. */
export const reportsOfKeyPrefix = (fingerprint: string) => `error-reports:key:${fingerprint}:`;

/** What tavya told a report's sender: the fixer's own words for them (`answerReport`). */
export interface ReportAnswer {
  text: string;
  at: number;
  /** Who wrote it (an actor principal): kept for the record, never shown to the sender. */
  by: string;
}

/** What a sender gets back, and keeps the right to look up: their own words,
 *  never the bug's (a report of a task's error may count on a bug another
 *  organization's tasks reported first). */
export interface ReportReceipt {
  id: string;
  kind: ReportKind;
  at: number;
  /** Who sent it (an actor principal). */
  by: string;
  /** What was reported: the sender's words, or the task's error they could read. */
  text: string;
  where?: string;
  taskId?: string;
  /** Where it went, and under which key it is counted (its fixer's key too). */
  projectId: string;
  fingerprint: string;
  /** What tavya answered, oldest first: a status alone never says what was found or decided. */
  answers?: ReportAnswer[];
}

/** Thrown when reports go nowhere: no project was chosen for them. */
export class ReportsOffError extends Error {
  readonly status = 409;
  readonly code = 'feature_off';
  constructor() { super('This installation sends error reports nowhere: its operator chooses a project for them under Installation → Error reports.'); }
}

/** Thrown when a report says nothing. */
export class EmptyReportError extends Error {
  readonly status = 400;
  constructor(taskId?: string) {
    super(taskId ? `Task ${taskId} shows no error to report: say what went wrong in \`message\` (or \`title\` and \`description\`).`
      : 'Nothing to report: say what went wrong in `message` (or `title` and `description`).');
  }
}

/**
 * A bug or feedback a person or agent reported (the console's Report button,
 * or `POST /api/error-reports`). A task's error is read from the task (never
 * from the caller) and counts on the bug the platform reported it under, if
 * it did; the sender's own words about it are its note. A task that shows no
 * error (stuck, not failed) is linked to the sender's words instead. Anything
 * else is the sender's own words, marked as such. A task's error is an
 * occurrence of when the task failed (`failedAt`: it may have shown it for
 * weeks), under the revision running then if that is known, so that reporting
 * it late never reads as the bug coming back after its fix.
 *
 * Feedback is counted the same way under its own event type, which no fixer
 * listens to. Every report gets a receipt its sender can look up
 * (`reportStatus`). Throws ReportsOffError when reports go nowhere and
 * EmptyReportError when there is nothing to report.
 */
export async function reportFromPerson(store: ReportsStore & { kvSet(key: string, value: string): Promise<void> | void }, input: { by: string;
  kind?: ReportKind;
  task?: { id: string; projectId: string; error?: string; stage?: string; failedAt?: number };
  message?: string; where?: string; note?: string; organizationId?: string;
  /** The console build it was sent from, and whether a newer one was already served (#1623). */
  console?: { build: string; outdated: boolean } }): Promise<ReportReceipt> {
  const current = reporter;
  const projectId = current ? await current.destination() : undefined;
  if (!current || !projectId) throw new ReportsOffError();
  const kind: ReportKind = input.kind ?? 'bug';
  const own = (input.message ?? '').trim();
  const taskError = kind === 'bug' ? input.task?.error?.trim() || undefined : undefined;
  const text = (taskError ?? own).slice(0, 4_000);
  if (!text) throw new EmptyReportError(kind === 'bug' ? input.task?.id : undefined);
  const note = [input.note?.trim(), taskError ? own : ''].filter(Boolean).join('\n\n');
  let fingerprint: string | undefined;
  let when: { occurredAt: number; revision: string | null } | undefined;
  if (taskError && input.task) {
    try {
      const known = JSON.parse((await store.kvGet(taskErrorKey(input.task.id))) ?? '{}') as { fingerprint?: string; error?: string; at?: number; revision?: string };
      if (known.fingerprint && known.error && scrubSecrets(text).startsWith(known.error.slice(0, 200))) {
        fingerprint = known.fingerprint;
        if (typeof known.at === 'number') when = { occurredAt: known.at, revision: known.revision ?? null };
      }
    } catch { fingerprint = undefined; }
    if (!when && input.task.failedAt !== undefined && Number.isFinite(input.task.failedAt))
      when = { occurredAt: input.task.failedAt, revision: current.revisionAt(input.task.failedAt) };
  }
  const eventKind: ErrorReportKind = kind === 'feedback' ? 'feedback' : 'reported';
  const name = kind === 'feedback' ? 'Feedback' : taskError ? 'Escalation' : 'Reported';
  // The key report() would derive, made here so the receipt can name it.
  fingerprint ??= errorFingerprint(eventKind, name, text);
  const where = (input.task?.stage ? `stage ${input.task.stage}` : input.where?.trim().slice(0, 200)) || undefined;
  // Named before it is counted, so the event its fixer reads says which receipt to answer.
  const id = `rep_${crypto.randomBytes(8).toString('hex')}`;
  await current.report({ kind: eventKind, error: Object.assign(new Error(text), { name, stack: undefined }), where,
    ...(input.task ? { taskId: input.task.id, projectId: input.task.projectId } : {}),
    ...(input.organizationId ? { organizationId: input.organizationId } : {}),
    detail: { reportedBy: input.by, reportId: id, ...(note ? { note: note.slice(0, 1_000) } : {}), ...(taskError ? {} : { inTheirWords: true }),
      ...(input.console ? { console: input.console } : {}) },
    fingerprint, ...when });
  await current.flush();
  const receipt: ReportReceipt = { id, kind, at: Date.now(), by: input.by,
    text: scrubSecrets(text), ...(where ? { where } : {}), ...(input.task ? { taskId: input.task.id } : {}), projectId, fingerprint };
  await store.kvSet(reportReceiptKey(receipt.id), JSON.stringify(receipt));
  await store.kvSet(`${reportsOfKeyPrefix(fingerprint)}${receipt.id}`, receipt.id);
  return receipt;
}

/** A report's receipt, if there is one by that id. */
export async function reportReceipt(store: Pick<ReportsStore, 'kvGet'>, id: string): Promise<ReportReceipt | undefined> {
  if (!/^rep_[0-9a-f]{16}$/.test(id)) return undefined;
  try { return JSON.parse((await store.kvGet(reportReceiptKey(id))) ?? 'null') ?? undefined; } catch { return undefined; }
}

/** Every report counted under a bug's key, oldest first (one made before this
 *  index is not listed; its sender's lookup id still answers it). */
export async function reportsOfKey(store: Pick<ReportsStore, 'kvGet'> & { kvEntries(prefix: string): Promise<Array<{ key: string; value: string }>> },
  fingerprint: string): Promise<ReportReceipt[]> {
  const receipts = await Promise.all((await store.kvEntries(reportsOfKeyPrefix(fingerprint))).map((entry) => reportReceipt(store, entry.value)));
  return receipts.filter((receipt): receipt is ReportReceipt => !!receipt && receipt.fingerprint === fingerprint).sort((a, b) => a.at - b.at);
}

/** Longest answer kept; the most kept per report. */
const ANSWER_CHARS = 4_000;
const ANSWERS_KEPT = 20;

/** Thrown for an answer with nothing in it. */
export class EmptyAnswerError extends Error {
  readonly status = 400;
  constructor() { super('Nothing to answer: say what you found, what changed and what was decided in `text`.'); }
}

/**
 * Answer a report's sender in words for them (tavya-error 337d04d85061eaf3:
 * a customer's agent asked for a refund three times, because its receipts said
 * `fixed` and nothing else, while the owner had decided against it the first
 * time). The answer is kept on the receipt, where its lookup shows it; who
 * delivers it to the sender is the caller's concern (`reportAnswerNotice`).
 */
export async function answerReport(store: Pick<ReportsStore, 'kvGet'> & { kvSet(key: string, value: string): Promise<void> | void },
  receipt: ReportReceipt, answer: { text: string; by: string; at?: number }): Promise<ReportReceipt> {
  const text = scrubSecrets(answer.text.trim()).slice(0, ANSWER_CHARS);
  if (!text) throw new EmptyAnswerError();
  const current = (await reportReceipt(store, receipt.id)) ?? receipt;
  const answered: ReportReceipt = { ...current, answers: [...(current.answers ?? []), { text, at: answer.at ?? Date.now(), by: answer.by }].slice(-ANSWERS_KEPT) };
  await store.kvSet(reportReceiptKey(receipt.id), JSON.stringify(answered));
  return answered;
}

/** The notice that brings an answer to the task that sent the report: which
 *  report it answers (in the sender's own words), then the answer. */
export function reportAnswerNotice(receipt: Pick<ReportReceipt, 'id' | 'text'>, text: string): string {
  const theirs = receipt.text.replace(/\s+/g, ' ').trim();
  return [`[${BRAND}'s answer to your report ${receipt.id}]`,
    `> ${theirs.length > 200 ? `${theirs.slice(0, 199)}…` : theirs}`, '', text,
    '', `It stays on the report: GET /api/error-reports/${receipt.id}.`].join('\n');
}

// ─── Deploys ─────────────────────────────────────────────────────────────────

/** kv: the revision that last booted here. */
export const DEPLOYED_REVISION_KEY = 'deploy:revision';

/**
 * At boot: if this revision is not the one that ran before, say so in the
 * error-report project (`tavya.deployed`, source `tavya`) with the commits it
 * shipped. That is what tells the task that fixed a bug when its fix went
 * live, so that the bug coming again means the fix did not hold rather than
 * was not out yet. The commits come from whoever started this revision
 * (build-revision.ts); a history that is not this revision's is left out, and
 * the event then stands for "something was deployed".
 */
export async function recordDeploy(store: ReportsStore & { kvSet(key: string, value: string): Promise<void> | void },
  options: { revision?: string; history?: string[]; now?: number } = {}): Promise<ProjectEvent | undefined> {
  const named = options.history ?? buildHistory();
  const revision = options.revision ?? (options.history ? options.history[0] : buildRevision());
  if (!revision) return undefined;
  const previous = await store.kvGet(DEPLOYED_REVISION_KEY);
  if (previous === revision) return undefined;
  let projectId: string | undefined;
  try { projectId = (JSON.parse((await store.kvGet(ERROR_REPORTS_KEY)) ?? '{}') as { projectId?: string }).projectId; } catch { projectId = undefined; }
  const project = projectId ? await store.getProject(projectId) : undefined;
  let recorded: ProjectEvent | undefined;
  if (project) {
    const history = named[0] && namesCommit(named[0], revision) ? named : undefined;
    const until = history && previous ? history.findIndex((name) => namesCommit(name, previous)) : -1;
    const now = options.now ?? Date.now();
    recorded = (await store.recordProjectEvent({ organizationId: project.organizationId ?? 'org_personal', projectId: project.id,
      source: ERROR_EVENT_SOURCE, type: DEPLOY_EVENT_TYPE, key: `deploy:${revision}:${now}`, subject: `tavya-revision:${revision}`,
      occurredAt: now, origin: 'external', hops: 0,
      payload: { revision, ...(previous ? { previous } : {}),
        ...(history ? { commits: until >= 0 ? history.slice(0, until) : history } : {}), host: os.hostname() } })).event;
  }
  await store.kvSet(DEPLOYED_REVISION_KEY, revision);
  return recorded;
}
