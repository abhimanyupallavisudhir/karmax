import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';
import { storeBackends } from './helpers/store-backends.js';
import { BudgetService, MockPaymentProvider } from '../src/autonomy/payments.js';
import { projectScope } from '../src/platform/authorization.js';
import { policyVersions } from '../src/launch/legal.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { RELAY_REQUEST_PREFIX } from '../src/platform/relays.js';

/**
 * A request decided through a route whose address names no organization
 * (`/api/payments/requests/:id/approve`, the task page's and For me's Approve)
 * is judged in the request's own organization and project, from its record:
 * pramana#292 (2026-12-20), where the organization's owner, a superadmin there
 * and nowhere else, was refused "Payment:write is not held in a project you
 * can't see" by their own Approve button, because a browser session with no
 * scope holds only its site-wide grants.
 */
describe.each(storeBackends)('decisions on routes that name no organization ($name)', ({ open }) => {
  let g: HostedGateway;
  let provider: MockPaymentProvider;
  const PASSWORD = 'correct horse battery staple 97';
  const cookies: Record<string, string> = {};
  const call = async (who: string, method: string, route: string, body?: unknown) => {
    const response = await fetch(`${g.url}${route}`, { method, headers: { cookie: cookies[who]!, origin: g.url, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const signIn = async (who: string, email: string) => {
    const response = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST',
      headers: { origin: g.url, 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${Object.keys(cookies).length + 40}` },
      body: JSON.stringify({ email, password: PASSWORD }) });
    expect(response.status).toBe(200);
    cookies[who] = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
  };
  let org: string, project: string, card: string, owner: string, maintainer: string, member: string, outsider: string;

  beforeAll(async () => {
    g = await hostedGateway(({ store }) => { provider = new MockPaymentProvider(store); return { payments: provider as any }; }, { store: open });
    const made = await g.owner({ name: 'Nisada', email: 'nisada@example.test', password: PASSWORD, organization: 'Family' });
    owner = made.user.id; org = made.organization.id;
    await g.store.setOrganizationPlan(org, 'team');
    project = (await g.store.createProject('pramana', {}, org)).id;
    // A project's maintainer (granted on the project alone), a member who may not decide, and someone outside it.
    maintainer = (await g.identity.createUser({ name: 'Maya', email: 'maya@example.test', password: PASSWORD })).id;
    await g.store.setOrganizationMembership(org, maintainer, 'member');
    await g.authorization.grant('system:test', { principalId: `user:${maintainer}`, scopeKey: projectScope(project), profileId: 'maintainer' });
    member = (await g.identity.createUser({ name: 'Dana', email: 'dana@example.test', password: PASSWORD })).id;
    await g.store.setOrganizationMembership(org, member, 'member');
    await g.authorization.grant('system:test', { principalId: `user:${member}`, scopeKey: projectScope(project), profileId: 'developer' });
    outsider = (await g.identity.createUser({ name: 'Otto', email: 'otto@example.test', password: PASSWORD })).id;
    for (const id of [maintainer, member, outsider])
      await g.store.recordPolicyAcceptance({ userId: id, context: 'signup', versions: policyVersions('signup') });
    const issued = await provider.provisionCard({ scope: 'organization', scopeId: org, label: 'Family card', cap: 100_000 });
    await provider.fund(issued.id, 100_000);
    card = issued.id;
    await signIn('owner', 'nisada@example.test');
    await signIn('maintainer', 'maya@example.test');
    await signIn('member', 'dana@example.test');
    await signIn('outsider', 'otto@example.test');
  }, 60_000);
  afterAll(async () => { await g?.close(); });

  /** A started task with no budget of its own: every payment asks. */
  async function asking() {
    const task = await g.store.createTask({ projectId: project, title: 'OCR test', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '', paymentPolicy: { budget: 0, cardIds: [card], currency: 'usd' }, _authorization: { capabilities: ['use-card:*'] } },
      createdBy: { kind: 'user', userId: owner } });
    await g.store.numberTask(task.id);
    await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'just-do', stage: 'do', status: 'active', messages: [], actions: [], state: {} } as any);
    const asked = await new BudgetService(g.store, provider).request({ projectId: project, taskId: task.id, organizationId: org, capabilities: ['use-card:*'] },
      { amount: 500, cardId: card, merchant: 'replicate.com', why: 'Prepaid credit' });
    expect(asked.status).toBe('needs_approval');
    return { task, requestId: asked.requestId! };
  }

  it('lets an organization-only superadmin approve an organization card\'s spend from their browser session', async () => {
    const { requestId } = await asking();
    const approved = await call('owner', 'POST', `/api/payments/requests/${requestId}/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe('granted');
  });

  it('lets a project\'s maintainer decline a credential request of their project: the project comes from the request, not the address', async () => {
    const { task } = await asking();
    const vault = new VaultItems(g.store, g.broker, undefined, org);
    const asked = await vault.request({ taskId: task.id, projectId: project, caps: [], domain: 'replicate.com', why: 'sign in' });
    expect(asked.requestId).toBeTruthy();
    const route = `/api/vault/requests/${asked.requestId}/resolve?organizationId=${org}`;
    // A developer there may not; the maintainer may, though the address names only the organization.
    expect((await call('member', 'POST', route, { action: 'deny' })).status).toBe(403);
    const declined = await call('maintainer', 'POST', route, { action: 'deny' });
    expect(declined.status, JSON.stringify(declined.body)).toBe(200);
  });

  it('lets a project\'s maintainer decide a permission request of their project', async () => {
    const { task } = await asking();
    const asked = await new PermissionRequests(g.store, org).request({ taskId: task.id, projectId: project, role: 'do',
      capabilities: ['task:create'], audience: [`user:${maintainer}`], recipients: [maintainer], reason: 'make a sub-task', requestedBy: `task:${task.id}` });
    const declined = await call('maintainer', 'POST', `/api/permission-requests/${asked.id}/resolve?organizationId=${org}`, { action: 'deny' });
    expect(declined.status, JSON.stringify(declined.body)).toBe(200);
  });
  it('scopes every decision route that names no project by its request\'s own record, and refuses an address that disagrees', async () => {
    const { task, requestId: spend } = await asking();
    const vault = new VaultItems(g.store, g.broker, undefined, org);
    const credential = (await vault.request({ taskId: task.id, projectId: project, caps: [], domain: 'example.com', why: 'sign in' })).requestId!;
    const permission = (await new PermissionRequests(g.store, org).request({ taskId: task.id, projectId: project, role: 'do',
      capabilities: ['task:create'], audience: [`user:${owner}`], recipients: [owner], reason: 'a sub-task', requestedBy: `task:${task.id}` })).id;
    const authorization = (await new AuthorizationRequests(g.store, org).request({ projectId: project, target: { taskId: task.id },
      authorization: { level: 'developer', scope: 'projects', projectIds: [project] }, capabilities: [], missingCapabilities: [],
      audience: [`user:${owner}`], recipients: [owner], reason: 'more', requestedBy: `task:${task.id}` } as any)).id;
    await g.store.kvSet(`${RELAY_REQUEST_PREFIX}relay_1`, JSON.stringify({ id: 'relay_1', taskId: task.id, projectId: project, organizationId: org, owner, status: 'pending' }));
    await g.store.kvSet(`repository-access:request:${org}:${task.id}:racc_1`, JSON.stringify({ id: 'racc_1', type: 'repository-access', organizationId: org,
      taskId: task.id, projectId: project, status: 'pending' }));
    const gateway = g.gateway as any;
    const realConnections = gateway.connections;
    onTestFinished(() => { gateway.connections = realConnections; });
    gateway.connections = () => ({ get: async (_org: string, id: string) => id === 'conn_1' ? { id, taskId: task.id } : Promise.reject(new Error('none')) });
    const scope = (route: string) => gateway.requestScope(new URL(route, g.url).pathname, new URL(route, g.url));
    const routes = [
      `/api/payments/requests/${spend}/approve`, `/api/payments/requests/${spend}/deny`, `/api/payments/requests/${spend}/release`,
      `/api/payments/requests/${spend}/failed`, `/api/organizations/${org}/payments/requests/${spend}/approve`,
      `/api/relay/requests/relay_1/allow`, `/api/relay/requests/relay_1/deny`,
      `/api/vault/requests/${credential}/resolve?organizationId=${org}`,
      `/api/connections/conn_1/allow?organizationId=${org}`, `/api/connections/conn_1/dismiss?organizationId=${org}`,
      `/api/permission-requests/${permission}/resolve?organizationId=${org}`,
      `/api/repository-access-requests/racc_1/resolve?organizationId=${org}`,
    ];
    for (const route of routes) expect(await scope(route), route).toMatchObject({ projectId: project, organizationId: org, taskId: task.id, fromRecord: true });
    expect(await scope(`/api/authorization-requests/${authorization}/resolve?organizationId=${org}`)).toMatchObject({ projectId: project, organizationId: org, fromRecord: true });
    // An address naming another organization, or another task, than the record's is refused.
    const other = (await g.store.createOrganization({ name: 'Elsewhere', ownerUserId: outsider })).id;
    expect(await scope(`/api/payments/requests/${spend}/approve?organizationId=${other}`)).toMatchObject({ conflict: expect.stringMatching(/organizationId/) });
    expect(await scope(`/api/organizations/${other}/payments/requests/${spend}/approve`)).toMatchObject({ conflict: expect.stringMatching(/organizationId/) });
    expect(await scope(`/api/relay/requests/relay_1/allow?taskId=task_other`)).toMatchObject({ conflict: expect.stringMatching(/taskId/) });
    // Nothing found: as before, the address alone.
    expect(await scope('/api/payments/requests/spend_missing/approve')).toEqual({});
  });
  /** A spend's Approve, as its task page, its Status card and its route each answer `who`. */
  async function answers(who: string, task: { id: string }, requestId: string) {
    const view = await call(who, 'GET', `/api/tasks/${task.id}`);
    const status = await call(who, 'GET', `/api/tasks/${task.id}/status`);
    const page = view.status === 200 ? (view.body.reviewInfo?.actions ?? []).find((action: any) => action.requestId === requestId && action.operation === 'approve') : undefined;
    const item = status.status === 200 ? (status.body.items ?? []).find((entry: any) => entry.requestId === requestId) : undefined;
    const click = await call(who, 'POST', `/api/payments/requests/${requestId}/approve`, {});
    return { view: view.status, page, item, click };
  }
  async function withButtons() {
    const asked = await asking();
    const view = await g.store.getTask(asked.task.id).then((record) => record?.lastView ?? {}) as any;
    await g.store.saveView(asked.task.id, { ...view, reviewInfo: { actions: [
      { kind: 'payment', label: 'Approve $5.00', operation: 'approve', requestId: asked.requestId },
      { kind: 'payment', label: 'Deny', operation: 'deny', requestId: asked.requestId }] } });
    return asked;
  }

  it('offers Approve to exactly those its route lets approve: the task page, its Status card and the click agree for every reader', async () => {
    for (const who of ['owner', 'maintainer', 'member'] as const) {
      const { task, requestId } = await withButtons();
      const { view, page, item, click } = await answers(who, task, requestId);
      expect(view, who).toBe(200);
      const decides = click.status === 200;
      expect(page?.mayDecide, `${who}: the task page`).toBe(decides);
      expect(item?.mayDecide, `${who}: the Status card`).toBe(decides);
      expect(decides, who).toBe(who === 'owner');
      if (!decides) {
        expect(click.status, who).toBe(403);
        expect(page.waitingOn, who).toBe('Nisada');
        expect(item.waitingOn, who).toBe('Nisada');
      }
    }
  });

  it('says plainly who can approve, never a capability or a project; someone who cannot read the task learns nothing of it', async () => {
    const { task, requestId } = await withButtons();
    const refused = await answers('member', task, requestId);
    expect(refused.click.body.error).toBe('Only Nisada can approve payments on this card.');
    expect(JSON.stringify(refused.click.body)).not.toMatch(/payment:write|pramana|project/i);
    const deny = await call('member', 'POST', `/api/payments/requests/${requestId}/deny`, {});
    expect(deny).toMatchObject({ status: 403, body: { error: 'Only Nisada can decline payments on this card.' } });
    const outside = await answers('outsider', task, requestId);
    expect(outside.view).toBe(404);
    expect(outside.click).toEqual({ status: 404, body: { error: 'Not found' } });
    // Each refusal is audited, with the capability it lacked.
    const audited = (await g.store.auditRecentByActionPrefix('http.denied.decide-request', 200))
      .map((row: any) => typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail).filter((detail: any) => detail.requestId === requestId);
    expect(audited.map((detail: any) => detail.verb).sort()).toEqual(['approve', 'approve', 'deny']);
    expect(audited[0]).toMatchObject({ type: 'spend', taskId: task.id, missing: 'payment:write', reason: expect.stringMatching(/payment:write/) });
  });

  it('points someone whose linked account decides to that account\'s window, on the page, the card and the refusal', async () => {
    await g.store.requestAccountLink(member, 'nisada@example.test', owner);
    expect(await g.store.acceptAccountLink(owner, member)).toBe(true);
    try {
      const { task, requestId } = await withButtons();
      const { page, item, click } = await answers('member', task, requestId);
      expect(page.linkedDecider).toEqual({ userId: owner, name: 'Nisada' });
      expect(item.linkedDecider).toEqual({ userId: owner, name: 'Nisada' });
      expect(click.body.error).toBe('Only Nisada can approve payments on this card. Open it in your Nisada window.');
      // The decider's own reading is unchanged.
      expect((await answers('owner', task, requestId)).click.status).toBe(200);
    } finally { await g.store.unlinkAccount(owner, member); }
  });
});
