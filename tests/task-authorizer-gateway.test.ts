import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { listAutoApprovals, setPersonAutoApprove } from '../src/platform/task-authorizer.js';
import { appGrantFixture } from './helpers/app-grants.js';

/**
 * A task's Authorizer through the gateway (wiki features/task-authorizer): the
 * "Approve all I hold" switch only a person sets, from their own session; the
 * organization's switch; a vault credential approved automatically, quietly,
 * and revoked; the task's own route for its Authorizer.
 */
let directory: string;
let store: Store;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let api: KarmaxApi;
let broker: CredentialBroker;
let server: { url: string; close: () => Promise<void> };
let org: string;
let shop: { id: string; name: string };
let told: Array<{ taskId: string; text: string }>;
let port = 51_620;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'task-authorizer-gateway-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(shop.id), profileId: 'developer' });
  await store.setOrganizationMembership(org, 'dev', 'member');
  store.connectUserNames(() => [{ id: 'owner', name: 'Olga' }, { id: 'dev', name: 'Dana' }]);
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  const worlds = new WorldRegistry();
  const client = { workflow: { start: async () => ({}), getHandle: (id: string) => ({ terminate: async () => undefined, signal: async () => undefined,
    cancel: async () => undefined, executeUpdate: async () => ({}), result: async () => undefined,
    query: async () => (await store.getTask(id))?.lastView ?? [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  told = [];
  api.resumeAfterCredentialDecision = async (taskId: string, text: string) => { told.push({ taskId, text }); return { resumed: true, messageId: 'm' }; };
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'task authorizer gateway' } });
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
/** A task's agent, acting for `userId` with `caps` (default: what they hold). */
async function agent(taskId: string, userId: string, caps?: string[]) {
  const held = caps ?? await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: held, grantorCaps: held })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
/** A task a person started after the field existed: its run's Authorizer is its creator. */
async function running(userId: string, authorizer = ['@creator']) {
  const task = await store.createTask({ projectId: shop.id, title: `${userId}'s task`, workflow: 'just-do', workflowVersion: '1',
    params: { prompt: '' }, createdBy: { kind: 'user', userId } });
  await store.numberTask(task.id);
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'just-do', stage: 'do', status: 'active', messages: [], actions: [], state: {} } as any);
  await store.claimTaskStart(task.id, { authorizer }, 'start');
  return (await store.getTask(task.id))!;
}

describe('"Approve all I hold": only the person, signed in', () => {
  it('is set from their own session; never by a bearer acting for them or an agent of their task; the organization can turn it off', async () => {
    const f = await appGrantFixture();
    try {
      const org = f.organization.id;
      expect((await f.call('GET', '/api/user/auto-approve')).body.organizations)
        .toEqual([expect.objectContaining({ organizationId: org, enabled: false, allowed: true })]);
      // A bearer of theirs that is no signed-in session, and their task's agent, are refused.
      const bearer = (await f.g.tokens.mintPrincipal(`user:${f.user.id}`, ['task:read'], f.site.id, 60_000, org)).token;
      const refused = await f.call('PUT', '/api/user/auto-approve', { bearer }, { organizationId: org, enabled: true });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/Only you can|a person is required/);
      const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Work', workflow: 'just-do', workflowVersion: '1',
        createdBy: { kind: 'user', userId: f.user.id }, params: { prompt: 'work' } });
      const agentToken = (await f.g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${f.user.id}`, projectId: f.site.id,
        organizationId: org, ceiling: ['task:read'], grantorCaps: ['task:read'] })).token;
      const byAgent = await f.call('PUT', '/api/user/auto-approve', { bearer: agentToken }, { organizationId: org, enabled: true });
      expect(byAgent.status).toBe(403);
      expect((await f.call('GET', '/api/user/auto-approve')).body.organizations[0].enabled).toBe(false);
      // Their own session turns it on.
      expect((await f.call('PUT', '/api/user/auto-approve', undefined, { organizationId: org, enabled: true })).body)
        .toMatchObject({ enabled: true, allowed: true });
      // The organization turns it off: it no longer applies, and it cannot be turned on again meanwhile.
      expect((await f.call('PUT', `/api/organizations/${org}/auto-approve`, undefined, { allowed: false })).body).toMatchObject({ allowed: false });
      expect((await f.call('GET', '/api/user/auto-approve')).body.organizations[0]).toMatchObject({ enabled: true, allowed: false });
      expect((await f.call('PUT', '/api/user/auto-approve', undefined, { organizationId: org, enabled: false })).status).toBe(200);
      expect((await f.call('PUT', '/api/user/auto-approve', undefined, { organizationId: org, enabled: true })).status).toBe(409);
      // Their list of what it approved, from their session.
      expect((await f.call('GET', `/api/user/auto-approvals?organizationId=${org}`)).body).toEqual([]);
    } finally { await f.g.close(); }
  });

  it('an old client turning it on for one organization never lends in their others: refused, pointing to Profile → Autonomy; off still goes', async () => {
    const f = await appGrantFixture();
    try {
      const org = f.organization.id;
      await f.g.store.createOrganization({ name: 'Their own', ownerUserId: f.user.id });
      const refused = await f.call('PUT', '/api/user/auto-approve', undefined, { organizationId: org, enabled: true });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/Profile → Autonomy/);
      const { autonomyFor } = await import('../src/platform/autonomy/index.js');
      const { tableOf } = await import('../src/domain/autonomy.js');
      expect(tableOf(await autonomyFor(f.g.store).deps.tables.get({ kind: 'user', id: f.user.id })).lending).not.toBe('do');
      expect((await f.call('PUT', '/api/user/auto-approve', undefined, { organizationId: org, enabled: false })).status).toBe(200);
    } finally { await f.g.close(); }
  });
});

describe('"Approve all I hold" through the gateway', () => {
  it('the organization switch needs organization:edit', async () => {
    const owner = await person('owner');
    expect((await call(await person('dev', shop.id), 'PUT', `/api/organizations/${org}/auto-approve`, { allowed: false })).status).toBe(403);
    expect((await call(owner, 'GET', `/api/organizations/${org}/auto-approve`)).body).toEqual({ allowed: true, canManage: true });
    expect((await call(owner, 'PUT', `/api/organizations/${org}/auto-approve`, { allowed: false })).body).toMatchObject({ allowed: false });
  });

  it('approves an organization’s vault item for the task at once, quietly, as the person; listed and revocable', async () => {
    const owner = await person('owner');
    await setPersonAutoApprove(store, 'owner', org, true);
    const vault = new VaultItems(store, broker, undefined, org);
    const item = await vault.save({ type: 'note', label: 'Stripe', domains: ['stripe.com'], policy: { use: 'ask', reveal: 'never' } });
    const task = await running('owner');
    // Its agent holds a Developer's ceiling: not the item.
    const devCaps = await authorization.capabilities('user:dev', shop.id, org);
    const asked = await call(await agent(task.id, 'owner', devCaps), 'POST', '/api/vault/requests', { itemId: item.id, why: 'Refund an order' });
    expect(asked.body).toMatchObject({ status: 'granted' });
    const [request] = await vault.requests({ taskId: task.id });
    expect(request).toMatchObject({ status: 'granted', resolution: { action: 'task', by: 'user:owner' },
      authorizerRoute: { asked: ['user:owner'], auto: { userId: 'owner' } } });
    // Nobody was asked; the agent is told it was approved automatically.
    expect((await store.eventsSince(task.id, 0)).filter((event) => event.type === 'credential.approval-requested')).toEqual([]);
    expect(told.at(-1)?.text).toMatch(/Approved automatically for Olga/);
    expect(await vault.extensionCaps(task.id)).toContain(`use-credential:item:${item.id}`);
    // Listed for them, and revoked there.
    expect(await listAutoApprovals(store, 'owner', org)).toEqual([expect.objectContaining({ kind: 'credential', requestId: request!.id, taskId: task.id })]);
    expect((await call(owner, 'POST', `/api/auto-approvals/${request!.id}/revoke`, {})).body).toMatchObject({ revoked: { by: 'user:owner' } });
    expect(await vault.extensionCaps(task.id)).not.toContain(`use-credential:item:${item.id}`);
    expect((await vault.requests({ taskId: task.id }))[0]!.authorizerRoute?.auto?.revoked).toBeDefined();
  });

  it('asks the person, and announces it, for a task acting for someone else', async () => {
    await setPersonAutoApprove(store, 'owner', org, true);
    const vault = new VaultItems(store, broker, undefined, org);
    const item = await vault.save({ type: 'note', label: 'Stripe', domains: ['stripe.com'], policy: { use: 'ask', reveal: 'never' } });
    const task = await running('dev', ['user:owner']);
    const asked = await call(await agent(task.id, 'dev'), 'POST', '/api/vault/requests', { itemId: item.id, why: 'Refund an order' });
    expect(asked.body).toMatchObject({ status: 'needs_approval' });
    const [request] = await vault.requests({ taskId: task.id });
    expect(request).toMatchObject({ status: 'pending', audience: ['user:owner'], authorizerRoute: { asked: ['user:owner'] } });
    expect(request!.authorizerRoute?.auto).toBeUndefined();
    expect((await store.eventsSince(task.id, 0)).filter((event) => event.type === 'credential.approval-requested')).toHaveLength(1);
  });
});

describe('a task’s Authorizer route', () => {
  it('its own agent cannot change it; whoever may edit the task can; GET says what applies', async () => {
    const task = await running('dev');
    expect((await call(await agent(task.id, 'dev'), 'PUT', `/api/tasks/${task.id}/authorizer`, { authorizer: ['user:owner'] })).status).toBe(403);
    const dev = await person('dev', shop.id);
    expect((await call(dev, 'GET', `/api/tasks/${task.id}/authorizer`)).body).toEqual({ authorizer: ['@creator'] });
    expect((await call(dev, 'PUT', `/api/tasks/${task.id}/authorizer`, { authorizer: ['user:owner'] })).body).toMatchObject({ authorizer: ['user:owner'] });
    expect((await call(dev, 'GET', `/api/tasks/${task.id}/authorizer`)).body).toEqual({ authorizer: ['user:owner'] });
    expect((await call(dev, 'PUT', `/api/tasks/${task.id}/authorizer`, { authorizer: ['@everyone'] })).status).toBe(400);
  });
});
