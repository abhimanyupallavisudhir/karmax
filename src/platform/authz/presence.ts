/**
 * Who may decide what only a person decides (wiki features/permission-engine § Who may decide, #1816).
 *
 * A person's requests — a spend on their card, use of their vault item, app
 * account or computer, a permission, a task's wait on them — and loosening what
 * agents may do for them without asking are theirs to decide. A token that
 * stands for them is not them: the CLI's sign-in sits in a keyring any program
 * of theirs can read, an MCP client is an agent, and an agent acting for them
 * may mint a personal token (`POST /api/user/tokens`). So only their browser
 * sign-in decides (`ScopedToken.decides`): the console, the desktop and phone
 * apps' windows; and tavya itself carrying out a choice they made there
 * ("Approve all I hold"). Every other token keeps everything else it does; a
 * decision it asks for is refused with `DECIDE_IN_BROWSER` and the page where
 * the person decides it, which the CLI opens.
 *
 * Agents' own tokens are untouched: a task's agent or an Authorizer decides by
 * its own rules, as the agent it is, never as the person.
 */
import { refused, step, type Decision } from './decision.js';
import type { AnyPrincipal } from './principal.js';
import type { Store } from '../../store/db.js';

/** The engine's actions that decide for someone (rules/requests.ts, rules/personal.ts). */
export const DECIDING_ACTIONS: ReadonlySet<string> = new Set(['decide-request', 'decide-personal']);

/** The refusal's machine-readable code; with it, `url`: where the person decides it. */
export const DECIDE_IN_BROWSER = 'decide_in_browser';

/** What a token is told when it asks to decide. */
export const DECIDE_IN_BROWSER_TEXT = 'Only you decide this, from tavya in your browser: a token (the CLI, an app, or one an agent made) can’t';

/**
 * The refusal as an agent reads it (#1816): a browser link is no use to it, so it says what it can do instead.
 * `holder`: a token an agent made for its person (`mintedBy`: the agent), an MCP client, or an agent's own token.
 */
export function decideAsAgentText(url: string | undefined, holder: { mintedBy?: string; mcp?: boolean; own?: boolean }, reason?: string): string {
  // A handler's own refusal (a loosening of the person's settings: "Only you can link a password manager…") is
  // already specific: it stays, followed by what the agent can do about it.
  const specific = reason?.replace(/[.\s]+$/, '');
  if (specific && !specific.endsWith(DECIDE_IN_BROWSER_TEXT)) {
    return `${specific}. Ask them (escalate_to_human) to do it${url ? ` at ${url}` : ' in tavya in their browser'}.`;
  }
  const who = holder.own ? 'You are an agent: you decide nothing in a person’s place.'
    : holder.mintedBy ? `This token stands for a person but an agent made it (${holder.mintedBy}), so it decides nothing for them.`
    : 'This is an MCP client’s token: it stands for a person but decides nothing for them.';
  return `${who} To confirm a task’s Review, confirm it with the token that created that task, or with your own agent token `
    + 'holding review:approve (ask for it with request_permission). Anything else is theirs to decide: ask them (escalate_to_human)'
    + `${url ? ` to decide it at ${url}` : ', in tavya in their browser'}.`;
}

/** Whether `principal` is a person's token that may not decide for them (a token, not their browser). */
export function undecidingPerson(principal: AnyPrincipal): boolean {
  return principal.kind === 'person' && !principal.decides;
}

/**
 * Whoever asked for a task checks its work (#1816): a task created through an app grant (`TaskRecord.createdVia`:
 * a CLI sign-in, an MCP client, a personal token — an automation the person or an agent set up) has its Review
 * confirmed (Confirm, Open PR) through that same grant, as an agent reviews the sub-tasks it created. Nothing
 * else: not a task someone created elsewhere, not a question its agent asks, not a Review routed to others
 * (a `confirmer` naming maintainers, a team or a person), not any other request.
 */
export async function confirmsOwnTask(store: Pick<Store, 'getTask'>, principal: AnyPrincipal,
  action: { kind: string; type?: string; signal?: string; request?: { taskId?: string; waitingFor?: { audience?: string[] } } }): Promise<boolean> {
  if (principal.kind !== 'person' || action.kind !== 'decide-request' || action.type !== 'confirmation') return false;
  if ((action.signal ?? 'confirm') === 'answer' || !action.request?.taskId) return false;
  const grantId = principal.token.identitySessionId;
  if (!grantId?.startsWith('grant_')) return false;
  const task = await store.getTask(action.request.taskId).catch(() => undefined);
  const via = task?.createdVia;
  if (!task || !via || !('grantId' in via) || via.grantId !== grantId || task.createdBy?.kind !== 'user' || task.createdBy.userId !== principal.person) return false;
  // Its Review as it was asked for (its creator's); one routed to others (`confirmer`: maintainers, a team, a person) is theirs.
  const audience = (action.request.waitingFor ?? task.lastView?.waitingFor)?.audience;
  return !audience?.length || audience.includes('@creator');
}

/** The engine's answer to such a token: refused, and who decides (the person, in their browser). */
export function presenceRefusal(principal: AnyPrincipal): Decision {
  const person = principal.kind === 'person' ? principal.person : undefined;
  return { ...refused([step('person.decides', false, `${person ? `{user:${person}}` : 'the person'} decides it from tavya in their browser, not through a token`)],
    { text: 'your browser sign-in' }, person ? [`user:${person}`] : []), summary: DECIDE_IN_BROWSER_TEXT };
}

/** Whether a refusal is `presenceRefusal`'s (or `judgePersonal`'s for the same reason). */
export function refusedForPresence(decision: Decision): boolean {
  return !decision.allow && decision.reasons.some((reason) => reason.rule === 'person.decides' && !reason.ok);
}

/**
 * Every route that decides a request someone must decide (the inventory of #1816). A person's token that may not
 * decide (`undecidingPerson`) is refused on each before its handler runs, with `DECIDE_IN_BROWSER` and the page
 * where they decide it; their browser, and agents and Authorizers with their own tokens, reach the handler, whose
 * rule (`decide-request`, `decide-personal`, the route's own) judges them as before. Routes that only loosen
 * part of a setting (an Autonomy cell, an item's sharing, a card's limit) are not listed: their handler lets a
 * token tighten and refuses it the loosening (`personDecides`).
 */
export interface DecisionRoute {
  method: 'POST' | 'PUT' | 'DELETE';
  path: RegExp;
  /** What is decided, for the inventory and the audit row. */
  family: string;
}
export const DECISION_ROUTES: readonly DecisionRoute[] = [
  { method: 'POST', path: /^\/api\/payments\/requests\/[^/]+\/(?:approve|deny)$/, family: 'spend' },
  { method: 'POST', path: /^\/api\/organizations\/[^/]+\/payments\/requests\/[^/]+\/(?:approve|deny)$/, family: 'spend' },
  { method: 'POST', path: /^\/api\/payments\/requests\/[^/]+\/release$/, family: 'payment release' },
  // DELETE …/failed: the decider's answer to a failure report (the charge went through); POST is the task's own report.
  { method: 'DELETE', path: /^\/api\/payments\/requests\/[^/]+\/failed$/, family: 'payment release' },
  { method: 'POST', path: /^\/api\/vault\/requests\/[^/]+\/resolve$/, family: 'credential' },
  { method: 'POST', path: /^\/api\/connections\/[^/]+\/(?:allow|dismiss)$/, family: 'connection' },
  { method: 'POST', path: /^\/api\/permission-requests\/[^/]+\/resolve$/, family: 'permission' },
  { method: 'POST', path: /^\/api\/authorization-requests\/[^/]+\/resolve$/, family: 'authorization' },
  { method: 'POST', path: /^\/api\/repository-access-requests\/[^/]+\/resolve$/, family: 'repository access' },
  { method: 'POST', path: /^\/api\/tasks\/[^/]+\/elicitations\/[^/]+(?:\/dismiss)?$/, family: 'app question' },
  { method: 'POST', path: /^\/api\/relay\/requests\/[^/]+\/(?:allow|deny)$/, family: 'computer' },
  { method: 'POST', path: /^\/api\/user\/vault\/items\/[^/]+\/reveal$/, family: 'own secret' },
  { method: 'PUT', path: /^\/api\/user\/personal-avatars$/, family: 'personal Authorizer' },
  { method: 'POST', path: /^\/api\/user\/password-managers$/, family: 'password manager' },
  { method: 'POST', path: /^\/api\/autonomy\/shortcut$/, family: 'Always' },
  { method: 'POST', path: /^\/api\/user\/autonomy\/release$/, family: 'brake release' },
  { method: 'POST', path: /^\/api\/chat-links$/, family: 'chat link' },
  // Money given ahead of asking: a raise lets later spends skip an approval, so it is one (wiki features/approval-budgets).
  { method: 'POST', path: /^\/api\/organizations\/[^/]+\/approval-budgets\/[^/]+\/top-up$/, family: 'approval budget' },
  { method: 'DELETE', path: /^\/api\/organizations\/[^/]+\/approval-budgets\/[^/]+$/, family: 'approval budget' },
  { method: 'POST', path: /^\/api\/cards$/, family: 'card' },
  { method: 'POST', path: /^\/api\/cards\/[^/]+\/fund$/, family: 'card limit' },
];

/** The decision route `method path` is, if any. */
export function decisionRouteOf(method: string, path: string): DecisionRoute | undefined {
  return DECISION_ROUTES.find((route) => route.method === method && route.path.test(path));
}
