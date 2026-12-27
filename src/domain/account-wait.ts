/**
 * Why a turn waits for a model login (`waitingFor.kind === 'account'`), and
 * whether that wait is on a person.
 *
 * The account coordinator says why a request is parked (src/coordinators/account.ts,
 * `accountLeaseQuery`): `held` and `planning` (the quota scheduler), `slot`
 * (every allowed login is busy) and `quota` (a usage window resets at
 * `earliestResetAt`) end by themselves. `login` does not: no allowed login
 * exists, every one needs signing in again, one is switched off, or the
 * task's credential policy is unreadable. Only a person can end it, so it is
 * an ask (wiki features/collaboration-model § for:me).
 *
 * The published view keeps the coordinator's `detail` but not always its
 * reason, so the reason is read from the wording where it is absent. Pure:
 * shared by the store (inbox), search and tests; web/app.js `accountWaitReason`
 * reads the same wording for the task's status label.
 */
import { LIVE_QUOTA_DETAIL } from '../coordinators/names.js';
export { LIVE_QUOTA_DETAIL };

export type AccountWaitReason = 'held' | 'quota' | 'slot' | 'planning' | 'login';

export interface AccountWait {
  kind?: string | null;
  reason?: string | null;
  detail?: string | null;
  earliestResetAt?: number | string | null;
}

const REASONS = new Set<AccountWaitReason>(['held', 'quota', 'slot', 'planning', 'login']);

export function accountWaitReason(wait: AccountWait | undefined | null): AccountWaitReason | undefined {
  if (!wait || (wait.kind != null && wait.kind !== 'account')) return undefined;
  if (wait.reason && REASONS.has(wait.reason as AccountWaitReason)) return wait.reason as AccountWaitReason;
  const detail = typeof wait.detail === 'string' ? wait.detail : '';
  if (detail.startsWith('Held')) return 'held';
  if (Number(wait.earliestResetAt) > 0 || /usage limit|quota/i.test(detail)) return 'quota';
  if (/free slot|running all it may/.test(detail)) return 'slot';
  if (/^No \w+ credential|needs attention|^Couldn't read| is switched off\b/.test(detail)) return 'login';
  return undefined;
}

/** A turn that continues a live flow (a person just answered, a code is out, their browser is in use:
 * src/scheduling/live-flow.ts) and that no login can run, because every one it may use is out of quota.
 * It is never held for better work, so this is why it waits, and the person waiting on it hears so now. */
export function accountWaitLive(wait: AccountWait | undefined | null): boolean {
  return (wait?.kind == null || wait.kind === 'account') && typeof wait?.detail === 'string' && wait.detail.startsWith(LIVE_QUOTA_DETAIL);
}

/** A model-login wait a person must hear of: only they can end it (someone must add a login, sign one in
 * again or switch it on), or it holds up a flow they are in the middle of (accountWaitLive). */
export function accountWaitNeedsPerson(wait: AccountWait | undefined | null): boolean {
  return accountWaitReason(wait) === 'login' || accountWaitLive(wait);
}

/** Who a login wait asks: the person the task acts for (its creator, followed
 * up through the agents and tasks that created it) and whoever can add or
 * restore the organization's model logins (`credential:write`): its owners and
 * Administrators. */
export const LOGIN_WAIT_AUDIENCE = ['@creator', '@owners', '@admins'] as const;

/** How long a login wait's alert (browser, email, push, Slack) is held back.
 * The task is in For me at once; a wait that ends sooner (a login being
 * refreshed, a flash) withdraws the alert with its row and notifies nobody. */
export const LOGIN_WAIT_ALERT_DELAY_MS = 10 * 60_000;
