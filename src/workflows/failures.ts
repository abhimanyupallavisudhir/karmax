import { ActivityFailure, ApplicationFailure, TimeoutFailure } from '@temporalio/workflow';
import { classifyLimitError, type LimitClassification, type ProviderFailureMetadata } from '../agent/limits.js';
import { PROVIDER_OUTAGE } from '../domain/escalation.js';

/**
 * Turn-failure taxonomy (SPEC §5.2). `runAgentTurn` tags what it throws so the
 * retry policy and the workflows can route each failure to the machinery that
 * can actually fix it:
 *
 *   'agent-infra'  transport/stream death — retryable; Temporal re-runs the
 *                  turn, and the next attempt resumes the interrupted session
 *                  from heartbeat details (a "continue", not a re-run).
 *                  With details `{outage: 'provider', reason}` the model
 *                  provider was unavailable: non-retryable here, the harness
 *                  having retried the request; the workflow waits
 *                  PROVIDER_WAIT_MS and continues the session (`providerOutage`)
 *   'agent-limit'  usage/session/billing limit — non-retryable; typed metadata in
 *                  details tells account leasing whether to rotate/park/escalate
 *   'agent-policy' provider safety rejection — non-retryable, task-local human escalation
 *   'agent-stalled' the model kept answering without doing anything
 *                  (agent/no-progress.ts, task #1337) — non-retryable: the task
 *                  stops for a person, without a Resolve turn, and Retry
 *                  continues the session. Before task #1250 also a request
 *                  the provider left silent through its retry, now a provider
 *                  outage ('agent-infra' above), waited out like the others
 *   'agent-error'  everything else — non-retryable; the Resolve path
 *   'world-infra'  cloud world create/connect transport failure — retryable;
 *                  setup uses the same outage backoff instead of Resolve
 *
 * Temporal-generated timeouts count as infrastructure too: a heartbeat gap
 * means the worker/host died or slept (2026-07-07: a closed laptop lid ate a
 * turn and the failure was escalated to a Resolve agent that could do nothing
 * about it), and start-to-close means the wall clock ran out under the turn.
 */
export function isInfraFailure(err: unknown): boolean {
  if (!(err instanceof ActivityFailure)) return false;
  const cause = err.cause;
  if (cause instanceof TimeoutFailure) return true;
  return cause instanceof ApplicationFailure && (cause.type === 'agent-infra' || cause.type === 'world-infra' || cause.type === 'world-capacity');
}

/** A provider account's limit that is full ('world-capacity', also infrastructure). */
export function isCapacityFailure(err: unknown): boolean {
  return err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.type === 'world-capacity';
}

/** Recover provider-ground-truth limit metadata serialized by runAgentTurn. Old
 * histories have no details, so the `agent-limit` type remains authoritative and
 * their message is parsed only to recover hard/reset hints. */
export function limitFailureClassification(err: unknown): LimitClassification | undefined {
  if (!(err instanceof ActivityFailure)) return undefined;
  const cause = err.cause;
  if (!(cause instanceof ApplicationFailure) || cause.type !== 'agent-limit') return undefined;
  const detail = cause.details?.[0] as ProviderFailureMetadata | undefined;
  if (detail?.kind && (detail.permanence === 'hard' || detail.permanence === 'transient')) {
    return {
      limited: true,
      hard: detail.permanence === 'hard' || undefined,
      kind: detail.kind,
      // Diagnostic is the additive generation marker. Older histories already
      // recorded autoResolve inputs without provider; adding it during replay
      // would change a ScheduleActivity command and become nondeterministic.
      provider: detail.diagnostic ? detail.provider : undefined,
      window: detail.window,
      resetHint: detail.resetHint,
      note: detail.note,
      diagnostic: detail.diagnostic,
      // Additive like `diagnostic`: only failures recorded by this version carry it.
      ...(detail.scope === 'task' ? { taskScoped: true } : {}),
    };
  }
  const legacy = classifyLimitError(cause.message ?? '', { providerOrigin: true, legacy: true });
  return legacy.limited ? legacy : { limited: true, kind: 'quota', window: '5h' };
}

/**
 * Park-and-retry schedule for infra failures that outlived the activity-level
 * retries (i.e. the outage lasted minutes, not seconds). No agent can fix
 * infrastructure, so the workflows wait these out instead of running Resolve,
 * then escalate to a human once the schedule is exhausted.
 */
export const INFRA_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;

/**
 * How a turn waits out its model provider being unavailable (a 5xx, 529
 * overloaded, OpenRouter's `provider_unavailable`, a dropped provider stream,
 * a request left silent: agent/limits.ts modelProviderUnavailable), each wait then
 * continuing the same session: 1, 5, 15 and 30 minutes, ±20%, then a person.
 *
 * Why these: every harness has already retried the request itself before the
 * turn fails (Claude Code up to ten times, OpenCode and Codex five, over a
 * minute or two), so a retry seconds later is wasted: the first wait is a
 * minute, and the activity does not retry such a failure at once. Provider
 * incidents mostly end within the hour, so the four waits cover 51 minutes;
 * past that a person choosing another model beats waiting on. The jitter keeps
 * the tasks one outage stopped together from all retrying in the same second.
 *
 * What it can cost: one resumed request per wait — four per outage, however
 * long the provider stays down — and a refused request is not billed. A retry
 * that then works for 10 minutes or more (PROVIDER_RECOVERED_MS) shows the
 * provider was back, so a later outage starts the schedule again.
 */
export const PROVIDER_WAIT_MS = [60_000, 300_000, 900_000, 1_800_000] as const;
export const PROVIDER_RECOVERED_MS = 600_000;
/** The wait's `summary`: the console shows "Provider unavailable, trying at 14:05". */
export const PROVIDER_UNAVAILABLE = 'Provider unavailable';

/**
 * A task whose full disk got a bigger computer it must move to (the activity's
 * outgrewDisk) waits this long for its world to park and the lifecycle sweep
 * (every minute) to move it, as an agent's own pause(3) does, then runs the
 * stage again on it; DISK_MOVE_WAITS times before a person is asked.
 */
export const DISK_MOVE_WAIT_MS = 3 * 60_000;
export const DISK_MOVE_WAITS = 3;
export const MOVING_TO_BIGGER_COMPUTER = 'Moving to a bigger computer';
/** ±20% around each wait. */
export function jitteredWait(ms: number, random: () => number): number {
  return Math.round(ms * (0.8 + 0.4 * random()));
}

/** A turn stopped because its model kept answering without doing anything
 * (runAgentTurn's `agent-stalled`, agent/no-progress.ts): what a person reads,
 * else undefined. */
export function stoppedWithoutProgress(err: unknown): string | undefined {
  if (!(err instanceof ActivityFailure)) return undefined;
  const cause = err.cause;
  return cause instanceof ApplicationFailure && cause.type === 'agent-stalled' ? cause.message : undefined;
}

/** What a failed turn says about its model provider being unavailable
 * (runAgentTurn's `agent-infra` failure with `{outage: 'provider'}`
 * details), or undefined for any other failure. */
export function providerOutage(err: unknown): { reason: string } | undefined {
  if (!(err instanceof ActivityFailure)) return undefined;
  const cause = err.cause;
  if (!(cause instanceof ApplicationFailure) || cause.type !== 'agent-infra') return undefined;
  const detail = cause.details?.[0] as { outage?: string; reason?: string } | undefined;
  return detail?.outage === 'provider' ? { reason: typeof detail.reason === 'string' ? detail.reason : '' } : undefined;
}

/** The one line a person reads once the waits are spent. */
export function providerOutageGiveUp(reason: string, waitedMs: number): string {
  const minutes = Math.max(1, Math.round(waitedMs / 60_000));
  return `${PROVIDER_OUTAGE}${reason ? ` (${reason.replace(/[.\s]+$/, '')})` : ''}: still failing after `
    + `${PROVIDER_WAIT_MS.length} retries over ${minutes} minutes. Retry continues where the agent left off, or choose another model.`;
}

/**
 * How a task waits for a machine its provider cannot start right now (an
 * outage, a full account limit) when resource work needs its world: a full
 * limit frees only as other tasks' machines stop, which can take hours, so
 * the waits grow to ten minutes and go on for three hours before a person is
 * asked (pramana#79). Retry, a cancel or a stop ends a wait early.
 */
export const WORLD_WAIT_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;
export const WORLD_WAIT_LIMIT_MS = 3 * 3_600_000;

/**
 * How a stage waits for room when its provider account's limit is full (a
 * Hetzner project's CPUs, volume space or public IPs): it tries again every
 * few minutes, as other tasks' machines stop, for a day before a person is
 * asked, instead of five waits over twenty minutes (pramana: retried by hand
 * dozens of times). Retry tries at once; a cancel ends it.
 */
export const CAPACITY_WAIT_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const CAPACITY_WAIT_LIMIT_MS = 24 * 3_600_000;
/**
 * The same wait's rounds from `software-dev-capacity-waits-back-off-v1`: each
 * round re-runs the stage and is recorded in the run's history, so a wait of a
 * day must cost a bounded number of them (~53), whichever stage waits. A task
 * waiting loses no time by it: the compute queue's waker (src/world/compute-waker.ts)
 * and the credit waker (src/world/credit-waker.ts) ask it to try again as soon
 * as room or credit comes.
 */
export const CAPACITY_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 1_200_000, 1_800_000] as const;
