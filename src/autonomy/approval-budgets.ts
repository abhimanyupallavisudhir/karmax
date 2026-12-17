/**
 * Approval budgets (wiki features/approval-budgets): what each principal may
 * approve beyond requesters' own budgets.
 *
 * - One pool per principal and organization. An agent's pool (an Authorizer
 *   `avatar:<id>`, a task's agent) is its task's spending budget, which its forks
 *   and sub-tasks share (Store.paymentBudgetFamily): what it approves beyond a
 *   requester's budget counts as its own spend. A person's is a row of
 *   `approval_budgets`; none is unlimited.
 * - A draw is recorded on the spend request (`approvalPool`, `covered`) and
 *   counts only while the request is live, so a cancel, a denial, an expiry
 *   and a lower charge give it back by themselves (Store.approvalDraws).
 * - Exempt (never drawn, never limited): the money's owner, i.e. a person's own
 *   card's owner on that card and the organization's Owners. An Owner's budget,
 *   if they set one, limits only what is approved for them automatically.
 */
import { formatMinorUnits } from '../util/currency.js';

/** The pool a deciding principal draws on: `user:<id>` or `task:<id>`; none for tavya itself. */
export function approvalPool(principal: string | undefined): string | undefined {
  if (!principal) return undefined;
  if (/^user:[^:]+$/.test(principal)) return principal;
  if (principal.startsWith('avatar:')) return `task:${principal.slice('avatar:'.length)}`;
  const task = /^(?:task-agent|task):([^:]+)/.exec(principal);
  return task ? `task:${task[1]}` : undefined;
}

/** What a pool holds now. `left: null` is unlimited (no pill). */
export interface PoolState {
  pool: string;
  left: number | null;
  /** What was left right after the last top-up: what the colour is measured against. */
  original: number;
  currency: string;
  toppedUpAt?: number;
  toppedUpBy?: string;
  /** Someone set it: a person's budget, or an agent's task budget. */
  explicit: boolean;
  /** The money's owner (an organization's Owner): clicks are never limited; a budget limits only automatic approvals. */
  exempt?: boolean;
}

/** Why an approver could not approve: what it has left against what the approval would draw. */
export interface ApprovalShortfall {
  approver: string;
  pool: string;
  left: number;
  cost: number;
  shortfall: number;
  currency: string;
  /** The approver's budget counts another currency, or (automatic) none was set. */
  why?: 'currency' | 'no-budget';
}

export type PillTone = 'ok' | 'low' | 'out';

/**
 * The pill's colour: left against the original amount. ≥ 50% ok (green),
 * 20–50% low (amber), under 20% out (red); nothing left is always red.
 * (web/app.js approvalPillTone is the same rule; a test keeps them equal.)
 */
export function approvalPillTone(left: number, original: number): PillTone {
  if (left <= 0 || original <= 0) return 'out';
  const share = left / original;
  return share >= 0.5 ? 'ok' : share >= 0.2 ? 'low' : 'out';
}

export function money(minor: number, currency: string): string {
  const code = currency.toUpperCase();
  return code === 'USD' ? `$${formatMinorUnits(minor, code)}` : `${formatMinorUnits(minor, code)} ${code}`;
}

/** The words an approver (and whoever is asked to top them up) reads. */
export function shortfallText(name: string, short: ApprovalShortfall): string {
  if (short.why === 'no-budget') return `${name} has no approval budget, so this can't be approved automatically`;
  if (short.why === 'currency') return `${name}'s approval budget is in ${short.currency.toUpperCase()} and can't count this payment`;
  return `${name} has ${money(short.left, short.currency)} left to approve spending; this needs ${money(short.cost, short.currency)} (${money(short.shortfall, short.currency)} short)`;
}
