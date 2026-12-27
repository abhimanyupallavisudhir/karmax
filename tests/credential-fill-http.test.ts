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
import { VaultItems } from '../src/autonomy/vault-items.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * A credential request for an item the vault lacks, filled in on its card
 * (src/domain/credential-fill.ts): the agent says what it needs, the card asks
 * exactly that, and one save creates the item and grants it to the task —
 * only for people who may approve the request, and without the secret ever
 * reaching the conversation, the events, the audit log or the server's logs.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let broker: CredentialBroker;
let org: string;
let shop: { id: string; name: string };
let port = 49_820;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-fill-http-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:maintainer', scopeKey: projectScope(shop.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:developer', scopeKey: projectScope(shop.id), profileId: 'developer' });
  for (const user of ['maintainer', 'developer']) await store.setOrganizationMembership(org, user, 'member');
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'credential fill' } });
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
async function agent(taskId: string, userId = 'developer') {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as any };
}
const task = () => store.createTask({ projectId: shop.id, title: 'Sign in with Google', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
const q = () => `?organizationId=${org}`;
const GOOGLE = { type: 'env', label: 'Google OAuth client', envNames: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] };
const SECRET = 'gocspx-SUPER-secret-value-1234';

describe('a credential request for an item the vault lacks', () => {
  it('asks for exactly what the agent named, and one save creates the item and grants it to the task', async () => {
    const work = await task();
    const asked = await call(await agent(work.id), 'POST', '/api/vault/requests', { domain: 'oauth2.googleapis.com', why: 'Google sign-in', item: GOOGLE });
    expect(asked.body).toMatchObject({ status: 'not_in_vault', next: expect.stringContaining('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET') });
    const requestId = asked.body.requestId as string;
    const owner = await person('owner');

    // Its card everywhere: the conversation's (the requests list) and the Status item's.
    const listed = (await call(owner, 'GET', `/api/vault/requests${q()}&taskId=${work.id}`)).body.find((request: any) => request.id === requestId);
    expect(listed).toMatchObject({ mayApprove: true, fill: { type: 'env', label: 'Google OAuth client', domains: ['oauth2.googleapis.com'], envNames: GOOGLE.envNames } });
    const todos = (await call(owner, 'GET', `/api/tasks/${work.id}/todos${q()}`)).body;
    const item = todos.items.find((candidate: any) => candidate.id === `credential:${requestId}`);
    expect(item).toMatchObject({ mayDecide: true, fill: { type: 'env', envNames: GOOGLE.envNames },
      fillRoute: { method: 'POST', path: `/api/vault/requests/${requestId}/resolve${q()}`, body: { action: 'task' } } });
    expect(item.actions.map((action: any) => action.label)).toEqual(['Deny']);

    const resumed = vi.spyOn(KarmaxApi.prototype, 'resumeAfterCredentialDecision');
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info')];
    const saved = await call(owner, 'POST', item.fillRoute.path, { ...item.fillRoute.body,
      item: { env: { GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: SECRET } } });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ status: 'granted', resolution: { action: 'task' }, item: { label: 'Google OAuth client', type: 'env' } });

    // The item is the organization's (its owner manages the vault), holds both variables, and the task may use it.
    const vault = new VaultItems(store, broker, directory, org);
    const created = await vault.get(saved.body.item.id);
    expect(created).toMatchObject({ type: 'env', label: 'Google OAuth client', domains: ['oauth2.googleapis.com'] });
    expect(created!.ownerProjectId).toBeUndefined();
    expect(await vault.resolveField(created!, 'env', { mode: 'use' })).toBe(`GOOGLE_CLIENT_ID=client-123.apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET=${SECRET}\n`);
    expect((await vault.access([], work.id, created!, 'use')).status).toBe('granted');
    const env = await new VaultItems(store, broker, directory, org, 'do').envFor(work.id, [], fs.mkdtempSync(path.join(directory, 'keys-')));
    expect(env).toMatchObject({ GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: SECRET });

    // The task is resumed and told, without the secret.
    expect(resumed).toHaveBeenCalledTimes(1);
    const message = String(resumed.mock.calls[0]![1]);
    expect(message).toContain('Access to "Google OAuth client" was approved (task)');

    // The secret is nowhere but the vault: not the answer, the message, the events, the audit log, the request record or the logs.
    const events = JSON.stringify(await store.eventsSince(work.id, 0));
    const audit = JSON.stringify(await store.auditSince(0, 5000));
    const requests = JSON.stringify(await vault.requests());
    const logs = JSON.stringify(logged.flatMap((spy) => spy.mock.calls));
    for (const where of [saved.text, message, events, audit, requests, logs]) expect(where).not.toContain(SECRET);
    expect(events).toContain('credential.approval-resolved');

    // Answered: its card is gone, and it cannot be filled in again.
    expect((await call(owner, 'GET', `/api/vault/requests${q()}&taskId=${work.id}`)).body.find((request: any) => request.id === requestId).fill).toBeUndefined();
    expect((await call(owner, 'POST', item.fillRoute.path, { action: 'task', item: { env: { GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y' } } })).status).toBe(409);
    expect((await vault.list()).length).toBe(1);
  });

  it('only people who may approve the request may save it: nobody else creates an item through it', async () => {
    const work = await task();
    const asker = await agent(work.id);
    const asked = await call(asker, 'POST', '/api/vault/requests', { domain: 'api.example.com', why: 'call the API', item: { type: 'api-key', label: 'Example API', envVar: 'EXAMPLE_API_KEY' } });
    const path_ = `/api/vault/requests/${asked.body.requestId}/resolve?projectId=${shop.id}`;
    const answer = { action: 'task', item: { secret: SECRET } };
    const vault = new VaultItems(store, broker, directory, org);

    // A Developer of the project may not approve it, so sees no card and may not save one.
    const developer = await person('developer', shop.id);
    const theirs = (await call(developer, 'GET', `/api/tasks/${work.id}/todos?projectId=${shop.id}`)).body.items.find((item: any) => item.id === `credential:${asked.body.requestId}`);
    expect(theirs).toMatchObject({ mayDecide: false });
    expect(theirs.fill).toBeUndefined();
    const refused = await call(developer, 'POST', path_, answer);
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain(SECRET);
    // Nor the asking agent itself.
    expect((await call(asker, 'POST', `/api/vault/requests/${asked.body.requestId}/resolve`, answer)).status).toBe(403);
    expect(await vault.list()).toEqual([]);
    expect((await vault.requests({ taskId: work.id }))[0]).toMatchObject({ status: 'pending' });

    // The project's maintainer may: the item is the project's own, as it may add no organization item.
    const saved = await call(await person('maintainer', shop.id), 'POST', path_, answer);
    expect(saved.status).toBe(200);
    const created = await vault.get(saved.body.item.id);
    expect(created).toMatchObject({ type: 'api-key', label: 'Example API', envVar: 'EXAMPLE_API_KEY', ownerProjectId: shop.id, domains: ['api.example.com'] });
    expect(await vault.resolveField(created!, 'secret', { mode: 'use' })).toBe(SECRET);
  });

  it('says what is missing and keeps the request open; a malformed ask is the agent’s to fix', async () => {
    const work = await task();
    const asker = await agent(work.id);
    expect((await call(asker, 'POST', '/api/vault/requests', { domain: 'x.com', why: 'w', item: { type: 'password' } })).body)
      .toMatchObject({ error: expect.stringContaining('item.type must be one of') });
    expect((await call(asker, 'POST', '/api/vault/requests', { domain: 'x.com', why: 'w', item: { type: 'env', envNames: ['not a name'] } })).status).toBe(400);
    const asked = await call(asker, 'POST', '/api/vault/requests', { domain: 'oauth2.googleapis.com', why: 'Google sign-in', item: GOOGLE });
    const owner = await person('owner');
    const target = `/api/vault/requests/${asked.body.requestId}/resolve${q()}`;
    const missing = await call(owner, 'POST', target, { action: 'task', item: { env: { GOOGLE_CLIENT_ID: 'id' } } });
    expect(missing).toMatchObject({ status: 400, body: { error: 'enter GOOGLE_CLIENT_SECRET' } });
    // A Deny with an item is no fill.
    expect((await call(owner, 'POST', target, { action: 'deny', item: {} })).status).toBe(400);
    const vault = new VaultItems(store, broker, directory, org);
    expect(await vault.list()).toEqual([]);
    expect((await vault.requests({ taskId: work.id }))[0]).toMatchObject({ status: 'pending' });
  });

  it('without an item the person picks the type; asked again with one, the card asks for it', async () => {
    const work = await task();
    const asker = await agent(work.id);
    const first = await call(asker, 'POST', '/api/vault/requests', { domain: 'login.example.com', why: 'sign in' });
    expect(first.body).toMatchObject({ status: 'not_in_vault', next: expect.stringContaining('call request_credential again with item') });
    const owner = await person('owner');
    const fillOf = async () => (await call(owner, 'GET', `/api/vault/requests${q()}&taskId=${work.id}`)).body[0].fill;
    expect(await fillOf()).toEqual({ label: 'login.example.com', domains: ['login.example.com'] });
    const again = await call(asker, 'POST', '/api/vault/requests', { domain: 'login.example.com', why: 'sign in', item: { type: 'login', label: 'Example login' } });
    expect(again.body.requestId).toBe(first.body.requestId);
    expect(await fillOf()).toEqual({ type: 'login', label: 'Example login', domains: ['login.example.com'] });
    // A type the agent chose is kept: the person types the username and password.
    const saved = await call(owner, 'POST', `/api/vault/requests/${first.body.requestId}/resolve${q()}`,
      { action: 'once', item: { type: 'api-key', username: 'me@example.com', secret: SECRET, label: 'My Example' } });
    expect(saved.status).toBe(200);
    const created = await new VaultItems(store, broker, directory, org).get(saved.body.item.id);
    expect(created).toMatchObject({ type: 'login', label: 'My Example', username: 'me@example.com' });
  });

  it('an item already in the vault is answered on its Status item in one click', async () => {
    const vault = new VaultItems(store, broker, directory, org);
    const login = await vault.save({ type: 'login', label: 'Shop login', domains: ['shop.example'], policy: { use: 'ask', reveal: 'ask' }, secrets: { password: 'pw' } });
    const work = await task();
    const asked = await call(await agent(work.id), 'POST', '/api/vault/requests', { itemId: login.id, why: 'log in' });
    expect(asked.body.status).toBe('needs_approval');
    const owner = await person('owner');
    const item = (await call(owner, 'GET', `/api/tasks/${work.id}/todos${q()}`)).body.items.find((candidate: any) => candidate.id === `credential:${asked.body.requestId}`);
    expect(item.fill).toBeUndefined();
    expect(item.actions.map((action: any) => action.label)).toEqual(['Allow', 'Deny']);
    const allow = item.actions[0].route;
    expect((await call(owner, allow.method, allow.path, allow.body)).body).toMatchObject({ status: 'granted', resolution: { action: 'task' } });
    // Bound already: it cannot be answered with a new item.
    const other = await call(await agent(work.id), 'POST', '/api/vault/requests', { itemId: login.id, mode: 'reveal', why: 'see it' });
    expect((await call(owner, 'POST', `/api/vault/requests/${other.body.requestId}/resolve${q()}`, { action: 'task', item: { secret: 'x' } })).body)
      .toMatchObject({ error: expect.stringContaining('already in the vault') });
  });
});

describe('a login for a domain many people’s sites share (#1798)', () => {
  it('is refused when saved, in the words the form shows; one saved before is never typed, saying how to fix it', async () => {
    const owner = await person('owner');
    const saved = await call(owner, 'POST', `/api/vault/items${q()}`, { type: 'login', label: 'Pages', domains: 'github.io', secrets: { password: 'pw' } });
    expect(saved.status).toBe(400);
    expect(saved.body.error).toBe('github.io is shared by many people’s sites, so tavya would type this login on all of them. Name your own site instead (e.g. yours.github.io).');
    expect((await call(owner, 'POST', `/api/vault/items${q()}`, { type: 'login', label: 'Pages', domains: 'alice.github.io', secrets: { password: 'pw' } })).status).toBe(200);

    // One stored before saving refused it.
    const vault = new VaultItems(store, broker, directory, org);
    const legacy = await vault.save({ type: 'login', label: 'Old pages', domains: ['alice.github.io'], policy: { use: 'auto', reveal: 'ask' }, secrets: { password: 'pw' } });
    const key = (vault as any).itemsKey as string;
    const index = JSON.parse(String(await store.kvGet(key))) as Array<{ id: string; domains?: string[] }>;
    index.find((item) => item.id === legacy.id)!.domains = ['github.io'];
    await store.kvSet(key, JSON.stringify(index));
    const work = await task();
    const fill = await call(await agent(work.id), 'POST', '/api/vault/fill', { itemId: legacy.id, field: 'password', selector: '#pw' });
    expect(fill.status).toBe(400);
    expect(fill.body.error).toMatch(/^“Old pages” is saved for github\.io, which many people’s sites share, so tavya will not type it on any of them\. Ask the person to edit its sites in the vault/);
  });
});
