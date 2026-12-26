import WebSocket from 'ws';
import Composio from '@composio/client';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections, type ConnectionBackend } from '../src/integrations/service-connections.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import * as network from '../src/mcp/connections/http.js';
import { ElicitingCalls } from '../src/mcp/connections/elicit-call.js';

describe('connection gateway flow', () => {
  let store: Store, tokens: TokenAuthority, home: string, base: string, close: () => Promise<void>;
  let service: ServiceConnections, org: string, project: string, otherOrg: string, taskId: string, otherTask: string;
  let agent: string, forbiddenAgent: string; let live = false;
  const signal = vi.fn(async () => {});
  const execute = vi.fn(async () => ({ successful: true, data: { messages: [{ subject: 'Fixture mail' }] } }));
  const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'MCP fixture mail' }] }));
  const readResource = vi.fn(async ({ uri }: { uri: string }) => ({ contents: [{ uri, mimeType: 'text/plain', text: 'Fixture attachment' }] }));
  const openMcp = vi.fn(async () => ({ listTools: async () => ({ tools: [{ name: 'search_emails', description: 'Search mail', inputSchema: { type: 'object' } }] }),
    callTool, readResource, getServerCapabilities: () => ({ tools: {}, resources: {} }), close: async () => {} }) as any);
  const request = (p: string, options: { method?: string; body?: unknown; token?: string; user?: string } = {}) =>
    fetch(base + p, { method: options.method ?? 'GET', headers: { 'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : { cookie: `test-user=${options.user ?? 'alice'}` }) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'connections-gateway-'));
    store = (await Store.create(':memory:')); tokens = new TokenAuthority();
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    otherOrg = (await store.createOrganization({ name: 'Other', ownerUserId: 'eve' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    const createTask = async () => (await store.createTask({ projectId: project, title: 'Read mail', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'Read mail' }, createdBy: { kind: 'user', userId: 'alice' } }));
    taskId = (await createTask()).id; otherTask = (await createTask()).id;
    const mint = async (id: string, caps: string[]) => (await tokens.mint({ taskId: id, profileId: 'developer', role: 'do', executionId: 'measured-turn', executionAttempt: 2, principal: 'user:alice', projectId: project,
      organizationId: org, ceiling: caps, grantorCaps: caps })).token;
    agent = (await mint(taskId, ['task:read', 'credential:read', 'connection:use']));
    forbiddenAgent = (await mint(otherTask, ['task:read', 'credential:read', 'connection:use']));
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    const backend: ConnectionBackend = { catalog: async () => [{ slug: 'gmail', name: 'Gmail' }],
      // Composio has every app these tests ask for but "blogger" (personal-website #9).
      toolkit: async (slug) => slug === 'blogger' ? undefined : { slug, name: slug },
      authorize: async (_user, toolkit) => {
        if (toolkit === 'twitter') throw Composio.APIError.generate(400, { error: { code: 4300, slug: 'ToolRouterV2_BadRequest',
          message: 'The following toolkits require auth configs but none exist and cannot be auto-created: twitter.' } }, undefined, new Headers());
        return { id: 'exact-account', url: 'https://connect.composio.dev/link/private' };
      },
      active: async () => live, session: async () => 'private-session',
      tools: async () => [{ slug: 'GMAIL_FETCH_EMAILS', name: 'Fetch mail', inputParameters: { type: 'object' } }], execute, disconnect: async () => {} };
    service = new ServiceConnections(store, broker, () => backend, openMcp); await service.configure('secret-api-key');
    const client = { workflow: { getHandle: () => ({ signal, query: async () => ({ status: 'waiting', stage: 'do' }) }) } } as any;
    const worlds = new WorldRegistry();
    const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', contentDir: home });
    const gateway = (await Gateway.create({ store, tokens, api, client, worlds, broker, serviceConnections: service,
      bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'test' },
      identity: { sessionActive: async (id: string, userId: string) => id === userId, connectOrganizationNames: () => {}, listUsers: () => [], session: async (headers: Headers) => {
        const user = headers.get('cookie')?.split('=')[1];
        return user ? { user: { id: user, name: user, email: `${user}@test.invalid` }, session: { id: user } } : undefined;
      } } as any,
      authorization: { capabilitiesAsync: async (principal: string) => principal === 'user:alice' ? ['*'] : ['credential:read', 'task:read'], audit: () => {} } as any,
    }));
    const running = await gateway.listen(await findFreePortFrom(49_300)); base = running.url; close = running.close;
  });
  afterAll(async () => { await close?.(); (await store?.close()); fs.rmSync(home, { recursive: true, force: true }); });

  it('lets an installation operator register sign-in apps for MCP servers; the secret is write-only', async () => {
    const google = '/api/settings/oauth-apps/' + encodeURIComponent('https://accounts.google.com');
    expect(routeCapability('PUT', '/api/settings/oauth-apps/accounts.google.com')).toBe('settings:write');
    expect((await request(google, { token: agent, method: 'PUT', body: { clientId: 'x', clientSecret: 'y' } })).status).toBe(403);
    const saved = await request(google, { method: 'PUT', body: { clientId: 'gid.apps.googleusercontent.com', clientSecret: 'g-secret' } });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ server: 'accounts.google.com', clientId: 'gid.apps.googleusercontent.com', hasSecret: true });
    const listed = await (await request('/api/settings/oauth-apps')).json() as any;
    expect(listed.apps).toEqual([{ server: 'accounts.google.com', clientId: 'gid.apps.googleusercontent.com', hasSecret: true }]);
    // Where the app must send people back after signing in.
    expect(listed.redirectUri).toMatch(/\/mcp-callback$/);
    expect(JSON.stringify(listed)).not.toContain('g-secret');
    expect((await request(google, { method: 'PUT', body: { clientId: '' } })).status).toBe(400);
    expect((await request('/api/settings/oauth-apps/' + encodeURIComponent('http://insecure.example'), { method: 'PUT', body: { clientId: 'x' } })).status).toBe(400);
    expect((await request(google, { method: 'DELETE' })).status).toBe(200);
    expect((await (await request('/api/settings/oauth-apps')).json() as any).apps).toEqual([]);
  });
  it('defaults off and requires installation authority for opt-in', async () => {
    expect(await (await request('/api/settings/global/timing')).json()).toEqual({enabled:false});
    expect((await request('/api/meta').then(r=>r.json()) as any).timingEnabled).toBe(false);
    expect((await request('/api/settings/global/timing', {token:agent, method:'PUT',body:{values:{enabled:true}}})).status).toBe(403);
    expect((await request('/api/settings/global/timing', {method:'PUT',body:{values:{enabled:'true'}}})).status).toBe(400);
    expect((await request('/api/settings/global/timing', {method:'PUT',body:{values:{enabled:true}}})).status).toBe(200);
  });
  it('renders a durable request, accepts owner sign-in, verifies the account, and resumes the exact task', async () => {
    const res = await request('/api/connections/request', { token: agent, method: 'POST', body: { toolkit: 'gmail', why: 'Read my mail' } });
    expect(res.status).toBe(200); const pending: any = await res.json();
    expect(pending.status).toBe('needs_connection');
    const id = pending.connection.id;
    const listing = await request(`/api/connections?taskId=${taskId}&organizationId=${org}`);
    expect((await listing.json() as any[])[0].id).toBe(id);
    const begin = await request(`/api/connections/connect?organizationId=${org}`, { method: 'POST', body: { id } });
    expect(begin.status).toBe(200); expect(await begin.json()).toMatchObject({ url: 'https://connect.composio.dev/link/private' });
    expect((await request(`/api/connections/${id}/refresh?organizationId=${org}`, { method: 'POST', body: {} })).status).toBe(200);
    expect(signal).not.toHaveBeenCalled();
    live = true;
    const refreshed = await request(`/api/connections/${id}/refresh?organizationId=${org}`, { method: 'POST', body: {} });
    expect(await refreshed.json()).toMatchObject({ status: 'active' });
    await vi.waitFor(() => expect(signal).toHaveBeenCalled());
    expect(signal.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(id) }), 'do']));
    const search = await request(`/api/connections/${id}/tools?search=mail`, { token: agent });
    expect(search.status).toBe(200); expect(await search.json()).toEqual([expect.objectContaining({ slug: 'GMAIL_FETCH_EMAILS' })]);
    const result = await request(`/api/connections/${id}/execute`, { token: agent, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
    expect(result.status).toBe(200); expect(await result.json()).toMatchObject({ successful: true });
    const timing = (await store.eventsOfType(taskId, 'timing')).map(e => e.payload);
    expect(timing).toEqual(expect.arrayContaining([expect.objectContaining({
      name: 'service.execution', phase: 'end', turnId: 'measured-turn', attempt: 2, status: 'ok',
    })]));
    const report = await request(`/api/tasks/${taskId}/timing`);
    expect(report.status).toBe(200);
    expect((await report.json() as any).observations.length).toBeGreaterThan(0);
    expect((await request(`/api/tasks/${taskId}/timing`, { token: agent })).status).toBe(403);
    for (const secret of ['exact-account', 'private-session', 'Fixture mail', 'secret-api-key']) expect(JSON.stringify(timing)).not.toContain(secret);
    await request('/api/settings/global/timing', {method:'PUT',body:{values:{enabled:false}}});
    // Switched off is the installation's state, not a fault (tavya-error
    // 1c86f3f510e6d956: a plain Error answered 500 and was reported as a bug).
    const off = await request(`/api/tasks/${taskId}/timing`);
    expect(off.status).toBe(409);
    expect(await off.json()).toEqual({ error: 'Timing is off for this installation', code: 'feature_off' });
    expect((await (await request(`/api/tasks/${taskId}/events`)).json() as any[]).some(e=>e.type==='timing')).toBe(false);
    expect((await (await request(`/api/activity?organizationId=${org}`)).json() as any[]).some(e=>e.type==='timing')).toBe(false);
    const count = (await store.eventsOfType(taskId,'timing')).length;
    expect(count).toBeGreaterThan(0);
    expect((await request(`/api/connections/${id}/execute`, { token: agent, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } })).status).toBe(200);
    expect((await store.eventsOfType(taskId,'timing'))).toHaveLength(count);
    await request('/api/settings/global/timing', {method:'PUT',body:{values:{enabled:true}}});
    expect((await request(`/api/tasks/${taskId}/timing`)).status).toBe(200);
    const exposed = JSON.stringify(await (await request('/api/connections', { token: agent })).json());
    for (const secret of ['exact-account', 'private-session', 'secret-api-key', '/link/private']) expect(exposed).not.toContain(secret);
  });
  it('pushes settings to existing sockets and hides timing events while off', async () => {
    // Events recorded while timing is on reach a live socket; only events
    // recorded while it is off must stay hidden. The "on" event is recorded once
    // the socket is live: one recorded before it connects may or may not be
    // replayed, and asserting it was is what made this test flaky.
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', {headers:{cookie:'test-user=alice'}});
    const messages: any[] = [];
    ws.on('message',data=>messages.push(JSON.parse(String(data))));
    const timing = (name: string) => messages.some(e=>e.type==='timing' && e.payload?.name===name);
    try {
      await vi.waitFor(()=>expect(messages.some(e=>e.type==='timing.setting' && e.enabled===true)).toBe(true));
      (await store.appendEvent({taskId,type:'timing',ts:Date.now(),payload:{name:'recorded-while-on'}}));
      await vi.waitFor(()=>expect(timing('recorded-while-on')).toBe(true), {timeout:3000});
      (await store.setSettings('global','timing',{enabled:false}));
      await vi.waitFor(()=>expect(messages.some(e=>e.type==='timing.setting' && e.enabled===false)).toBe(true), {timeout:3000});
      (await store.appendEvent({taskId,type:'timing',ts:Date.now(),payload:{name:'hidden'}}));
      (await store.appendEvent({taskId,type:'fixture.visible',ts:Date.now(),payload:{}}));
      await vi.waitFor(()=>expect(messages.some(e=>e.type==='fixture.visible')).toBe(true));
      expect(timing('hidden')).toBe(false);
    } finally {ws.close();}
  });
  it('enforces task, tenant, owner, and execution capability independently', async () => {
    const id = (await service.all())[0]!.id;
    // Alice's own tasks would use her account at once (wiki features/personal-items): make them ask.
    await service.setSharing(org, id, 'alice', { visibility: 'private', ownTasks: 'ask', decides: 'me' });
    expect((await request(`/api/connections/${id}/execute`, { token: forbiddenAgent, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } })).status).toBe(403);
    expect((await request(`/api/connections/${id}/refresh?organizationId=${org}`, { user: 'bob', method: 'POST', body: {} })).status).toBe(403);
    expect((await request(`/api/connections/${id}/refresh?organizationId=${otherOrg}`, { method: 'POST', body: {} })).status).toBe(404);
    expect((await request(`/api/connections/connect`, { token: agent, method: 'POST', body: { id } })).status).toBe(403);
    const readOnly = (await tokens.mint({ taskId, profileId: 'reader', principal: 'user:alice', projectId: project, organizationId: org,
      ceiling: ['credential:read', 'task:read'], grantorCaps: ['credential:read', 'task:read'] })).token;
    expect((await request(`/api/connections/${id}/execute`, { token: readOnly, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } })).status).toBe(403);
    expect((await request(`/api/connections/${id}/access?organizationId=${org}`, { method: 'PUT', body: { projectIds: [project] } })).status).toBe(200);
    expect((await request(`/api/connections/${id}/execute`, { token: forbiddenAgent, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } })).status).toBe(200);
  });
  it('lets the owner allow an existing account for another task without signing in again', async () => {
    const account = (await service.all()).find(c => c.toolkit === 'gmail' && c.status === 'active')!.id;
    // (Her own tasks ask for it: set in the test above.)
    const elsewhere = (await store.createProject('Elsewhere', {}, org)).id;
    const task = (await store.createTask({ projectId: elsewhere, title: 'Mail', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'Mail' }, createdBy: { kind: 'user', userId: 'alice' } })).id;
    const mint = async (caps: string[]) => (await tokens.mint({ taskId: task, profileId: 'developer', role: 'do', principal: 'user:alice',
      projectId: elsewhere, organizationId: org, ceiling: caps, grantorCaps: caps })).token;
    // A task that could not use the account must not send its owner through sign-in first.
    expect((await request('/api/connections/request', { token: await mint(['task:read', 'credential:read']), method: 'POST', body: { toolkit: 'gmail', why: 'Mail' } })).status).toBe(403);
    const token = await mint(['task:read', 'credential:read', 'connection:use']);
    const pending: any = await (await request('/api/connections/request', { token, method: 'POST', body: { toolkit: 'gmail', why: 'Mail' } })).json();
    expect(pending.status).toBe('needs_connection');
    const rows = await (await request(`/api/connections?taskId=${task}&organizationId=${org}`)).json() as any[];
    expect(rows).toEqual([expect.objectContaining({ id: pending.connection.id, reusable: [{ id: account, label: 'gmail', createdAt: expect.any(Number) }] })]);
    expect((await (await request(`/api/connections?taskId=${task}&organizationId=${org}`, { user: 'bob' })).json() as any[])[0]?.reusable ?? []).toEqual([]);
    const allowed = await request(`/api/connections/connect?organizationId=${org}`, { method: 'POST', body: { id: pending.connection.id, useConnectionId: account } });
    expect(await allowed.json()).toEqual({ connection: expect.objectContaining({ status: 'active' }) });
    await vi.waitFor(() => expect(signal.mock.calls.some(call => JSON.stringify(call).includes(pending.connection.id))).toBe(true));
    const result = await request(`/api/connections/${pending.connection.id}/execute`, { token, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } });
    expect(result.status).toBe(200);
    expect((await request(`/api/connections/${account}/execute`, { token, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } })).status).toBe(403);
  });
  it('requests a native MCP server, finishes the owner sign-in callback, resumes the task, and calls its tools', async () => {
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    vi.spyOn(network, 'publicStreamFetch').mockResolvedValue(new Response('', { status: 401 }));
    vi.spyOn(network, 'publicFetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init); const body = await req.text();
      if (req.url.includes('oauth-protected-resource')) return json({ resource: 'https://mail.example/mcp', authorization_servers: ['https://auth.example'] });
      if (req.url.includes('.well-known')) return json({ issuer: 'https://auth.example', authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://auth.example/token',
        registration_endpoint: 'https://auth.example/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
      if (req.url.endsWith('/register')) return json({ ...JSON.parse(body), client_id: 'client' });
      if (req.url.endsWith('/token')) return json({ access_token: 'mcp-access-secret', token_type: 'Bearer', refresh_token: 'mcp-refresh-secret', expires_in: 3600 });
      throw new Error(`Unexpected request ${req.url}`);
    });
    expect((await request('/api/connections/request', { token: agent, method: 'POST', body: { why: 'Read mail' } })).status).toBe(400);
    const pending: any = await (await request('/api/connections/request', { token: agent, method: 'POST', body: { mcp: 'https://mail.example/mcp', why: 'Read mail' } })).json();
    expect(pending).toMatchObject({ status: 'needs_connection', connection: { label: 'mail.example', mcp: { auth: 'oauth' } } });
    const id = pending.connection.id;
    const begin: any = await (await request(`/api/connections/connect?organizationId=${org}`, { method: 'POST', body: { id } })).json();
    expect(begin).toMatchObject({ callback: 'mcp', connection: { status: 'connecting' } });
    const authorization = new URL(begin.url);
    expect(authorization.searchParams.get('redirect_uri')).toMatch(/\/mcp-callback$/);
    const state = authorization.searchParams.get('state');
    expect((await request(`/api/connections/${id}/callback?organizationId=${org}`, { user: 'bob', method: 'POST', body: { state, code: 'code' } })).status).toBe(403);
    signal.mockClear();
    const finished = await request(`/api/connections/${id}/callback?organizationId=${org}`, { method: 'POST', body: { state, code: 'code' } });
    expect(await finished.json()).toMatchObject({ status: 'active' });
    await vi.waitFor(() => expect(signal.mock.calls.some(call => JSON.stringify(call).includes(id))).toBe(true));
    const tools: any = await (await request(`/api/connections/${id}/tools?search=mail`, { token: agent })).json();
    expect(tools).toEqual([expect.objectContaining({ slug: 'search_emails' })]);
    const result = await request(`/api/connections/${id}/execute`, { token: agent, method: 'POST', body: { tool: 'search_emails', arguments: { query: 'invoice' } } });
    expect(await result.json()).toEqual({ content: [{ type: 'text', text: 'MCP fixture mail' }] });
    expect(openMcp.mock.lastCall?.slice(0, 2)).toEqual([{ type: 'http', url: 'https://mail.example/mcp' }, { Authorization: 'Bearer mcp-access-secret' }]);
    // The gateway can put a server's question to the account's owner, so its sessions say so (wiki features/mcp-elicitation).
    expect((openMcp.mock.lastCall as unknown[] | undefined)?.[3]).toBeInstanceOf(ElicitingCalls);
    const exposed = JSON.stringify([await (await request('/api/connections', { token: agent })).json(), await (await request(`/api/connections?organizationId=${org}`)).json()]);
    for (const secret of ['mcp-access-secret', 'mcp-refresh-secret', String(state)]) expect(exposed).not.toContain(secret);
    vi.restoreAllMocks();
  });
  it('opens a resource an app tool linked, for the tasks the account is shared with only', async () => {
    expect(routeCapability('POST', '/api/connections/conn_x/resources/read')).toBe('connection:use');
    const id = 'conn_resources';
    await store.kvSet(`service-connection:${id}`, JSON.stringify({ id, organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Drive', projectIds: [project],
      status: 'active', mcp: { type: 'http', url: 'https://drive.example/mcp', auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    const read = (token: string, uri: unknown) => request(`/api/connections/${id}/resources/read`, { token, method: 'POST', body: { uri } });
    const opened = await read(agent, 'drive://files/report.txt');
    expect(await opened.json()).toEqual({ contents: [{ uri: 'drive://files/report.txt', mimeType: 'text/plain', bytes: 18, text: 'Fixture attachment' }] });
    expect(readResource).toHaveBeenLastCalledWith({ uri: 'drive://files/report.txt' }, expect.anything());
    expect((await read(agent, 'not a uri')).status).toBe(400);
    // A person's session is not a task: resources, like tools, are opened by a task's agent.
    expect((await request(`/api/connections/${id}/resources/read?organizationId=${org}`, { method: 'POST', body: { uri: 'drive://x' } })).status).toBe(403);
    const audit = JSON.stringify(await store.auditRecent(20));
    expect(audit).toContain('connection.read-resource');
  });
  it('lets a task ask for an account it uses to be signed in again', async () => {
    const account = (await service.all()).find(c => c.toolkit === 'gmail' && c.taskId === taskId && c.status === 'active' && !c.grantedConnectionId)!.id;
    const ask = (token: string, body: unknown) => request('/api/connections/request', { token, method: 'POST', body });
    // Asking for the app again only finds the account it already has.
    expect(await (await ask(agent, { toolkit: 'gmail', why: 'Create filters' })).json()).toMatchObject({ status: 'connected', connection: { id: account } });
    const other = (await store.createTask({ projectId: (await store.createProject('Other', {}, org)).id, title: 'Mail', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'Mail' } })).id;
    const outsider = (await tokens.mint({ taskId: other, profileId: 'developer', role: 'do', principal: 'user:alice', projectId: project, organizationId: org,
      ceiling: ['task:read', 'connection:use'], grantorCaps: ['task:read', 'connection:use'] })).token;
    expect((await ask(outsider, { reconnect: account, why: 'Create filters' })).status).toBe(403);
    const pending: any = await (await ask(agent, { reconnect: account, why: 'Gmail refused filters: missing settings permission' })).json();
    expect(pending).toMatchObject({ status: 'needs_connection', connection: { reconnects: account, status: 'requested' } });
    expect(pending.detail).toMatch(/sign in again/);
    const rows = await (await request(`/api/connections?taskId=${taskId}&organizationId=${org}`)).json() as any[];
    expect(rows.find(row => row.id === pending.connection.id)?.reusable).toBeUndefined();
    // Owner-based (task #1093): only its owner signs in again, and anyone else is told who that is.
    store.connectUserNames(() => [{ id: 'alice', name: 'Alice Owner' }, { id: 'bob', name: 'Bob Admin' }]);
    const refused = await request(`/api/connections/connect?organizationId=${org}`, { user: 'bob', method: 'POST', body: { id: pending.connection.id } });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as any).error).toBe('Only Alice Owner can sign in again to their gmail account.');
    const forBob = await (await request(`/api/connections?taskId=${taskId}&organizationId=${org}`, { user: 'bob' })).json() as any[];
    expect(forBob.find(row => row.id === pending.connection.id)).toMatchObject({ canManage: false, waitingOn: 'Alice Owner' });
    const forAlice = await (await request(`/api/connections?taskId=${taskId}&organizationId=${org}`)).json() as any[];
    expect(forAlice.find(row => row.id === pending.connection.id)).toMatchObject({ canManage: true });
    expect(forAlice.find(row => row.id === pending.connection.id).waitingOn).toBeUndefined();
    const refresh = await request(`/api/connections/${pending.connection.id}/refresh?organizationId=${org}`, { user: 'bob', method: 'POST', body: {} });
    expect(refresh.status).toBe(403);
    expect(((await refresh.json()) as any).error).toBe('Only Alice Owner can sign in again to their gmail account.');
    expect(await (await request(`/api/connections/connect?organizationId=${org}`, { method: 'POST', body: { id: pending.connection.id } })).json())
      .toMatchObject({ url: 'https://connect.composio.dev/link/private', connection: { status: 'connecting' } });
    signal.mockClear();
    expect(await (await request(`/api/connections/${pending.connection.id}/refresh?organizationId=${org}`, { method: 'POST', body: {} })).json())
      .toMatchObject({ id: pending.connection.id, status: 'active', grantedConnectionId: account });
    await vi.waitFor(() => expect(signal.mock.calls.some(call => JSON.stringify(call).includes('signed in again'))).toBe(true));
    expect((await request(`/api/connections/${pending.connection.id}/execute`, { token: agent, method: 'POST', body: { tool: 'GMAIL_FETCH_EMAILS', arguments: {} } })).status).toBe(200);
  });
  it('declines an unclaimed request without requiring an account', async () => {
    const pending = (await service.request(org, 'slack', taskId, 'do', 'Read Slack'));
    const response = await request(`/api/connections/${pending.id}/disconnect?organizationId=${org}`, { method: 'POST', body: {} });
    expect(response.status).toBe(200);
    expect((await service.pending(taskId))).toHaveLength(0);
  });
  it('dismisses a request silently: it stays pending, the agent cannot dismiss it', async () => {
    const pending = (await service.request(org, 'notion', taskId, 'do', 'Read Notion'));
    const dismiss = (token?: string) => request(`/api/connections/${pending.id}/dismiss?organizationId=${org}`, { method: 'POST', body: {}, token });
    expect((await dismiss(agent)).status).toBe(403);
    signal.mockClear();
    const response = await dismiss();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'requested', dismissed: { by: 'user:alice' } });
    expect((await service.pending(taskId))).toEqual(expect.arrayContaining([expect.objectContaining({ id: pending.id, dismissed: expect.any(Object) })]));
    expect((await store.eventsOfType(taskId, 'connection.dismissed'))).toEqual([expect.objectContaining({ payload: { requestId: pending.id } })]);
    // A task waiting on its requests checks them again: an ignored one holds nothing.
    expect(signal).toHaveBeenCalledWith('connectionsChanged');
    (await service.disconnect(org, pending.id, 'alice'));
  });
  it('announces each change of a task\'s request on the task, once, however it changed', async () => {
    // The conversation's Connect row follows these events; a change saved
    // without one (a sign-in started in another tab, an account the agent's
    // call found gone) stayed stale until a reload.
    const ask = async () => (await (await request('/api/connections/request', { token: agent, method: 'POST', body: { toolkit: 'linear', why: 'Track issues' } })).json()) as any;
    const id = (await ask()).connection.id;
    expect((await ask()).connection.id).toBe(id);
    const events = async () => (await store.eventsSince(taskId, 0))
      .filter(event => event.type.startsWith('connection.') && (event.payload as any).requestId === id).map(event => [event.type, event.payload]);
    expect(await events()).toEqual([['connection.requested', { requestId: id, connectionId: id, toolkit: 'linear', why: 'Track issues' }]]);
    (await service.dismiss(org, id, 'user:alice'));
    (await service.connect(org, 'alice', { id }));
    (await service.disconnect(org, id, 'alice'));
    expect((await events()).slice(1)).toEqual([
      ['connection.dismissed', { requestId: id }],
      ['connection.updated', { requestId: id, connectionId: id, status: 'connecting' }],
      ['connection.updated', { requestId: id, connectionId: id, status: 'disconnected' }],
    ]);
  });
  it('refreshes the task’s one card when its agent asks again, and says so (admin_docs #6)', async () => {
    const ask = async (why: string) => (await (await request('/api/connections/request', { token: agent, method: 'POST', body: { toolkit: 'airtable', why } })).json()) as any;
    const first = await ask('Read the base');
    expect(first.refreshed).toBeUndefined();
    const again = await ask('Read the sales base');
    expect(again).toMatchObject({ status: 'needs_connection', refreshed: true, connection: { id: first.connection.id, why: 'Read the sales base' } });
    expect(again.detail).toMatch(/Do not ask again/);
    // A sign-in nobody finishes: the agent hears that the card stays, and not to ask again.
    const wasLive = live; live = false;
    await request(`/api/connections/connect?organizationId=${org}`, { method: 'POST', body: { id: first.connection.id } });
    const later = Date.now() + 31 * 60_000; vi.spyOn(Date, 'now').mockReturnValue(later);
    signal.mockClear();
    expect(await (await request(`/api/connections/${first.connection.id}/refresh?organizationId=${org}`, { method: 'POST', body: {} })).json())
      .toMatchObject({ status: 'expired', attempt: { endedAt: later } });
    await vi.waitFor(() => expect(signal.mock.calls.some(call => JSON.stringify(call).includes('do not request it again'))).toBe(true));
    const rows = await (await request(`/api/connections?taskId=${taskId}&organizationId=${org}`)).json() as any[];
    expect(rows.filter(row => row.toolkit === 'airtable')).toEqual([expect.objectContaining({ id: first.connection.id, status: 'expired', attempt: { endedAt: later } })]);
    const reopened = await ask('Read the sales base, please');
    expect(reopened).toMatchObject({ refreshed: true, connection: { id: first.connection.id, status: 'requested' } });
    expect(reopened.detail).toMatch(/did not finish/);
    vi.restoreAllMocks(); live = wasLive;
    (await service.disconnect(org, first.connection.id, 'alice'));
  });
  it('refuses an app Composio does not have, and tells the agent why a Connect cannot work (personal-website #9)', async () => {
    const refused = await request('/api/connections/request', { token: agent, method: 'POST', body: { toolkit: 'blogger', why: 'Post to my blog' } });
    expect(refused.status).toBe(404);
    const { error } = await refused.json() as any;
    expect(error).toMatch(/^Composio has no app called blogger\. No request was made\. Close matches in Composio: gmail \(Gmail\)\./);
    expect(error).toMatch(/request_connection\(\{mcp\}\).*request_credential/);
    const rows = async () => await (await request(`/api/connections?taskId=${taskId}&organizationId=${org}`)).json() as any[];
    expect((await rows()).filter(row => row.toolkit === 'blogger')).toEqual([]);
    // An app Composio cannot sign anyone in to: the person's Connect says why, the card keeps saying it, the agent is told.
    const asked = await (await request('/api/connections/request', { token: agent, method: 'POST', body: { toolkit: 'twitter', why: 'Post a thread' } })).json() as any;
    expect(asked.status).toBe('needs_connection');
    signal.mockClear();
    const connect = await request(`/api/connections/connect?organizationId=${org}`, { method: 'POST', body: { id: asked.connection.id } });
    expect(connect.status).toBe(409);
    expect(await connect.json()).toEqual({ error: 'twitter can’t be connected through Composio without its own sign-in setup.' });
    expect((await rows()).filter(row => row.toolkit === 'twitter')).toEqual([expect.objectContaining({ id: asked.connection.id, status: 'expired',
      unavailable: 'twitter can’t be connected through Composio without its own sign-in setup.' })]);
    await vi.waitFor(() => expect(signal.mock.calls.some(call => JSON.stringify(call).includes('twitter can’t be connected: twitter can’t be connected through Composio')
      && JSON.stringify(call).includes('request_credential'))).toBe(true), { timeout: 15_000 });
    (await service.disconnect(org, asked.connection.id, 'alice'));
  });
  it('keeps provider configuration installation-scoped and write-only', async () => {
    expect(routeCapability('PUT', '/api/connections/config')).toBe('settings:write');
    const config = await request('/api/connections/config', { token: agent });
    expect(await config.json()).toEqual({ configured: true, instant: false, canConfigure: false });
    expect((await request('/api/connections/config', { token: agent, method: 'PUT', body: { apiKey: 'other-key' } })).status).toBe(403);
  });
  it('includes project-shared accounts in human Tools search without exposing other private accounts', async () => {
    const shared = await service.connect(org, 'bob', { toolkit: 'calendar' });
    await service.share(org, shared.connection.id, 'bob', [project]);
    const privateAccount = await service.connect(org, 'bob', { toolkit: 'drive' });
    const response = await request(`/api/connections?organizationId=${org}&projectId=${project}`);
    expect(response.status).toBe(200);
    const rows = await response.json() as any[];
    expect(rows.some(c => c.id === shared.connection.id)).toBe(true);
    expect(rows.some(c => c.id === privateAccount.connection.id)).toBe(false);
    expect((await request(`/api/connections?organizationId=${otherOrg}&projectId=${project}`)).status).toBe(403);
    expect((await request(`/api/connections/${shared.connection.id}/disconnect?organizationId=${org}`, { method: 'POST', body: {} })).status).toBe(403);
  });

  it('names each account’s app and says which task a use of it is with, to people who may read that task', async () => {
    const rows = await (await request(`/api/connections?organizationId=${org}`)).json() as any[];
    const use = rows.find((c) => c.toolkit === 'gmail' && c.grantedConnectionId && c.status === 'active');
    const account = rows.find((c) => c.id === use.grantedConnectionId);
    expect(account).toMatchObject({ label: 'gmail', appName: 'Gmail' });
    expect(account).not.toHaveProperty('task');
    const task = (await store.getTask(use.taskId))!;
    expect(use).toMatchObject({ appName: 'Gmail', task: { id: task.id, num: task.num, title: task.title, projectId: task.projectId } });
    // A task's agent is told neither: they are for a person's page.
    const own = await (await request('/api/connections', { token: agent })).json() as any[];
    expect(own.length).toBeGreaterThan(0);
    for (const c of own) { expect(c).not.toHaveProperty('appName'); expect(c).not.toHaveProperty('task'); }
  });
});
