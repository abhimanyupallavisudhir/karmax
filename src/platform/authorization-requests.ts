import type { AuthorizationSelection } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { newId } from '../util/id.js';
import type { Capability } from './capabilities.js';
import { ConflictError } from './errors.js';
import type { PermissionAsk } from '../domain/permission-ask.js';
import type { AuthorizerRoute } from '../domain/task-authorizer.js';

export type AuthorizationRequestTarget =
  { kind: 'task'; taskId: string; /** One of the task's agents other than the
       * main one (`responder`, `confirm-2`, `agent-3`); absent ⇒ the task's own. */
      participant?: string; queueAfterApproval?: boolean };

export interface AuthorizationRequest {
  id: string;
  type: 'authorization';
  organizationId: string;
  projectId: string;
  target: AuthorizationRequestTarget;
  authorization: AuthorizationSelection;
  /** Vault credentials to add to the target on approval. */
  credentialGrants?: Capability[];
  /** Complete requested ceiling, snapshotted for recipient eligibility and the
   * approval check. The selection is still re-evaluated when approved. */
  capabilities: Capability[];
  missingCapabilities: Capability[];
  audience: string[];
  /** Whom it was told to. Who may decide is whoever could grant it all
   * (KarmaxApi.assertMayDecideAuthorization, task #1093). */
  recipients: string[];
  avatarRecipients?: string[];
  /** How the task's Authorizer field routed it (wiki features/task-authorizer). */
  authorizerRoute?: AuthorizerRoute;
  reason: string;
  /** The authority it was asked with: for a task's agent, whoever it acts for. */
  requestedBy: string;
  /** Who asked (decidingPrincipal): a task's agent as itself. Absent on
   * requests made before 2026-12-01. */
  askedBy?: string;
  status: 'pending' | 'granted' | 'denied' | 'withdrawn';
  claim?: { id: string; action: 'approve' | 'deny'; by: string; at: number };
  dismissed?: { by: string; at: number };
  resolution?: { action: 'approve' | 'deny'; by: string; at: number };
  /** Settled without a decision: someone ran the task with authority they chose. */
  withdrawn?: { by: string; at: number; reason: string };
  createdAt: number;
  /** Whether the reader may approve or deny it now, else whom it waits on in
   * words (KarmaxApi.authorizationDecisionView); projected, never persisted. */
  mayApprove?: boolean;
  mayDeny?: boolean;
  waitingOn?: string;
  /** What it grants, in words, and the task whose agent asked as the words
   * name it, for a link (KarmaxApi.authorizationAskOf); projected, never persisted. */
  ask?: Pick<PermissionAsk, 'question' | 'detail'> & { asker?: { taskId: string; label: string } };
}

const key = (organizationId: string) => `authorization:requests:${organizationId}`;

/** Durable approval requests for delegating a job-shaped authorization package.
 * Unlike agent permission requests these never elevate the requester: approval
 * is applied directly to the named task. */
export class AuthorizationRequests {
  constructor(private store: Pick<Store, 'transaction' | 'kvGet' | 'kvSet' | 'appendAudit'> & Partial<Pick<Store, 'lock'>>,
    private organizationId: string) {}

  /** The organization's requests are one kv value, rewritten under its lock. */
  private async locked(): Promise<void> { await this.store.lock?.(`kv:${key(this.organizationId)}`); }

  async requests(filter: { status?: AuthorizationRequest['status']; taskId?: string } = {}): Promise<AuthorizationRequest[]> {
    // A failed read throws, as every other request reader's does: it is not "nothing asked"
    // (task_needs would clear the task and drop its approvers' rows). Only an unreadable value reads as none.
    const raw = (await this.store.kvGet(key(this.organizationId)));
    let all: AuthorizationRequest[] = [];
    try { all = raw ? JSON.parse(raw) : []; } catch { all = []; }
    return all.filter((request) => (!filter.status || request.status === filter.status)
      && (!filter.taskId || request.target.taskId === filter.taskId));
  }

  async request(input: Omit<AuthorizationRequest, 'id' | 'type' | 'organizationId' | 'status' | 'createdAt' | 'claim'>): Promise<AuthorizationRequest> {
    return this.store.transaction(async () => {
    await this.locked();
    const audience = [...new Set(input.audience.map(String).map((value) => value.trim()).filter(Boolean))];
    const recipients = [...new Set(input.recipients.map(String).filter(Boolean))];
    const avatarRecipients = [...new Set((input.avatarRecipients ?? []).map(String).filter(Boolean))];
    if (!audience.length || (!recipients.length && !avatarRecipients.length))
      throw new Error('choose at least one eligible person, team, or Authorizer');
    const all = (await this.requests());
    const keyOf = (target: AuthorizationRequestTarget) => `task:${target.taskId}${target.participant ? `#${target.participant}` : ''}`;
    const existing = all.find((request) => request.status === 'pending' && keyOf(request.target) === keyOf(input.target));
    if (existing) return existing;
    const request: AuthorizationRequest = {
      ...input,
      id: newId('areq'), type: 'authorization', organizationId: this.organizationId,
      audience, recipients, ...(avatarRecipients.length ? { avatarRecipients } : {}),
      status: 'pending', createdAt: Date.now(),
    };
    (await this.save([...all, request]));
    (await this.store.appendAudit({
      principalId: input.requestedBy,
      action: 'authorization.requested',
      scopeKey: `project:${input.projectId}`,
      detail: { requestId: request.id, target: request.target, authorization: request.authorization,
        missingCapabilities: request.missingCapabilities, audience, recipients, avatarRecipients },
    }));
    return request;

    });
  }

  /** Record that a request was approved at once under a person's "Approve all I hold". */
  async markAuto(id: string, auto: NonNullable<AuthorizerRoute['auto']>): Promise<void> {
    return this.store.transaction(async () => {
      await this.locked();
      const all = await this.requests();
      const request = all.find((candidate) => candidate.id === id);
      if (!request) return;
      request.authorizerRoute = { ...(request.authorizerRoute ?? { field: [], asked: [`user:${auto.userId}`] }), auto };
      await this.save(all);
    });
  }

  /** Keep the claim until completion: applying a grant can cross service
   * boundaries, so expiring it could admit a conflicting decision mid-apply. */
  async claim(id: string, action: 'approve' | 'deny', by: string): Promise<string> {
    return this.store.transaction(async () => {
    await this.locked();
      const all = await this.requests();
      const request = all.find((candidate) => candidate.id === id);
      if (!request) throw new Error(`no authorization request ${id}`);
      if (request.status !== 'pending') throw new ConflictError(`request ${id} is already ${request.status}`);
      if (request.claim) throw new Error('authorization request decision is already in progress');
      request.claim = { id: newId('claim'), action, by, at: Date.now() };
      await this.save(all);
      return request.claim.id;
    });
  }

  async resolve(id: string, action: 'approve' | 'deny', by: string, claimId?: string): Promise<AuthorizationRequest> {
    return this.store.transaction(async () => {
    await this.locked();
    const all = (await this.requests());
    const request = all.find((candidate) => candidate.id === id);
    if (!request) throw new Error(`no authorization request ${id}`);
    if (request.status !== 'pending') throw new ConflictError(`request ${id} is already ${request.status}`);
    if (request.claim && (request.claim.id !== claimId || request.claim.action !== action || request.claim.by !== by))
      throw new Error('authorization request decision is already in progress');
    if (claimId && !request.claim) throw new Error('authorization request decision claim is no longer active');
    delete request.claim;
    request.status = action === 'approve' ? 'granted' : 'denied';
    request.resolution = { action, by, at: Date.now() };
    (await this.save(all));
    (await this.store.appendAudit({
      principalId: by,
      action: 'authorization.request.resolved',
      scopeKey: `project:${request.projectId}`,
      detail: { requestId: request.id, target: request.target, authorization: request.authorization, action },
    }));
    return request;

    });
  }

  async dismiss(id: string, by: string): Promise<AuthorizationRequest> {
    return this.store.transaction(async () => {
    await this.locked();
    const all = (await this.requests());
    const request = all.find((candidate) => candidate.id === id);
    if (!request) throw new Error(`no authorization request ${id}`);
    if (request.status !== 'pending') throw new ConflictError(`request ${id} is already ${request.status}`);
    if (request.claim) throw new Error('authorization request decision is already in progress');
    request.dismissed ??= { by, at: Date.now() };
    (await this.save(all));
    (await this.store.appendAudit({ principalId: by, action: 'authorization.request.dismissed',
      scopeKey: `project:${request.projectId}`, detail: { requestId: id } }));
    return request;

    });
  }

  /** Ask more people: the summon an Authorizer's undecided call leaves it to
   * (KarmaxApi.settleAvatarCalls). Undefined when it no longer waits. */
  async addRecipients(id: string, audience: string[], recipients: string[]): Promise<AuthorizationRequest | undefined> {
    return this.store.transaction(async () => {
      await this.locked();
      const all = (await this.requests());
      const request = all.find((candidate) => candidate.id === id);
      if (!request || request.status !== 'pending' || request.dismissed) return undefined;
      request.audience = [...new Set([...request.audience, ...audience])];
      request.recipients = [...new Set([...request.recipients, ...recipients])];
      (await this.save(all));
      (await this.store.appendAudit({ principalId: 'system:avatar-call', action: 'authorization.request.rerouted',
        scopeKey: `project:${request.projectId}`, detail: { requestId: id, audience, recipients } }));
      return request;
    });
  }

  /** Withdraw a request nobody needs to decide any more. One being decided is
   * left to finish: returns undefined then, and when it was already settled. */
  async withdraw(id: string, by: string, reason: string): Promise<AuthorizationRequest | undefined> {
    return this.store.transaction(async () => {
      await this.locked();
      const all = (await this.requests());
      const request = all.find((candidate) => candidate.id === id);
      if (!request || request.status !== 'pending' || request.claim) return undefined;
      request.status = 'withdrawn';
      request.withdrawn = { by, at: Date.now(), reason };
      (await this.save(all));
      (await this.store.appendAudit({ principalId: by, action: 'authorization.request.withdrawn',
        scopeKey: `project:${request.projectId}`, detail: { requestId: id, target: request.target, reason } }));
      return request;
    });
  }

  /** Ignore every request for a task still asking, as `dismiss` does one: the
   *  task settled, so no decision can reach it. One being decided is left to finish. */
  async ignoreTaskRequests(taskId: string, by: string): Promise<AuthorizationRequest[]> {
    return this.store.transaction(async () => {
      await this.locked();
      const all = (await this.requests());
      const ignored = all.filter((request) => request.status === 'pending' && !request.dismissed && !request.claim
        && request.target.kind === 'task' && request.target.taskId === taskId);
      if (!ignored.length) return [];
      for (const request of ignored) request.dismissed = { by, at: Date.now() };
      (await this.save(all));
      for (const request of ignored)
        (await this.store.appendAudit({ principalId: by, action: 'authorization.request.dismissed',
          scopeKey: `project:${request.projectId}`, detail: { requestId: request.id } }));
      return ignored;
    });
  }

  private async save(requests: AuthorizationRequest[]): Promise<void> {
    (await this.store.kvSet(key(this.organizationId), JSON.stringify(requests)));
  }
}
