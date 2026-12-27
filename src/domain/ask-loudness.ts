/**
 * How loudly an ask is passed on (wiki features/time-limited-asks): an agent
 * that passes the question asked of it to people (escalate, escalate_to_human
 * of a sub-task's question) never makes it quieter than it was asked, and a
 * time-limited ask (a one-time code form, `expiresInMinutes`) is critical
 * however it was asked (#1519: a sub-task's critical request for a Google SMS
 * code went to its parent agent, whose escalate named no urgency: it rang
 * nothing and the code lapsed).
 *
 * Pure: workflows, the gateway and tests share it.
 */
import { askTimeLimit } from './message-forms.js';
import { urgencyRank, type Urgency } from './types.js';

/** The louder of two urgencies (an absent one is no louder than anything). */
export function louder(a: Urgency, b: Urgency | undefined): Urgency {
  return b && urgencyRank(b) > urgencyRank(a) ? b : a;
}

/** How loudly the question a task waits on was asked: its own urgency and headline, critical when it is time-limited. */
export function passedLoudness(waitingFor: { urgency?: Urgency; headline?: string; detail?: string } | undefined): { urgency?: Urgency; headline?: string } {
  if (!waitingFor) return {};
  const urgency = askTimeLimit(waitingFor.detail) ? 'critical' : waitingFor.urgency;
  return { ...(urgency ? { urgency } : {}), ...(waitingFor.headline ? { headline: waitingFor.headline } : {}) };
}
