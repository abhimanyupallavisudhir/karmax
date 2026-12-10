/**
 * Each attempt of an agent turn records the tavya process it runs in, so the
 * next attempt knows what ended it: a deploy, a restart of tavya, or a failure
 * while tavya kept running (src/domain/turn-admission.ts restartCause). Kept
 * beside the turn's session (`turnsession:<turn>:process`), so a task's end
 * removes it with the rest.
 */
import { randomUUID } from 'node:crypto';
import { restartCause, type AttemptProcess, type RestartCause } from '../domain/turn-admission.js';
import { buildRevision } from '../util/build-revision.js';

export type { AttemptProcess } from '../domain/turn-admission.js';

/** This process: a new id each time tavya (or its worker child) starts. */
const revision = buildRevision();
export const THIS_PROCESS: AttemptProcess = { id: randomUUID(), ...(revision ? { revision } : {}) };

const key = (turnId: string) => `turnsession:${turnId}:process`;

let warned = false;

/** Record that `attempt` of `turnId` runs in `current`; for an attempt after the first, why it runs.
 * Never throws: the cause is a label for the metrics, never a reason to stop or skip a turn's own bookkeeping.
 * A failure is warned about once per process; the restart then counts with no cause, as before. */
export async function attemptRestartCause(store: { kvGet(key: string): Promise<string | undefined>; kvSet(key: string, value: string): Promise<unknown> },
  turnId: string, attempt: number, current: AttemptProcess = THIS_PROCESS): Promise<RestartCause | undefined> {
  try {
    let previous: AttemptProcess | undefined;
    if (attempt > 1) {
      try { previous = JSON.parse((await store.kvGet(key(turnId))) ?? 'null') ?? undefined; } catch { previous = undefined; }
    }
    await store.kvSet(key(turnId), JSON.stringify(current));
    return attempt > 1 ? restartCause(previous, current) : undefined;
  } catch (error) {
    if (!warned) {
      warned = true;
      console.warn(`[agent turn] could not record the process of ${turnId} attempt ${attempt}; its restart cause stays unknown (warned once per process):`,
        error instanceof Error ? error.message : error);
    }
    return undefined;
  }
}
