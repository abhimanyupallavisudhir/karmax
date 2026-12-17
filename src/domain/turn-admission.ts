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

/** What kind of failure ended an attempt tavya outlived (`failure`), so a restart says more than "it failed":
 * - `tools`: its tools did not start (AgentToolsUnavailable: a browser, a connected app);
 * - `auth`: the model provider refused its sign-in or key ("OAuth token revoked", a 401);
 * - `sandbox`: its computer failed (placement, a lost or frozen sandbox, a world that would not open);
 * - `other`: anything else, or nothing recorded (a lost heartbeat). */
export type RestartFailure = 'tools' | 'auth' | 'sandbox' | 'other';
export const RESTART_FAILURES: readonly RestartFailure[] = ['tools', 'auth', 'sandbox', 'other'];

/** The tavya process an attempt ran in: `id` is unique per process; `revision` its release, when known;
 * `failure` what kind of failure ended it, recorded as it failed. */
export interface AttemptProcess { id: string; revision?: string; failure?: RestartFailure }

/** Why the attempt after `previous` runs in `current`; undefined when the previous attempt recorded nothing. */
export function restartCause(previous: AttemptProcess | undefined, current: AttemptProcess): RestartCause | undefined {
  if (!previous?.id) return undefined;
  if (previous.id === current.id) return 'failure';
  return previous.revision && current.revision && previous.revision !== current.revision ? 'deploy' : 'restart';
}

/** For a restart whose cause is `failure`, what kind of failure ended the attempt before; else undefined. */
export function restartFailure(previous: AttemptProcess | undefined, current: AttemptProcess): RestartFailure | undefined {
  if (restartCause(previous, current) !== 'failure') return undefined;
  return previous?.failure && RESTART_FAILURES.includes(previous.failure) ? previous.failure : 'other';
}

/** A restart as the metrics count it (wiki features/metrics § Restarts): `deploy`, `restart`,
 * `failure:<kind>`; undefined when the attempt before recorded nothing (before #1366), read as "unknown". */
export function restartLabel(cause: string | null | undefined, failure: string | null | undefined): string | undefined {
  if (!cause) return undefined;
  if (cause !== 'failure') return cause;
  return `failure:${failure && (RESTART_FAILURES as readonly string[]).includes(failure) ? failure : 'unknown'}`;
}
