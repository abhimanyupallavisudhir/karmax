/**
 * Who may approve, deny or ignore a request (SPEC §8.2 "Who is asked",
 * wiki features/personal-items § Who decides): one rule per kind, used by the
 * route that takes the decision *and* by every view that shows its buttons
 * (`mayApprove`, `mayDeny`, `waitingOn`, a to-do item's `mayDecide` and
 * Ignore), so what is shown and what works cannot disagree.
 *
 * Kinds judged here: a vault credential, a spend, and a task's app account
 * (a person's own account offered to it, or a new connection it asked for).
 * Permission and authorization requests need the task-grant machinery of the
 * API; it registers their rules (`KarmaxApi.registerRequestRules`) under the
 * same action kind, so they are dispatched and explained the same way.
 */
import type { CredentialAccessRequest, VaultItem } from '../../../autonomy/vault-items.js';
import { normalizeSharing, sharingShows, type PersonalSharing } from '../../../domain/personal-items.js';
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
export interface SpendCard { scope: string; scopeId?: string; label: string; sharing?: unknown }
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

export type DecideRequest = DecideCredential | DecideSpend | DecideConnection | DecideRepositoryAccess;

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
    const decided = await personal(engine, principal, owner, organizationId, itemLabel(ownItem, principal));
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

/** A spend: a person's card is its owner's (or their authorized agent's) alone; an organization's or project's, payment:write there. */
async function spend(engine: AuthorizationEngine, principal: Principal, action: DecideSpend): Promise<Decision> {
  const { request, card, organizationId, verb } = action;
  const owner = card?.scope === 'user' ? card.scopeId : undefined;
  if (owner) {
    const decided = await personal(engine, principal, owner, organizationId, card!.label, normalizeSharing(card!.sharing).decides === 'avatar', 'payments on');
    if (decided.allow) return decided;
    if (verb === 'deny' && await parentOf(engine, principal, request.taskId))
      return allowed(step('request.parent', true, `{task:${principal.taskId}} is the asking task's parent, which may decline it`));
    return { ...decided, whoCanGrant: [`user:${owner}`] };
  }
  const projectId = request.projectId ?? await engine.store?.taskProjectIdAsync(request.taskId);
  const held = await may(engine, principal, 'payment:write', { organizationId, ...(projectId ? { projectId } : {}), taskId: request.taskId });
  return held ? allowed(step('capability', true, `payment:write is held in {project:${projectId}}`))
    : engine.withGrantors(refused([step('capability', false, `payment:write is not held in {project:${projectId}}`)], { capability: 'payment:write', text: 'payment:write' }),
      () => engine.holders(organizationId, [{ capabilities: ['payment:write'], ...(projectId ? { projectId } : {}) }]));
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
      // Their authorized agent decides only what the request asks of them, as their sharing lets it, and only while they show it to the asking task's person.
      const asker = request.taskId ? await engine.store?.taskPersonUserId(request.taskId) : undefined;
      const fits = !!request.offers?.includes(account.id) && normalizeSharing(sharing).decides === 'avatar'
        && sharingShows(normalizeSharing(sharing), account.ownerId, asker ?? undefined);
      if (!fits) return refused([...decided.reasons, step('owner.avatar.allowed', false, `its owner's sharing doesn't let their authorized agent decide this`)],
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
  // or a maintainer of its project — an autonomous project's authorized agent among them.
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

export const decideRequestRule: Rule<DecideRequest | { type: string; kind: 'decide-request' }> = async (engine, principal, action) => {
  if (!engine.store) throw new Error('deciding a request needs the store');
  switch (action.type) {
    case 'credential': return credential(engine, principal, action as DecideCredential);
    case 'spend': return spend(engine, principal, action as DecideSpend);
    case 'connection': return connection(engine, principal, action as DecideConnection);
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
