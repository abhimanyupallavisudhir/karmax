/**
 * An agent approves from its own task's budget (wiki features/payments §
 * Budgets): what it approves beyond the asker's budget counts as its own
 * task's spend, shared with that task's forks and sub-tasks
 * (Store.paymentBudgetFamily). People have no such budget: only a card's cap
 * limits what they approve.
 *
 * A draw is recorded on the spend request (`approvalPool`, `covered`) and
 * counts only while the request is live, so a cancel, a denial, an expiry and
 * a lower charge give it back by themselves (Store.approvalDraws).
 */
import { formatMinorUnits } from '../util/currency.js';

/** The pool an agent approver draws on (`task:<id>`); people's `user:<id>`, which draw nothing; none for tavya itself. */
export function approvalPool(principal: string | undefined): string | undefined {
  if (!principal) return undefined;
  if (/^user:[^:]+$/.test(principal)) return principal;
  if (principal.startsWith('avatar:')) return `task:${principal.slice('avatar:'.length)}`;
  const task = /^(?:task-agent|task):([^:]+)/.exec(principal);
  return task ? `task:${task[1]}` : undefined;
}

/** Why an agent could not approve: what its task has left against what the approval would draw. */
export interface ApprovalShortfall {
  approver: string;
  pool: string;
  left: number;
  cost: number;
  shortfall: number;
  currency: string;
  /** Its task's budget counts another currency. */
  why?: 'currency';
}

export function money(minor: number, currency: string): string {
  const code = currency.toUpperCase();
  return code === 'USD' ? `$${formatMinorUnits(minor, code)}` : `${formatMinorUnits(minor, code)} ${code}`;
}

/** The words an approver (and whoever is asked instead) reads. */
export function shortfallText(name: string, short: ApprovalShortfall): string {
  if (short.why === 'currency') return `${name}'s task budget is in ${short.currency.toUpperCase()} and can't count this payment`;
  return `${name}'s task has ${money(short.left, short.currency)} left of its budget; this needs ${money(short.cost, short.currency)} (${money(short.shortfall, short.currency)} short)`;
}
