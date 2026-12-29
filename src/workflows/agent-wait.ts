import { proxyActivities, condition, CancellationScope, isCancellation } from '@temporalio/workflow';
import type { coreActivities } from '../activities/core.js';
import type { AgentWait, HumanAudience, Message, TaskView, Urgency, WorldHandleLike } from './contract.js';
import { messageAskIds } from '../domain/task-asks.js';

/**
 * The workflow half of an agent's `pause` tool: park (the task, or for an agent
 * other than the main one, that agent beside it), then resume the agent when its jobs exit, when
 * the time is up, or when something else needs it — a message, a child event,
 * a cancellation. Shared by software-dev and just-do.
 *
 * The job watch is ONE heartbeating activity, not a workflow polling loop, so
 * a wait of hours or days adds a handful of history events. It survives worker
 * restarts (Temporal retries it; it re-reads the job files in the world).
 */

const jobWatch = proxyActivities<coreActivities>({
  // Beyond the longest wait (a week): the activity returns at `untilMs` itself.
  startToCloseTimeout: '8 days',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 10, initialInterval: '10s', backoffCoefficient: 2, maximumInterval: '5 minutes' },
});

/** Durable jobs a turn started and left running, without pausing for them,
 * opening a PR, or raising to its parent. The task never waits on these on its
 * own — the job may be runaway or deliberately long-lived — but the agent is
 * reminded once (only the turn that started a job reports it), so a result it
 * meant to come back for is not silently dropped. */
export function unattendedJobsReminder(turn: {
  wait?: AgentWait; runningJobs?: string[]; openPrRequested?: boolean; raise?: unknown;
}): string | undefined {
  const jobs = turn.runningJobs ?? [];
  if (turn.wait || !jobs.length || turn.openPrRequested || turn.raise) return undefined;
  const list = jobs.join(', ');
  const one = jobs.length === 1;
  return `Your turn ended while ${list} ${one ? 'is' : 'are'} still running. If you need ${one ? 'its' : 'their'} result, call pause with ${one ? 'it' : 'them'} and a time limit, then end your turn. If ${one ? 'it is' : 'they are'} no longer needed, stop ${one ? 'it' : 'them'} with stop_job. Otherwise finish, and say why ${one ? 'it keeps' : 'they keep'} running.`;
}

/**
 * The question a `needs_input` pause asked, marked in the conversation as one
 * (`Message.asks`): it stays open on the task's list after the wait, until a
 * person answers it, the agent withdraws or replaces it, or the task ends
 * (src/domain/task-asks.ts). Returns its "You" items' ids, which the agent
 * is told if nobody answers in time.
 */
export function markAsked(msgs: Message[], question: string, attachments?: Message['attachments'], expiresInMinutes?: number): string[] {
  if (!question.trim()) return [];
  const asked = msgs.findLast((m) => m.role === 'agent' && m.text.trim() === question.trim());
  if (!asked) return [];
  asked.asks = true;
  // A time-limited ask (wiki features/time-limited-asks): its limit, and so its built-in Resend, go with it.
  if (expiresInMinutes) asked.expiresInMinutes = expiresInMinutes;
  // Its evidence (pause's attachments) goes with it (wiki features/task-status § Evidence on an ask).
  if (attachments?.length) asked.attachments = attachments;
  return messageAskIds(asked);
}

/** What an agent whose ask nobody answered in time is told: it is still open, so never ask it again. */
export function unansweredAskNote(minutes: number | undefined, items: readonly string[], head?: string, toAgent?: boolean): string {
  const id = items.length === 1 ? `"${items[0]}"` : items.length ? items.map((item) => `"${item}"`).join(', ') : '';
  const named = id ? ` (${id})` : '';
  // Where it is now (wiki features/task-status § Every open ask reaches someone): it stays listed for whoever has it.
  const where = toAgent
    ? 'the agent you asked still has it, and if that agent stops before answering, it goes to people, in their For you. '
    : 'it stays in For you for the people you asked until they answer it. ';
  return `${head ?? `(Resumed: nobody has answered yet within your ${minutes}-minute limit.`} Your question${named} is still open: `
    + where + 'Their answer will reach you as a message. '
    + 'Do not ask it again. Carry on with what you can without it'
    + (id ? `; if it has changed, ask the new version with replaces: ${items.length === 1 ? id : 'its id'}; if you no longer need it, withdraw it with withdraw_ask.)`
      : '; if it has changed, ask the new version with replaces: its id; if you no longer need it, withdraw it with withdraw_ask.)');
}

export interface AgentWaitHooks {
  world: WorldHandleLike | undefined;
  /** For a `needsInput` pause: whom the workflow asked — people, or a
   * sub-task's parent agent — resolved from the agent's request and the
   * task's input route. */
  ask?: { kind: 'human'; audience: HumanAudience; detail: string; urgency?: Urgency; headline?: string; items?: string[];
      /** It came by the task's Responder route, not to people named by the agent (wiki features/automation-tips). */
      route?: 'responder' }
    | { kind: 'parent'; detail: string; items?: string[]; urgency?: Urgency; headline?: string;
      /** Asked of the agent that created a top-level task (not a sub-task's parent): that task. */
      reviewerTask?: string };
  /** Length of one minute (ms); only tests shorten it. */
  minuteMs?: number;
  /** The wait's deadline when it was set earlier (an agent's pause carried
   * into a continued run): it ends then, and its note still names the
   * minutes the agent asked for. */
  untilMs?: number;
  /** Record the wait in the task view (status `waiting`) and publish it. */
  park(waitingFor: NonNullable<TaskView['waitingFor']>): Promise<void>;
  /** Something other than the wait itself needs the agent (or the task was cancelled). */
  interrupted(): boolean;
  /** Work the task can do while the agent stays paused (software-dev ≥1.27:
   * other agents called meanwhile). `serve` runs it and restores the wait's
   * view; the wait then carries on unless that work interrupted it. */
  serveable?(): boolean;
  serve?(): Promise<void>;
  /** The pause goes on after an interruption: told its deadline, and the
   * agent gets no note (the turn answering the interruption resumes it). */
  goesOn?(untilMs: number): void;
}

/**
 * Park until the wait is over. Returns the note to resume the agent with, or
 * undefined when it was interrupted by something that brings its own message.
 */
export async function waitForAgent(wait: AgentWait, hooks: AgentWaitHooks): Promise<string | undefined> {
  // An ask without a deadline (pause with needs_input and no minutes) waits
  // until it is answered: nothing but an interruption ends it.
  const untilMs = hooks.untilMs ?? (wait.minutes === undefined ? undefined : Date.now() + wait.minutes * (hooks.minuteMs ?? 60_000));
  const jobs = wait.jobs ?? [];
  const list = jobs.join(', ');
  // A wait is shown by what it waits for: the jobs' names when every one has one.
  const named = jobs.length && wait.jobNames?.length === jobs.length ? wait.jobNames.join(', ') : undefined;
  // An ask is what the task is waiting on, whatever else the agent watches:
  // it reads Needs input (or names the parent) and notifies, where a timer or
  // job wait does neither.
  const { items: askItems = [], ...ask } = hooks.ask ?? {};
  await hooks.park(hooks.ask
    ? { ...ask as NonNullable<AgentWaitHooks['ask']>, ...(jobs.length ? { jobs } : {}), ...(untilMs === undefined ? {} : { until: untilMs }) }
    : jobs.length
    ? { kind: 'job', detail: `Waiting for ${list}`, ...(named ? { summary: named } : {}), jobs, until: untilMs }
    : { kind: 'timer', detail: `Waiting ${wait.minutes} min`, until: untilMs });

  const serveable = () => !!hooks.serve && !!hooks.serveable?.();
  if (!jobs.length) {
    let interrupted: boolean;
    for (;;) {
      const awoken = () => hooks.interrupted() || serveable();
      interrupted = untilMs === undefined ? await condition(awoken).then(() => true) : await condition(awoken, Math.max(0, untilMs - Date.now()));
      if (!interrupted || hooks.interrupted() || !serveable()) break;
      await hooks.serve!();
    }
    if (interrupted) { if (untilMs !== undefined) hooks.goesOn?.(untilMs); return undefined; }
    return hooks.ask ? unansweredAskNote(wait.minutes, askItems, undefined, hooks.ask.kind === 'parent') : `(Resumed: your ${wait.minutes}-minute pause is over.)`;
  }
  const world = hooks.world;
  if (!world) return '(Resumed: the task has no world to check the jobs in.)';
  // The pause tool refuses jobs without minutes; a wait recorded so has a day.
  const jobsUntil = untilMs ?? Date.now() + 24 * 60 * 60_000;

  let outcome: { finished: boolean; summary: string; disk?: boolean } | undefined;
  let failure: unknown;
  let settled = false;
  const scope = new CancellationScope();
  const watching = scope.run(() => jobWatch.awaitJobs(world, jobs, jobsUntil)).then(
    (result) => { outcome = result; },
    (error) => { if (!isCancellation(error)) failure = error; },
  ).finally(() => { settled = true; });
  for (;;) {
    await condition(() => settled || hooks.interrupted() || serveable());
    if (settled || hooks.interrupted()) break;
    await hooks.serve!();
  }
  if (!settled) {
    scope.cancel();
    await watching;
    if (hooks.goesOn) { hooks.goesOn(jobsUntil); return undefined; }
    return `(Your wait for ${list} was interrupted by the message above; ${jobs.length > 1 ? 'they may still be running' : 'it may still be running'}. Call pause again to keep waiting.)`;
  }
  if (!outcome) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    return `(Resumed: the task could not check on ${list}: ${reason.slice(0, 300)}. ${jobs.length > 1 ? 'They' : 'It'} may still be running; each log is in .karmax-injection/jobs/<id>/log.)`;
  }
  // Text only: a disk alert changes what the resumed agent reads, no command.
  const head = outcome.disk
    ? `(Resumed: this computer's disk is nearly full while ${jobs.length > 1 ? 'your jobs run' : 'your job runs'}. Free space, grow the disk or stop ${jobs.length > 1 ? 'them' : 'it'} before ${jobs.length > 1 ? 'they fail' : 'it fails'}.)`
    : outcome.finished
    ? `(Resumed: ${jobs.length > 1 ? 'your jobs have' : 'your job has'} finished.)`
    : `(Resumed: your ${wait.minutes}-minute limit passed before ${jobs.length > 1 ? 'every job finished' : 'the job finished'}${hooks.ask ? ' or anyone answered' : ''}. Call pause again to keep waiting${hooks.ask ? ' for the job' : ''}.)`;
  // An ask nobody answered stays open whatever the jobs did: never asked again.
  const unanswered = hooks.ask && !outcome.disk ? `\n\n${unansweredAskNote(wait.minutes, askItems, '(Nobody has answered yet.', hooks.ask.kind === 'parent')}` : '';
  return `${head}${unanswered}\n\n${outcome.summary}`;
}
