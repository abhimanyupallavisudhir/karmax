import type { Repository } from '../domain/types.js';
import type { AuthorizerRoute } from '../domain/task-authorizer.js';
import type { Store } from '../store/db.js';
import type { GitHubAppService } from './github-app.js';
import { autoApproverOf, noteAutoApproval, type AutoApprovalStore } from '../platform/task-authorizer.js';
import { newId } from '../util/id.js';

/**
 * Asking for GitHub access to a repository a task's creator cannot see.
 *
 * Pull requests are opened as the task's creator, so the work stays theirs on
 * GitHub. When GitHub hides the repository from them, the people who can fix it
 * are the repository's GitHub admins: tavya asks those who are members of the
 * organization, and an approval adds the creator as a collaborator through the
 * App, accepts the invitation as them and retries the task. A tavya role alone
 * never grants GitHub access: the approver must be an admin on GitHub, checked
 * again when they decide.
 *
 * A task's Authorizer who turned on "Approve all I hold" (wiki
 * features/task-authorizer) approves a new request at once, when the task acts
 * for them and GitHub says, at that moment, that they administer the
 * repository: the same decision as their click, through the same check, and
 * only that. Anything else — not an admin, no linked GitHub account, GitHub
 * unreachable — leaves the request to people, as before. It never denies.
 */

export interface RepositoryAccessRequest {
  id: string;
  type: 'repository-access';
  organizationId: string;
  taskId: string;
  projectId: string;
  repositoryId: string;
  slug: string;
  /** The person who needs access, and the GitHub account they act through. */
  userId: string;
  accountId?: string;
  login: string;
  role: 'push';
  /** The repository's GitHub admins among the organization's members. */
  approvers: Array<{ userId: string; login: string }>;
  recipients: string[];
  /** `revoked`: an automatic approval taken back (POST /api/auto-approvals/:id/revoke). */
  status: 'pending' | 'granted' | 'denied' | 'withdrawn' | 'revoked';
  /** Ignored: it notifies nobody, and stays decidable from the task's Approval requests. */
  dismissed?: { by: string; at: number };
  resolution?: { action: 'approve' | 'deny'; by: string; at: number;
    /** GitHub's invitation when approving invited them rather than adding them (withdrawn by a revoke). */
    invitationId?: number };
  /** Approved at once under its Authorizer's "Approve all I hold" (`auto`), as the request's card shows it. */
  authorizerRoute?: AuthorizerRoute;
  createdAt: number;
  /** Projected for display, never persisted. */
  task?: { id: string; num?: number; title: string; projectId: string };
}

type AccessApp = Pick<GitHubAppService, 'listUserAccounts' | 'repositoryCollaborators' | 'addRepositoryCollaborator'
  | 'acceptRepositoryInvitation'> & Partial<Pick<GitHubAppService, 'removeRepositoryCollaborator'>>;

const prefix = (organizationId: string, taskId?: string) =>
  `repository-access:request:${organizationId}:${taskId === undefined ? '' : `${taskId}:`}`;
const keyOf = (request: Pick<RepositoryAccessRequest, 'organizationId' | 'taskId' | 'id'>) =>
  `${prefix(request.organizationId, request.taskId)}${request.id}`;

/** One request of an organization's, by its id (the gateway scopes a decision by it: wiki features/permission-engine § A decision's scope). */
export async function repositoryAccessRequest(store: Pick<Store, 'kvEntries'>, organizationId: string, id: string): Promise<RepositoryAccessRequest | undefined> {
  for (const { key, value } of await store.kvEntries(prefix(organizationId))) {
    if (!key.endsWith(`:${id}`)) continue;
    try { return JSON.parse(value) as RepositoryAccessRequest; } catch { return undefined; }
  }
  return undefined;
}

/** A task's pending requests (to one repository), withdrawn once no decision
 * could matter: the task is done or cancelled, or the access arrived without one. */
export async function withdrawRepositoryAccessRequests(store: Pick<Store, 'transaction' | 'lock' | 'kvGet' | 'kvSet' | 'kvEntries'>,
  organizationId: string, taskId: string, repositoryId?: string): Promise<RepositoryAccessRequest[]> {
  const withdrawn: RepositoryAccessRequest[] = [];
  for (const { key } of await store.kvEntries(prefix(organizationId, taskId))) {
    const request = await store.transaction(async () => {
      await store.lock(`kv:${key}`);
      const current = JSON.parse((await store.kvGet(key)) ?? 'null') as RepositoryAccessRequest | null;
      if (current?.status !== 'pending' || (repositoryId && current.repositoryId !== repositoryId)) return undefined;
      const next: RepositoryAccessRequest = { ...current, status: 'withdrawn' };
      await store.kvSet(key, JSON.stringify(next));
      return next;
    });
    if (request) withdrawn.push(request);
  }
  return withdrawn;
}

/** One task's requests, every state (its to-do list's "You" items, src/platform/task-asks.ts). */
export async function taskRepositoryAccessRequests(store: Pick<Store, 'kvEntries'>, organizationId: string, taskId: string): Promise<RepositoryAccessRequest[]> {
  return (await store.kvEntries(prefix(organizationId, taskId))).flatMap(({ value }) => {
    try { return [JSON.parse(value) as RepositoryAccessRequest]; } catch { return []; }
  });
}

/** Tasks a pending request still asks someone about, in one organization. */
export async function tasksWithPendingRepositoryAccess(store: Pick<Store, 'kvEntries'>, organizationId: string): Promise<string[]> {
  return (await store.kvEntries(prefix(organizationId))).flatMap(({ value }) => {
    try {
      const request = JSON.parse(value) as RepositoryAccessRequest;
      return request.status === 'pending' && !request.dismissed ? [request.taskId] : [];
    } catch { return []; }
  });
}

export class RepositoryAccessRequests {
  constructor(private deps: {
    store: Pick<Store, 'transaction' | 'lock' | 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'appendEvent' | 'getTask' | 'getProject'
      | 'getRepository' | 'listOrganizationMemberships'> & AutoApprovalStore;
    githubApp: AccessApp;
    /** Run the task's failed stage again (its Retry). */
    retry?: (taskId: string) => Promise<unknown>;
    emit?: (event: { taskId: string; type: string; ts: number; payload: Record<string, unknown>; seq: number }) => void;
  }) {}

  /** The repository's GitHub admins who are members of the organization, as GitHub says now. */
  async approvers(repository: Repository, except?: string): Promise<Array<{ userId: string; login: string }>> {
    const admins = new Set((await this.deps.githubApp.repositoryCollaborators(repository))
      .filter((collaborator) => collaborator.role === 'admin').map((collaborator) => collaborator.login.toLowerCase()));
    const found: Array<{ userId: string; login: string }> = [];
    for (const member of await this.deps.store.listOrganizationMemberships(repository.organizationId)) {
      if (member.userId === except) continue;
      const account = (await this.deps.githubApp.listUserAccounts(member.userId).catch(() => []))
        .find((candidate) => admins.has(candidate.login.toLowerCase()));
      if (account) found.push({ userId: member.userId, login: account.login });
    }
    return found;
  }

  /**
   * Routing decides who is told, not who may decide (task #1093): an admin of
   * the repository on GitHub, as GitHub says now, decides — told or not. The
   * refusal names who can.
   */
  private async assertMayDecide(request: RepositoryAccessRequest, userId: string): Promise<void> {
    const repository = await this.deps.store.getRepository(request.repositoryId);
    if (!repository) throw new AccessRequestError(404, `repository ${request.slug} is no longer connected`);
    const admins = await this.approvers(repository);
    if (admins.some((approver) => approver.userId === userId)) return;
    const names = admins.map((approver) => approver.login);
    const who = names.length <= 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
    throw new AccessRequestError(403, `Only an admin of ${request.slug} on GitHub can decide this${who ? `: ${who}` : ''}.`);
  }

  async requests(organizationId: string, filter: { taskId?: string; status?: RepositoryAccessRequest['status'] } = {}): Promise<RepositoryAccessRequest[]> {
    const entries = await this.deps.store.kvEntries(prefix(organizationId, filter.taskId));
    return entries.flatMap(({ value }) => {
      try { return [JSON.parse(value) as RepositoryAccessRequest]; } catch { return []; }
    }).filter((request) => !filter.status || request.status === filter.status)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Ask the repository's admins to give `login` access, once per task and repository. */
  async request(input: { taskId: string; repository: Repository; userId: string; accountId?: string; login: string }):
  Promise<RepositoryAccessRequest | undefined> {
    const task = await this.deps.store.getTask(input.taskId);
    if (!task) return undefined;
    const organizationId = input.repository.organizationId;
    const pending = (await this.requests(organizationId, { taskId: task.id, status: 'pending' }))
      .find((request) => request.repositoryId === input.repository.id && request.login.toLowerCase() === input.login.toLowerCase());
    if (pending) return pending;
    // The repository's admins as GitHub lists them now; the person needing access is not asked about it.
    const admins = await this.approvers(input.repository);
    const approvers = admins.filter((approver) => approver.userId !== input.userId);
    // The task's person's Lending row (wiki features/autonomy § Lending), when it lends at once now and they administer the repository.
    const auto = await autoApproverOf(this.deps.store, task, organizationId, { surface: 'repository',
      what: `Give ${input.login} push access to ${input.repository.owner}/${input.repository.name}` }).catch(() => undefined);
    const autoApprover = auto && admins.some((admin) => admin.userId === auto.userId) ? auto : undefined;
    if (!approvers.length && !autoApprover) return undefined;
    const request: RepositoryAccessRequest = {
      id: newId('repoaccess'), type: 'repository-access', organizationId, taskId: task.id, projectId: task.projectId,
      repositoryId: input.repository.id, slug: `${input.repository.owner}/${input.repository.name}`,
      userId: input.userId, ...(input.accountId ? { accountId: input.accountId } : {}), login: input.login, role: 'push',
      approvers, recipients: [...new Set(approvers.map((approver) => approver.userId))], status: 'pending', createdAt: Date.now(),
    };
    await this.deps.store.kvSet(keyOf(request), JSON.stringify(request));
    if (autoApprover) {
      // Quiet: nobody is told of a request approved at once.
      const approved = await this.approveAutomatically(request, autoApprover);
      if (approved) return approved;
      // Nobody else to ask: exactly as without the opt-in, there is no request.
      if (!approvers.length) {
        await this.deps.store.kvDelete(keyOf(request));
        return undefined;
      }
    }
    // The task's person among its admins, whose Lending asks: the one ask card, with its “Always ▾” (wiki features/autonomy § Cards).
    const person = await this.deps.store.taskPersonUserId(task.id).catch(() => undefined);
    if (person && approvers.some((approver) => approver.userId === person)) {
      const { lendingVerdict } = await import('../platform/task-authorizer.js');
      const { keepLendingCard } = await import('../platform/autonomy/cards.js');
      const verdict = await lendingVerdict(this.deps.store as never, task, person, organizationId,
        { surface: 'repository', what: `Give ${input.login} push access to ${input.repository.owner}/${input.repository.name}` }).catch(() => undefined);
      if (verdict?.verdict === 'ask') await keepLendingCard(this.deps.store, 'repository', request.id, { verdict, action: { kind: 'lend' } }, person);
    }
    await this.record(task.id, 'repository-access.approval-requested', {
      requestId: request.id, slug: request.slug, login: request.login, recipients: request.recipients, urgency: 'high',
    });
    return request;
  }

  /** Ignore a request: no more notifications; it can still be decided. */
  async dismiss(input: { organizationId: string; requestId: string; userId: string }): Promise<RepositoryAccessRequest> {
    const found = (await this.requests(input.organizationId)).find((request) => request.id === input.requestId);
    if (!found) throw new AccessRequestError(404, `no GitHub access request ${input.requestId}`);
    // Those told may ignore it, and so may anyone who could decide it.
    if (!found.recipients.includes(input.userId)) await this.assertMayDecide(found, input.userId);
    const key = keyOf(found);
    const dismissed = await this.deps.store.transaction(async () => {
      await this.deps.store.lock(`kv:${key}`);
      const current = JSON.parse((await this.deps.store.kvGet(key)) ?? 'null') as RepositoryAccessRequest | null;
      if (!current || current.status !== 'pending') return undefined;
      const next: RepositoryAccessRequest = { ...current, dismissed: current.dismissed ?? { by: `user:${input.userId}`, at: Date.now() } };
      await this.deps.store.kvSet(key, JSON.stringify(next));
      return next;
    });
    if (!dismissed) throw new AccessRequestError(409, `GitHub access request ${found.id} is already ${found.status}`);
    await this.record(dismissed.taskId, 'repository-access.approval-dismissed', { requestId: dismissed.id });
    return dismissed;
  }

  /** An approver's decision. Approval gives access at once and retries the task. */
  async resolve(input: { organizationId: string; requestId: string; userId: string; action: 'approve' | 'deny' }):
  Promise<RepositoryAccessRequest & { retried: boolean }> {
    return this.decide({ organizationId: input.organizationId, requestId: input.requestId, userId: input.userId, action: input.action });
  }

  /**
   * Approve a new request at once as `approver.userId` under their "Approve all
   * I hold": decided exactly as their click (`decide`), so GitHub is asked at
   * that moment whether they administer the repository, and the request's own
   * role is added, never more. Marked automatic on the request, audited under
   * them and listed for them with a Revoke. Undefined when it did not approve
   * (the request then goes to people as any request does).
   */
  private async approveAutomatically(request: RepositoryAccessRequest, approver: { userId: string; field: string[] }):
  Promise<RepositoryAccessRequest | undefined> {
    // The approval itself: their Lending row's one decide() of it (logged, counted), re-read now.
    const task = await this.deps.store.getTask(request.taskId);
    const { autoApprovalApplies, lendingNotDone } = await import('../platform/task-authorizer.js');
    const ask = { surface: 'repository' as const, what: `Give ${request.login} push access to ${request.slug}`, id: request.id };
    if (!task || !(await autoApprovalApplies(this.deps.store as never, task, approver.userId, request.organizationId, ask, { approving: true }).catch(() => false))) return undefined;
    const at = Date.now();
    const auto: AuthorizerRoute = { field: approver.field, asked: [`user:${approver.userId}`], auto: { userId: approver.userId, at } };
    const approved = await this.decide({ organizationId: request.organizationId, requestId: request.id, userId: approver.userId,
      action: 'approve' }, auto).catch(() => undefined);
    // (GitHub said no, or they no longer administer it: their log says the approval did not go through.)
    if (!approved) { await lendingNotDone(this.deps.store as never, task, approver.userId, request.organizationId, ask).catch(() => undefined); return undefined; }
    await noteAutoApproval(this.deps.store, { kind: 'repository-access', requestId: request.id, taskId: request.taskId,
      projectId: request.projectId, organizationId: request.organizationId, userId: approver.userId, at,
      what: `GitHub write access to ${request.slug} for ${request.login}` });
    const { retried: _retried, ...rest } = approved;
    return rest;
  }

  private async decide(input: { organizationId: string; requestId: string; userId: string; action: 'approve' | 'deny' },
    auto?: AuthorizerRoute): Promise<RepositoryAccessRequest & { retried: boolean }> {
    const found = (await this.requests(input.organizationId)).find((request) => request.id === input.requestId);
    if (!found) throw new AccessRequestError(404, `no GitHub access request ${input.requestId}`);
    // Decided already: that is the answer, before whether this caller could have.
    if (found.status !== 'pending') throw new AccessRequestError(409, `GitHub access request ${found.id} is already ${found.status}`);
    // Who may decide is whoever is an admin of it on GitHub now, whoever was told (task #1093).
    await this.assertMayDecide(found, input.userId);
    const key = keyOf(found);
    // One decision per request, on any gateway replica.
    const claimed = await this.deps.store.transaction(async () => {
      await this.deps.store.lock(`kv:${key}`);
      const current = JSON.parse((await this.deps.store.kvGet(key)) ?? 'null') as RepositoryAccessRequest | null;
      if (!current || current.status !== 'pending') return undefined;
      const deciding = { ...current, status: input.action === 'approve' ? 'granted' : 'denied',
        resolution: { action: input.action, by: input.userId, at: Date.now() }, ...(auto ? { authorizerRoute: auto } : {}) } as RepositoryAccessRequest;
      await this.deps.store.kvSet(key, JSON.stringify(deciding));
      return { current, deciding };
    });
    if (!claimed) throw new AccessRequestError(409, `GitHub access request ${found.id} is already ${found.status}`);
    const { current } = claimed;
    let { deciding } = claimed;
    if (input.action === 'approve') {
      try {
        const repository = await this.deps.store.getRepository(current.repositoryId);
        if (!repository) throw new AccessRequestError(404, `repository ${current.slug} is no longer connected`);
        const added = await this.deps.githubApp.addRepositoryCollaborator(repository, current.login, current.role);
        if (added.invitationId !== undefined) {
          deciding = { ...deciding, resolution: { ...deciding.resolution!, invitationId: added.invitationId } };
          await this.deps.store.kvSet(key, JSON.stringify(deciding));
        }
        // Accepting as them makes access immediate; if GitHub refuses, the next
        // pull request accepts the pending invitation itself (openPr).
        if (added.invitationId !== undefined && current.accountId)
          await this.deps.githubApp.acceptRepositoryInvitation(current.userId, current.accountId, added.invitationId).catch(() => undefined);
      } catch (error) {
        await this.deps.store.kvSet(key, JSON.stringify(current));
        throw error;
      }
    }
    await this.record(current.taskId, 'repository-access.approval-resolved', {
      requestId: current.id, action: input.action, by: input.userId, slug: current.slug, login: current.login,
      ...(auto ? { automatic: true } : {}),
    });
    // Approved automatically, it is the opening pull request's own step that asked: it carries on, nothing failed to retry.
    const retried = input.action === 'approve' && !auto && this.deps.retry
      ? await this.deps.retry(current.taskId).then(() => true, () => false) : false;
    return { ...deciding, retried };
  }

  /**
   * Take back what an automatic approval gave (KarmaxApi.revokeAutoApproval):
   * the collaborator it added leaves the repository, or its invitation is
   * withdrawn, unless tavya gives them that access another way (a project's
   * mirrored access, `stillGiven`) or someone changed their role since. The
   * request becomes `revoked`; its card shows it.
   */
  async revokeAutomatic(input: { organizationId: string; requestId: string; by: string; at: number;
    stillGiven?: (repositoryId: string, login: string) => Promise<boolean> }): Promise<RepositoryAccessRequest> {
    const found = (await this.requests(input.organizationId)).find((request) => request.id === input.requestId);
    if (!found) throw new AccessRequestError(404, `no GitHub access request ${input.requestId}`);
    if (found.status !== 'granted' || !found.authorizerRoute?.auto) return found;
    const repository = await this.deps.store.getRepository(found.repositoryId);
    if (repository && this.deps.githubApp.removeRepositoryCollaborator && !(await input.stillGiven?.(repository.id, found.login))) {
      const login = found.login.toLowerCase();
      const role = (await this.deps.githubApp.repositoryCollaborators(repository))
        .find((collaborator) => collaborator.login.toLowerCase() === login)?.role;
      if (role === found.role) await this.deps.githubApp.removeRepositoryCollaborator(repository, found.login);
      else if (!role && found.resolution?.invitationId !== undefined)
        await this.deps.githubApp.removeRepositoryCollaborator(repository, found.login, found.resolution.invitationId).catch(() => undefined);
    }
    const key = keyOf(found);
    return this.deps.store.transaction(async () => {
      await this.deps.store.lock(`kv:${key}`);
      const current = JSON.parse((await this.deps.store.kvGet(key)) ?? 'null') as RepositoryAccessRequest | null;
      if (!current?.authorizerRoute?.auto) return found;
      const next: RepositoryAccessRequest = { ...current, status: 'revoked',
        authorizerRoute: { ...current.authorizerRoute, auto: { ...current.authorizerRoute.auto, revoked: { by: input.by, at: input.at } } } };
      await this.deps.store.kvSet(key, JSON.stringify(next));
      return next;
    });
  }

  private async record(taskId: string, type: string, payload: Record<string, unknown>): Promise<void> {
    const event = { taskId, type, ts: Date.now(), payload };
    const seq = await this.deps.store.appendEvent(event);
    this.deps.emit?.({ ...event, seq });
  }
}

export class AccessRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'AccessRequestError';
  }
}
