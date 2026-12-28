/**
 * Who made a decision — on a permission, authorization, credential or
 * connection request, or a Review — as it is recorded and as it is shown.
 *
 * A decision records the one who took it, never the authority it was taken
 * with: an agent acts with its human's (or Authorizer's) delegation, but what it
 * decides is its own. Recording the delegating person made every view, and
 * every agent reading the record, say that person decided (2026-11-27:
 * preq_mwzzs9mwfe0322d123, denied by task #1064's agent, read as the owner's
 * denial). Records made before this fix cannot be told apart and still name
 * the person.
 */
import { BRAND } from '../domain/brand.js';
import { isParticipantKey, MAIN_AGENT, mainAgentLabel, participantLabel, taskAgentKeys } from '../domain/participants.js';
import type { Store } from '../store/db.js';
import { avatarDecision, readAvatarCall, type AvatarDecision, type RequestRef } from './avatar-decisions.js';
import { actorPrincipal, legacyActor } from './identity.js';
import type { ScopedToken } from './tokens.js';

/**
 * The principal a decision made with `caller` is recorded under: a person as
 * `user:<id>`, a task's agent as `task-agent:<taskId>:<role>`, an Authorizer as
 * `avatar:<id>` (an Authorizer's agent decides as the Authorizer: that is whom it was
 * routed to, and it is never a person), the platform as `system:…`.
 */
export function decidingPrincipal(caller: ScopedToken): string {
  if (caller.principal.startsWith('avatar:') && caller.kind !== 'human') return caller.principal;
  return actorPrincipal(caller.actor ?? legacyActor(caller));
}

/** The task a `task-agent:` or `task:` principal names, if any. */
export function principalTaskId(principal: string | undefined): string | undefined {
  const match = /^(?:task-agent|task):([^:]+)/.exec(principal ?? '');
  return match?.[1];
}

export interface DecisionMaker {
  /** The recorded principal. */
  by: string;
  /** In words: "Ada Lovelace", "Task #1064's agent", "Authorizer Bob", "tavya". */
  label: string;
  /** The task whose agent decided, for a link — for an Authorizer called in to
   * decide (avatar-decisions.ts), the task it decided in. */
  taskId?: string;
  num?: number;
  /** An Authorizer's one-sentence reason (avatar-decisions.ts). */
  reason?: string;
}

type MakerStore = Pick<Store, 'getTask' | 'userDisplayName' | 'getAvatar'> & Partial<Pick<Store, 'kvGet'>>;

/** What people (and agents) are told decided it. An Authorizer called in for
 * the request `ref` is linked to the task it decided in, with its reason. */
export async function decisionMaker(store: MakerStore,
  by: string | undefined, ref?: RequestRef): Promise<DecisionMaker | undefined> {
  if (!by) return undefined;
  if (by.startsWith('user:')) return { by, label: (await store.userDisplayName(by.slice(5))) ?? 'a person' };
  if (by.startsWith('avatar:')) {
    const avatar = await store.getAvatar(by.slice(7));
    // The project's or organization's judge is "the Approver"; its title is a description, not a name.
    const name = avatar?.duties ? undefined : avatar?.name;
    const call = ref?.taskId && store.kvGet ? await readAvatarCall(store as Pick<Store, 'kvGet'>, ref) : undefined;
    const own = call && `avatar:${call.avatarId}` === by ? call : undefined;
    const task = own?.taskId ? await store.getTask(own.taskId).catch(() => undefined) : undefined;
    return { by, label: avatar?.duties ? 'the Approver' : name ? `Authorizer ${name}` : 'an Authorizer',
      ...(own?.taskId ? { taskId: own.taskId } : {}), ...(task?.num != null ? { num: task.num } : {}),
      ...(own?.decided?.reason ? { reason: own.decided.reason } : {}) };
  }
  if (by.startsWith('system:')) return { by, label: BRAND };
  const taskId = principalTaskId(by);
  if (!taskId) return { by, label: by };
  const task = await store.getTask(taskId);
  const name = `Task ${task?.num != null ? `#${task.num}` : taskId}`;
  if (by.startsWith('task:')) return { by, label: name, taskId, ...(task?.num != null ? { num: task.num } : {}) };
  // task-agent:<taskId>:<role or profile id>; a profile id may hold colons.
  const role = by.slice(`task-agent:${taskId}:`.length).split(':').pop()!.replace(/-default$/, '');
  // The main agent is "agent", or "Agent 0" beside an Agent 1.
  const agents = taskAgentKeys(task);
  const agent = !role || role === MAIN_AGENT || role === 'agent' ? (mainAgentLabel(agents) === 'Agent' ? 'agent' : mainAgentLabel(agents))
    : isParticipantKey(role) ? participantLabel(role, agents) : `${role} agent`;
  return { by, label: `${name}'s ${agent}`, taskId, ...(task?.num != null ? { num: task.num } : {}) };
}

/**
 * Who approved a spend, as its ask says it ("Approved by Ada"): a person by name, an Authorizer as it is called
 * ("the Approver", "Authorizer Bob"), a task's agent ("Task #12's agent"); never "someone". An Authorizer's agent
 * decides in a task of its own (`task-agent:<its task>:…`): with the request's `ref`, that reads as the Authorizer
 * it was called in for (admin-docs #12's row said "Approved by someone"). None for tavya itself (`system:*`,
 * within a budget) or nobody yet.
 */
export async function approverName(store: MakerStore & Pick<Store, 'kvGet'>, resolvedBy: string | null | undefined,
  ref?: RequestRef): Promise<string | undefined> {
  if (!resolvedBy || resolvedBy.startsWith('system')) return undefined;
  const taskId = principalTaskId(resolvedBy);
  const call = taskId && ref ? await readAvatarCall(store, ref).catch(() => undefined) : undefined;
  // A bare id is a person's, as records from before `user:` were made.
  const by = call?.taskId && call.taskId === taskId ? `avatar:${call.avatarId}` : resolvedBy.includes(':') ? resolvedBy : `user:${resolvedBy}`;
  return (await decisionMaker(store, by).catch(() => undefined))?.label ?? 'a member';
}

/** A request's ref: the task that asked (an authorization request's target) and its id. */
type Asking = { id?: string; taskId?: string; target?: { taskId?: string } };
export function requestRef(request: Asking): RequestRef | undefined {
  const taskId = request.taskId ?? request.target?.taskId;
  return taskId && request.id ? { taskId, requestId: request.id } : undefined;
}

/** A request as a GET route answers it: with who decided it (or took it
 * back) in words, beside the recorded principal. */
export async function withDecisionMaker<T extends Asking & { status?: string; resolution?: { by: string; action?: string }; withdrawn?: { by?: string } }>(
  store: MakerStore, request: T): Promise<T & { decidedBy?: DecisionMaker; avatarDecision?: AvatarDecision }> {
  const ref = requestRef(request);
  const decidedBy = await decisionMaker(store, request.resolution?.by ?? request.withdrawn?.by, ref);
  // An Authorizer called in to decide it: deciding, what it decided, or that it stopped (avatar-decisions.ts).
  const called = ref && store.kvGet ? await avatarDecision(store as Pick<Store, 'kvGet' | 'getTask' | 'getAvatar'>, ref, {
    open: request.status === 'pending', by: request.resolution?.by, declined: request.resolution?.action === 'deny' }) : undefined;
  return { ...request, ...(decidedBy ? { decidedBy } : {}), ...(called ? { avatarDecision: called } : {}) };
}

/** "denied by Task #1064's agent", for an answer or a notice; an Authorizer's
 * decision names the task it decided in and its reason. */
export async function decidedText(store: MakerStore,
  request: Asking & { status: string; resolution?: { by: string }; withdrawn?: { by?: string } }): Promise<string> {
  const maker = await decisionMaker(store, request.resolution?.by ?? request.withdrawn?.by, requestRef(request));
  return `${request.status}${maker ? ` by ${makerWords(maker)}` : ''}`;
}

/** Who decided, for an agent: an Authorizer with the task it decided in and why. */
export function makerWords(maker: DecisionMaker): string {
  if (!maker.by.startsWith('avatar:') || !maker.taskId) return maker.label;
  return `${maker.label} in task ${maker.num != null ? `#${maker.num}` : maker.taskId}${maker.reason ? ` (${JSON.stringify(maker.reason)})` : ''}`;
}

/**
 * Who may decide something, in words, for a refusal or a "Waiting on …" line:
 * "Ada Owner", "Ada Owner or Grace Admin", "Ada Owner, Grace Admin or 3 others".
 * Principals as decisions record them (`user:`, `avatar:`, `task:` or
 * `task-agent:`); people first, in the order given. Undefined when nobody can.
 *
 * Routing decides who is told of a request; this names who may decide it,
 * whoever was told (task #1093).
 */
export async function decidersText(store: Pick<Store, 'getTask' | 'userDisplayName' | 'getAvatar'>,
  principals: string[], { max = 3 }: { max?: number } = {}): Promise<string | undefined> {
  const unique = [...new Set(principals)];
  const people = unique.filter((principal) => principal.startsWith('user:'));
  const ordered = [...people, ...unique.filter((principal) => !principal.startsWith('user:'))];
  if (!ordered.length) return undefined;
  const shown = ordered.length > max + 1 ? ordered.slice(0, max) : ordered;
  const labels = [...new Set((await Promise.all(shown.map(async (principal) => (await decisionMaker(store, principal))?.label)))
    .filter((label): label is string => !!label))];
  const rest = ordered.length - shown.length;
  if (rest) labels.push(`${rest} others`);
  return labels.length <= 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} or ${labels.at(-1)}`;
}

/**
 * " Decided by Authorizer Atlas in task #16 ("It needs the login to deploy.")." —
 * for the asking agent's note (task #1205), or "" when no Authorizer called in for
 * `requestId` decided it. `by` is the request's recorded decider, when it
 * records one; else the Authorizer call's own record says.
 */
export async function avatarDecidedLine(store: MakerStore & Pick<Store, 'kvGet'>, ref: RequestRef, by?: string): Promise<string> {
  const call = await readAvatarCall(store, ref);
  if (!call) return '';
  const principal = by ?? (call.decided ? `avatar:${call.avatarId}` : undefined);
  if (principal !== `avatar:${call.avatarId}`) return '';
  const maker = await decisionMaker(store, principal, ref);
  return maker ? ` Decided by ${makerWords(maker)}.` : '';
}
