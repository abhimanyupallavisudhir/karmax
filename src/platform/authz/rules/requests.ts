/**
 * Who may approve, deny or ignore a request (SPEC §8.2 "Who is asked",
 * wiki features/personal-items § Who decides): one rule per kind, used by the
 * route that takes the decision *and* by every view that shows its buttons
 * (`mayApprove`, `mayDeny`, `waitingOn`, a to-do item's `mayDecide` and
 * Ignore), so what is shown and what works cannot disagree.
 *
 * Kinds judged here: a vault credential, a spend, a task's app account
 * (a person's own account offered to it, or a new connection it asked for),
 * an app's question during a tool call (`elicitation`) and a task waiting on
 * a person (`confirmation`: Review's Confirm, escalate_to_human, a pause with
 * needs_input).
 * Permission and authorization requests need the task-grant machinery of the
 * API; it registers their rules (`KarmaxApi.registerRequestRules`) under the
 * same action kind, so they are dispatched and explained the same way.
 */
import type { CredentialAccessRequest, VaultItem } from '../../../autonomy/vault-items.js';
import { normalizeSharing, sharingShows, type PersonalSharing } from '../../../domain/personal-items.js';
import { automaticAnswer, type PersonOnlyReason } from '../../../mcp/elicitation.js';
import type { Store } from '../../../store/db.js';
import { authorizerMay } from '../../autonomy/items.js';
import type { TaskRecord } from '../../../domain/types.js';
import type { Capability } from '../../capabilities.js';
import { elicitationPolicy, type ElicitationPolicy } from '../../elicitation-policy.js';
import type { McpElicitation } from '../../mcp-elicitations.js';
import { ORGANIZATION_OWNER_CAPABILITY, PROJECT_OWNER_CAPABILITY, operatorOutside } from '../../owner-authority.js';
import { allowed, refused, step, type Decision } from '../decision.js';
import type { AuthorizationEngine, Rule } from '../engine.js';
import type { Principal } from '../principal.js';

export type Verb = 'approve' | 'deny' | 'dismiss';

interface Base { kind: 'decide-request'; verb: Verb; organizationId: string }

export interface DecideCredential extends Base {
  type: 'credential';
  request: CredentialAccessRequest;
  /** The item an approval binds (the request's, or one chosen for it). */
  itemId?: string;
}

/** The card a spend would be paid with: whose it is decides who approves. */
export interface SpendCard { id?: string; scope: string; scopeId?: string; label: string; sharing?: unknown }
export interface DecideSpend extends Base {
  type: 'spend';
  request: { id: string; taskId: string; projectId?: string; organizationId?: string };
  card?: SpendCard;
}

/** A person's own app account, offered to (or answering) a task's request. */
export interface AccountOffer { id: string; ownerId?: string; label: string; sharing?: unknown }
export interface DecideConnection extends Base {
  type: 'connection';
  request: { id: string; taskId?: string; ownerId?: string; ownerProjectId?: string; offers?: string[]; label?: string };
  /** Answering with this account (Allow). */
  account?: AccountOffer;
  /** The owners of the people's accounts the request offers (absent: none). */
  offeredOwners?: string[];
}

/** A GitHub access request: the repository's GitHub admins decide (live, at the route: `RepositoryAccess.assertMayDecide`);
 * its buttons follow the admins found when it was asked (`approvers`), not a GitHub call per page view. */
export interface DecideRepositoryAccess extends Base {
  type: 'repository-access';
  request: { id: string; approvers: Array<{ userId: string }> };
}

/** An MCP server's question to a person during a tool call (wiki features/mcp-elicitation § Who answers).
 * `approve` is Accept, `deny` Decline or Cancel, `dismiss` Ignore. */
export interface DecideElicitation extends Base {
  type: 'elicitation';
  request: McpElicitation;
  /** Its source's answer policy now (`McpElicitations.policy`: a person's browser keeps its own);
   * absent: its app account's, read here, else Ask me. */
  policy?: ElicitationPolicy;
}

/** A task waiting on a person (`waitingFor.kind: 'human'`): who may answer it — Review's Confirm,
 * or opening the proposal a hold keeps (`signal: 'openPr'`). Only `approve` is a decision here. */
export interface DecideConfirmation extends Base {
  type: 'confirmation';
  /** `waitingFor`: the wait the caller shows (a live view, which the stored one may lag); absent: the stored view's. */
  request: { taskId: string; waitingFor?: NonNullable<TaskRecord['lastView']>['waitingFor'] };
  /** What answering sends: Confirm (default; an agent needs review:approve for it), Open PR, or an answer to its question. */
  signal?: ConfirmationSignal;
}

export type DecideRequest = DecideCredential | DecideSpend | DecideConnection | DecideRepositoryAccess | DecideElicitation | DecideConfirmation;

const may = async (engine: AuthorizationEngine, principal: Principal, capability: string,
  scope: { projectId?: string; organizationId?: string; taskId?: string }) =>
  !!principal.bearer && (await engine.check(principal.bearer, capability, scope)).ok;

/** Whether the principal is an agent of the asking task's parent (it may decline a sub-task's ask). */
async function parentOf(engine: AuthorizationEngine, principal: Principal, taskId: string | undefined): Promise<boolean> {
  if (!principal.taskId || principal.kind === 'person' || !taskId) return false;
  return (await engine.store?.getTask(taskId))?.parentTaskId === principal.taskId;
}

/** A person's item named as people who may see it see it: "a private item" for everyone else (#1102). */
function itemLabel(item: Pick<VaultItem, 'label' | 'ownerUserId' | 'sharing'> | undefined, principal: Principal): string {
  if (!item) return 'item';
  const hidden = item.ownerUserId && item.ownerUserId !== principal.person && normalizeSharing(item.sharing).visibility === 'private';
  return hidden ? 'a private item' : item.label;
}

async function personal(engine: AuthorizationEngine, principal: Principal, owner: string, organizationId: string,
  label: string, avatarDecides?: boolean, what?: string): Promise<Decision> {
  return engine.authorize(principal, { kind: 'decide-personal', owner, organizationId, label,
    ...(avatarDecides === undefined ? {} : { avatarDecides }), ...(what ? { what } : {}) } as never);
}

/** A vault credential request: its owner's, else the vault's authority (credential:write, the asking project's maintainers). */
async function credential(engine: AuthorizationEngine, principal: Principal, action: DecideCredential): Promise<Decision> {
  const { request, organizationId, verb } = action;
  const { VaultItems } = await import('../../../autonomy/vault-items.js');
  const vault = new VaultItems(engine.store!, undefined, undefined, organizationId);
  if (request.status !== 'pending') return refused([step('request.pending', false, `the request was already ${request.status}`)]);
  const ownItem = request.itemId ? await vault.decisionItem(request.itemId).catch(() => undefined) : undefined;
  const owner = ownItem?.ownerUserId ?? request.ownerUserId;
  const asking = { taskId: request.taskId };
  if (owner) {
    // Their Authorizer decides only what decide() routes to it now (their table at the item; the asking task's limits).
    const avatarDecides = ownItem?.ownerUserId && principal.id.startsWith('avatar:') ? await vault.authorizerDecides(request.taskId, ownItem, request.mode) : undefined;
    const decided = await personal(engine, principal, owner, organizationId, itemLabel(ownItem, principal), avatarDecides);
    if (decided.allow) return decided;
    if (verb === 'deny' && await parentOf(engine, principal, request.taskId))
      return allowed(step('request.parent', true, `{task:${principal.taskId}} is the asking task's parent, which may decline it`));
    const told = principal.token.humanSubject?.userId;
    if (verb === 'dismiss' && told && principal.taskId !== request.taskId && (request.audience ?? []).includes(`user:${told}`))
      return allowed(step('request.told', true, `{user:${told}} was asked, so may ignore it`));
    return { ...decided, whoCanGrant: [`user:${owner}`] };
  }
  const scope = { organizationId };
  // The asking task's parent may decline it whatever it holds in the vault (SPEC; the legacy view showed it).
  if (verb === 'deny' && await parentOf(engine, principal, asking.taskId))
    return allowed(step('request.parent', true, `{task:${principal.taskId}} is the asking task's parent, which may decline it`));
  if (!(await may(engine, principal, 'credential:read', scope)))
    return engine.withGrantors(refused([step('capability', false, 'credential:read is not held')], { capability: 'credential:read', text: 'credential:read' }),
      async () => []);
  const askerProject = await engine.store?.taskProjectIdAsync(request.taskId);
  const writes = await may(engine, principal, ORGANIZATION_OWNER_CAPABILITY.manage, scope);
  const maintains = !writes && !!askerProject && await may(engine, principal, PROJECT_OWNER_CAPABILITY, { projectId: askerProject, organizationId });
  const decides = writes || maintains;
  const how = writes ? step('vault.write', true, 'credential:write is held in the organization')
    : step('vault.maintainer', maintains, maintains ? `a maintainer of {project:${askerProject}}, which asks` : 'neither credential:write nor the asking project\'s settings are held');
  const vaultDeciders = () => engine.holders(organizationId, [{ capabilities: [ORGANIZATION_OWNER_CAPABILITY.manage] },
    ...(askerProject ? [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: askerProject }] : [])]);
  if (verb === 'deny') {
    if (decides) return allowed(how);
    return engine.withGrantors(refused([how], { capability: ORGANIZATION_OWNER_CAPABILITY.manage, text: 'credential:write, or the asking project\'s maintainers' }), vaultDeciders);
  }
  if (verb === 'dismiss') {
    if (principal.taskId && principal.taskId === request.taskId)
      return refused([step('request.own', false, 'an agent cannot dismiss its own request')]);
    return decides ? allowed(how)
      : engine.withGrantors(refused([how], { capability: ORGANIZATION_OWNER_CAPABILITY.manage, text: 'credential:write, or the asking project\'s maintainers' }), vaultDeciders);
  }
  if (!decides) return engine.withGrantors(refused([how], { capability: ORGANIZATION_OWNER_CAPABILITY.manage, text: 'credential:write, or the asking project\'s maintainers' }), vaultDeciders);
  // Approving hands the requester the secret: its owner's read authority. Unbound, the item is chosen when deciding.
  const itemId = request.itemId ?? action.itemId;
  const item = itemId ? await vault.get(itemId).catch(() => undefined) : undefined;
  if (!item) return allowed(how, step('vault.item', true, 'the item is chosen when approving; its reveal authority is checked then'));
  if (item.ownerUserId) return refused([how, step('vault.item.personal', false, 'a request may be answered with a personal item only when the task asked for it itself')]);
  const reveals = await may(engine, principal, ORGANIZATION_OWNER_CAPABILITY.reveal, scope)
    || (!!item.ownerProjectId && await may(engine, principal, PROJECT_OWNER_CAPABILITY, { projectId: item.ownerProjectId, organizationId })
      && !(await operatorOutside(engine.store, principal.token.principal, organizationId)));
  if (reveals) return allowed(how, step('vault.reveal', true, `may read “${item.label}”`));
  return engine.withGrantors({ ...refused([how, step('vault.reveal', false, `approving hands over “${item.label}”, which needs credential:reveal${item.ownerProjectId ? ' (or its project\'s maintainers)' : ''}`)],
    { capability: ORGANIZATION_OWNER_CAPABILITY.reveal, text: 'credential:reveal' }),
  summary: `only {grantors} can approve use of “${item.label}”. Approving hands it over, which needs credential:reveal${item.ownerProjectId ? ' (or its project\'s maintainers)' : ''}` },
  () => engine.holders(organizationId, [{ capabilities: [ORGANIZATION_OWNER_CAPABILITY.reveal] },
    ...(item.ownerProjectId ? [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: item.ownerProjectId }] : [])]));
}

/** A spend: a person's card is its owner's (or their Authorizer's) alone; an organization's or project's, payment:write there. */
async function spend(engine: AuthorizationEngine, principal: Principal, action: DecideSpend): Promise<Decision> {
  const { request, card, organizationId, verb } = action;
  const owner = card?.scope === 'user' ? card.scopeId : undefined;
  if (owner) {
    // Their Authorizer only where decide() routes it now (someone else's task: Lending; never their own task's Money).
    const { personalCardTerms } = await import('../../../autonomy/payments.js');
    // (A card it cannot name has no row to judge: no Authorizer decides it.)
    const terms = principal.id.startsWith('avatar:') && engine.store && card?.id ? await personalCardTerms(engine.store as never, { ...request, organizationId: request.organizationId ?? organizationId }, card as never) : undefined;
    const decided = await personal(engine, principal, owner, organizationId, card!.label, terms?.ask?.verdict.decider.kind === 'authorizer', 'payments on');
    if (decided.allow) return decided;
    if (verb === 'deny' && await parentOf(engine, principal, request.taskId))
      return allowed(step('request.parent', true, `{task:${principal.taskId}} is the asking task's parent, which may decline it`));
    return { ...decided, whoCanGrant: [`user:${owner}`] };
  }
  const projectId = request.projectId ?? await engine.store?.taskProjectIdAsync(request.taskId);
  const held = await may(engine, principal, 'payment:write', { organizationId, ...(projectId ? { projectId } : {}), taskId: request.taskId });
  if (held) return allowed(step('capability', true, `payment:write is held in {project:${projectId}}`));
  // Its refusal says who can, in plain words (pramana#292: "Payment:write is not held in a project you can't see. Niṣāda can.",
  // to Niṣāda): the capability stays in its reasons, for the audit log and explain, never in what the person reads.
  const decided = await engine.withGrantors(refused([step('capability', false, `payment:write is not held in {project:${projectId}}`)],
    { capability: 'payment:write', text: 'payment:write' }),
  async () => (await engine.holders(organizationId, [{ capabilities: ['payment:write'], ...(projectId ? { projectId } : {}) }]))
    .filter((holder) => holder !== principal.id));
  const what = `${verb === 'deny' ? 'decline' : 'approve'} payments on this card`;
  return { ...decided, summary: decided.whoCanGrantText ? `only {grantors} can ${what}` : `nobody here can ${what} yet` };
}

/** A task's app request: a person's own account is its owner's; a new connection, whoever may edit the task. */
async function connection(engine: AuthorizationEngine, principal: Principal, action: DecideConnection): Promise<Decision> {
  const { request, organizationId, verb, account } = action;
  if (account) {
    if (!account.ownerId) return refused([step('connection.account', false, 'only a person\'s own account is allowed this way')]);
    const sharing = (account.sharing ?? normalizeSharing(undefined)) as PersonalSharing;
    const decided = await personal(engine, principal, account.ownerId, organizationId, `${account.label} account`);
    if (!decided.allow) return { ...decided, whoCanGrant: [`user:${account.ownerId}`] };
    if (decided.reasons.some((reason) => reason.rule === 'owner.avatar')) {
      // Their Authorizer decides only what the request asks of them, as their sharing lets it, and only while they show it to the asking task's person.
      const asker = request.taskId ? await engine.store?.taskPersonUserId(request.taskId) : undefined;
      const { judgeAccount } = await import('../../autonomy/apps.js');
      const fits = !!request.offers?.includes(account.id) && !!request.taskId && !!engine.store
        && sharingShows(normalizeSharing(sharing), account.ownerId, asker ?? undefined)
        && authorizerMay((await judgeAccount(engine.store, request.taskId, { ...account, organizationId, ownerId: account.ownerId } as never)).verdict);
      if (!fits) return refused([...decided.reasons, step('owner.avatar.allowed', false, `its owner's sharing doesn't let their Authorizer decide this`)],
        undefined, [`user:${account.ownerId}`]);
    }
    return decided;
  }
  const owners = action.offeredOwners ?? [];
  if (owners.length) {
    // People's own accounts are offered: their owners decide, themselves (an Ignore withdraws only their offer).
    for (const owner of owners) {
      const decided = await personal(engine, principal, owner, organizationId, 'account');
      if (decided.allow && decided.reasons.some((reason) => reason.rule === 'owner'))
        return allowed(step('owner', true, `{user:${owner}} owns an account it asks for`));
    }
    return refused([step('owner', false, 'only the owners of the accounts it asks for decide it')], { text: 'an offered account\'s owner' },
      owners.map((owner) => `user:${owner}`));
  }
  const task = request.taskId ? await engine.store?.getTask(request.taskId) : undefined;
  if (request.ownerId) {
    // A person's own account (sign in again, manage): theirs alone, from their own session.
    const ok = principal.kind === 'person' && principal.person === request.ownerId;
    return ok ? allowed(step('owner', true, `{user:${request.ownerId}} owns the account`))
      : refused([step('owner', false, `only {user:${request.ownerId}} can manage their ${request.label ?? ''} account`.replace('  ', ' '))],
        { text: 'its owner' }, [`user:${request.ownerId}`]);
  }
  if (request.ownerProjectId) {
    const ok = await may(engine, principal, PROJECT_OWNER_CAPABILITY, { projectId: request.ownerProjectId, organizationId });
    return ok ? allowed(step('capability', true, `a maintainer of {project:${request.ownerProjectId}}, which owns the account`))
      : engine.withGrantors(refused([step('capability', false, `${PROJECT_OWNER_CAPABILITY} is not held in {project:${request.ownerProjectId}}`)],
        { capability: PROJECT_OWNER_CAPABILITY, text: PROJECT_OWNER_CAPABILITY }),
      () => engine.holders(organizationId, [{ capabilities: [PROJECT_OWNER_CAPABILITY], projectId: request.ownerProjectId }]));
  }
  // A new connection a task asked for: a person who may edit the task connects it (with their own
  // account) or turns it down; an agent may decline or ignore it as the asking task's parent (decline)
  // or a maintainer of its project — an autonomous project's Authorizer among them.
  if (verb === 'deny' && await parentOf(engine, principal, request.taskId))
    return allowed(step('request.parent', true, `{task:${principal.taskId}} is the asking task's parent, which may decline it`));
  const projectId = task?.projectId;
  if (principal.kind !== 'person') {
    if (verb === 'approve') return refused([step('connection.person', false, 'an account is connected by a person, from the Connections or task page')]);
    const maintains = !!projectId && await may(engine, principal, PROJECT_OWNER_CAPABILITY, { projectId, organizationId });
    return maintains ? allowed(step('capability', true, `a maintainer of {project:${projectId}}, whose task asks`))
      : engine.withGrantors(refused([step('capability', false, `${PROJECT_OWNER_CAPABILITY} is not held in {project:${projectId}}`)],
        { capability: PROJECT_OWNER_CAPABILITY, text: PROJECT_OWNER_CAPABILITY }),
      () => engine.holders(organizationId, [{ capabilities: ['task:edit'], ...(projectId ? { projectId } : {}) }]));
  }
  const edits = !!projectId && await may(engine, principal, 'task:edit', { projectId, organizationId });
  return edits ? allowed(step('capability', true, `task:edit is held in {project:${projectId}}`))
    : engine.withGrantors(refused([step('capability', false, `task:edit is not held in {project:${projectId}}`)], { capability: 'task:edit', text: 'task:edit' }),
      () => engine.holders(organizationId, [{ capabilities: ['task:edit'], ...(projectId ? { projectId } : {}) }]));
}

// ── An app's question during a tool call ──────────────────────────────────────

/** Why only the person may answer, whatever the policy (`personOnly`). */
export const PERSON_ONLY_TEXT: Record<PersonOnlyReason, string> = {
  url: 'it opens a page only the person can use',
  secret: 'it asks for a secret',
  personal: 'it asks for personal details',
};

/** Who would answer it, read by the rule: the people it asks, and words for them. */
export interface ElicitationAudience {
  /** The account's owner; else the organization's members holding its deciders' capability where the connection is kept, now. */
  people(): Promise<string[]>;
  store: Pick<Store, 'userDisplayName' | 'getAvatar'>;
}

/** Who is answering, as facts: a person (and whether they hold a capability, where), an agent of a task
 * (the Authorizer it decides as, when it is a fork tavya started to decide), or nobody tavya knows. */
export type ElicitationAnswerer =
  | { kind: 'person'; userId: string; holds(capability: Capability, projectId?: string): Promise<boolean> }
  | { kind: 'agent'; taskId: string; avatarId?: string }
  | { kind: 'nobody' };

/** The people a card asks, in words: the account's owner by name, else up to three of those who keep the connection. */
export async function elicitationPeopleText(audience: ElicitationAudience, record: Pick<McpElicitation, 'deciders'>): Promise<string> {
  const { deciders } = record;
  if ('userId' in deciders) return (await audience.store.userDisplayName(deciders.userId)) ?? 'the account’s owner';
  const names = (await Promise.all((await audience.people().catch(() => [] as string[])).slice(0, 3)
    .map((id) => audience.store.userDisplayName(id)))).filter(Boolean) as string[];
  return names.length ? names.join(' or ') : deciders.projectId ? 'a project maintainer' : 'an organization admin';
}

/** Whom a card waits on, in words: the Authorizer it was routed to (or the people), else the people. */
export async function elicitationDecidersText(audience: ElicitationAudience, record: Pick<McpElicitation, 'deciders' | 'route'>): Promise<string> {
  const people = await elicitationPeopleText(audience, record);
  if (!record.route) return people;
  const name = (await audience.store.getAvatar(record.route.avatar).catch(() => undefined))?.name;
  return `${name ? `Authorizer ${name}` : 'the project’s Authorizer'} (or ${people})`;
}

/**
 * Who may answer an app's question, judged from facts (no bearer needed): the
 * rule `decide-request` `elicitation` asks, and what `McpElicitations`'
 * `mayDecide` / `agentRefusal` wrap. A person: the account's owner, or whoever
 * holds the connection's settings authority where it is kept. An agent: never
 * the asking task's own (it is the party being checked), never to Ignore;
 * otherwise only the Authorizer the card was routed to while the account's policy
 * still says so, or anyone for an approval the policy makes automatic anyway —
 * never for a question only the person may answer.
 */
export async function judgeElicitation(audience: ElicitationAudience, record: McpElicitation, policy: ElicitationPolicy,
  verb: Verb, who: ElicitationAnswerer): Promise<Decision> {
  const app = record.source.label;
  const { deciders } = record;
  const ids = async () => [...(await audience.people().catch(() => [] as string[])).map((id) => `user:${id}`),
    ...(record.route ? [`avatar:${record.route.avatar}`] : [])];
  const refuse = async (reasons: Decision['reasons'], summary: string, words: 'deciders' | 'people' = 'deciders'): Promise<Decision> => ({
    ...refused(reasons, { text: 'one of those it asks' }, words === 'people' ? (await ids()).filter((id) => id.startsWith('user:')) : await ids(),
      words === 'people' ? await elicitationPeopleText(audience, record) : await elicitationDecidersText(audience, record)),
    summary });
  if (who.kind === 'person') {
    const answer = verb === 'dismiss' ? 'ignore' : 'answer';
    if ('userId' in deciders) return deciders.userId === who.userId
      ? allowed(step('elicitation.owner', true, `{user:${who.userId}} owns the ${app} account it asks for`))
      : refuse([step('elicitation.owner', false, `only its account's owner answers ${app}'s request`)], `only {grantors} can ${answer} ${app}'s request`);
    const where = deciders.projectId ? `{project:${deciders.projectId}}` : 'the organization';
    return await who.holds(deciders.capability, deciders.projectId)
      ? allowed(step('capability', true, `${deciders.capability} is held in ${where}, where ${app} is kept`))
      : refuse([step('capability', false, `${deciders.capability} is not held in ${where}, where ${app} is kept`)], `only {grantors} can ${answer} ${app}'s request`);
  }
  if (who.kind === 'nobody')
    return refuse([step('elicitation.person', false, `${app}'s request is answered by a person it asks, or an agent the account's policy lets`)],
      `only {grantors} can answer ${app}'s request`);
  if (verb === 'dismiss')
    return refuse([step('elicitation.ignore', false, 'an agent cannot ignore an app\'s request')],
      'an agent cannot ignore an app\'s request; it stays for the people it asks');
  if (who.taskId === record.taskId)
    return refuse([step('elicitation.own', false, `{task:${who.taskId}}'s own agent is the one ${app}'s request checks`)],
      `this task's own agent can't answer ${app}'s request: it is the one being checked. It waits for {grantors}`);
  if (record.personOnly)
    return refuse([step('elicitation.person-only', false, `only a person it asks may answer: ${PERSON_ONLY_TEXT[record.personOnly.reason]}`)],
      `only {grantors} can answer ${app}'s request: ${PERSON_ONLY_TEXT[record.personOnly.reason]}`, 'people');
  const routed = !!who.avatarId && record.route?.avatar === who.avatarId;
  if (routed && policy === 'avatar')
    return allowed(step('elicitation.avatar', true, `{avatar:${who.avatarId}} decides ${app}'s request: it was routed to it, and its account lets the Authorizer decide`));
  if (policy === 'auto' && automaticAnswer(record.request))
    return verb === 'approve' ? allowed(step('elicitation.auto', true, `${app}'s account approves automatically; an agent may accept with what tavya would send`))
      : refuse([step('elicitation.auto', false, `${app}'s account approves automatically: an agent may only accept`)],
        `${app}'s account approves automatically: an agent may only accept its request, with what tavya would send`, 'people');
  if (routed)
    return refuse([step('elicitation.avatar', false, `${app}'s account no longer lets the Authorizer decide`)],
      `${app}'s account no longer lets the Authorizer decide; it waits for {grantors}`, 'people');
  return refuse([step('elicitation.policy', false, `${app}'s account's answer policy is "${policy === 'avatar' ? 'Let the Authorizer decide' : 'Ask me'}"`
    + (policy === 'avatar' && !record.route ? ', and no Authorizer that approves requests took it' : ''))],
  `only {grantors} can answer ${app}'s request: its account's answer policy is "${policy === 'avatar' ? 'Let the Authorizer decide' : 'Ask me'}"`
    + (policy === 'avatar' && !record.route ? ', and no Authorizer that approves requests took it' : ''));
}

/** The principal as an elicitation's answerer (the gateway's reading: a person's token, or an agent's task). */
export function elicitationAnswerer(engine: AuthorizationEngine, principal: Principal, organizationId: string): ElicitationAnswerer {
  if (principal.kind === 'person' && principal.person) {
    const person = principal.person;
    return { kind: 'person', userId: person,
      holds: (capability, projectId) => may(engine, principal, capability, projectId ? { projectId, organizationId } : { organizationId }) };
  }
  if (principal.taskId && principal.kind !== 'system' && principal.kind !== 'person') {
    // An Authorizer's principal alone proves nothing (every fork of it has it, whoever started it):
    // only a fork tavya started to decide answers as the Authorizer.
    const avatarId = principal.kind === 'avatar' && principal.avatarRole === 'decide' ? principal.avatarId : undefined;
    return { kind: 'agent', taskId: principal.taskId, ...(avatarId ? { avatarId } : {}) };
  }
  return { kind: 'nobody' };
}

async function elicitation(engine: AuthorizationEngine, principal: Principal, action: DecideElicitation): Promise<Decision> {
  const { request, organizationId, verb } = action;
  const store = engine.store!;
  const deciders = request.deciders;
  const audience: ElicitationAudience = { store, people: async () => 'userId' in deciders ? [deciders.userId]
    : (await engine.holders(request.organizationId ?? organizationId, [{ capabilities: [deciders.capability], ...(deciders.projectId ? { projectId: deciders.projectId } : {}) }]))
      .map((holder) => holder.slice('user:'.length)) };
  // A person's browser's card keeps the route it was given when asked (wiki features/browser-extension § Who answers).
  const policy = action.policy ?? (request.source.kind === 'autonomy' ? 'ask' : request.source.kind === 'browser' ? (request.policy === 'avatar' ? 'avatar' : 'ask')
    : request.source.accountId ? (await elicitationPolicy(store, request.source.accountId)).policy : 'ask');
  return judgeElicitation(audience, request, policy, verb, elicitationAnswerer(engine, principal, request.organizationId ?? organizationId));
}

// ── A task waiting on a person ──────────────────────────────────────────────

/** What answering a task's wait sends: Confirm, Open PR (opening the proposal a
 * hold keeps), or an answer to its question (a message; judged for who it asks). */
export type ConfirmationSignal = 'confirm' | 'openPr' | 'answer';

/** Who is answering a task's wait, as facts: whether they may act on the task at all (task:signal there, now),
 * the person speaking (a session's, or the one an agent's token carries), whether that person speaks from their
 * own session and holds review:approve in the task's project now (`maintains`: maintainers and above, however
 * they hold it — a membership, an organization's or a site-wide grant), and — an agent — its task and whether it
 * holds review:approve there now. */
export interface ConfirmationAnswerer { signals: boolean; person?: string; maintains?: boolean; agent?: { taskId?: string; reviewer: boolean } }

/** Who else may confirm it, as principals: the project's maintainers (holders of review:approve there). */
export type ConfirmationMaintainers = () => Promise<string[]>;

/**
 * Who may answer a task waiting on a person (SPEC §8; wiki
 * features/permission-engine § Who decides a task's wait). Its wait names
 * who is asked and notified (`humanAudience`: its audience, else its
 * creator); routing decides who is notified, not who may decide (#1093,
 * #1704):
 *
 * - Anyone it names answers it.
 * - Confirm and Open PR are the project's business: a person holding
 *   review:approve in its project (maintainer and above), speaking for
 *   themself, may send them although the wait names someone else. A question
 *   (`answer`) stays with the people it asks: nothing marks which questions
 *   are personal, so none is taken from them by rank.
 * - An agent answers only for the person it acts for, so only where they are
 *   named — never by rank — and only with review:approve: always to Confirm,
 *   and to open a held proposal when its token speaks for nobody (its task's
 *   person stands in).
 *
 * Answering is acting on the task, so it needs task:signal there too (the
 * route's own capability). Judged from facts (no bearer needed): what
 * `confirmManualPr` asks for a person who merged on GitHub.
 */
export async function judgeConfirmation(store: Pick<Store, 'humanAudience' | 'taskPersonUserId'>, task: Pick<TaskRecord, 'id' | 'projectId' | 'lastView'>,
  who: ConfirmationAnswerer, signal: ConfirmationSignal, names: (principals: string[]) => Promise<string | undefined>,
  maintainers: ConfirmationMaintainers = async () => []): Promise<Decision> {
  if (task.lastView?.waitingFor?.kind !== 'human')
    return refused([step('confirmation.waiting', false, `{task:${task.id}} isn't waiting on a person`)], { text: 'a task waiting on a person' });
  const audience = await store.humanAudience(task.id);
  const asked = audience.map((id) => `user:${id}`);
  const whoCan = asked.length ? await names(asked) : undefined;
  /** Below maintainer: what is missing, and who can (those it waits on, then the project's maintainers), in plain words. */
  const belowMaintainer = async (person: string): Promise<Decision> => {
    const others = (await maintainers().catch(() => [] as string[])).filter((id) => !asked.includes(id) && id !== `user:${person}`);
    const deciders = [...asked, ...others];
    const what = signal === 'openPr' ? 'open it' : 'confirm it';
    const summary = `${whoCan ? `It waits on ${whoCan}` : 'It waits on someone else'}. To ${what} for them, you need to be a maintainer of this project`
      + (deciders.length ? '; {grantors} can' : '');
    return { ...refused([step('confirmation.audience', false, `{task:${task.id}} doesn't wait on {user:${person}}`),
      step('confirmation.maintainer', false, who.signals ? `review:approve is not held in {project:${task.projectId}}` : `neither task:signal nor review:approve is held on {task:${task.id}}`)],
    { capability: 'review:approve', text: 'a maintainer\'s role in this project' }, deciders, deciders.length ? await names(deciders) : undefined), summary };
  };
  const refuse = (reasons: Decision['reasons'], summary: string, missing: Decision['missing'] = { text: 'a place among those it waits on' }): Decision =>
    ({ ...refused(reasons, missing, asked, whoCan), summary });
  const { agent } = who;
  // A person below maintainer whom the wait does not name: told plainly what is missing and who can.
  const person = !agent && who.person ? who.person : undefined;
  const projectBusiness = signal !== 'answer';
  if (person && projectBusiness && !audience.includes(person) && !who.maintains)
    return belowMaintainer(person);
  if (!who.signals)
    return refuse([step('capability', false, `task:signal is not held on {task:${task.id}}`)], 'answering it acts on the task, which needs task:signal there',
      { capability: 'task:signal', text: 'task:signal' });
  if (agent && signal === 'confirm' && !agent.reviewer)
    return refuse([step('review.approve', false, 'confirming a Review gate needs review:approve (a maintainer-level authorization)')],
      'confirming a Review gate needs review:approve (a maintainer-level authorization); an agent reviewing a task records its verdict with confirm_decision',
      { capability: 'review:approve', text: 'review:approve' });
  if (!who.person && !agent?.reviewer)
    return refuse([step('confirmation.person', false, 'only a person it waits on, or an agent authorized with review:approve, answers it')],
      'only a human selected by this workflow step, or an agent authorized with review:approve, can confirm');
  // An undelegated agent stands in for the person its task works for, so it passes only where they would.
  const acting = who.person ?? (agent?.taskId ? await store.taskPersonUserId(agent.taskId) : undefined);
  const standIn = !who.person && agent?.taskId
    ? [step('confirmation.reviewer', true, `{task:${agent.taskId}}'s agent holds review:approve and stands in for ${acting ? `{user:${acting}}` : 'no person'}`)] : [];
  if (acting && audience.includes(acting))
    return allowed(...standIn, step('confirmation.audience', true, `{task:${task.id}} waits on {user:${acting}}`));
  const named = step('confirmation.audience', false, acting ? `{task:${task.id}} doesn't wait on {user:${acting}}` : 'no person is behind it');
  // A person (never an agent: it cannot use rank over a named person) may decide the project's business.
  if (person && projectBusiness)
    return allowed(named, step('confirmation.maintainer', true, `{user:${person}} holds review:approve in {project:${task.projectId}}, so may ${signal === 'openPr' ? 'open it' : 'confirm it'} for those it waits on`));
  return refuse([...standIn, named],
    asked.length ? 'this is waiting on {grantors}; only they can answer it' : 'this workflow confirmation step is assigned to someone else');
}

/** Whether a decision on a task's wait was allowed only as a maintainer (the wait names someone else). */
export const confirmedAsMaintainer = (decision: Decision): boolean =>
  decision.allow && decision.reasons.some((reason) => reason.rule === 'confirmation.maintainer' && reason.ok);

async function confirmation(engine: AuthorizationEngine, principal: Principal, action: DecideConfirmation): Promise<Decision> {
  const store = engine.store!;
  const task = await store.getTask(action.request.taskId);
  if (!task) return refused([step('confirmation.task', false, 'no such task')], { text: 'a task waiting on a person' });
  const { token } = principal;
  const scope = { projectId: task.projectId, taskId: task.id };
  const agent = token.kind === 'agent'
    ? { ...(principal.taskId ? { taskId: principal.taskId } : {}), reviewer: await may(engine, principal, 'review:approve', scope) }
    : undefined;
  const signals = await may(engine, principal, 'task:signal', scope);
  // A person's own browser, never an agent acting for them: its review:approve, however held. A token reaches here only
  // for a Review of a task it created (presence.ts confirmsOwnTask): it confirms where its person is asked, never by rank.
  const maintains = !agent && principal.kind === 'person' && !!principal.decides && await may(engine, principal, 'review:approve', scope);
  const shown = action.request.waitingFor ? { ...task, lastView: { ...task.lastView!, waitingFor: action.request.waitingFor } } : task;
  const organizationId = action.organizationId;
  const decision = await judgeConfirmation(store, shown, { signals, ...(token.humanSubject?.userId ? { person: token.humanSubject.userId } : {}),
    ...(maintains ? { maintains } : {}), ...(agent ? { agent } : {}) },
  action.signal ?? 'confirm', (principals) => engine.names(principals),
  () => engine.holders(organizationId, [{ capabilities: ['review:approve'], projectId: task.projectId }]));
  // The credential that created it, confirming its own Review (presence.ts confirmsOwnTask): say so in the why.
  if (decision.allow && principal.kind === 'person' && !principal.decides && task.createdVia && 'grantId' in task.createdVia)
    return { ...decision, reasons: [step('confirmation.creator', true, `{task:${task.id}} was created through ${task.createdVia.name || 'this sign-in'}, which confirms its own Review`), ...decision.reasons] };
  return decision;
}

export const decideRequestRule: Rule<DecideRequest | { type: string; kind: 'decide-request' }> = async (engine, principal, action) => {
  if (!engine.store) throw new Error('deciding a request needs the store');
  switch (action.type) {
    case 'credential': return credential(engine, principal, action as DecideCredential);
    case 'spend': return spend(engine, principal, action as DecideSpend);
    case 'connection': return connection(engine, principal, action as DecideConnection);
    case 'elicitation': return elicitation(engine, principal, action as DecideElicitation);
    case 'confirmation': return confirmation(engine, principal, action as DecideConfirmation);
    case 'repository-access': {
      const { request } = action as DecideRepositoryAccess;
      const person = principal.kind === 'person' ? principal.person : undefined;
      const admins = request.approvers.map((approver) => `user:${approver.userId}`);
      return person && request.approvers.some((approver) => approver.userId === person)
        ? allowed(step('github.admin', true, `{user:${person}} administers the repository on GitHub`))
        : refused([step('github.admin', false, 'only the repository\'s GitHub admins decide it')], { text: 'a GitHub admin of the repository' },
          admins, await engine.names(admins));
    }
    default: {
      const external = engine.requestRule(action.type);
      if (!external) throw new Error(`no rule for ${action.type} requests`);
      return external(engine, principal, action, { scope: {} });
    }
  }
};
