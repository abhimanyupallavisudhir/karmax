/**
 * A task's world setup that fails the same way again stops and says so.
 *
 * pramana #316 (2026-12-23): every setup ran out of its 30 minutes at the same
 * point ("Checking out repositories — world setup took longer than 30
 * minutes"). The activity's 3 attempts × the workflow's 5 outage waits made
 * that 18 setups of 30 minutes each, a 16-CPU machine apiece, over 9 hours,
 * before a person heard "(still failing after 5 waits)". An outage passes; a
 * setup that fails twice in the same phase for the same reason, each time on
 * a fresh computer, will fail a third time. So the second identical failure
 * stops the task at once with one plain line: what failed and what to do.
 *
 * Only the setup's own phases count (checking out, restoring data, setup
 * commands, services): picking or starting a computer is the provider's, whose
 * outages the workflow keeps waiting out, and waiting for room never fails.
 * The count lives in kv `setup-failures:<task>`; a setup that succeeds clears
 * it, and a different failure starts it over. A person's Retry after the stop
 * runs setup once more: the same failure again stops it again.
 */
import type { SetupPhaseFailure } from './setup-log.js';

/** Identical setup failures in a row after which the task stops for a person. */
export const SAME_SETUP_FAILURE_LIMIT = 2;
/** The failure type the workflow stops on, without outage waits or a Resolve turn. */
export const SETUP_REPEATED = 'world-setup-repeated';

/** Phases that are the provider's (its outages pass), not the setup's own work. */
const PROVIDER_PHASES = new Set(['pick', 'start']);

type Kv = { kvGet(key: string): Promise<string | undefined> | string | undefined;
  kvSet(key: string, value: string): Promise<void> | void; kvDelete(key: string): Promise<unknown> | unknown };
const key = (taskId: string) => `setup-failures:${taskId}`;

/** The same failure, whatever ids, sizes or times it names. */
export function setupFailureSignature(failure: SetupPhaseFailure): string {
  const cause = failure.cause.toLowerCase()
    .replace(/\b[0-9a-f]{7,}\b/g, '#')
    .replace(/\d+(?:[.,]\d+)?/g, '#')
    .replace(/\s+/g, ' ').trim();
  return `${failure.key ?? failure.title}\u0000${cause}`;
}

/** Whether a failed phase is setup's own work, which a retry repeats. */
export function countsAsRepeatable(failure: SetupPhaseFailure | undefined): failure is SetupPhaseFailure {
  return Boolean(failure && failure.key && !PROVIDER_PHASES.has(failure.key));
}

/** Count `failure` for `taskId`: how many times in a row setup has now failed this way. */
export async function noteSetupFailure(store: Kv, taskId: string, failure: SetupPhaseFailure): Promise<number> {
  const signature = setupFailureSignature(failure);
  let count = 0;
  try {
    const kept = JSON.parse((await store.kvGet(key(taskId))) ?? 'null') as { signature?: string; count?: number } | null;
    if (kept?.signature === signature) count = Number(kept.count) || 0;
  } catch { count = 0; }
  count++;
  await store.kvSet(key(taskId), JSON.stringify({ signature, count, at: Date.now() }));
  return count;
}

/** Setup worked: earlier failures say nothing about the next one. */
export async function clearSetupFailures(store: Kv, taskId: string): Promise<void> {
  await store.kvDelete(key(taskId));
}

/** What to do about a failure in this phase, in a few words. */
function remedy(failure: SetupPhaseFailure): string {
  switch (failure.key) {
    case 'data': return 'Give it less of the project\'s data (Parameters → Data) or a faster computer, then Retry.';
    case 'checkout': return 'Check its repositories and branches, then Retry.';
    case 'command': return 'Fix that command in Project settings → Environment, then Retry.';
    case 'services': return 'Fix that service in Project settings → Environment, then Retry.';
    default: return 'Retry tries once more; if it fails the same way, this needs a person to look.';
  }
}

/** The one line a person reads: what failed, how often, and what to do. */
export function repeatedSetupLine(failure: SetupPhaseFailure, count: number): string {
  const times = count === 2 ? 'twice' : `${count} times`;
  const cause = failure.cause.replace(/[.\s]+$/, '');
  return `Setup failed ${times} in a row at "${failure.title}": ${cause}. ${remedy(failure)}`;
}
