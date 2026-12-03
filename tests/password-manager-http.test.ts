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
import { linkManager, setManagerSdks } from '../src/autonomy/password-managers.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { BITWARDEN_ORG, BITWARDEN_SECRET_ID, BITWARDEN_TOKEN, ONE_PASSWORD_TOKEN, fakeManagers } from './helpers/fake-password-managers.js';

/**
 * Linked password managers through the gateway (wiki features/personal-items §
 * Password managers): a person links theirs on their own page, the
 * organization's are linked with its vault authority; a reference item is
 * decided exactly as any personal item — by its owner alone — and its value
 * reaches only the task allowed it, fetched at that moment.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let broker: CredentialBroker;
let org: string;
let shop: { id: string; name: string };
let port = 50_420;
let fake: ReturnType<typeof fakeManagers>;

beforeEach(async () => {
  fake = fakeManagers();
  setManagerSdks(fake.sdks);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-http-'));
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
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, taskQueue: 'test',
    staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'password managers' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
});
afterEach(async () => {
  setManagerSdks(undefined);
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function person(userId: string, projectId?: string) {
  const caps = await authorization.capabilities(`user:${userId}`, projectId, org);
  return (await tokens.mintPrincipal(`user:${userId}`, caps, projectId, undefined, org)).token;
}
async function agent(taskId: string, userId: string) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const task = (userId: string, title = 'Work') => store.createTask({ projectId: shop.id, title, workflow: 'just-do',
  workflowVersion: '1', params: { prompt: '' }, createdBy: { kind: 'user', userId } });

async function everything(): Promise<string> {
  const tables = (await store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) as Array<{ name: string }>;
  const out: string[] = [];
  for (const { name } of tables) out.push(JSON.stringify(await store.db.prepare(`SELECT * FROM "${name}"`).all()));
  return out.join('\n');
}

describe('a reference to a person’s password manager', () => {
  it('is decided by its owner only, fetched for the task allowed it, and its link reaches nobody else', async () => {
    // Abhi links his own 1Password and references an item (his own routes: tests/password-manager-profile.test.ts).
    const link = await linkManager(store, broker, { kind: '1password', label: 'My 1Password', token: ONE_PASSWORD_TOKEN, principal: 'user:abhi', owner: { userId: 'abhi' } });
    const item = await VaultItems.personal(store, broker, 'abhi', directory).save({ reference: { managerId: link.id, ref: 'op://vault-shared/item-github' } });
    expect(item).toMatchObject({ type: 'login', label: 'GitHub', fields: ['password', 'totp'], sharing: { visibility: 'organization' } });
    fake.reads.length = 0;
    // Nobody else reaches his link, and the organization's vault cannot point at it.
    for (const token of [await person('admin'), await person('owner'), await person('jane', shop.id)]) {
      expect((await call(token, 'GET', `/api/vault/password-managers?organizationId=${org}`)).body).toEqual([]);
      expect((await call(token, 'GET', `/api/vault/password-managers/${link.id}/items?organizationId=${org}`)).status).toBe(404);
      // (Jane holds no credential:write at all: refused before the link is looked up.)
      expect([403, 404]).toContain((await call(token, 'DELETE', `/api/vault/password-managers/${link.id}?organizationId=${org}`)).status);
    }
    expect((await call(await person('owner'), 'POST', `/api/vault/items?organizationId=${org}`, { reference: { managerId: link.id, ref: 'op://vault-shared/item-github' } })).status).toBe(404);

    // Jane's task sees it, whose it is and where it lives, and must ask Abhi.
    const janes = await task('jane');
    const asker = await agent(janes.id, 'jane');
    const found = (await call(asker, 'GET', '/api/vault/available?query=github')).body;
    expect(found).toEqual([expect.objectContaining({ id: item.id, from: '1Password', owner: { kind: 'person', userId: 'abhi', name: 'Abhimanyu' }, granted: false })]);
    const asked = await call(asker, 'POST', '/api/vault/resolve', { itemId: item.id, field: 'password' });
    expect(asked.body).toMatchObject({ status: 'needs_approval' });
    const requestId = asked.body.requestId as string;
    // Neither organization authority nor Abhi's own agent decides it.
    for (const token of [await person('owner'), await person('admin'), await person('jane'), await agent((await task('abhi')).id, 'abhi')]) {
      const refused = await call(token, 'POST', `/api/vault/requests/${requestId}/resolve`, { action: 'once' });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/Only Abhimanyu/);
    }
    expect(fake.reads).toEqual([]); // nothing was fetched for anyone
    expect((await call(await person('abhi'), 'POST', `/api/vault/requests/${requestId}/resolve`, { action: 'once' })).body).toMatchObject({ status: 'granted' });
    const used = await call(asker, 'POST', '/api/vault/resolve', { itemId: item.id, field: 'password' });
    expect(used.body).toMatchObject({ status: 'granted', value: fake.values.githubPassword, username: 'abhi' });
    expect(fake.reads).toEqual(['1password:item-github']);
    // Fetched for that use only: nothing of it in any table.
    expect(await everything()).not.toContain(fake.values.githubPassword);
    expect(await everything()).not.toContain(ONE_PASSWORD_TOKEN);

    // Revoked: the agent is told plainly.
    fake.revoke(ONE_PASSWORD_TOKEN);
    const again = (await call(asker, 'POST', '/api/vault/resolve', { itemId: item.id, field: 'password' })).body.requestId;
    await call(await person('abhi'), 'POST', `/api/vault/requests/${again}/resolve`, { action: 'once' });
    const revoked = await call(asker, 'POST', '/api/vault/resolve', { itemId: item.id, field: 'password' });
    expect(revoked).toMatchObject({ status: 409, body: { error: '1Password refused tavya’s access to “My 1Password”: its token was revoked or has expired. Its owner can link 1Password again.' } });
  });
});

describe('the organization’s and a project’s password managers', () => {
  it('are linked with the vault authority of their owner, and back that owner’s items', async () => {
    const admin = await person('admin');
    const jane = await person('jane', shop.id);
    // A developer holds no vault authority.
    expect((await call(jane, 'POST', `/api/vault/password-managers?organizationId=${org}`, { kind: 'bitwarden', token: BITWARDEN_TOKEN,
      bitwarden: { organizationId: BITWARDEN_ORG } })).status).toBe(403);
    const linked = await call(admin, 'POST', `/api/vault/password-managers?organizationId=${org}`, { kind: 'bitwarden', token: BITWARDEN_TOKEN,
      bitwarden: { organizationId: BITWARDEN_ORG, region: 'eu' } });
    expect(linked.body).toMatchObject({ kind: 'bitwarden', label: 'Bitwarden', owner: { kind: 'organization', organizationId: org }, bitwarden: { region: 'eu' } });
    const id = linked.body.id as string;
    expect((await call(admin, 'GET', `/api/vault/password-managers?organizationId=${org}`)).body).toEqual([expect.objectContaining({ id, canManage: true })]);
    expect((await call(jane, 'GET', `/api/vault/password-managers/${id}/items?projectId=${shop.id}`)).status).toBe(403);
    expect((await call(admin, 'GET', `/api/vault/password-managers/${id}/items?organizationId=${org}`)).body)
      .toEqual([{ ref: BITWARDEN_SECRET_ID, title: 'OPENAI_API_KEY', type: 'api-key', vault: 'Secrets Manager' }]);
    const item = await call(admin, 'POST', `/api/vault/items?organizationId=${org}`, { reference: { managerId: id, ref: BITWARDEN_SECRET_ID }, policy: { reveal: 'auto' } });
    expect(item.body).toMatchObject({ type: 'api-key', label: 'OPENAI_API_KEY', envVar: 'OPENAI_API_KEY', fields: ['secret'] });
    expect(JSON.stringify(item.body)).not.toContain(fake.values.openaiKey);
    // A task granted it uses it like any item: fetched at that moment.
    const work = await task('jane');
    const caps = [...(await authorization.capabilities('user:jane', shop.id, org)), `use-credential:item:${item.body.id}`];
    const granted = (await tokens.mint({ taskId: work.id, profileId: 'do', role: 'do', principal: 'user:jane', projectId: shop.id,
      organizationId: org, ceiling: caps, grantorCaps: caps })).token;
    expect((await call(granted, 'POST', '/api/vault/resolve', { itemId: item.body.id })).body).toMatchObject({ status: 'granted', value: fake.values.openaiKey });
    expect(fake.reads).toEqual([`bitwarden:${BITWARDEN_SECRET_ID}`, `bitwarden:${BITWARDEN_SECRET_ID}`]); // made (its shape), then used
    expect(await everything()).not.toContain(fake.values.openaiKey);
    // Unlinking is the organization's vault authority.
    expect((await call(jane, 'DELETE', `/api/vault/password-managers/${id}?projectId=${shop.id}`)).status).toBe(403);
    expect((await call(admin, 'DELETE', `/api/vault/password-managers/${id}?organizationId=${org}`)).body).toEqual({ deleted: true, removedItems: 1 });
  });
});
