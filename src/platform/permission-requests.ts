import type { PermissionAsk } from '../domain/permission-ask.js';
import type { AuthorizationSelection } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { newId } from '../util/id.js';
import { CAPABILITIES, type Capability } from './capabilities.js';
import type { DecisionMaker } from './decision-maker.js';
import { ConflictError } from './errors.js';
import type { Via } from './sub-task-asks.js';
import { approvalHolds, type Approval, type ApprovalPlace } from './approvals.js';
import type { AuthorizerRoute } from '../domain/task-authorizer.js';

export interface PermissionRequest {
  id: string;
  type: 'permission';
  taskId: string;
  projectId: string;
  role: string;
  capabilities: Capability[];
  /** Additive task scope change; approval also revalidates the existing grant. */
  projectIds?: string[];
  baseAuthorization?: AuthorizationSelection;
  audience: string[];
  /** The people told of it, materialized at request time. Routing decides who
   * is told, not who may decide: anyone whose authority covers it may
   * (KarmaxApi.assertMayDecidePermission, task #1093), and those told may
   * always deny or ignore it. */
  recipients: string[];
  /** Avatar principals selected at request time. Kept separate from human ids
   * so the inbox never attempts to materialize an Avatar as a user. */
  avatarRecipients?: string[];
  /** Tasks the requester acts for that hold what it asks: their agents decide.
   * A sub-task's parent that does not is one too, to decline it. */
  taskRecipients?: string[];
  /** A sub-task's request: the parent it came through, and its agent's note. */
  via?: Via;
  /** How the task's Authorizer field routed it (wiki features/task-authorizer);
   *  absent on a task without one and on requests from before it. */
  authorizerRoute?: AuthorizerRoute;
  reason: string;
  requestedBy: string;
  /** `revoked`: granted, then taken back (revokeGrant). */
  status: 'pending' | 'granted' | 'denied' | 'withdrawn' | 'revoked';
  revoked?: { by: string; at: number };
  dismissed?: { by: string; at: number };
  /** No decision is wanted any more: the requesting task's agent took it back
   * or the task settled while it was pending (PL-10). `by` is absent on
   * requests withdrawn before it was recorded. */
  withdrawn?: { by?: string; at: number; reason: string };
  resolution?: { action: 'approve' | 'deny'; by: string; at: number };
  createdAt: number;
  /** Human-facing metadata projected by the gateway, never persisted. */
  task?: { id: string; num?: number; title: string; projectId: string };
  /** What it grants, in words (src/domain/permission-ask.ts), projected the same way. */
  ask?: PermissionAsk;
  /** The tasks in `taskRecipients`, projected the same way. */
  grantorTasks?: Array<{ id: string; num?: number; title: string; projectId: string }>;
  /** Who decided it or took it back, in words (decision-maker.ts); projected, never persisted. */
  decidedBy?: DecisionMaker;
  /** Whether the reader may approve or deny it now, else whom it waits on in
   * words (KarmaxApi.permissionDecisionView); projected, never persisted. */
  mayApprove?: boolean;
  mayDeny?: boolean;
  waitingOn?: string;
}

/** Before PL-8 every request of an organization lived in this one blob. */
const legacyRequestsKey = (organizationId: string) => `permission:requests:${organizationId}`;
/** One row per request, grouped by task: an ask or a decision rewrites only
 * its own row, and a task's requests are one key range. */
const permissionRequestPrefix = (organizationId: string, taskId?: string) =>
  `permission:request:${organizationId}:${taskId === undefined ? '' : `${taskId}:`}`;
const requestKey = (organizationId: string, request: Pick<PermissionRequest, 'taskId' | 'id'>) =>
  `${permissionRequestPrefix(organizationId, request.taskId)}${request.id}`;
const extensionsKey = (taskId: string) => `permission:grant:${taskId}`;
/** Who approved each of them, per role: `{ [role]: { [capability]: principal } }` (kept beside them, so older readers see the same grants). */
const approversKey = (taskId: string) => `permission:grant-by:${taskId}`;
const claimKey = (requestId: string) => `permission:deciding:${requestId}`;
/** How long a decision may hold its claim. Long enough for a scope expansion's
 * workflow update; short enough that a replica that died mid-decision does
 * not strand the request. */
const CLAIM_TTL_MS = 5 * 60_000;
/** The key a grant stored as one list (the short-lived development representation) is read under: every role's. */
const ANY_ROLE = '*';
const concretePrefixes = ['merge-into:', 'use-credential:', 'use-card:'];

/** One GitHub repository's read or push grant: `repository:read:<owner>/<name>`. */
const REPOSITORY_GRANT = /^repository:(read|write):([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9._-]{1,100})$/;

export function exactCapability(raw: string): Capability {
  let capability = String(raw).trim();
  if (!capability || capability.includes('*'))
    throw new Error('permission requests must name exact capabilities (wildcards are not allowed)');
  // GitHub's names are case-insensitive: one spelling, so a grant matches every way of writing it.
  if (/^repository:(read|write):/i.test(capability)) {
    capability = capability.toLowerCase();
    if (!REPOSITORY_GRANT.test(capability) || /^\.\.?$/.test(capability.split('/')[1] ?? ''))
      throw new Error(`${raw} names no GitHub repository: use repository:read:<owner>/<name> or repository:write:<owner>/<name>`);
    return capability;
  }
  if (!CAPABILITIES.includes(capability as any)
    && !concretePrefixes.some((prefix) => capability.startsWith(prefix) && capability.length > prefix.length))
    throw new Error(`unknown capability ${capability}`);
  return capability;
}

/**
 * Durable, organization-scoped approval requests for explicit task elevation.
 * Approved capabilities are stored as task extensions and folded into both
 * axes of the next turn's scoped token. Nothing mutates a human/profile grant.
 */
export class PermissionRequests {
  constructor(private store: Pick<Store, 'transaction' | 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries' | 'appendAudit'> & Partial<Pick<Store, 'lock'>>,
    private organizationId: string) {}

  /** A task's requests (and the grants they add) change under one lock. */
  private async lockTaskRequests(taskId: string): Promise<void> {
    await this.store.lock?.(`permission-requests:${this.organizationId}:${taskId}`, `kv:${extensionsKey(taskId)}`);
  }

  /** A request read under its task's lock. */
  private async lockedRequest(requestId: string): Promise<PermissionRequest | undefined> {
    const request = await this.find(requestId);
    if (!request || !this.store.lock) return request;
    await this.lockTaskRequests(request.taskId);
    return this.find(requestId);
  }

  /**
   * Claim the right to decide a request. Approving can widen the task's scope
   * before the request is marked resolved, so the claim — not the status check
   * — is what keeps a concurrent denial or second approval out. It lives in the
   * store, which every gateway replica shares. Returns undefined while another
   * decision holds an unexpired claim.
   */
  async claim(requestId: string): Promise<string | undefined> {
    return this.store.transaction(async () => {
      await this.store.lock?.(`kv:${claimKey(requestId)}`);
      if (await this.liveClaim(requestId)) return undefined;
      const claim = newId('pclaim');
      (await this.store.kvSet(claimKey(requestId), JSON.stringify({ claim, at: Date.now() })));
      return claim;
    });
  }

  /** Give up a claim (a decision that failed). Only the holder's claim is removed. */
  async release(requestId: string, claim: string): Promise<void> {
    return this.store.transaction(async () => {
      await this.store.lock?.(`kv:${claimKey(requestId)}`);
      if ((await this.liveClaim(requestId)) === claim) (await this.store.kvDelete(claimKey(requestId)));
    });
  }

  private async liveClaim(requestId: string): Promise<string | undefined> {
    try {
      const raw = (await this.store.kvGet(claimKey(requestId)));
      const held = raw ? JSON.parse(raw) : undefined;
      return held && Date.now() - Number(held.at) < CLAIM_TTL_MS ? String(held.claim) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Refuse a state change while a decision other than `claim` holds the request. */
  private async assertUnclaimed(requestId: string, claim?: string): Promise<void> {
    const held = (await this.liveClaim(requestId));
    if (held && held !== claim) throw new Error(`permission request ${requestId} decision is already in progress`);
  }

  async requests(filter: { taskId?: string; status?: PermissionRequest['status'] } = {}): Promise<PermissionRequest[]> {
    (await this.migrate());
    const all: PermissionRequest[] = [];
    for (const { value } of (await this.store.kvEntries(permissionRequestPrefix(this.organizationId, filter.taskId)))) {
      try { all.push(JSON.parse(value)); } catch { /* one malformed row must not hide the rest */ }
    }
    return all.filter((request) => !filter.status || request.status === filter.status)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Split the pre-PL-8 organization blob into rows, once. */
  private async migrate(): Promise<void> {
    if ((await this.store.kvGet(legacyRequestsKey(this.organizationId))) === undefined) return;
    return this.store.transaction(async () => {
      await this.store.lock?.(`kv:${legacyRequestsKey(this.organizationId)}`);
      const raw = (await this.store.kvGet(legacyRequestsKey(this.organizationId)));
      if (raw === undefined) return;
      let legacy: unknown;
      try { legacy = JSON.parse(raw); } catch { return; } // left for diagnosis, as before
      for (const request of Array.isArray(legacy) ? legacy as PermissionRequest[] : [])
        if (request?.id && request.taskId) (await this.save(request));
      (await this.store.kvDelete(legacyRequestsKey(this.organizationId)));
    });
  }

  private async find(requestId: string): Promise<PermissionRequest | undefined> {
    return (await this.requests()).find((candidate) => candidate.id === requestId);
  }

  /**
   * What was approved for a task's agent (`role`; every role when omitted), as
   * it holds now: each capability while whoever approved it could still grant
   * it (approvals.ts). What a turn mints, what a task holds, what it may pay with.
   */
  async extensionCaps(taskId: string, role?: string, place: Omit<ApprovalPlace, 'taskId'> = {}): Promise<Capability[]> {
    const kept: Capability[] = [];
    for (const approval of await this.approvals(taskId, role))
      if (await approvalHolds(this.store, approval, { organizationId: this.organizationId, ...place, taskId })) kept.push(approval.capability);
    return [...new Set(kept)];
  }

  /** Every capability approved for a task's agent (`role`; every role when omitted), with who approved it. */
  async approvals(taskId: string, role?: string): Promise<Approval[]> {
    const stored = await this.storedGrants(taskId);
    if (stored[ANY_ROLE]) return stored[ANY_ROLE].map((capability) => ({ capability, kind: 'permission' }));
    const approvers = await this.storedApprovers(taskId);
    // Approved before approvers were kept: the request that granted it says who.
    let granted: PermissionRequest[] | undefined;
    const out: Approval[] = [];
    for (const name of role ? [role] : Object.keys(stored)) for (const capability of stored[name] ?? []) {
      let by = approvers[name]?.[capability];
      if (!by) {
        granted ??= await this.requests({ taskId, status: 'granted' });
        by = granted.filter((request) => request.role === name && request.capabilities.includes(capability)).at(-1)?.resolution?.by;
      }
      out.push({ capability, kind: 'permission', ...(by ? { by } : {}) });
    }
    return out;
  }

  private async storedGrants(taskId: string): Promise<Record<string, Capability[]>> {
    try {
      const raw = (await this.store.kvGet(extensionsKey(taskId)));
      const grants = raw ? JSON.parse(raw) : {};
      // Compatibility with the short-lived development representation: one list for every role.
      if (Array.isArray(grants)) return { [ANY_ROLE]: grants.map(String) };
      if (!grants || typeof grants !== 'object') return {};
      return Object.fromEntries(Object.entries(grants).map(([name, caps]) => [name, Array.isArray(caps) ? caps.map(String) : []]));
    } catch {
      return {};
    }
  }

  private async storedApprovers(taskId: string): Promise<Record<string, Record<string, string>>> {
    try {
      const parsed = JSON.parse((await this.store.kvGet(approversKey(taskId))) ?? '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  /** Add capabilities to what one of a task's agents was approved for, by `by`. */
  private async extend(taskId: string, role: string, capabilities: Capability[], by: string): Promise<void> {
    const { [ANY_ROLE]: _legacy, ...grants } = await this.storedGrants(taskId);
    grants[role] = [...new Set([...(grants[role] ?? []), ...capabilities])];
    (await this.store.kvSet(extensionsKey(taskId), JSON.stringify(grants)));
    const approvers = await this.storedApprovers(taskId);
    approvers[role] = { ...approvers[role], ...Object.fromEntries(capabilities.map((capability) => [capability, by])) };
    (await this.store.kvSet(approversKey(taskId), JSON.stringify(approvers)));
  }

  /**
   * Start a new task's agent with capabilities approved for it already: what
   * its source's agent was approved for, carried on by someone who holds them
   * (`createTask`'s `permissionGrants`; a continuation, a re-authorized fork).
   */
  async grant(input: { taskId: string; projectId: string; role: string; capabilities: Capability[]; by: string; from?: string }): Promise<void> {
    if (!input.capabilities.length) return;
    return this.store.transaction(async () => {
      (await this.lockTaskRequests(input.taskId));
      (await this.extend(input.taskId, input.role, input.capabilities, input.by));
      (await this.store.appendAudit({
        principalId: input.by,
        action: 'permission.granted',
        scopeKey: `project:${input.projectId}`,
        detail: { taskId: input.taskId, role: input.role, capabilities: input.capabilities, ...(input.from ? { from: input.from } : {}) },
      }));
    });
  }

  async request(input: {
    taskId: string;
    projectId: string;
    role: string;
    capabilities: Capability[];
    projectIds?: string[];
    baseAuthorization?: AuthorizationSelection;
    audience: string[];
    recipients: string[];
    avatarRecipients?: string[];
    taskRecipients?: string[];
    via?: Via;
    authorizerRoute?: AuthorizerRoute;
    reason: string;
    requestedBy: string;
  }): Promise<PermissionRequest> {
    return this.store.transaction(async () => {
    // One pending request per identical ask.
    (await this.lockTaskRequests(input.taskId));
    const capabilities = [...new Set(input.capabilities.map(exactCapability))];
    const projectIds = [...new Set((input.projectIds ?? []).map(String))];
    if (!capabilities.length && !projectIds.length) throw new Error('choose at least one capability or project');
    if (capabilities.length > 32) throw new Error('at most 32 capabilities may be requested');
    const audience = [...new Set(input.audience.map((value) => String(value).trim()).filter(Boolean))];
    const recipients = [...new Set(input.recipients.map(String).filter(Boolean))];
    const avatarRecipients = [...new Set((input.avatarRecipients ?? []).map(String).filter(Boolean))];
    const taskRecipients = [...new Set((input.taskRecipients ?? []).map(String).filter(Boolean))];
    if (!audience.length || (!recipients.length && !avatarRecipients.length && !taskRecipients.length))
      throw new Error('choose at least one task, person, team, or Authorizer');
    const reason = String(input.reason).trim();
    if (!reason) throw new Error('reason is required');
    if ([...reason].length > 4_000) throw new Error('reason must be at most 4000 characters');

    const fingerprint = (values: string[]) => [...values].sort().join('\0');
    const existing = (await this.requests({ taskId: input.taskId })).find((request) => request.status === 'pending'
      && request.role === input.role
      && fingerprint(request.capabilities) === fingerprint(capabilities)
      && fingerprint(request.projectIds ?? []) === fingerprint(projectIds)
      && JSON.stringify(request.baseAuthorization) === JSON.stringify(input.baseAuthorization)
      && fingerprint(request.audience) === fingerprint(audience));
    if (existing) return existing;

    const request: PermissionRequest = {
      id: newId('preq'),
      type: 'permission',
      taskId: input.taskId,
      projectId: input.projectId,
      role: input.role,
      capabilities,
      ...(projectIds.length ? { projectIds, baseAuthorization: input.baseAuthorization } : {}),
      audience,
      recipients,
      ...(avatarRecipients.length ? { avatarRecipients } : {}),
      ...(taskRecipients.length ? { taskRecipients } : {}),
      ...(input.via ? { via: input.via } : {}),
      ...(input.authorizerRoute ? { authorizerRoute: input.authorizerRoute } : {}),
      reason,
      requestedBy: input.requestedBy,
      status: 'pending',
      createdAt: Date.now(),
    };
    (await this.save(request));
    (await this.store.appendAudit({
      principalId: input.requestedBy,
      action: 'permission.requested',
      scopeKey: `project:${input.projectId}`,
      detail: { requestId: request.id, taskId: input.taskId, role: input.role, capabilities, projectIds, baseAuthorization: input.baseAuthorization, audience, recipients, avatarRecipients, taskRecipients },
    }));
    return request;

    });
  }

  async resolve(requestId: string, input: { action: 'approve' | 'deny'; by: string; alreadyAuthorized?: boolean; claim?: string }): Promise<PermissionRequest> {
    return this.store.transaction(async () => {
    const request = (await this.lockedRequest(requestId));
    if (!request) throw new Error(`no permission request ${requestId}`);
    if (request.status !== 'pending') throw new ConflictError(`request ${requestId} is already ${request.status}`);
    (await this.assertUnclaimed(requestId, input.claim));
    if (input.action === 'approve' && !input.alreadyAuthorized) (await this.extend(request.taskId, request.role, request.capabilities, input.by));
    request.status = input.action === 'approve' ? 'granted' : 'denied';
    request.resolution = { action: input.action, by: input.by, at: Date.now() };
    (await this.save(request));
    (await this.store.kvDelete(claimKey(requestId)));
    (await this.store.appendAudit({
      principalId: input.by,
      action: 'permission.request.resolved',
      scopeKey: `project:${request.projectId}`,
      detail: { requestId, taskId: request.taskId, role: request.role, capabilities: request.capabilities, projectIds: request.projectIds, action: input.action },
    }));
    return request;

    });
  }

  /** Record that a request was approved at once under a person's "Approve all
   *  I hold" (wiki features/task-authorizer): its card says so. */
  async markAuto(id: string, auto: { userId: string; at: number }): Promise<PermissionRequest | undefined> {
    return this.store.transaction(async () => {
      const request = (await this.lockedRequest(id));
      if (!request) return undefined;
      request.authorizerRoute = { ...(request.authorizerRoute ?? { field: [], asked: [`user:${auto.userId}`] }), auto };
      (await this.save(request));
      return request;
    });
  }

  /** Take back what an approved request granted (the person whose automatic
   *  approval it was, or anyone who may edit the task): its capabilities leave
   *  the task's extensions unless another granted request of the task still
   *  grants them. Project access it added is the caller's to narrow. */
  async revokeGrant(id: string, by: string): Promise<PermissionRequest> {
    return this.store.transaction(async () => {
      const request = (await this.lockedRequest(id));
      if (!request) throw new Error(`no permission request ${id}`);
      if (request.status !== 'granted') throw new ConflictError(`request ${id} is ${request.status}, not granted`);
      const othersGranted = (await this.requests({ taskId: request.taskId, status: 'granted' }))
        .filter((other) => other.id !== id && other.role === request.role);
      const others = othersGranted.flatMap((other) => other.capabilities);
      const remove = request.capabilities.filter((capability) => !others.includes(capability));
      const { [ANY_ROLE]: _legacy, ...grants } = await this.storedGrants(request.taskId);
      grants[request.role] = (grants[request.role] ?? []).filter((capability) => !remove.includes(capability));
      (await this.store.kvSet(extensionsKey(request.taskId), JSON.stringify(grants)));
      // Who approved what stays: what this request alone granted leaves with it; what another still grants is now
      // held by that one's approver (the latest), so it lasts while they could give it (approvals.ts).
      const approvers = await this.storedApprovers(request.taskId);
      const mine = { ...approvers[request.role] };
      for (const capability of request.capabilities) {
        const still = othersGranted.filter((other) => other.capabilities.includes(capability) && other.resolution?.by).at(-1);
        if (still) mine[capability] = still.resolution!.by;
        else delete mine[capability];
      }
      approvers[request.role] = mine;
      (await this.store.kvSet(approversKey(request.taskId), JSON.stringify(approvers)));
      request.status = 'revoked';
      request.revoked = { by, at: Date.now() };
      (await this.save(request));
      (await this.store.appendAudit({ principalId: by, action: 'permission.revoked', scopeKey: `project:${request.projectId}`,
        detail: { requestId: id, taskId: request.taskId, role: request.role, capabilities: remove, projectIds: request.projectIds } }));
      return request;
    });
  }

  /** Address a sub-task's request to the people (and Authorizers) its parent
   * named, with its note (sub-task-asks.ts). The parent stays a recipient: it
   * may still decline it, or grant it once it holds it itself. */
  async passOn(id: string, input: { audience: string[]; recipients: string[]; avatarRecipients: string[]; via: Via }): Promise<PermissionRequest> {
    return this.store.transaction(async () => {
      const request = (await this.lockedRequest(id));
      if (!request) throw new Error(`no permission request ${id}`);
      if (request.status !== 'pending') throw new ConflictError(`request ${id} is already ${request.status}`);
      if (!input.recipients.length && !input.avatarRecipients.length) throw new Error('choose at least one person, team, or Authorizer');
      request.audience = [...new Set([...request.audience, ...input.audience])];
      request.recipients = [...new Set(input.recipients)];
      request.avatarRecipients = [...new Set(input.avatarRecipients)];
      request.via = input.via;
      delete request.dismissed;
      (await this.save(request));
      (await this.store.appendAudit({ principalId: `task:${input.via.taskId}`, action: 'permission.request.passed-on',
        scopeKey: `project:${request.projectId}`, detail: { requestId: id, audience: input.audience, recipients: request.recipients } }));
      return request;
    });
  }

  /** Ask more people: the summon an Authorizer's undecided call leaves it to
   * (KarmaxApi.settleAvatarCalls). Undefined when it no longer waits. */
  async addRecipients(id: string, audience: string[], recipients: string[]): Promise<PermissionRequest | undefined> {
    return this.store.transaction(async () => {
      const request = (await this.lockedRequest(id));
      if (!request || request.status !== 'pending' || request.dismissed) return undefined;
      request.audience = [...new Set([...request.audience, ...audience])];
      request.recipients = [...new Set([...request.recipients, ...recipients])];
      (await this.save(request));
      (await this.store.appendAudit({ principalId: 'system:avatar-call', action: 'permission.request.rerouted',
        scopeKey: `project:${request.projectId}`, detail: { requestId: id, audience, recipients } }));
      return request;
    });
  }

  async dismiss(id: string, by: string, claim?: string): Promise<PermissionRequest> {
    return this.store.transaction(async () => {
    const request = (await this.lockedRequest(id));
    if (!request) throw new Error(`no permission request ${id}`);
    if (request.status !== 'pending') throw new ConflictError(`request ${id} is already ${request.status}`);
    (await this.assertUnclaimed(id, claim));
    request.dismissed ??= { by, at: Date.now() };
    (await this.save(request));
    (await this.store.appendAudit({ principalId: by, action: 'permission.request.dismissed',
      scopeKey: `project:${request.projectId}`, detail: { requestId: id } }));
    return request;

    });
  }

  /** Take back a request nobody needs to decide any more: its task's agent
   * asked for it and no longer wants it. One already decided is returned as
   * it is; one being decided right now is refused. */
  async withdraw(id: string, by: string, reason: string): Promise<PermissionRequest> {
    return this.store.transaction(async () => {
      const request = (await this.lockedRequest(id));
      if (!request) throw new Error(`no permission request ${id}`);
      if (request.status !== 'pending') return request;
      (await this.assertUnclaimed(id));
      (await this.markWithdrawn(request, by, reason));
      return request;
    });
  }

  /** Withdraw every pending request of a task that has settled: a decision
   * could no longer reach its agent. Returns the requests it withdrew. */
  async withdrawForTask(taskId: string, reason: string): Promise<PermissionRequest[]> {
    return this.store.transaction(async () => {
      (await this.lockTaskRequests(taskId));
      const withdrawn: PermissionRequest[] = [];
      for (const request of (await this.requests({ taskId, status: 'pending' }))) {
        (await this.markWithdrawn(request, 'system:task-settled', reason));
        withdrawn.push(request);
      }
      return withdrawn;
    });
  }

  private async markWithdrawn(request: PermissionRequest, by: string, reason: string): Promise<void> {
    request.status = 'withdrawn';
    request.withdrawn = { by, at: Date.now(), reason };
    (await this.save(request));
    (await this.store.kvDelete(claimKey(request.id)));
    (await this.store.appendAudit({ principalId: by, action: 'permission.request.withdrawn',
      scopeKey: `project:${request.projectId}`, detail: { requestId: request.id, taskId: request.taskId, reason } }));
  }

  /** Drop a request outright, with any decision claim on it. */
  async remove(request: Pick<PermissionRequest, 'taskId' | 'id'>): Promise<void> {
    return this.store.transaction(async () => {
      (await this.store.kvDelete(requestKey(this.organizationId, request)));
      (await this.store.kvDelete(claimKey(request.id)));
    });
  }

  private async save(request: PermissionRequest): Promise<void> {
    (await this.store.kvSet(requestKey(this.organizationId, request), JSON.stringify(request)));
  }
}
