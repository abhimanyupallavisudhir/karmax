import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { setPersonalAvatar } from '../src/platform/personal-owner.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * A person's own vault through the gateway (wiki features/personal-items): they
 * manage it on their own page; a request for it is decided by them or the
 * Authorizer they chose, never by an Administrator, a Super-administrator or the
 * organization's Authorizer; agents see whose each item is.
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
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-vault-http-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope(org), profileId: 'administrator' });
  for (const user of ['abhi', 'jane']) await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(shop.id), profileId: 'viewer' });
  for (const user of ['admin', 'abhi', 'jane', 'viewer']) await store.setOrganizationMembership(org, user, 'member');
  store.connectUserNames(() => ([['abhi', 'Abhimanyu'], ['jane', 'Jane'], ['viewer', 'Vic'], ['owner', 'Olga'], ['admin', 'Ada']] as const).map(([id, name]) => ({ id, name })));
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'personal vault' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
});
afterEach(async () => {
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
const task = (userId: string, title = 'Work', params: Record<string, unknown> = {}) => store.createTask({ projectId: shop.id, title, workflow: 'just-do',
  workflowVersion: '1', params: { prompt: '', ...params }, createdBy: { kind: 'user', userId } });

describe('a request for a person’s item', () => {
  it('only its owner decides: Administrators, Super-administrators and the organization’s Authorizer are refused', async () => {
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'login', label: 'GitHub', domains: ['github.com'], secrets: { password: 'pw' } });
    const janesTask = await task('jane');
    const asker = await agent(janesTask.id, 'jane');
    // Jane's agent sees it, with whose it is, never the secret.
    const found = (await call(asker, 'GET', '/api/vault/available?query=github')).body;
    expect(found).toEqual([expect.objectContaining({ id: item.id, label: 'GitHub', owner: { kind: 'person', userId: 'abhi', name: 'Abhimanyu' }, granted: false })]);
    expect(JSON.stringify(found)).not.toContain('"pw"');
    const asked = (await call(asker, 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use', why: 'push a fix' })).body;
    expect(asked.status).toBe('needs_approval');
    const id = asked.requestId as string;
    const listed = (await call(await person('owner'), 'GET', '/api/vault/requests')).body.find((r: any) => r.id === id);
    expect(listed).toMatchObject({ ownerUserId: 'abhi', owner: { name: 'Abhimanyu' }, mayApprove: false, waitingOn: 'Abhimanyu' });
    expect(listed.ask).toMatch(/^Let Jane’s task #\d+ use Abhimanyu’s GitHub login\?$/);

    // The organization's judge: an Authorizer holding Super-administrator authority, not Abhi's.
    const judge = await store.createTask({ projectId: shop.id, title: 'Org Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'judge', avatar: { callableBy: ['@everyone'], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'owner' } });
    const judgeFork = await task('owner', 'decide');
    // (and Abhi's own agent is not Abhi)
    for (const token of [await person('owner'), await person('admin'), await person('jane'), await agent(judgeFork.id, 'owner', `avatar:${judge.id}`),
      await agent((await task('abhi')).id, 'abhi')]) {
      const refused = await call(token, 'POST', `/api/vault/requests/${id}/resolve`, { action: 'task' });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/Only Abhimanyu/);
    }
    const approved = await call(await person('abhi'), 'POST', `/api/vault/requests/${id}/resolve`, { action: 'task' });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'granted', resolution: { action: 'task', by: 'user:abhi' } });
    expect((await call(asker, 'POST', '/api/vault/resolve', { itemId: item.id, field: 'password', mode: 'use' })).status).not.toBe(403);
  });

  it('keeps a person’s private item, whom they share with, and their saved sessions out of others’ hands', async () => {
    const mine = VaultItems.personal(store, broker, 'abhi', directory);
    const secret = await mine.save({ type: 'login', label: 'Bank', domains: ['bank.example'], sharing: { visibility: 'private' }, secrets: { password: 'pw' } });
    // Abhi's own task uses it freely; to Jane's it does not exist, and an Administrator listing requests learns not even its name.
    expect((await call(await agent((await task('abhi')).id, 'abhi'), 'POST', '/api/vault/requests', { itemId: secret.id, mode: 'use' })).body.status).toBe('granted');
    expect((await call(await agent((await task('jane')).id, 'jane'), 'POST', '/api/vault/requests', { itemId: secret.id, mode: 'use' })).body.status).toBe('not_in_vault');
    expect(JSON.stringify((await call(await person('owner'), 'GET', '/api/vault/requests')).body)).not.toMatch(/Bank|bank\.example/);
    // A visible item says whose it is, never whom else Abhi lets use it.
    const shared = await mine.save({ type: 'session', label: 'Notion', domains: ['notion.so'], sharing: { people: { jane: 'use' } }, secrets: { session: JSON.stringify({ version: 1, capturedAt: 1, cookies: [], storage: [] }) } });
    const admins = await task('admin');
    const listed = (await call(await agent(admins.id, 'admin'), 'GET', '/api/vault/items')).body.find((item: any) => item.id === shared.id);
    expect(listed?.sharing?.people).toBeUndefined();
    // An Administrator's task (credential:write) cannot overwrite Abhi's saved session: it asks him.
    const replaced = await call(await agent(admins.id, 'admin'), 'POST', '/api/vault/session/save', { itemId: shared.id });
    expect(replaced.body.status).toBe('needs_approval');
    // Abhi says yes: that lends it to the Administrator, for every task acting for them, until he takes it back
    // (no browser here: each overwrite stops after the check).
    const asked = (await call(await agent(admins.id, 'admin'), 'POST', '/api/vault/requests', { itemId: shared.id, mode: 'use' })).body.requestId;
    expect((await call(await person('abhi'), 'POST', `/api/vault/requests/${asked}/resolve`, { action: 'once' })).body).toMatchObject({ status: 'granted' });
    expect((await call(await agent(admins.id, 'admin'), 'POST', '/api/vault/session/save', { itemId: shared.id })).body.status).toBeUndefined();
    expect((await call(await agent((await task('admin', 'Another')).id, 'admin'), 'POST', '/api/vault/session/save', { itemId: shared.id })).body.status).toBeUndefined();
    expect((await mine.get(shared.id))?.sharing?.people).toMatchObject({ admin: 'use' });
  });

  it('a Viewer decides for their own item too; the Authorizer they chose decides for them', async () => {
    const item = await VaultItems.personal(store, broker, 'viewer', directory).save({ type: 'api-key', label: 'Maps key',
      secrets: { secret: 'k' } });
    const janesTask = await task('jane');
    const asker = await agent(janesTask.id, 'jane');
    const first = (await call(asker, 'POST', '/api/vault/requests', { itemId: item.id, mode: 'use' })).body.requestId;
    expect((await call(await person('viewer', shop.id), 'POST', `/api/vault/requests/${first}/resolve`, { action: 'once' })).body).toMatchObject({ status: 'granted' });

    // Abhi's Authorizer may decide for Abhi only once he chose it.
    const abhiItem = await VaultItems.personal(store, broker, 'abhi', directory).save({ type: 'api-key', label: 'Stripe key',
      secrets: { secret: 's' } });
    const avatar = await store.createTask({ projectId: shop.id, title: 'Abhi’s Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
    const fork = await agent((await task('abhi', 'decide')).id, 'abhi', `avatar:${avatar.id}`);
    const second = (await call(asker, 'POST', '/api/vault/requests', { itemId: abhiItem.id, mode: 'use' })).body.requestId;
    expect((await call(fork, 'POST', `/api/vault/requests/${second}/resolve`, { action: 'task' })).status).toBe(403);
    // Someone else's Authorizer cannot be chosen; his own can.
    await expect(setPersonalAvatar(store, 'abhi', org, (await task('jane', 'x', { avatar: { callableBy: [] } })).id)).rejects.toThrow(/isn't yours/);
    await setPersonalAvatar(store, 'abhi', org, avatar.id);
    // Its principal alone proves nothing: every fork has it, whoever started it.
    // Neither a fork Abhi started for something else nor one Jane started (she
    // may call it), even dressed as a decision for herself, answers for him.
    expect((await call(fork, 'POST', `/api/vault/requests/${second}/resolve`, { action: 'always' })).status).toBe(403);
    const janesFork = await agent((await task('jane', 'decide', { _avatarRole: 'decide', _authorization: { calledFor: 'jane' } })).id, 'jane', `avatar:${avatar.id}`);
    expect((await call(janesFork, 'POST', `/api/vault/requests/${second}/resolve`, { action: 'always' })).status).toBe(403);
    expect((await VaultItems.personal(store, broker, 'abhi', directory).get(abhiItem.id))?.sharing?.people).toBeUndefined();
    // Only the fork tavya started to decide for Abhi (callAvatar(…, 'decide', {person: 'abhi'})) does.
    const decider = await agent((await task('abhi', 'decide', { _avatarRole: 'decide', _authorization: { calledFor: 'abhi' } })).id, 'abhi', `avatar:${avatar.id}`);
    const decided = await call(decider, 'POST', `/api/vault/requests/${second}/resolve`, { action: 'task' });
    expect(decided.body).toMatchObject({ status: 'granted', resolution: { by: `avatar:${avatar.id}` } });
  });
});
