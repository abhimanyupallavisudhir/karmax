/**
 * Task triggers (this feature). A **trigger** gates *when a task's workflow
 * starts* — it is orthogonal to what the workflow does, so it lives on the
 * generic task lifecycle (`TaskParams`, alongside `draft`), NOT in any single
 * workflow's manifest. A task with triggers is stored-not-started (like a draft)
 * and armed; a dispatcher starts it when its trigger expression is satisfied
 * (SPEC §3.3). Dependency triggers are prerequisites: they combine with a
 * schedule/event using AND, so reaching a scheduled time never bypasses
 * unfinished work. Multiple schedule/event activators remain alternatives.
 *
 * This module is PURE (no Node/Temporal imports) so it is safe to import from
 * the deterministic workflow sandbox, the platform API, and the dispatcher, and
 * so its cron/matching logic is cheaply unit-testable without a Temporal server.
 *
 * Three trigger kinds, deliberately unified:
 *  - `event`      — the general form: fire when any karmax event (SPEC §5) whose
 *                   `type` matches occurs (optionally scoped to a source task and
 *                   filtered by payload). This is what "support all general karmax
 *                   event triggers" means — one mechanism for GitHub webhooks,
 *                   world lifecycle, quota refills, etc.
 *  - `dependency` — ergonomic sugar over `event`: fire when other task(s) reach a
 *                   terminal state. Modelled explicitly because "run B after A" is
 *                   the overwhelmingly common case and deserves a first-class shape.
 *  - `schedule`   — time-based: a cron expression (recurring) or a one-shot `at`.
 */

import type { KarmaxEvent } from './types.js';
import {
  eventSourceMatches, eventTypeMatches, filterMatches, validateFilter, validEventType,
  type EventFilter, type ProjectEvent,
} from './project-events.js';

// ─── Trigger shapes ──────────────────────────────────────────────────────────

/** Which lifecycle outcome of a dependency task satisfies the trigger. */
export type DependencyOn = 'done' | 'success' | 'failed' | 'settled';

export interface DependencyTrigger {
  kind: 'dependency';
  /** Source task ids this task waits on. */
  tasks: string[];
  /** Outcome that counts as satisfied (default `success` — the "run B after A succeeds" case). */
  on?: DependencyOn;
  /** `all` = wait for every dep (default); `any` = fire on the first. */
  mode?: 'all' | 'any';
  /**
   * The ids name those exact attempts, not their tasks: it waits for that
   * attempt's own outcome, and is void once that attempt can no longer reach it
   * (`pinnedAttemptLost`). Unset, an id stands for its whole task, whichever
   * attempt lands. A task an agent makes that depends on the agent's own task
   * gets it by default (`pinOwnAttempt`).
   */
  exactAttempt?: boolean;
}

export interface ScheduleTrigger {
  kind: 'schedule';
  /** Standard 5-field cron (min hour dom month dow), evaluated in UTC. Recurring. */
  cron?: string;
  /** One-shot absolute epoch-ms fire time (alternative to `cron`). Written as
   *  epoch ms or an ISO 8601 date-time with a zone (`2027-11-18T10:00:00Z`);
   *  `normalizeTriggers` reads the latter as the instant it names. */
  at?: number;
  /**
   * `true` (cron default): each fire spawns a fresh clone that runs immediately;
   * the armed template stays armed. `false` (the default for `at`): fire once,
   * then the armed task itself starts and is disarmed.
   */
  recurring?: boolean;
}

export interface EventTrigger {
  kind: 'event';
  /** Event type to match, e.g. `github.issues.labeled`; `github.issues.*` matches a family. */
  type: string;
  /** Restrict to events from a specific source task (a task event, or one it emitted). */
  taskId?: string;
  /** Restrict project events to a source: `github`, `webhook:<id>`, `webhook` (any webhook), … */
  source?: string;
  /** Project events only: an exact subject (an issue, pull request or chat thread). */
  subject?: string;
  /** Payload filter: dotted path → value or operator (`in`, `contains`, `matches`, `exists`). */
  where?: EventFilter;
  /** Re-arm after firing instead of disarming (default one-shot). */
  recurring?: boolean;
  /**
   * Project events only: at most one unfinished run per rendered key (`{{issue.number}}`;
   * empty = one per series). A further event is skipped, queued until that run
   * ends, told to that run as a message (`tell`, for an agent's run), or, with
   * `continue`, belongs to that run for good: one task per key, which hears a
   * further event as a message while it works and carries on from it once it
   * has finished (a repeat of a counted event: once per tenfold growth while it
   * works; after it finished, once its change is live or, having changed
   * nothing, once the count has grown tenfold).
   */
  concurrency?: { key?: string; mode?: 'skip' | 'queue' | 'tell' | 'continue';
    /** `continue`: when a finished run's change counts as live, so that a repeat
     *  means it did not hold: an event of this type (`app.deployed`) received
     *  after it finished, the one whose payload `commits` names a commit the
     *  run landed when it lists any. Without it: as soon as the run finished. */
    after?: { type: string; source?: string } };
  /** Project events only: runs this trigger may start per hour (default 60); more wait. */
  maxPerHour?: number;
  /** Project events only: unfinished runs of this series at once; more wait, the most-seen event first. */
  maxRunning?: number;
  /** Project events only: start a run this many minutes after the event first
   *  came, so it starts knowing how often it happened and what came with it. */
  settleMinutes?: number;
  /**
   * Project events only: before a run starts, a model reads the event (no
   * machine, no tools) with this prompt and decides: start it, skip it (with
   * its reason), or, with `continue`, hand it to the task of another key.
   * Skipped keys are asked about again once they have grown tenfold.
   */
  gate?: { prompt: string; model?: string };
  /** Also fire on outside events that echo tavya's own actions (default: ignored). */
  includeSelf?: boolean;
  /** The title of each run it starts, `{{path}}` filled from the event
   *  ("Fix: {{summary}}"); without one a run has its task's title. */
  title?: string;
}

export type TaskTrigger = DependencyTrigger | ScheduleTrigger | EventTrigger;

/**
 * A **follow-up trigger**: the shapes that can start a task, on a task that has
 * started. Where a start trigger says when the task begins, this says when its
 * agent should hear something more: `params.followUpTriggers` (wiki
 * features/follow-up-triggers). What firing does depends on the task, not on
 * the trigger — a message if it can take one, kept until it can if it cannot,
 * and a fork once it is done.
 */
export type FollowUpTrigger = TaskTrigger & {
  /** Platform-assigned, so one trigger can be removed or consumed. */
  id: string;
  /** Only while the task runs: its end drops the trigger instead of forking.
   *  What a run started by an event gets for that event's subject. */
  whileRunning?: boolean;
};

export const MAX_FOLLOW_UP_TRIGGERS = 50;
export const CONCURRENCY_MODES: ReadonlyArray<string> = ['skip', 'queue', 'tell', 'continue'];
export const MAX_SETTLE_MINUTES = 24 * 60;
export const MAX_GATE_PROMPT = 8000;

/** Lifecycle marker stored on a triggered task's params. */
export type TriggerState = 'armed' | 'fired';

// ─── Normalization ───────────────────────────────────────────────────────────

/** The longest run title an event trigger takes (a given title's limit, MAX_GIVEN_TITLE). */
const MAX_RUN_TITLE = 300;

/** Terminal statuses a task workflow settles into (mirrors reconcile.ts). */
export const TERMINAL_STATUSES = ['done', 'failed', 'cancelled'] as const;

/** Read the trigger list off arbitrary task params, tolerating a single object. */
export function normalizeTriggers(params: unknown): TaskTrigger[] {
  const raw = (params as { triggers?: unknown } | undefined)?.triggers;
  const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return arr.filter(isTrigger).map(withScheduleTime);
}

/** An ISO 8601 date-time that names one instant: a date, a time and a zone. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * The instant a schedule's `at` names, in epoch ms: a finite number as it is, or
 * an ISO 8601 date-time with a zone. Anything else (a date without a zone, whose
 * instant depends on where it is read; prose; NaN) names none: `undefined`.
 */
export function scheduleTime(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || !ISO_INSTANT.test(value.trim())) return undefined;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : undefined;
}

/** A schedule's `at` as epoch ms when it names an instant; otherwise unchanged, for
 *  `validateTriggers` to refuse (and `armAt` never to fire). Task #1591. */
function withScheduleTime<T extends TaskTrigger>(trigger: T): T {
  if (trigger.kind !== 'schedule' || trigger.at === undefined || typeof trigger.at === 'number') return trigger;
  const at = scheduleTime(trigger.at);
  return at === undefined ? trigger : { ...trigger, at };
}

/** The title of the runs a trigger starts, when it names them (an event trigger's `title`). */
export function runTitleOf(trigger: TaskTrigger | undefined): string | undefined {
  return trigger?.kind === 'event' && typeof trigger.title === 'string' && trigger.title.trim() ? trigger.title : undefined;
}

/** The title an event's run of this task gets, before its event fills it: the
 *  firing trigger's, or, not knowing which fired, the one its event triggers share. */
export function eventRunTitle(params: unknown, cause?: TaskTrigger): string | undefined {
  if (cause) return runTitleOf(cause);
  const titles = new Set(normalizeTriggers(params).filter((trigger) => trigger.kind === 'event').map(runTitleOf));
  return titles.size === 1 ? [...titles][0] : undefined;
}

export function isTrigger(t: unknown): t is TaskTrigger {
  if (!t || typeof t !== 'object') return false;
  const k = (t as TaskTrigger).kind;
  return k === 'dependency' || k === 'schedule' || k === 'event';
}

/** A task's follow-up triggers. One written without an id (a draft's params)
 *  answers to its position until the platform gives it one. */
export function normalizeFollowUpTriggers(params: unknown): FollowUpTrigger[] {
  const raw = (params as { followUpTriggers?: unknown } | undefined)?.followUpTriggers;
  const list = Array.isArray(raw) ? (raw.filter(isTrigger) as FollowUpTrigger[]).map(withScheduleTime) : [];
  return list.map((trigger, index) => (trigger.id ? trigger : { ...trigger, id: `f${index}` }));
}

/** What is left once `id` has fired: a one-shot is used up, and dependencies,
 *  being prerequisites, go with the last activator that needed them. */
export function followUpsAfterFiring(triggers: FollowUpTrigger[], id: string | undefined): FollowUpTrigger[] {
  const fired = triggers.find((trigger) => trigger.id === id);
  if (!fired || isRecurring(fired)) return triggers;
  const remaining = triggers.filter((trigger) => trigger !== fired);
  return remaining.some((trigger) => trigger.kind !== 'dependency') ? remaining : [];
}

/** Why a task's follow-up triggers cannot be saved (empty ⇒ valid). `exists`
 *  says whether a dependency is a task the setter's organization can see. */
export async function validateFollowUpTriggers(triggers: FollowUpTrigger[], ctx: { taskId?: string; exists?: (taskId: string) => boolean | Promise<boolean> } = {}): Promise<string[]> {
  const errs: string[] = [];
  if (triggers.length > MAX_FOLLOW_UP_TRIGGERS) errs.push(`a task has at most ${MAX_FOLLOW_UP_TRIGGERS} follow-up triggers; remove one first`);
  // A dependency here is not a start gate, so two tasks may await each other.
  const { exists } = ctx;
  errs.push(...(await validateTriggers(triggers, { taskId: ctx.taskId,
    ...(exists ? { dependenciesOf: async (id: string) => ((await exists(id)) ? [] : undefined) } : {}) })));
  for (const trigger of triggers) {
    if (trigger.kind !== 'event') continue;
    if (trigger.concurrency !== undefined) errs.push('a follow-up trigger takes no `concurrency`: it reaches this task, not a run');
    if (trigger.gate !== undefined || trigger.maxRunning !== undefined || trigger.settleMinutes !== undefined)
      errs.push('a follow-up trigger takes no `gate`, `maxRunning` or `settleMinutes`: those decide when a run starts');
    if (trigger.title !== undefined) errs.push('a follow-up trigger takes no `title`: it starts no run of its own');
    if (trigger.subject !== undefined && (typeof trigger.subject !== 'string' || !trigger.subject || trigger.subject.length > 2000))
      errs.push('`subject` must be text');
  }
  return errs;
}

/** What a task's follow-up triggers wait for, for a wait's label. */
export function followUpTriggerSummary(triggers: FollowUpTrigger[]): string {
  return triggers.map((t) => t.kind === 'event' ? (t.type === '*' ? (t.subject ?? 'an event') : t.type)
    : t.kind === 'schedule' ? (t.cron ? `cron ${t.cron}` : 'a time')
      : t.exactAttempt ? (t.tasks?.length === 1 ? 'an attempt' : `${t.tasks?.length ?? 0} attempts`)
        : (t.tasks?.length === 1 ? 'a task' : `${t.tasks?.length ?? 0} tasks`)).join(', ');
}

/** A task that has not started work of its own: a draft, one waiting for its
 *  trigger, or a repeatable series (only its runs work, each a task of its own).
 *  Its params, review route included, may still change as a form's do. */
export function taskUnstarted(params: { draft?: unknown; triggerState?: unknown; repeatable?: unknown } | undefined): boolean {
  return !!params && (!!params.draft || params.triggerState === 'armed' || !!params.repeatable);
}

/** Does this task want to be gated behind a trigger (vs starting immediately)? */
export function hasActiveTriggers(params: unknown): boolean {
  return normalizeTriggers(params).length > 0;
}

/**
 * Optional graph context for `validateTriggers`.
 *
 * Dependency triggers describe a *graph*, and an unsatisfiable graph is invisible
 * at runtime: the dispatcher simply never fires, so the task sits `armed` forever
 * with no signal beyond the `is:blocked-on-deps` facet. The three unsatisfiable
 * shapes are self-reference, a cycle (A→B→A), and a dangling id (a dep that was
 * never created or has since been deleted). None of them is detectable from the
 * trigger list alone, so the caller supplies a resolver; when it does not, the
 * pure per-trigger checks still run exactly as before (back-compatible).
 */
export interface TriggerValidationContext {
  /** Id of the task these triggers belong to — needed to spot a self-dependency. */
  taskId?: string;
  /**
   * Resolve a task id to the ids IT depends on. Return `undefined` for a task
   * that does not exist (that is what makes a dangling dep detectable), and an
   * array (possibly empty) for one that does.
   */
  dependenciesOf?: (taskId: string) => string[] | undefined | Promise<string[] | undefined>;
}

/** Validate a trigger list, returning human-readable errors (empty ⇒ valid). */
export async function validateTriggers(triggers: TaskTrigger[], ctx: TriggerValidationContext = {}): Promise<string[]> {
  const errs: string[] = [];
  for (const t of triggers) {
    if (t.kind === 'dependency') {
      if (!t.tasks?.length) errs.push('dependency trigger needs at least one task id');
      if (t.exactAttempt !== undefined && typeof t.exactAttempt !== 'boolean') errs.push('dependency trigger `exactAttempt` is true or false');
      errs.push(...(await validateDependencyGraph(t.tasks ?? [], ctx)));
    } else if (t.kind === 'schedule') {
      if (!t.cron && t.at === undefined) errs.push('schedule trigger needs a cron expression or an `at` time');
      // An `at` that names no instant was armed as `NaN`: a timer that fires at once (#1591).
      else if (t.at !== undefined && scheduleTime(t.at) === undefined)
        errs.push(`schedule trigger \`at\` must be a time: epoch milliseconds or an ISO 8601 date-time with a zone, `
          + `e.g. "2027-11-18T10:00:00Z" (got ${JSON.stringify(t.at) ?? String(t.at)})`);
      // `cron` and `at` are alternatives, not a pair: `armSchedule` checks `at`
      // first and silently drops the cron, so the task fires once and then never
      // again despite showing a schedule. Reject the ambiguity instead.
      else if (t.cron && t.at !== undefined)
        errs.push('schedule trigger takes either a cron expression or an `at` time, not both');
      // A one-shot `at` cannot recur — there is no next occurrence to compute, so
      // `armSchedule` sets a single timer and `fireFor` (seeing `repeatable`) never
      // disarms: the task fires once and then stays armed forever with no timer.
      if (t.at !== undefined && !t.cron && t.recurring === true)
        errs.push('a one-shot `at` schedule cannot be recurring; use a cron expression');
      if (t.cron && !parseCron(t.cron)) errs.push(`invalid cron expression: "${t.cron}"`);
      // A parseable-but-impossible date (Feb 30) would otherwise be accepted and
      // then never fire, leaving a task permanently "armed" with no next run.
      // Reject it loudly at the point the user types it instead.
      else if (t.cron && nextCronFire(t.cron, 0) === undefined)
        errs.push(`cron expression never occurs: "${t.cron}"`);
    } else if (t.kind === 'event') {
      if (!t.type) errs.push('event trigger needs an event `type`');
      else if (t.type !== '*' && !validEventType(t.type.endsWith('.*') ? t.type.slice(0, -2) : t.type))
        errs.push(`invalid event type: "${t.type}"`);
      errs.push(...validateFilter(t.where));
      if (t.concurrency !== undefined && (typeof t.concurrency !== 'object' || t.concurrency === null
        || (t.concurrency.mode !== undefined && !CONCURRENCY_MODES.includes(t.concurrency.mode))
        || (t.concurrency.key !== undefined && typeof t.concurrency.key !== 'string')))
        errs.push('event trigger `concurrency` takes an optional `key` and a `mode` of skip, queue, tell or continue');
      else if (t.concurrency?.after !== undefined) {
        const after = t.concurrency.after as { type?: unknown; source?: unknown } | null;
        if (t.concurrency.mode !== 'continue') errs.push('`concurrency.after` belongs to the `continue` mode');
        else if (!after || typeof after !== 'object' || !validEventType(after.type) || (after.source !== undefined && typeof after.source !== 'string'))
          errs.push('`concurrency.after` names an event `type` (and optionally its `source`)');
      }
      if (t.maxPerHour !== undefined && !(Number.isInteger(t.maxPerHour) && t.maxPerHour > 0))
        errs.push('event trigger `maxPerHour` must be a positive whole number');
      if (t.maxRunning !== undefined && !(Number.isInteger(t.maxRunning) && t.maxRunning > 0))
        errs.push('event trigger `maxRunning` must be a positive whole number');
      if (t.settleMinutes !== undefined && !(typeof t.settleMinutes === 'number' && t.settleMinutes > 0 && t.settleMinutes <= MAX_SETTLE_MINUTES))
        errs.push(`event trigger \`settleMinutes\` must be between 0 and ${MAX_SETTLE_MINUTES}`);
      if (t.gate !== undefined && (!t.gate || typeof t.gate !== 'object' || typeof t.gate.prompt !== 'string' || !t.gate.prompt.trim()
        || t.gate.prompt.length > MAX_GATE_PROMPT || (t.gate.model !== undefined && typeof t.gate.model !== 'string')))
        errs.push(`event trigger \`gate\` takes a \`prompt\` (up to ${MAX_GATE_PROMPT} characters) and optionally a \`model\``);
      if (t.title !== undefined && !(typeof t.title === 'string' && t.title.trim() && t.title.length <= MAX_RUN_TITLE))
        errs.push(`event trigger \`title\` is a run's title, up to ${MAX_RUN_TITLE} characters`);
    }
  }
  return errs;
}

/**
 * Reject self-reference, dangling ids, and cycles reachable from `deps`.
 *
 * The DFS follows `dependsOn` edges outward from each declared dependency. If it
 * ever reaches `ctx.taskId` the new trigger would close a cycle; if it reaches an
 * id the resolver does not know, the dependency can never be satisfied. Both are
 * reported once per offending id. Without a resolver only self-reference (which
 * needs no lookup) is checked.
 */
async function validateDependencyGraph(deps: string[], ctx: TriggerValidationContext): Promise<string[]> {
  const errs: string[] = [];
  const self = ctx.taskId;
  for (const dep of deps) {
    if (self && dep === self) { errs.push('a task cannot depend on itself'); continue; }
    if (!ctx.dependenciesOf) continue;
    if ((await ctx.dependenciesOf(dep)) === undefined) { errs.push(`dependency task ${dep} does not exist`); continue; }
    // Walk outward; `seen` also guards against pre-existing cycles elsewhere in
    // the graph so validation itself can never loop.
    const seen = new Set<string>([dep]);
    const stack = [dep];
    let cyclic = false;
    while (stack.length && !cyclic) {
      const next = (await ctx.dependenciesOf(stack.pop()!)) ?? [];
      for (const id of next) {
        if (self && id === self) { cyclic = true; break; }
        if (!seen.has(id)) { seen.add(id); stack.push(id); }
      }
    }
    if (cyclic) errs.push(`dependency on ${dep} would create a cycle`);
  }
  return errs;
}

// ─── Event matching (event + dependency triggers) ────────────────────────────

/** The lifecycle event dependency triggers listen on (the `view.updated` feed). */
export const LIFECYCLE_EVENT = 'view.updated';

/** Does a task event (the bus) satisfy an event trigger? A trigger bound to a
 *  project-event `source` never matches task events, nor does a bare `*`: the
 *  bus carries every agent's live output, and each candidate costs store reads. */
export function eventMatchesEventTrigger(t: EventTrigger, ev: KarmaxEvent): boolean {
  if (!t.type || t.type === '*' || t.source || t.subject || !eventTypeMatches(t.type, ev.type)) return false;
  if (t.taskId && ev.taskId !== t.taskId) return false;
  return filterMatches(ev.payload, t.where);
}

/** Does a project event (the inbox) satisfy an event trigger? */
export function projectEventMatchesTrigger(t: EventTrigger, ev: ProjectEvent): boolean {
  if (!t.type || !eventTypeMatches(t.type, ev.type) || !eventSourceMatches(t.source, ev.source)) return false;
  if (t.taskId && ev.source !== `task:${t.taskId}`) return false;
  if (t.subject && ev.subject !== t.subject) return false;
  if (ev.origin === 'self' && !t.includeSelf) return false;
  return filterMatches(ev.payload, t.where);
}

/** Does a status count as satisfying a dependency `on` condition? */
export function statusSatisfiesDependency(on: DependencyOn | undefined, status: string): boolean {
  const cond = on ?? 'success';
  switch (cond) {
    case 'done':
      return status === 'done';
    case 'success':
      return status === 'done';
    case 'failed':
      return status === 'failed';
    case 'settled':
      return (TERMINAL_STATUSES as readonly string[]).includes(status);
  }
}

/** What became of an attempt a dependency is pinned to (`exactAttempt`). */
export interface PinnedAttemptState {
  /** Its own status. */
  status?: string;
  /** Another attempt of its task that holds the Merge commitment. */
  chosen?: { attemptNumber?: number; status?: string };
  /** Its task keeps no alternatives once one is chosen (Cancel, the default):
   *  any other attempt is refused at Merge. */
  exclusive?: boolean;
}

/**
 * Why a dependency pinned to an attempt can never be met, as the one line a
 * person reads on the task it was to start (`ref`: "#18 attempt 3");
 * `undefined` while it still can. `settled` is always met in the end (a
 * cancelled attempt has settled); `failed` is lost once the attempt ended
 * otherwise; `success` once the attempt was cancelled, or another attempt was
 * chosen to land where only one may. A failed attempt alone can still land:
 * Retry may (`Store.releaseCancelledCommitment` keeps its commitment for that).
 */
export function pinnedAttemptLost(on: DependencyOn | undefined, ref: string, a: PinnedAttemptState): string | undefined {
  const cond = on ?? 'success';
  if (cond === 'settled' || !a.status) return undefined;
  const instead = a.chosen ? ` (attempt ${a.chosen.attemptNumber ?? '?'} ${a.chosen.status === 'done' ? 'landed' : 'is landing'} instead)` : '';
  if (cond === 'failed') {
    if (a.status === 'done') return `Not started: it was to follow ${ref} failing, and it landed.`;
    if (a.status === 'cancelled') return `Not started: it was to follow ${ref} failing, and it was cancelled${instead}.`;
    return undefined;
  }
  if (a.status === 'cancelled') return `Not started: it waited for ${ref}, which was cancelled${instead}.`;
  if (a.status !== 'done' && a.chosen && a.exclusive) return `Not started: it waited for ${ref}, which can no longer land${instead}.`;
  return undefined;
}

/**
 * Pin the dependencies an agent's new task declares on the agent's own task to
 * the agent's attempt (SPEC §3.3, attempts): "after my
 * changes land" means this attempt's changes, not whichever attempt lands.
 * `sameTask(id)` says whether an id names an attempt of the agent's task;
 * the logical task's id (attempt 1's) becomes `attemptId`, a sibling attempt
 * named outright stays that attempt. A trigger that says `exactAttempt`
 * either way is left alone; one that mixes the agent's task with others is
 * split when every dependency must be met, and left whole for `any`.
 */
export async function pinOwnAttempt<T extends TaskTrigger>(triggers: T[], attemptId: string, intentId: string,
  sameTask: (id: string) => boolean | Promise<boolean>): Promise<T[]> {
  const out: T[] = [];
  for (const t of triggers) {
    if (t.kind !== 'dependency' || t.exactAttempt !== undefined || !Array.isArray(t.tasks)) { out.push(t); continue; }
    const own: string[] = [], others: string[] = [];
    for (const id of t.tasks) ((await sameTask(id)) ? own : others).push(id);
    if (!own.length) { out.push(t); continue; }
    const pinned = [...new Set(own.map((id) => (id === intentId ? attemptId : id)))];
    if (!others.length) out.push({ ...t, tasks: pinned, exactAttempt: true });
    else if ((t.mode ?? 'all') === 'all') {
      out.push({ ...t, tasks: others });
      // A follow-up trigger's id stays with the first half; the second gets its own.
      const { id: _id, ...rest } = t as T & { id?: string };
      out.push({ ...rest, tasks: pinned, exactAttempt: true } as unknown as T);
    } else out.push(t);
  }
  return out;
}

/** Does this task start only once `taskId` has succeeded (and so landed)? */
export function awaitsSuccessOf(triggers: TaskTrigger[], taskId: string): boolean {
  return triggers.some((t) => t.kind === 'dependency' && t.tasks?.includes(taskId)
    && (t.on === undefined || t.on === 'success' || t.on === 'done')
    && ((t.mode ?? 'all') === 'all' || t.tasks.length === 1));
}

/**
 * Given which dependency tasks are currently satisfied, is the dependency
 * trigger as a whole met? (`all` ⇒ every dep; `any` ⇒ at least one.)
 */
export function dependencyMet(t: DependencyTrigger, satisfied: ReadonlySet<string>): boolean {
  const deps = t.tasks ?? [];
  if (!deps.length) return false;
  return (t.mode ?? 'all') === 'any' ? deps.some((d) => satisfied.has(d)) : deps.every((d) => satisfied.has(d));
}

// ─── Recurrence ──────────────────────────────────────────────────────────────

/** A recurring trigger spawns a fresh clone each fire; a one-shot starts the task itself. */
export function isRecurring(t: TaskTrigger): boolean {
  if (t.kind === 'schedule') return t.at === undefined ? t.recurring !== false : t.recurring === true;
  if (t.kind === 'event') return t.recurring === true;
  return false; // dependency triggers are one-shot
}

/**
 * Does this trigger set force the task to be a repeatable series? A cron (or any
 * other recurring) trigger fires forever, so its task can't be a one-off.
 */
export function forcesRepeatable(triggers: TaskTrigger[]): boolean {
  return triggers.some((t) => t.kind === 'schedule' && !!t.cron) || triggers.some(isRecurring);
}

/**
 * Is this task a live repeatable series, the row its runs nest under? A draft
 * (never started, or moved back to drafts) is not, even with `repeatable` set:
 * it renders as a draft, so its runs must stand on their own.
 */
export function isSeries(params: { repeatable?: unknown; draft?: unknown } | undefined): boolean {
  return !!params?.repeatable && !params?.draft;
}

/** Params for a run spawned from a series: the original minus trigger + series metadata. */
export function cloneParamsWithoutTriggers<T extends Record<string, unknown>>(params: T): T {
  // A clone is a new task: none of its source's lifecycle state, archived included, comes along.
  const { triggers: _t, followUpTriggers: _f, triggerState: _s, triggerLastFiredAt: _lf, triggerPending: _tp, draft: _d, archived: _a, repeatable: _r, runOf: _ro, trigger: _tc, ...rest } = params as Record<string, unknown>;
  return rest as T;
}

// ─── Cron (pure, UTC) ────────────────────────────────────────────────────────

interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

/** Parse a standard 5-field cron expression into per-field allowed sets (UTC). */
export function parseCron(expr: string): CronFields | undefined {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const spec: [number, number][] = [
    [0, 59], // minute
    [0, 23], // hour
    [1, 31], // day of month
    [1, 12], // month
    // Day of week: 0 = Sunday. POSIX cron also accepts 7 for Sunday (`0 9 * * 7`
    // is what most crontabs in the wild write), so the field is parsed with 7 in
    // range and normalized to 0 below.
    [0, 7],
  ];
  const sets: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const s = parseField(parts[i]!, spec[i]![0], spec[i]![1]);
    if (!s) return undefined;
    sets.push(s);
  }
  if (sets[4]!.delete(7)) sets[4]!.add(0); // 7 ≡ Sunday
  return {
    minute: sets[0]!,
    hour: sets[1]!,
    dom: sets[2]!,
    month: sets[3]!,
    dow: sets[4]!,
    domStar: parts[2] === '*',
    dowStar: parts[4] === '*',
  };
}

/**
 * Parse one cron field into its allowed value set.
 *
 * Every numeric token is matched against `/^\d+$/` rather than being handed to
 * `Number()`. `Number('')` is 0 and `Number('+5')` is 5, both of which pass
 * `Number.isInteger` — so `'-5 * * * *'` used to parse as "minutes 0 through 5"
 * (the dash sits at index 0, making the low token empty) for every field whose
 * minimum is 0, and a task the user wrote as a typo silently ran six times an
 * hour. A strict digit test is the whole fix.
 */
function parseField(field: string, min: number, max: number): Set<number> | undefined {
  const num = (token: string): number | undefined => (/^\d+$/.test(token) ? Number(token) : undefined);
  const out = new Set<number>();
  for (const piece of field.split(',')) {
    let range = piece;
    let step = 1;
    const slash = piece.indexOf('/');
    if (slash >= 0) {
      range = piece.slice(0, slash);
      const parsed = num(piece.slice(slash + 1));
      if (parsed === undefined || parsed <= 0) return undefined;
      step = parsed;
    }
    let lo = min;
    let hi = max;
    if (range !== '*') {
      const dash = range.indexOf('-');
      if (dash >= 0) {
        const l = num(range.slice(0, dash));
        const h = num(range.slice(dash + 1));
        if (l === undefined || h === undefined) return undefined;
        lo = l;
        hi = h;
      } else {
        const l = num(range);
        if (l === undefined) return undefined;
        lo = l;
        // A bare number with a step (`5/15`) means "from 5 to the max, every
        // step" in standard cron — not just the single value 5.
        hi = slash >= 0 ? max : lo;
      }
      if (lo < min || hi > max || lo > hi) return undefined;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out.size ? out : undefined;
}

/**
 * Next fire time strictly after `fromMs` for a cron expression, in UTC epoch-ms,
 * or undefined if it can't be parsed / nothing matches within a year. Day-of-month
 * and day-of-week combine with OR when both are restricted (standard cron rule).
 */
export function nextCronFire(expr: string, fromMs: number): number | undefined {
  const f = parseCron(expr);
  if (!f) return undefined;
  // Start at the next whole minute after `fromMs`.
  const d = new Date(Math.floor(fromMs / 60000) * 60000 + 60000);
  // Horizon must cover the largest legal gap between two cron fires, which is
  // Feb 29 across a century non-leap year (2096-02-29 → 2104-02-29, ~8 years).
  // A 366-day horizon silently returned undefined for every `* * 29 2 *`, and
  // the scheduler's undefined branch arms no timer at all — the task then sits
  // "armed" forever and never fires. The scan is cheap: the loop steps by
  // month/day/hour, so the worst case is a few thousand day-steps.
  const limit = fromMs + 8 * 366 * 24 * 3600 * 1000;
  while (d.getTime() <= limit) {
    const month = d.getUTCMonth() + 1;
    if (!f.month.has(month)) {
      // Jump to the first of next month, midnight UTC.
      d.setUTCMonth(d.getUTCMonth() + 1, 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(f, d)) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!f.hour.has(d.getUTCHours())) {
      d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!f.minute.has(d.getUTCMinutes())) {
      d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return undefined;
}

function dayMatches(f: CronFields, d: Date): boolean {
  const domOk = f.dom.has(d.getUTCDate());
  const dowOk = f.dow.has(d.getUTCDay());
  // Standard cron: if both DOM and DOW are restricted, either matching fires.
  if (!f.domStar && !f.dowStar) return domOk || dowOk;
  if (!f.domStar) return domOk;
  if (!f.dowStar) return dowOk;
  return true; // both `*`
}
