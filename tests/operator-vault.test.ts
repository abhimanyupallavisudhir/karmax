import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { allows } from '../src/platform/capabilities.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';

// OB-1 (wiki planned/operator-blind-secrets): the installation's God level is
// not tenant authority over secrets. Inside an organization it does not belong
// to, it reads no vault; an operator who must look uses an audited break-glass.

let nextPort = 51_900;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-operator-vault-'));
  const store = await Store.create(':memory:');
  const authorization = await AuthorizationService.create(store);
  // The operator: God of the installation, owner of their own organization.
  await authorization.grant('system:test', { principalId: 'user:operator', scopeKey: 'global', profileId: 'god' });
  const own = await store.createOrganization({ name: 'Operator Inc', ownerUserId: 'operator' });
  const customer = await store.createOrganization({ name: 'Customer Co', ownerUserId: 'customer' });
  await authorization.bootstrapOrganizationOwner('system:test', 'customer', customer.id);
  const customerProject = await store.createProject('Shop', {}, customer.id);
  const ownProject = await store.createProject('Mine', {}, own.id);
  return { dir, store, authorization, own, customer, customerProject, ownProject };
}

describe('God reads the vault only of organizations it belongs to', () => {
  it('drops vault read from a global grant inside an organization the person is not a member of', async () => {
    const { store, authorization, own, customer, customerProject, ownProject } = await setup();
    try {
      // Everything else God could do there, it still can.
      const inCustomer = await authorization.capabilities('user:operator', undefined, customer.id);
      expect(allows(inCustomer, 'credential:reveal')).toBe(false);
      for (const capability of ['credential:write', 'credential:read', 'payment:write', 'organization:delete', 'task:create', 'user:write'])
        expect(allows(inCustomer, capability), capability).toBe(true);
      expect(allows(await authorization.capabilities('user:operator', customerProject.id), 'credential:reveal')).toBe(false);
      expect(allows(await authorization.capabilitiesAsync('user:operator', customerProject.id), 'credential:reveal')).toBe(false);
      expect(allows(await authorization.capabilitiesAsync('user:operator', undefined, customer.id), 'credential:reveal')).toBe(false);

      // In their own organization, and the customer in theirs, nothing changes.
      expect(allows(await authorization.capabilities('user:operator', undefined, own.id), 'credential:reveal')).toBe(true);
      expect(allows(await authorization.capabilitiesAsync('user:operator', ownProject.id), 'credential:reveal')).toBe(true);
      expect(allows(await authorization.capabilities('user:customer', undefined, customer.id), 'credential:reveal')).toBe(true);

      // A God-level task started there inherits no more than its starter.
      const customerTask = await authorization.scopedTaskGrant('user:operator', customerProject.id, { level: 'god', scope: 'global' });
      expect(allows(customerTask.capabilities, 'credential:reveal')).toBe(false);
      expect(allows(customerTask.capabilities, 'task:create')).toBe(true);
      const superTask = await authorization.scopedTaskGrant('user:operator', customerProject.id, { level: 'superadmin', scope: 'organization' });
      expect(allows(superTask.capabilities, 'credential:reveal')).toBe(false);
      const ownTask = await authorization.scopedTaskGrant('user:operator', ownProject.id, { level: 'god', scope: 'global' });
      expect(allows(ownTask.capabilities, 'credential:reveal')).toBe(true);

      // Joining the organization (visible to its members) restores it.
      await store.setOrganizationMembership(customer.id, 'operator', 'member');
      expect(allows(await authorization.capabilities('user:operator', undefined, customer.id), 'credential:reveal')).toBe(true);
    } finally { await store.close(); }
  });

  it('refuses the operator’s reveal, approval and loosening there, and allows an audited break-glass reveal', async () => {
    const { dir, store, authorization, customer, customerProject } = await setup();
    const tokens = new TokenAuthority(store);
    const worlds = new WorldRegistry();
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const client = { workflow: { getHandle: () => ({}) } } as any;
    const api = new KarmaxApi({ store, tokens, client, worlds, broker, authorization, taskQueue: 'test' } as any);
    const gateway = await Gateway.create({ authorization, api, store, tokens, client, worlds, broker,
      taskQueue: 'test', staticDir: 'web', bus: new KarmaxBus(), contributions: new ContributionRegistry(),
      overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'operator vault test' } } as any);
    const server = await gateway.listen(await findFreePortFrom(nextPort += 10));
    cleanups.push(async () => { await server.close(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    const vault = new VaultItems(store, broker, dir, customer.id);
    const login = await vault.save({ type: 'login', label: 'Bank', domains: ['bank.example'], username: 'alice',
      policy: { use: 'ask', reveal: 'ask' }, secrets: { password: 'customer-bank-password' } });
    // What a signed-in operator's session holds in the customer's organization.
    const { token } = await tokens.mintPrincipal('user:operator',
      await authorization.capabilitiesAsync('user:operator', undefined, customer.id), undefined, 60_000, customer.id);
    const call = (route: string, body?: unknown) => fetch(`${server.url}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    // A project's own item, which its maintainers read (God maintains every project).
    const projectKey = await vault
      .save({ type: 'api-key', label: 'Shop key', ownerProjectId: customerProject.id, policy: { use: 'ask', reveal: 'ask' }, secrets: { secret: 'customer-shop-api-key' } });
    expect((await vault.get(projectKey.id))?.ownerProjectId).toBe(customerProject.id);

    // The Passwords page still lists the items, with View disabled.
    const listed = await call(`/api/vault/items?organizationId=${customer.id}`);
    expect(listed.status).toBe(200);
    expect((await listed.json() as any[]).map((item) => item.canReveal)).toEqual([false, false]);
    const projectRefused = await call(`/api/vault/items/${projectKey.id}/reveal?organizationId=${customer.id}`, { field: 'secret' });
    expect(projectRefused.status).toBe(403);
    expect((await projectRefused.json() as any).error).toMatch(/break-glass/i);

    const refused = await call(`/api/vault/items/${login.id}/reveal?organizationId=${customer.id}`, { field: 'password' });
    expect(refused.status).toBe(403);
    const refusal = (await refused.json() as any).error as string;
    expect(refusal).toContain('credential:reveal');
    expect(refusal).toMatch(/break-glass/i);
    expect(refusal).not.toContain('customer-bank-password');

    const loosen = await call(`/api/vault/items?organizationId=${customer.id}`,
      { id: login.id, type: 'login', label: 'Bank', policy: { use: 'auto', reveal: 'auto' } });
    expect(loosen.status).toBe(403);
    const task = await store.createTask({ projectId: customerProject.id, title: 'needs the bank', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
    const request = await vault.request({ taskId: task.id, caps: [], itemId: login.id, mode: 'use', why: 'log in' });
    expect((await call(`/api/vault/requests/${request.requestId}/resolve?organizationId=${customer.id}`, { action: 'once' })).status).toBe(403);

    // Break-glass needs a reason…
    const bare = await call(`/api/vault/items/${login.id}/reveal?organizationId=${customer.id}`, { field: 'password', breakGlass: { reason: '' } });
    expect(bare.status).toBe(400);
    expect((await bare.json() as any).error).toMatch(/reason/);
    // …and with one it reveals, recorded in the organization's own audit log.
    const reason = 'Customer asked support to check why the bank login fails (ticket 42)';
    const glass = await call(`/api/vault/items/${login.id}/reveal?organizationId=${customer.id}`, { field: 'password', breakGlass: { reason } });
    expect(glass.status).toBe(200);
    expect((await glass.json() as any).value).toBe('customer-bank-password');
    const audit = (await store.auditRecentByActionPrefix('vault.break-glass')) as any[];
    expect(audit).toHaveLength(1);
    const detail = typeof audit[0].detail === 'string' ? JSON.parse(audit[0].detail) : audit[0].detail;
    expect(audit[0]).toMatchObject({ principalId: 'user:operator', scopeKey: `organization:${customer.id}` });
    expect(detail).toMatchObject({ itemId: login.id, label: 'Bank', field: 'password', reason });
    expect(JSON.stringify(audit[0])).not.toContain('customer-bank-password');

    // Someone without God gets no break-glass.
    await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: `organization:${customer.id}`, profileId: 'administrator' });
    await store.setOrganizationMembership(customer.id, 'admin', 'member');
    const admin = await tokens.mintPrincipal('user:admin',
      await authorization.capabilitiesAsync('user:admin', undefined, customer.id), undefined, 60_000, customer.id);
    const adminGlass = await fetch(`${server.url}/api/vault/items/${login.id}/reveal?organizationId=${customer.id}`, {
      method: 'POST', headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ field: 'password', breakGlass: { reason } }) });
    expect(adminGlass.status).toBe(403);
    expect((await store.auditRecentByActionPrefix('vault.break-glass')) as any[]).toHaveLength(1);
  });
});

describe('the God level says what it no longer does', () => {
  it('upgrades an untouched stored God profile to the new description', async () => {
    const store = await Store.create(':memory:');
    try {
      await store.setAuthorizationProfile('global', { id: 'god', name: 'God', builtin: true,
        description: 'Unrestricted global operation across every organization and the installation.', capabilities: ['*'] } as any);
      const authz = await AuthorizationService.create(store);
      expect((await authz.profile('god'))!.description).toMatch(/except reading the vault of an organization it is not a member of/);
    } finally { await store.close(); }
  });
});
