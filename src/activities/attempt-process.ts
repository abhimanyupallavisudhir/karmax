/**
 * Each attempt of an agent turn records the tavya process it runs in, so the
 * next attempt knows what ended it: a deploy, a restart of tavya, or a failure
 * while tavya kept running (src/domain/turn-admission.ts restartCause). Kept
 * beside the turn's session (`turnsession:<turn>:process`), so a task's end
 * removes it with the rest.
 */
import { randomUUID } from 'node:crypto';
import { restartCause, restartFailure, type AttemptProcess, type RestartCause, type RestartFailure } from '../domain/turn-admission.js';
import { buildRevision } from '../util/build-revision.js';

export type { AttemptProcess } from '../domain/turn-admission.js';

/** This process: a new id each time tavya (or its worker child) starts. */
const revision = buildRevision();
export const THIS_PROCESS: AttemptProcess = { id: randomUUID(), ...(revision ? { revision } : {}) };

const key = (turnId: string) => `turnsession:${turnId}:process`;

let warned = false;

type KvStore = { kvGet(key: string): Promise<string | undefined>; kvSet(key: string, value: string): Promise<unknown> };

const readRecord = async (store: KvStore, turnId: string): Promise<AttemptProcess | undefined> => {
  try { return JSON.parse((await store.kvGet(key(turnId))) ?? 'null') ?? undefined; } catch { return undefined; }
};

/** Record that `attempt` of `turnId` runs in `current`; for an attempt after the first, why it runs.
 * Never throws: the cause is a label for the metrics, never a reason to stop or skip a turn's own bookkeeping.
 * A failure is warned about once per process; the restart then counts with no cause, as before. */
export async function attemptRestartCause(store: KvStore, turnId: string, attempt: number,
  current: AttemptProcess = THIS_PROCESS): Promise<RestartCause | undefined> {
  return (await attemptRestart(store, turnId, attempt, current)).cause;
}

/** {@link attemptRestartCause}, with what kind of failure ended the attempt before when its cause is `failure`. */
export async function attemptRestart(store: KvStore, turnId: string, attempt: number,
  current: AttemptProcess = THIS_PROCESS): Promise<{ cause?: RestartCause; failure?: RestartFailure }> {
  try {
    const previous = attempt > 1 ? await readRecord(store, turnId) : undefined;
    await store.kvSet(key(turnId), JSON.stringify({ id: current.id, ...(current.revision ? { revision: current.revision } : {}) }));
    if (attempt <= 1) return {};
    const cause = restartCause(previous, current), failure = restartFailure(previous, current);
    return { ...(cause ? { cause } : {}), ...(failure ? { failure } : {}) };
  } catch (error) {
    if (!warned) {
      warned = true;
      console.warn(`[agent turn] could not record the process of ${turnId} attempt ${attempt}; its restart cause stays unknown (warned once per process):`,
        error instanceof Error ? error.message : error);
    }
    return {};
  }
}

/** What kind of failure `error` is, for the next attempt's restart (RestartFailure), from its cause chain:
 * tools that did not start, a provider refusing the sign-in, the computer failing, else other. */
export function failureKind(error: unknown): RestartFailure {
  const chain: Array<{ name?: string; message?: string; type?: string; metadata?: { kind?: string }; details?: unknown[] }> = [];
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 8; current = (current as { cause?: unknown }).cause, depth++)
    chain.push(current as never);
  if (chain.some((e) => e.name === 'AgentToolsUnavailable')) return 'tools';
  // A network edge's block page says "Failed to authenticate" too, but is no sign-in (tavya-error 3263761e3afa5929).
  if (!chain.some((e) => e.name === 'NetworkEdgeBlock')
    && chain.some((e) => e.metadata?.kind === 'credential' || (e.details?.[0] as { kind?: string } | undefined)?.kind === 'credential' || AUTH_TEXT.test(String(e.message ?? '')))) return 'auth';
  if (chain.some((e) => ['world-infra', 'world-capacity', 'computer-unfit'].includes(String(e.type)) || SANDBOX_ERRORS.has(String(e.name))
    || SANDBOX_TEXT.test(String(e.message ?? '')))) return 'sandbox';
  return 'other';
}
const AUTH_TEXT = /OAuth token (?:has been )?(?:revoked|expired)|Failed to authenticate|authentication_error|invalid (?:x-)?api[ -]key|\b401\b/i;
const SANDBOX_TEXT = /\bsandbox\b/i;
/** Errors of the machine itself, whatever their text says: a sandbox gone, or one that could not install the
 * agent's runtime (#1825: a login sandbox whose network never reached the registry read as `other`). */
const SANDBOX_ERRORS = new Set(['SandboxNotFoundError', 'RemoteRuntimeUnavailable']);

/** Record, as an attempt of `turnId` fails, what kind of failure ended it, for the attempt that resumes it.
 * Only the record of this very process: a deploy or restart already says what ended it. Never throws. */
export async function recordAttemptFailure(store: KvStore, turnId: string | undefined, error: unknown,
  current: AttemptProcess = THIS_PROCESS): Promise<void> {
  if (!turnId) return;
  try {
    const record = await readRecord(store, turnId);
    if (record?.id !== current.id) return;
    await store.kvSet(key(turnId), JSON.stringify({ ...record, failure: failureKind(error) }));
  } catch { /* a label for the metrics only */ }
}

/** The attempt a turn's key names: `agentTurnId`, else the legacy id runAgentTurn derives (src/activities/core.ts). */
function turnIdOf(args: unknown, info: { activityId: string; workflowExecution?: { runId?: string } }): string {
  const turnId = (args as { agentTurnId?: unknown } | undefined)?.agentTurnId;
  return typeof turnId === 'string' && turnId ? turnId : `legacy:${info.workflowExecution?.runId ?? 'standalone'}:${info.activityId}`;
}

/** Record that an agent turn's attempt was refused at its start by a worker whose deploy drain had begun (the
 * activity a long-poll brought after it: src/temporal/worker.ts). It never reached runAgentTurn, so without this
 * the attempt that takes it on the new worker finds the record of an earlier attempt or none, and the restart
 * counts as `unknown` instead of `deploy` (`restart` for a same-release replacement). Never throws. */
export async function recordRefusedAttempt(store: KvStore | undefined, info: { activityType: string; activityId: string;
  workflowExecution?: { runId?: string } }, args: unknown[], current: AttemptProcess = THIS_PROCESS): Promise<void> {
  if (!store || info.activityType !== 'runAgentTurn') return;
  try {
    await store.kvSet(key(turnIdOf(args[0], info)), JSON.stringify({ id: current.id, ...(current.revision ? { revision: current.revision } : {}) }));
  } catch { /* a label for the metrics only */ }
}
