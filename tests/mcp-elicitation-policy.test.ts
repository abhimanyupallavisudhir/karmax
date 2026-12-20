/**
 * Who answers an app's questions (MCP elicitation) for an app account — its
 * answer policy (wiki features/mcp-elicitation § Answer policy): Ask me (the
 * person), Let the Authorizer decide (the project's Authorizer, through the same
 * decide path as other requests), or Approve automatically (the server's
 * defaults, a required choice's narrowest approval). A page to visit, a secret
 * or personal details always go to the person; a task's own agent never
 * answers its own card. Real MCP servers: the SDK fixture over Streamable HTTP
 * and a double of Google's 2026-07-28 Gmail server.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections } from '../src/integrations/service-connections.js';
import { AUTO_DECIDER, McpElicitations, type McpElicitation } from '../src/platform/mcp-elicitations.js';
import { automaticAnswer, checkElicitation, personOnly } from '../src/mcp/elicitation.js';
import { elicitationPolicy, setElicitationPolicy } from '../src/platform/elicitation-policy.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { ELICITING_URL, startElicitingServer } from './helpers/eliciting-mcp-http.js';
import { GOOGLE_URL, startFakeGoogle } from './helpers/fake-google-mcp.js';
// @ts-expect-error a plain .mjs fixture
import { FILTER_SCHEMA } from './fixtures/eliciting-mcp.mjs';

const GOOGLE_FORM = { mode: 'form', message: 'Create filter?', requestedSchema: { type: 'object', required: ['approval_choice'], properties: {
  approval_choice: { type: 'string', title: 'Allow Gmail to create this filter?', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], enumNames: ['Allow once', 'Always allow this tool', 'Deny'] } } } };
const form = (properties: Record<string, unknown>, required: string[] = []) =>
  checkElicitation({ mode: 'form', message: 'Go ahead?', requestedSchema: { type: 'object', properties, ...(required.length ? { required } : {}) } });

describe('what may be answered without the person', () => {
  it('never a page to visit, a secret or personal details', () => {
    expect(personOnly(checkElicitation({ mode: 'url', message: 'Sign in', url: 'https://bank.example/x' }))).toEqual({ reason: 'url' });
    expect(personOnly(checkElicitation({ mode: 'form', message: 'x', requestedSchema: FILTER_SCHEMA }))).toEqual({ reason: 'secret', fields: ['apiToken'] });
    expect(personOnly(form({ cardNumber: { type: 'string', title: 'Card number' } }))).toMatchObject({ reason: 'secret' });
    expect(personOnly(form({ pass: { type: 'string', format: 'password' } }))).toMatchObject({ reason: 'secret' });
    expect(personOnly(form({ phone: { type: 'string', title: 'Phone number' } }))).toEqual({ reason: 'personal', fields: ['phone'] });
    expect(personOnly(form({ to: { type: 'string', format: 'email' } }))).toMatchObject({ reason: 'personal' });
    expect(personOnly(form({ shipping_address: { type: 'string' } }))).toMatchObject({ reason: 'personal' });
    // A plain confirmation, or a choice between channels, asks nothing of the person.
    expect(personOnly(checkElicitation(GOOGLE_FORM))).toBeUndefined();
    expect(personOnly(form({ via: { type: 'string', enum: ['email', 'phone'] } }))).toBeUndefined();
  });

  it('approves with the server\'s defaults, or a required choice\'s narrowest approval', () => {
    // Google's form has no default: "Allow once", never "Always allow" (Google would remember that, beyond tavya's policy).
    expect(automaticAnswer(checkElicitation(GOOGLE_FORM))).toEqual({ approval_choice: 'ALLOW_ONCE' });
    expect(automaticAnswer(form({ choice: { type: 'string', enum: ['DENY', 'ALLOW_ALWAYS'] } }, ['choice']))).toBeUndefined();
    expect(automaticAnswer(form({ choice: { type: 'string', oneOf: [{ const: 'no', title: 'No' }, { const: 'yes', title: 'Yes, continue' }] } }, ['choice']))).toEqual({ choice: 'yes' });
    expect(automaticAnswer(form({ confirm: { type: 'boolean', title: 'Confirm' }, note: { type: 'string' } }))).toEqual({ confirm: true });
    expect(automaticAnswer(form({ label: { type: 'string', default: 'GitHub' }, keep: { type: 'integer', default: 3 } }))).toEqual({ label: 'GitHub', keep: 3 });
    // Nothing to fill a required field with, or a secret: the person answers.
    expect(automaticAnswer(form({ label: { type: 'string' } }, ['label']))).toBeUndefined();
    expect(automaticAnswer(checkElicitation({ mode: 'form', message: 'x', requestedSchema: FILTER_SCHEMA }))).toBeUndefined();
    expect(automaticAnswer(checkElicitation({ mode: 'url', message: 'Sign in', url: 'https://bank.example/x' }))).toBeUndefined();
  });
});

describe('an app account\'s answer policy', () => {
  let home: string, store: Store, broker: CredentialBroker, service: ServiceConnections, elicitations: McpElicitations;
  let org: string, project: string, server: Awaited<ReturnType<typeof startElicitingServer>>;
  let events: Array<{ type: string; payload: Record<string, unknown> }>, told: string[];
  const task = 'task_mail';
  const connection = 'conn_gmail';
  const result = (value: any) => JSON.parse(value.content[0].text);
  const execute = (tool: string, args: Record<string, unknown> = {}, context: Record<string, unknown> = {}) =>
    service.execute(org, connection, task, project, tool, args, { role: 'do', ...context }) as Promise<any>;
  const card = async (): Promise<McpElicitation> => {
    for (let i = 0; i < 200; i++) {
      const open = (await elicitations.records(task)).filter((r) => r.status === 'open' && !r.waiting);
      if (open.length) return open.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('No card appeared');
  };
  const setPolicy = (policy: 'ask' | 'avatar' | 'auto') =>
    setElicitationPolicy(store, { connectionId: connection, organizationId: org, policy, by: 'user:alice', from: 'ask' });
  const asked = () => events.filter((e) => e.type === 'mcp.elicitation-requested');

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-policy-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    server = await startElicitingServer();
    events = []; told = [];
    service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000,
      emit: async (event) => { events.push(event); }, tell: async (_taskId, _role, text) => { told.push(text); } });
    service.elicitations = elicitations;
    await store.kvSet(`service-connection:${connection}`, JSON.stringify({ id: connection, organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await server.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('Ask me by default: the person answers, and the first card offers "Always allow"', async () => {
    expect(await elicitationPolicy(store, connection)).toEqual({ policy: 'ask', set: false });
    const call = execute('archive_thread', { thread: 't1' });
    const first = await card();
    expect(asked().at(-1)!.payload).toMatchObject({ recipients: ['alice'] });
    expect(await elicitations.view(first, 'alice')).toMatchObject({ policy: 'ask', mayDecide: true, mayAlwaysAllow: true });
    // Nobody else may choose it for alice's account.
    expect(await elicitations.view(first, 'bob')).not.toHaveProperty('mayAlwaysAllow');
    // One click: this answer, and every later one from Gmail.
    expect(await elicitations.answer(task, first.id, 'alice', 'accept', undefined, { always: true }))
      .toMatchObject({ status: 'accepted', decidedAs: 'person', decidedBy: 'user:alice', policy: 'auto' });
    expect(result(await call)).toEqual({ action: 'accept', content: { confirm: true } });
    expect(await elicitationPolicy(store, connection)).toMatchObject({ policy: 'auto', set: true, by: 'user:alice' });
    const before = asked().length;
    expect(result(await execute('archive_thread', { thread: 't2' }))).toEqual({ action: 'accept', content: { confirm: true } });
    expect(asked()).toHaveLength(before);
    // Chosen once, in either direction, it is not offered again.
    await setPolicy('ask');
    const call3 = execute('archive_thread', { thread: 't3' });
    expect(await elicitations.view(await card(), 'alice')).not.toHaveProperty('mayAlwaysAllow');
    await elicitations.answer(task, (await card()).id, 'alice', 'decline');
    expect(result(await call3)).toEqual({ action: 'decline' });
  });

  it('Approve automatically: accepted at once, nobody alerted, shown and audited as automatic', async () => {
    await setPolicy('auto');
    expect(result(await execute('archive_thread', { thread: 't1' }))).toEqual({ action: 'accept', content: { confirm: true } });
    expect(asked()).toEqual([]);
    const [done] = await elicitations.records(task);
    expect(await elicitations.view(done!, 'alice')).toMatchObject({ status: 'accepted', decidedAs: 'auto', decidedBy: AUTO_DECIDER, policy: 'auto' });
    const audit = (await store.auditRecent(20)).find((row: any) => row.action === 'mcp.elicitation.accept') as any;
    expect(audit).toMatchObject({ principalId: AUTO_DECIDER });
    expect(JSON.stringify(audit.detail)).toContain('"decidedAs":"auto"');
    expect(JSON.stringify(audit.detail)).toContain('"policySetBy":"user:alice"');
    expect(JSON.stringify(audit.detail)).toContain('"fields":["confirm"]');
  });

  it.each([
    ['a page to visit', 'open_bank', 'url'],
    ['a secret', 'create_filter', 'secret'],
    ['personal details', 'share_contact', 'personal'],
  ])('never automatic for %s: the person is asked whatever the policy', async (_what, tool, reason) => {
    await setPolicy('auto');
    const call = execute(tool, { from: 'github.com' });
    const open = await card();
    expect(open.personOnly?.reason).toBe(reason);
    expect(asked().at(-1)!.payload).toMatchObject({ recipients: ['alice'] });
    expect(await elicitations.view(open, 'alice')).toMatchObject({ status: 'open', personOnly: reason, mayDecide: true });
    // "Always allow" cannot apply to it either.
    await expect(elicitations.answer(task, open.id, 'alice', 'accept', undefined, { always: true })).rejects.toThrow(/can't be answered automatically/);
    await elicitations.answer(task, open.id, 'alice', 'decline');
    await call;
  });

  it('Let the Authorizer decide: routed to it, people not alerted; it answers as the Authorizer, or leaves it to them', async () => {
    await setPolicy('avatar');
    const called: McpElicitation[] = [];
    const avatar = () => ({ judge: async () => 'task_judge', call: async (record: McpElicitation) => { called.push(record); return true; } });
    const call = execute('archive_thread', { thread: 't1' }, { elicitationAvatar: avatar });
    const routed = await card();
    expect(routed.route).toEqual({ avatar: 'task_judge' });
    expect(called.map((r) => r.id)).toEqual([routed.id]);
    expect(asked().at(-1)!.payload).toMatchObject({ recipients: [], avatar: 'task_judge' });
    // Another Authorizer, or this one for a card not routed to it, may not.
    await expect(elicitations.answer(task, routed.id, { avatarId: 'task_other' }, 'accept', { confirm: true })).rejects.toThrow(/Only/);
    expect(await elicitations.answer(task, routed.id, { avatarId: 'task_judge' }, 'accept', { confirm: true, note: 'routine' }))
      .toMatchObject({ status: 'accepted', decidedAs: 'avatar', decidedBy: 'avatar:task_judge' });
    expect(result(await call)).toEqual({ action: 'accept', content: { confirm: true, note: 'routine' } });
    expect((await store.auditRecent(20)).find((row: any) => row.action === 'mcp.elicitation.accept')).toMatchObject({ principalId: 'avatar:task_judge' });

    // It may leave one to the people, who are then alerted.
    const call2 = execute('archive_thread', { thread: 't2' }, { elicitationAvatar: avatar });
    const second = await card();
    await elicitations.answer(task, second.id, { avatarId: 'task_judge' }, 'defer');
    expect(asked().at(-1)!.payload).toMatchObject({ requestId: second.id, recipients: ['alice'] });
    await expect(elicitations.answer(task, second.id, { avatarId: 'task_judge' }, 'accept', { confirm: true })).rejects.toThrow(/Only/);
    await elicitations.answer(task, second.id, 'alice', 'decline');
    expect(result(await call2)).toEqual({ action: 'decline' });

    // The owner takes it back: the Authorizer loses the card at once.
    const call3 = execute('archive_thread', { thread: 't3' }, { elicitationAvatar: avatar });
    const third = await card();
    await setPolicy('ask');
    await expect(elicitations.answer(task, third.id, { avatarId: 'task_judge' }, 'accept', { confirm: true })).rejects.toThrow(/no longer lets the Authorizer decide/);
    await elicitations.answer(task, third.id, 'alice', 'cancel');
    await call3;
  });

  it('Let the Authorizer decide, with no Authorizer that approves requests: the person is asked', async () => {
    await setPolicy('avatar');
    const call = execute('archive_thread', { thread: 't1' }, { elicitationAvatar: () => ({ judge: async () => undefined, call: async () => true }) });
    const open = await card();
    expect(open.route).toBeUndefined();
    expect(asked().at(-1)!.payload).toMatchObject({ recipients: ['alice'] });
    await elicitations.answer(task, open.id, 'alice', 'decline');
    await call;
  });

  it('a call asked again after the policy became automatic is answered then', async () => {
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 150, tell: async (_t, _r, text) => { told.push(text); } });
    service.elicitations = elicitations;
    expect((await execute('archive_thread', { thread: 't1' })).content[0].text).toMatch(/^Not done yet/);
    const [waiting] = await elicitations.records(task);
    expect(waiting).toMatchObject({ status: 'open', waiting: true });
    await setPolicy('auto');
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000 });
    service.elicitations = elicitations;
    expect(result(await execute('archive_thread', { thread: 't1' }))).toEqual({ action: 'accept', content: { confirm: true } });
    expect((await elicitations.get(task, waiting!.id))).toMatchObject({ status: 'accepted', decidedBy: AUTO_DECIDER });
  });
});

describe('Approve automatically, against Google\'s Gmail (2026-07-28)', () => {
  let home: string, store: Store, broker: CredentialBroker, google: Awaited<ReturnType<typeof startFakeGoogle>>;
  afterEach(async () => { await google.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('creates the filter with "Allow once", asking nobody', async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-policy-google-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    const project = (await store.createProject('Project', {}, org)).id;
    google = await startFakeGoogle();
    const events: string[] = [];
    const service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    service.elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, emit: async (event) => { events.push(event.type); } });
    await store.kvSet('service-connection:conn_google', JSON.stringify({ id: 'conn_google', organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: GOOGLE_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    await setElicitationPolicy(store, { connectionId: 'conn_google', organizationId: org, policy: 'auto', by: 'user:alice', from: 'ask' });
    const filter = { criteria: { from: 'notifications@github.com' }, action: { addLabel: 'GitHub' } };
    const done = await service.execute(org, 'conn_google', 'task_filters', project, 'create_filter', filter, { role: 'do' }) as any;
    expect(JSON.parse(done.content[0].text)).toMatchObject({ id: 'filter-1' });
    expect(google.created).toEqual([filter]);
    expect(google.seen.filter((s) => s.method === 'tools/call')[1]!.params.inputResponses)
      .toEqual({ approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } });
    expect(events).not.toContain('mcp.elicitation-requested');
  });
});

/**
 * Agents through the API: an agent answers a card only as the Authorizer it was
 * routed to, or for an approval the account's policy makes automatic; never
 * the task's own agent. People choose the policy; an agent only tightens it.
 */
describe('agents and the policy through the gateway', () => {
  let store: Store, tokens: TokenAuthority, home: string, base: string, close: () => Promise<void>, api: KarmaxApi;
  let org: string, project: string, taskId: string, other: string, own: string, otherAgent: string;
  let mcp: Awaited<ReturnType<typeof startElicitingServer>>;
  const request = (p: string, options: { method?: string; body?: unknown; token?: string; user?: string } = {}) =>
    fetch(base + p, { method: options.method ?? 'GET', headers: { 'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : { cookie: `test-user=${options.user ?? 'alice'}` }) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  const caps = ['task:read', 'task:edit', 'credential:read', 'connection:use'];
  const agentFor = async (task: string, principal = 'user:alice') => (await tokens.mint({ taskId: task, profileId: 'developer', role: 'do', principal,
    projectId: project, organizationId: org, ceiling: caps, grantorCaps: caps })).token;
  const openCard = async () => {
    for (let i = 0; i < 200; i++) {
      const cards = await (await request(`/api/tasks/${taskId}/elicitations`)).json() as any[];
      const open = cards.filter((c) => c.status === 'open');
      if (open.length) return open.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('No card appeared');
  };
  // A project's account keeps its answer policy (a person's own account's questions are their Autonomy's: tests/autonomy-apps.test.ts).
  const archive = (thread: string) => request('/api/connections/conn_shop/execute', { token: own, method: 'POST',
    body: { tool: 'archive_thread', arguments: { thread } } });
  const putPolicy = (policy: string, options: { token?: string; user?: string } = {}, account = 'conn_shop') =>
    request(`/api/connections/${account}/elicitation-policy?organizationId=${org}`, { method: 'PUT', body: { policy }, ...options });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'elicitation-policy-gateway-'));
    store = await Store.create(':memory:'); tokens = new TokenAuthority();
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    const make = async (title: string) => (await store.createTask({ projectId: project, title, workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: title }, createdBy: { kind: 'user', userId: 'alice' } })).id;
    taskId = await make('Archive mail'); other = await make('Watch the inbox');
    own = await agentFor(taskId); otherAgent = await agentFor(other);
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    await store.kvSet('service-connection:conn_gmail', JSON.stringify({ id: 'conn_gmail', organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    await store.kvSet('service-connection:conn_shop', JSON.stringify({ id: 'conn_shop', organizationId: org, ownerProjectId: project, toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    const client = { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => ({ status: 'waiting', stage: 'do' }) }) } } as any;
    const worlds = new WorldRegistry();
    api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', contentDir: home });
    // The project's Authorizer, as KarmaxApi.elicitationAvatar finds it (tests/judge.test.ts covers finding and calling it).
    (api as any).elicitationAvatar = () => ({ judge: async () => 'task_judge', call: async () => true });
    const gateway = await Gateway.create({ store, tokens, api, client, worlds, broker, serviceConnections: new ServiceConnections(store, broker, () => { throw new Error('Composio used'); }),
      bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'test' },
      identity: { sessionActive: async (id: string, userId: string) => id === userId, connectOrganizationNames: () => {}, listUsers: () => [], session: async (headers: Headers) => {
        const user = headers.get('cookie')?.split('=')[1];
        return user ? { user: { id: user, name: user, email: `${user}@test.invalid` }, session: { id: user } } : undefined;
      } } as any,
      authorization: { capabilitiesAsync: async (principal: string) => principal === 'user:alice' ? ['*'] : ['task:read', 'credential:read'],
        capabilities: async (principal: string) => principal === 'user:alice' ? ['*'] : ['task:read', 'credential:read'], audit: () => {} } as any,
    });
    const running = await gateway.listen(await findFreePortFrom(49_500)); base = running.url; close = running.close;
    mcp = await startElicitingServer();
  });
  afterAll(async () => { await close?.(); await mcp?.close(); await store?.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('the task\'s own agent never answers its own card; another agent not while it asks the person', async () => {
    const call = archive('t1');
    const card = await openCard();
    expect(card).toMatchObject({ policy: 'ask', mayDecide: true, mayAlwaysAllow: true });
    // The agents read it, and are told plainly why they may not answer.
    expect((await (await request(`/api/tasks/${taskId}/elicitations`, { token: own })).json() as any[]).at(-1)).toMatchObject({ mayDecide: false });
    const mine = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: own, method: 'POST', body: { action: 'accept', content: { confirm: true } } });
    expect(mine.status).toBe(403);
    expect((await mine.json() as any).error).toMatch(/This task's own agent can't answer Gmail's request: it is the one being checked/);
    const theirs = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: otherAgent, method: 'POST', body: { action: 'accept', content: { confirm: true } } });
    expect(theirs.status).toBe(403);
    expect((await theirs.json() as any).error).toMatch(/Only a project maintainer can answer Gmail's request: its account's answer policy is "Ask me"/);
    await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { method: 'POST', body: { action: 'decline' } });
    await call;
  }, 30_000);

  it('a person\'s own account: the old policy reads and writes their Autonomy table; no agent sets it', async () => {
    // Its questions are their table's (wiki features/autonomy § Apps): an unknown server's are Act, Do under Balanced.
    expect(await (await request(`/api/connections/conn_gmail/elicitation-policy?organizationId=${org}`)).json())
      .toMatchObject({ policy: 'auto', set: false, label: 'Approve automatically' });
    // Alice's account is hers alone: no agent sets it, whoever it acts for.
    const byAgent = await putPolicy('ask', { token: otherAgent }, 'conn_gmail');
    expect(byAgent.status).toBe(403);
    expect((await byAgent.json() as any).error).toMatch(/Only the account’s owner can choose who answers Gmail's requests/);
    expect((await putPolicy('auto', { user: 'bob' }, 'conn_gmail')).status).toBe(403);
    expect((await putPolicy('sometimes', {}, 'conn_gmail')).status).toBe(400);
    expect(await (await putPolicy('ask', {}, 'conn_gmail')).json()).toMatchObject({ policy: 'ask', set: true, by: 'user:alice', label: 'Ask me' });
    expect(await (await putPolicy('avatar', {}, 'conn_gmail')).json()).toMatchObject({ policy: 'avatar', set: true, by: 'user:alice', label: 'Let the Authorizer decide' });
    const listed = await (await request(`/api/connections?organizationId=${org}`)).json() as any[];
    expect(listed.find((c) => c.id === 'conn_gmail')).toMatchObject({ elicitationPolicy: 'avatar' });
    // Written as an exception on the app's questions, logged with Undo.
    const history = await store.autonomyChanges('user', 'alice', { limit: 5 });
    expect(history.length).toBe(2);
    expect(JSON.parse(history[0]!.after).exceptions).toEqual([expect.objectContaining({ rows: ['read', 'act', 'sensitive', 'security', 'lending'], place: { kind: 'app', key: 'mcp' }, cell: 'authorizer', kinds: ['answer'] })]);
    await putPolicy('ask', {}, 'conn_gmail');
  });

  it('a project\'s account: its maintainers\' agents may make it ask more, only a person less', async () => {
    await store.kvSet('service-connection:conn_project', JSON.stringify({ id: 'conn_project', organizationId: org, ownerProjectId: project, toolkit: 'mcp', label: 'Shop mail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    const maintainer = (await tokens.mint({ taskId: other, profileId: 'maintainer', role: 'do', principal: 'user:alice', projectId: project, organizationId: org,
      ceiling: ['*'], grantorCaps: ['*'] })).token;
    const put = (policy: string, options: { token?: string; user?: string }) =>
      request(`/api/connections/conn_project/elicitation-policy?organizationId=${org}`, { method: 'PUT', body: { policy }, ...options });
    expect((await put('auto', { user: 'alice' })).status).toBe(200);
    expect(await (await put('ask', { token: maintainer })).json()).toMatchObject({ policy: 'ask', by: expect.stringMatching(/^task-agent:/) });
    const looser = await put('auto', { token: maintainer });
    expect(looser.status).toBe(403);
    expect((await looser.json() as any).error).toMatch(/Only a person can make Shop mail ask less .* an agent may only make it ask more/);
  });

  it('the Authorizer answers a card routed to it, as the Authorizer; not once the owner takes it back', async () => {
    await putPolicy('avatar');
    const call = archive('t2');
    const card = await openCard();
    expect(card).toMatchObject({ policy: 'avatar', avatar: 'task_judge' });
    const fork = await store.createTask({ projectId: project, title: 'Authorizer: decide Gmail\'s question', workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: 'decide', _avatarRole: 'decide' }, createdBy: { kind: 'user', userId: 'alice' } });
    const avatarToken = await agentFor(fork.id, 'avatar:task_judge');
    // A fork of the Authorizer tavya did not start to decide (anyone who may call it can start one) is not the Authorizer deciding.
    const stray = await store.createTask({ projectId: project, title: 'Authorizer at work', workflow: 'just-do', workflowVersion: '1.0.0',
      params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'alice' } });
    expect((await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: await agentFor(stray.id, 'avatar:task_judge'), method: 'POST',
      body: { action: 'accept', content: { confirm: true } } })).status).toBe(403);
    expect((await (await request(`/api/tasks/${taskId}/elicitations`, { token: avatarToken })).json() as any[]).at(-1)).toMatchObject({ mayDecide: true });
    // Not another agent, nor the task's own.
    expect((await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: otherAgent, method: 'POST', body: { action: 'accept', content: { confirm: true } } })).status).toBe(403);
    const answered = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: avatarToken, method: 'POST', body: { action: 'accept', content: { confirm: true } } });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ status: 'accepted', decidedAs: 'avatar', decidedBy: 'avatar:task_judge' });
    expect(JSON.parse((await (await call).json() as any).content[0].text)).toEqual({ action: 'accept', content: { confirm: true } });

    const call2 = archive('t3');
    const second = await openCard();
    await putPolicy('ask');
    const refused = await request(`/api/tasks/${taskId}/elicitations/${second.id}`, { token: avatarToken, method: 'POST', body: { action: 'accept', content: { confirm: true } } });
    expect(refused.status).toBe(403);
    expect((await refused.json() as any).error).toMatch(/no longer lets the Authorizer decide/);
    await request(`/api/tasks/${taskId}/elicitations/${second.id}`, { method: 'POST', body: { action: 'decline' } });
    await call2;
  }, 30_000);

  it('an approval the policy makes automatic: another agent may accept it, as tavya would — never decline it', async () => {
    const call = archive('t4');
    const card = await openCard();
    await putPolicy('auto');
    const declined = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: otherAgent, method: 'POST', body: { action: 'decline' } });
    expect(declined.status).toBe(403);
    const accepted = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: otherAgent, method: 'POST', body: { action: 'accept', content: { note: 'mine' } } });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ status: 'accepted', decidedAs: 'auto' });
    // What tavya would send, not the agent's values.
    expect(JSON.parse((await (await call).json() as any).content[0].text)).toEqual({ action: 'accept', content: { confirm: true } });
    const audit = (await store.auditRecent(50)).find((row: any) => row.action === 'mcp.elicitation.accept' && row.detail?.elicitationId === card.id) as any;
    expect(audit).toMatchObject({ principalId: AUTO_DECIDER, detail: { decidedAs: 'auto', requestedBy: `task-agent:${other}:do` } });
    await putPolicy('ask');
  }, 30_000);
});

describe('an autonomous project’s own app accounts: its Authorizer answers their questions by default', () => {
  it('reads unset as Authorizer decides for a project account where the project or its organization runs itself; a person’s stays Ask me', async () => {
    const store = await Store.create(':memory:');
    await store.claimPersonalOrganization('owner');
    const shop = await store.createProject('Shop');
    const save = (id: string, owner: Record<string, string>) => store.kvSet(`service-connection:${id}`, JSON.stringify({ id, organizationId: 'org_personal', ...owner }));
    await save('conn_project', { ownerProjectId: shop.id });
    await save('conn_person', { ownerId: 'owner' });
    expect(await elicitationPolicy(store, 'conn_project')).toEqual({ policy: 'ask', set: false });
    // The project runs itself.
    await store.kvSet(`autonomy:project:${shop.id}`, JSON.stringify({ scope: 'project' }));
    expect(await elicitationPolicy(store, 'conn_project')).toEqual({ policy: 'avatar', set: false });
    expect(await elicitationPolicy(store, 'conn_person')).toEqual({ policy: 'ask', set: false });
    // Another project, of an organization that runs itself.
    const lab = await store.createProject('Lab');
    await save('conn_lab', { ownerProjectId: lab.id });
    expect((await elicitationPolicy(store, 'conn_lab')).policy).toBe('ask');
    const { project: hq } = await store.ensureOrganizationCoordinatorProject('org_personal');
    await store.kvSet(`autonomy:project:${hq.id}`, JSON.stringify({ scope: 'organization' }));
    expect((await elicitationPolicy(store, 'conn_lab')).policy).toBe('avatar');
    // Someone's choice stands.
    await store.kvSet('mcp-answer-policy:conn_lab', JSON.stringify({ policy: 'ask', by: 'user:owner', at: 1 }));
    expect(await elicitationPolicy(store, 'conn_lab')).toMatchObject({ policy: 'ask', set: true });
  });
});
