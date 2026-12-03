import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections, type ConnectionBackend, type ServiceConnection } from '../src/integrations/service-connections.js';
import { CONNECTION_PREFIX } from '../src/integrations/connection-requests.js';
import { setPersonalAvatar } from '../src/platform/personal-owner.js';
import { DEFAULT_SHARING } from '../src/domain/personal-items.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * A person's own app accounts (wiki features/personal-items § App
 * connections): who reaches each (visible in the organization, or only their
 * tasks), whose tasks use it at once, and who allows the rest — its owner or
 * the Avatār they chose, never an Administrator, a Super-administrator or the
 * organization's Avatār. tavya picks the account for a need in order: the
 * task's own, its person's, the project's, then another member's.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let service: ServiceConnections;
let api: KarmaxApi;
let org: string;
let shop: { id: string; name: string };
let port = 49_900;
const execute = vi.fn(async () => ({ successful: true }));

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-connections-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(org), profileId: 'administrator' });
  for (const user of ['abhi', 'jane']) await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
  for (const user of ['admin', 'abhi', 'jane']) await store.setOrganizationMembership(org, user, 'member');
  store.connectUserNames(() => ([['abhi', 'Abhimanyu'], ['jane', 'Jane'], ['owner', 'Olga'], ['admin', 'Ada']] as const).map(([id, name]) => ({ id, name })));
  const broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  const backend: ConnectionBackend = { catalog: async () => [], authorize: async () => ({ id: 'ca_new', url: 'https://connect.composio.dev/link/x' }),
    active: async () => true, session: async () => 'session', tools: async () => [], execute, disconnect: async () => {} };
  service = new ServiceConnections(store, broker, () => backend);
  await service.configure('composio-key');
  const worlds = new WorldRegistry();
  const client = { workflow: { start: async () => ({}), getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, serviceConnections: service, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'personal connections' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function person(userId: string, projectId?: string) {
  const caps = await authorization.capabilities(`user:${userId}`, projectId, org);
  return (await tokens.mintPrincipal(`user:${userId}`, caps, projectId, undefined, org)).token;
}
/** A task's agent; `principal` an Avatār's (`avatar:<id>`) for its fork. */
async function agent(taskId: string, userId: string, principal = `user:${userId}`) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const task = async (userId: string, title = 'Work', params: Record<string, unknown> = {}) => (await store.createTask({ projectId: shop.id, title,
  workflow: 'just-do', workflowVersion: '1', params: { prompt: '', ...params }, createdBy: { kind: 'user', userId } })).id;
/** A person's connected Gmail account, as signing in leaves it (`sharing` absent: one connected before sharing existed). */
async function account(ownerId: string, extra: Partial<ServiceConnection> = {}, organizationId = org): Promise<string> {
  const id = `conn_${ownerId}_${Math.random().toString(36).slice(2, 8)}`;
  await store.kvSet(CONNECTION_PREFIX + id, JSON.stringify({ id, organizationId, ownerId, toolkit: 'gmail', label: `${ownerId} mail`, projectIds: [],
    status: 'active', accountId: `ca_${id}`, sessionId: `s_${id}`, createdAt: Date.now(), updatedAt: Date.now(), sharing: { ...DEFAULT_SHARING }, ...extra }));
  return id;
}
const ask = (token: string, body: Record<string, unknown> = { toolkit: 'gmail' }) => call(token, 'POST', '/api/connections/request', { why: 'Read the mail', ...body });
const run = (token: string, id: string) => call(token, 'POST', `/api/connections/${id}/execute`, { tool: 'GMAIL_FETCH_EMAILS', arguments: {} });
const sharing = async (id: string) => (JSON.parse((await store.kvGet(CONNECTION_PREFIX + id))!) as ServiceConnection).sharing;

describe('a person’s own app account', () => {
  it('a new one is visible and allowed to its owner’s tasks; one connected before keeps how it worked', async () => {
    // Signing in makes a person's account, shared as new accounts are.
    const request = await service.request(org, 'gmail', await task('abhi'), 'do', 'mail');
    await service.connect(org, 'abhi', { id: request.id });
    await service.refresh(org, request.id);
    expect(await sharing(request.id)).toEqual(DEFAULT_SHARING);
    // One from before: private, its owner's tasks ask, they decide.
    const legacy = await account('jane', { sharing: undefined });
    const mine = await agent(await task('jane'), 'jane');
    const asked = await ask(mine);
    expect(asked.body).toMatchObject({ status: 'needs_connection', connection: { offers: [legacy] } });
    expect((await ask(await agent(await task('abhi'), 'abhi'))).body).toMatchObject({ status: 'connected', connection: { id: request.id } });
    // Jane's old account is offered to nobody else.
    const other = (await call(await agent(await task('admin'), 'admin'), 'GET', '/api/connections')).body;
    expect(other.map((c: any) => c.id)).not.toContain(legacy);
  });

  it('its owner’s own tasks use it at once (live), or ask when they say so', async () => {
    const id = await account('abhi');
    const mine = await agent(await task('abhi'), 'abhi');
    const got = await ask(mine);
    expect(got.body).toMatchObject({ status: 'connected', connection: { id, owner: { kind: 'person', userId: 'abhi', name: 'Abhimanyu', you: true } } });
    expect((await run(mine, id)).status).toBe(200);
    // Ask: the same task's next call is refused, and a request asks Abhi himself.
    await service.setSharing(org, id, 'abhi', { ...DEFAULT_SHARING, ownTasks: 'ask' });
    expect((await run(mine, id)).status).toBe(403);
    const asked = await ask(await agent(await task('abhi'), 'abhi'));
    expect(asked.body).toMatchObject({ status: 'needs_connection', connection: { offers: [id], audience: ['user:abhi'] } });
    const card = asked.body.connection.id;
    const todo = (await api.listTodos(await person('abhi', shop.id), asked.body.connection.taskId)).items
      .find((item: any) => item.kind && String(item.id).includes(card));
    expect(todo).toMatchObject({ title: expect.stringMatching(/^Let your task #\d+ use your abhi mail account\?$/), mayDecide: true });
  });

  it('visible: another member’s task may ask for it, and only its owner allows it — not admins, Super-administrators or the organization’s Avatār', async () => {
    const id = await account('abhi');
    const janes = await task('jane');
    const asker = await agent(janes, 'jane');
    // Jane's agent sees it, whose it is, and that it must ask.
    const listed = (await call(asker, 'GET', '/api/connections')).body;
    expect(listed).toEqual([expect.objectContaining({ id, usable: false, owner: { kind: 'person', userId: 'abhi', name: 'Abhimanyu' } })]);
    expect(JSON.stringify(listed)).not.toContain('ca_conn');
    expect((await run(asker, id)).body.error).toMatch(/Abhimanyu’s\. Ask for it with request_connection/);
    const asked = await ask(asker);
    expect(asked.body).toMatchObject({ status: 'needs_connection', connection: { offers: [id], audience: ['user:abhi'] } });
    expect(asked.body.detail).toMatch(/^Abhimanyu asked to allow it/);
    const card = asked.body.connection.id as string;
    const todo = (await api.listTodos(await person('owner', shop.id), janes)).items.find((item: any) => item.kind && String(item.id).includes(card));
    expect(todo).toMatchObject({ title: expect.stringMatching(/^Let Jane’s task #\d+ use Abhimanyu’s abhi mail account\?$/), mayDecide: false, waitingOn: 'Abhimanyu' });

    const judge = await task('owner', 'Org Avatār', { avatar: { callableBy: ['@everyone'], roles: ['confirm'] } });
    for (const token of [await person('owner'), await person('admin'), await person('jane'),
      await agent(await task('owner', 'decide'), 'owner', `avatar:${judge}`), await agent(await task('abhi'), 'abhi')]) {
      const refused = await call(token, 'POST', `/api/connections/${card}/allow?organizationId=${org}`, { account: id });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/^Only Abhimanyu/);
    }
    // Nor can an admin answer it with Abhi's account by the old route.
    expect((await call(await person('admin'), 'POST', `/api/connections/connect?organizationId=${org}`, { id: card, useConnectionId: id })).status).toBe(403);
    const allowed = await call(await person('abhi'), 'POST', `/api/connections/${card}/allow?organizationId=${org}`, { account: id });
    expect(allowed.body).toMatchObject({ status: 'active', grantedConnectionId: id, grantedBy: 'user:abhi' });
    expect((await run(asker, card)).status).toBe(200);
    // Only for that task: Jane's next task asks again.
    expect((await ask(await agent(await task('jane'), 'jane'))).body.status).toBe('needs_connection');
  });

  it('“always for this person” lets their tasks use it at once; a decline closes a request asking only it', async () => {
    const id = await account('abhi');
    const first = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    expect((await call(await person('abhi'), 'POST', `/api/connections/${first}/allow?organizationId=${org}`, { account: id, action: 'always' })).status).toBe(200);
    expect((await sharing(id))?.people).toEqual({ jane: 'use' });
    const later = await agent(await task('jane'), 'jane');
    expect((await ask(later)).body).toMatchObject({ status: 'connected', connection: { id } });
    expect((await run(later, id)).status).toBe(200);
    // Ada's task still asks; Abhi declines and the request is declined.
    const adas = (await ask(await agent(await task('admin'), 'admin'))).body.connection.id;
    const declined = await call(await person('abhi'), 'POST', `/api/connections/${adas}/allow?organizationId=${org}`, { account: id, action: 'deny' });
    expect(declined.body).toMatchObject({ status: 'denied' });
  });

  it('private: nobody else’s task sees or is offered it', async () => {
    const id = await account('abhi', { sharing: { ...DEFAULT_SHARING, visibility: 'private' } });
    const asker = await agent(await task('jane'), 'jane');
    expect((await call(asker, 'GET', '/api/connections')).body).toEqual([]);
    const asked = await ask(asker);
    expect(asked.body.status).toBe('needs_connection');
    expect(asked.body.connection.offers).toBeUndefined();
    expect((await ask(asker, { connection: id })).status).toBe(404);
    // Abhi's own tasks still use it.
    expect((await ask(await agent(await task('abhi'), 'abhi'))).body).toMatchObject({ status: 'connected', connection: { id } });
  });

  it('the Avatār its owner chose decides when the account lets it, never the project’s or organization’s', async () => {
    const id = await account('abhi', { sharing: { ...DEFAULT_SHARING, decides: 'avatar' } });
    const avatar = await task('abhi', 'Abhi’s Avatār', { avatar: { callableBy: [], roles: ['confirm'] } });
    const called = vi.spyOn(api as any, 'callAvatar').mockResolvedValue(true);
    // Not chosen yet: nobody is called, and its fork may not decide.
    const first = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    expect(called).not.toHaveBeenCalled();
    // The fork tavya starts for Abhi's Avatār to decide (callAvatar(…, 'decide', {person: 'abhi'})).
    const fork = await agent(await task('abhi', 'decide', { _avatarRole: 'decide', _authorization: { calledFor: 'abhi' } }), 'abhi', `avatar:${avatar}`);
    expect((await call(fork, 'POST', `/api/connections/${first}/allow?organizationId=${org}`, { account: id })).status).toBe(403);
    await setPersonalAvatar(store, 'abhi', org, avatar);
    const second = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    expect(called).toHaveBeenCalledTimes(1);
    const [chosen, role, , prompt, , opts] = called.mock.calls[0]! as any[];
    expect(chosen.id).toBe(avatar);
    expect(role).toBe('decide');
    expect(opts).toEqual({ person: 'abhi' });
    expect(prompt).toContain(`POST /api/connections/${second}/allow?organizationId=${org}`);
    const decided = await call(fork, 'POST', `/api/connections/${second}/allow?organizationId=${org}`, { account: id });
    expect(decided.body).toMatchObject({ status: 'active', grantedBy: `avatar:${avatar}` });
    // Its grant holds only while Abhi keeps that Avatār.
    const janes = (await store.getTask(decided.body.taskId))!.id;
    const asker = await agent(janes, 'jane');
    expect((await run(asker, second)).status).toBe(200);
    await setPersonalAvatar(store, 'abhi', org, null);
    expect((await run(asker, second)).body.error).toMatch(/no longer decides/);
  });

  it('an app’s questions on a person’s account go to the Avatār they chose, never the project’s judge', async () => {
    const janes = await task('jane');
    const token = await agent(janes, 'jane');
    const route = api.elicitationAvatar(token, janes, { ownerId: 'abhi', label: 'Gmail' });
    expect(await route.judge()).toBeUndefined();
    const avatar = await task('abhi', 'Abhi’s Avatār', { avatar: { callableBy: [], roles: ['confirm'] } });
    await setPersonalAvatar(store, 'abhi', org, avatar);
    const called = vi.spyOn(api as any, 'callAvatar').mockResolvedValue(true);
    const chosen = api.elicitationAvatar(token, janes, { ownerId: 'abhi', label: 'Gmail' });
    expect(await chosen.judge()).toBe(avatar);
    expect(await chosen.call({ id: 'el_1', request: { mode: 'form', message: 'Archive?', requestedSchema: { type: 'object', properties: {} } },
      source: { label: 'Gmail', server: 'mail.example' }, tool: 'archive' } as any)).toBe(true);
    expect(called.mock.calls[0]![5]).toEqual({ person: 'abhi' });
  });
});

describe('which account a task gets', () => {
  it('its own, then its person’s, then the project’s, then another member’s — unless the agent names one', async () => {
    const janes = await account('jane', { createdAt: 1 });
    const project = await store.kvSet(CONNECTION_PREFIX + 'conn_project', JSON.stringify({ id: 'conn_project', organizationId: org, ownerProjectId: shop.id,
      toolkit: 'gmail', label: 'Shop mail', projectIds: [shop.id], status: 'active', accountId: 'ca_p', sessionId: 's_p', createdAt: 2, updatedAt: 2 }));
    void project;
    const abhis = await account('abhi', { createdAt: 3 });
    const shared = await account('admin', { createdAt: 4, projectIds: [shop.id] });
    // Abhi's task: his own.
    expect((await ask(await agent(await task('abhi'), 'abhi'))).body.connection.id).toBe(abhis);
    // Ada's task (no account of hers here but one shared with the project): the project's tier, newest first.
    expect((await ask(await agent(await task('owner'), 'owner'))).body.connection.id).toBe(shared);
    // Without any of those, another member's — and only by name while an earlier one fits.
    await service.disconnect(org, shared, 'admin');
    await store.kvDelete(CONNECTION_PREFIX + 'conn_project');
    const olgas = await agent(await task('owner'), 'owner');
    expect((await ask(olgas)).body.connection.offers?.sort()).toEqual([abhis, janes].sort());
    const named = await agent(await task('owner'), 'owner');
    expect((await ask(named, { connection: janes })).body.connection.offers).toEqual([janes]);
  });
});

describe('leaving the organization', () => {
  it('its account no longer reaches the organization’s tasks, at once', async () => {
    const id = await account('abhi');
    const first = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    await call(await person('abhi'), 'POST', `/api/connections/${first}/allow?organizationId=${org}`, { account: id, action: 'always' });
    const asker = await agent((JSON.parse((await store.kvGet(CONNECTION_PREFIX + first))!) as ServiceConnection).taskId!, 'jane');
    const later = await agent(await task('jane'), 'jane');
    expect((await run(asker, first)).status).toBe(200);
    expect((await run(later, id)).status).toBe(200);
    await store.removeOrganizationMembership(org, 'abhi');
    expect((await run(asker, first)).body.error).toMatch(/no longer a member/);
    expect((await run(later, id)).body.error).toMatch(/no longer a member/);
    expect((await call(later, 'GET', '/api/connections')).body).toEqual([]);
  });
});
