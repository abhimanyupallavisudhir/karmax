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
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { AUTONOMY_PHASE2_KEY, migrateAutonomyPhase2 } from '../src/platform/autonomy/migration-phase2.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * A person's own app accounts (wiki features/personal-items § App
 * connections): who reaches each (visible in the organization, or only their
 * tasks), whose tasks use it at once, and who allows the rest — its owner or
 * the Authorizer they chose, never an Administrator, a Super-administrator or the
 * organization's Authorizer. tavya picks the account for a need in order: the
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
/** A task's agent; `principal` an Authorizer's (`avatar:<id>`) for its fork. */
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
/** Accounts stored with old Sharing, as the phase 2 migration puts them on their owners' tables (wiki features/autonomy § Migration). */
async function migrate() { await store.kvDelete(AUTONOMY_PHASE2_KEY); await migrateAutonomyPhase2(store, autonomyFor(store).deps.tables); }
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
    await migrate();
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

  it('visible: another member’s task may ask for it, and only its owner allows it — not admins, Super-administrators or the organization’s Authorizer', async () => {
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

    const judge = await task('owner', 'Org Authorizer', { avatar: { callableBy: ['@everyone'], roles: ['confirm'] } });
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

  it('the Authorizer its owner chose decides when the account lets it, never the project’s or organization’s', async () => {
    const id = await account('abhi', { sharing: { ...DEFAULT_SHARING, decides: 'avatar' } });
    await migrate();
    const avatar = await task('abhi', 'Abhi’s Authorizer', { avatar: { callableBy: [], roles: ['confirm'] } });
    const called = vi.spyOn(api as any, 'callAvatar').mockResolvedValue(true);
    // Not chosen yet: nobody is called, and its fork may not decide.
    const first = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    expect(called).not.toHaveBeenCalled();
    // The fork tavya starts for Abhi's Authorizer to decide (callAvatar(…, 'decide', {person: 'abhi'})).
    const fork = await agent(await task('abhi', 'decide', { _avatarRole: 'decide', _authorization: { calledFor: 'abhi' } }), 'abhi', `avatar:${avatar}`);
    expect((await call(fork, 'POST', `/api/connections/${first}/allow?organizationId=${org}`, { account: id })).status).toBe(403);
    await setPersonalAvatar(store, 'abhi', org, avatar);
    const second = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    expect(called).toHaveBeenCalledTimes(1);
    const [chosen, role, , prompt, , opts] = called.mock.calls[0]! as any[];
    expect(chosen.id).toBe(avatar);
    expect(role).toBe('decide');
    expect(opts).toEqual({ person: 'abhi', subject: { kind: 'connection', id: second } });
    expect(prompt).toContain(`POST /api/connections/${second}/allow?organizationId=${org}`);
    const decided = await call(fork, 'POST', `/api/connections/${second}/allow?organizationId=${org}`, { account: id });
    expect(decided.body).toMatchObject({ status: 'active', grantedBy: `avatar:${avatar}` });
    // Its grant holds only while Abhi keeps that Authorizer.
    const janes = (await store.getTask(decided.body.taskId))!.id;
    const asker = await agent(janes, 'jane');
    expect((await run(asker, second)).status).toBe(200);
    await setPersonalAvatar(store, 'abhi', org, null);
    expect((await run(asker, second)).body.error).toMatch(/no longer decides/);
  });

  it('an app’s questions on a person’s account go to the Authorizer they chose, never the project’s judge', async () => {
    const janes = await task('jane');
    const token = await agent(janes, 'jane');
    const route = api.elicitationAvatar(token, janes, { ownerId: 'abhi', label: 'Gmail' });
    expect(await route.judge()).toBeUndefined();
    const avatar = await task('abhi', 'Abhi’s Authorizer', { avatar: { callableBy: [], roles: ['confirm'] } });
    await setPersonalAvatar(store, 'abhi', org, avatar);
    const called = vi.spyOn(api as any, 'callAvatar').mockResolvedValue(true);
    const chosen = api.elicitationAvatar(token, janes, { ownerId: 'abhi', label: 'Gmail' });
    expect(await chosen.judge()).toBe(avatar);
    expect(await chosen.call({ id: 'el_1', request: { mode: 'form', message: 'Archive?', requestedSchema: { type: 'object', properties: {} } },
      source: { label: 'Gmail', server: 'mail.example' }, tool: 'archive' } as any)).toBe(true);
    expect(called.mock.calls[0]![5]).toEqual({ person: 'abhi', subject: { kind: 'elicitation', id: 'el_1' } });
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

/** Review of #1197 (fixes asked by #1192): each found case, first as a failing test. */
describe('review fixes', () => {
  const allow = (token: string, card: string, body: Record<string, unknown>) => call(token, 'POST', `/api/connections/${card}/allow?organizationId=${org}`, body);

  it('a task its sharing lets use an account may ask its owner to sign it in again (own tasks; always-for people)', async () => {
    const id = await account('abhi', { sharing: { ...DEFAULT_SHARING, people: { jane: 'use' } } });
    for (const [userId, owner] of [['abhi', 'abhi'], ['jane', 'abhi']] as const) {
      const asked = await ask(await agent(await task(userId), userId), { reconnect: id, why: 'needs gmail.settings.basic' });
      expect(asked.status, JSON.stringify(asked.body)).toBe(200);
      expect(asked.body).toMatchObject({ status: 'needs_connection', connection: { reconnects: id, audience: [`user:${owner}`] } });
    }
    // Ada's task is not let use it: refused.
    expect((await ask(await agent(await task('admin'), 'admin'), { reconnect: id, why: 'x' })).status).toBe(403);
  });

  it('the first account usable now wins over an earlier one that would ask: an older account of one’s own does not hide the project’s', async () => {
    const legacy = await account('abhi', { sharing: undefined, createdAt: 5 });
    await migrate();
    await store.kvSet(CONNECTION_PREFIX + 'conn_project', JSON.stringify({ id: 'conn_project', organizationId: org, ownerProjectId: shop.id,
      toolkit: 'gmail', label: 'Shop mail', projectIds: [shop.id], status: 'active', accountId: 'ca_p', sessionId: 's_p', createdAt: 1, updatedAt: 1 }));
    expect((await ask(await agent(await task('abhi'), 'abhi'))).body).toMatchObject({ status: 'connected', connection: { id: 'conn_project' } });
    // Nothing usable: the earliest that would ask is offered — his own, not anyone else's.
    await store.kvDelete(CONNECTION_PREFIX + 'conn_project');
    await account('jane');
    expect((await ask(await agent(await task('abhi'), 'abhi'))).body.connection.offers).toEqual([legacy]);
  });

  it('another person’s task is told nothing of the account’s sharing, projects or who allowed it', async () => {
    const id = await account('abhi', { projectIds: [], sharing: { ...DEFAULT_SHARING, people: { jane: 'use', admin: 'use' } } });
    const janes = await agent(await task('jane'), 'jane');
    const connected = (await ask(janes)).body;
    expect(connected).toMatchObject({ status: 'connected', connection: { id } });
    for (const field of ['sharing', 'projectIds', 'grantedBy']) expect(connected.connection).not.toHaveProperty(field);
    // A grant on Jane's task, in its listing.
    const adasTask = await task('jane');
    await service.setSharing(org, id, 'abhi', { ...DEFAULT_SHARING });
    const card = (await ask(await agent(adasTask, 'jane'))).body.connection.id;
    await allow(await person('abhi'), card, { account: id });
    const listed = (await call(await agent(adasTask, 'jane'), 'GET', '/api/connections')).body.find((c: any) => c.id === card);
    expect(listed).toMatchObject({ id: card, usable: true, owner: { kind: 'person', userId: 'abhi' } });
    for (const field of ['sharing', 'projectIds', 'grantedBy']) expect(listed).not.toHaveProperty(field);
    // Abhi's own task sees his own account's sharing.
    expect((await ask(await agent(await task('abhi'), 'abhi'))).body.connection.sharing).toEqual(DEFAULT_SHARING);
  });

  it('after its owner leaves, a grant of the account lists as not usable', async () => {
    const id = await account('abhi');
    const janes = await task('jane');
    const card = (await ask(await agent(janes, 'jane'))).body.connection.id;
    await allow(await person('abhi'), card, { account: id });
    const listed = async () => (await call(await agent(janes, 'jane'), 'GET', '/api/connections')).body as any[];
    expect((await listed()).find((c) => c.id === card)).toMatchObject({ usable: true });
    expect((await listed()).find((c) => c.id === id)).toMatchObject({ usable: false });
    await store.removeOrganizationMembership(org, 'abhi');
    // The grant stays the task's record, unusable; his account is no longer offered at all.
    expect(await listed()).toEqual([expect.objectContaining({ id: card, usable: false })]);
    expect((await run(await agent(janes, 'jane'), card)).body.error).toMatch(/no longer a member/);
  });

  it('the owner’s Authorizer cannot allow an account its owner has since made Only my tasks', async () => {
    const id = await account('abhi', { sharing: { ...DEFAULT_SHARING, decides: 'avatar' } });
    await migrate();
    const avatar = await task('abhi', 'Abhi’s Authorizer', { avatar: { callableBy: [], roles: ['confirm'] } });
    await setPersonalAvatar(store, 'abhi', org, avatar);
    vi.spyOn(api as any, 'callAvatar').mockResolvedValue(true);
    const card = (await ask(await agent(await task('jane'), 'jane'))).body.connection.id;
    await service.setSharing(org, id, 'abhi', { ...DEFAULT_SHARING, decides: 'avatar', visibility: 'private' });
    const fork = await agent(await task('abhi', 'decide'), 'abhi', `avatar:${avatar}`);
    const refused = await allow(fork, card, { account: id });
    expect(refused.status).toBe(403);
    // Abhi himself still may.
    expect((await allow(await person('abhi'), card, { account: id })).body).toMatchObject({ status: 'active' });
  });

  it('one owner’s Ignore of a request offering several people’s accounts withdraws only theirs', async () => {
    const abhis = await account('abhi');
    const janes = await account('jane');
    const asked = (await ask(await agent(await task('owner'), 'owner'))).body.connection;
    expect([...asked.offers].sort()).toEqual([abhis, janes].sort());
    const ignored = await call(await person('abhi'), 'POST', `/api/connections/${asked.id}/dismiss?organizationId=${org}`, {});
    expect(ignored.status, JSON.stringify(ignored.body)).toBe(200);
    const after = JSON.parse((await store.kvGet(CONNECTION_PREFIX + asked.id))!) as ServiceConnection;
    expect(after).toMatchObject({ status: 'requested', offers: [janes], audience: ['user:jane'] });
    expect(after.dismissed).toBeUndefined();
  });

  it('the asking task’s parent may decline a request that offers a person’s account', async () => {
    await account('abhi');
    const parent = await task('jane', 'Parent');
    const child = (await store.createTask({ projectId: shop.id, title: 'Child', workflow: 'just-do', workflowVersion: '1', parentTaskId: parent,
      params: { prompt: '' }, createdBy: { kind: 'user', userId: 'jane' } })).id;
    const card = (await ask(await agent(child, 'jane'))).body.connection;
    expect(card.offers).toHaveLength(1);
    // Not the parent's to allow…
    expect((await allow(await agent(parent, 'jane'), card.id, { account: card.offers[0] })).status).toBe(403);
    // …but to decline.
    const declined = await call(await agent(parent, 'jane'), 'POST', `/api/connections/${card.id}/disconnect?organizationId=${org}`, {});
    expect(declined.body).toMatchObject({ status: 'denied' });
  });

  it('the project’s Authorizer is not called for a request offering people’s accounts, though it is for others', async () => {
    const { JUDGE_TEMPLATE_ID } = await import('../src/domain/judge.js');
    // (Callable by @project: Jane is one of its people.)
    await store.setProjectMembership(shop.id, { kind: 'user', userId: 'jane' }, 'member');
    await api.runStoreTask(await person('owner', shop.id), shop.id, JUDGE_TEMPLATE_ID);
    const called = vi.spyOn(api as any, 'callAvatar').mockResolvedValue(true);
    // No account anywhere: the project's Authorizer is asked (the control).
    await ask(await agent(await task('jane'), 'jane'), { toolkit: 'slack' });
    expect(called).toHaveBeenCalledTimes(1);
    expect(called.mock.calls[0]![1]).toBe('decide');
    // Abhi's Gmail offered: nobody's Authorizer but his own would be, and he chose none.
    await account('abhi');
    const offered = (await ask(await agent(await task('jane'), 'jane'))).body.connection;
    expect(offered.offers).toHaveLength(1);
    expect(called).toHaveBeenCalledTimes(1);
  });
});
