/**
 * Usage-admission ids of agent turns. A retried activity attempt gets its own
 * admission, `<turn>:attempt:<n>`, so a completed attempt cannot be admitted
 * twice; task views and the agent queue only ever name the plain turn.
 */
export function usageAdmissionId(turnId: string, attempt: number): string {
  return attempt > 1 ? `${turnId}:attempt:${attempt}` : turnId;
}

/** The turn an admission belongs to (audit R-7). */
export function admissionTurnId(admissionId: string): string {
  return admissionId.replace(/:attempt:\d+$/, '');
}

/** What ended a turn's previous attempt, so the next one ran (wiki features/metrics § Restarts):
 * - `deploy`: tavya was released under it: the attempt ran in a process of another release;
 * - `restart`: tavya's process restarted (a crash, an out-of-memory kill, a manual restart) without a new release;
 * - `failure`: it failed, or lost its heartbeat, while tavya kept running (a provider error, a lost sandbox).
 * A person's Stop is none of these: it ends the turn, and the agent goes on in a new one. */
export type RestartCause = 'deploy' | 'restart' | 'failure';

/** The tavya process an attempt ran in: `id` is unique per process; `revision` its release, when known. */
export interface AttemptProcess { id: string; revision?: string }

/** Why the attempt after `previous` runs in `current`; undefined when the previous attempt recorded nothing. */
export function restartCause(previous: AttemptProcess | undefined, current: AttemptProcess): RestartCause | undefined {
  if (!previous?.id) return undefined;
  if (previous.id === current.id) return 'failure';
  return previous.revision && current.revision && previous.revision !== current.revision ? 'deploy' : 'restart';
}
