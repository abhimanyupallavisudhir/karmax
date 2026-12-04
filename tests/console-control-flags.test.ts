import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope, type AuthorizationScope } from '../src/platform/authorization.js';
import { organizationScope as vaultOrganizationScope } from '../src/autonomy/vault-keys.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { MockPaymentProvider } from '../src/autonomy/payments.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { McpConnections } from '../src/mcp/connections/store.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * Shown = works for the console's settings controls (wiki features/permission-engine § Shown = works): a payment
 * card's Raise limit and Revoke, a task template's Edit and Delete (and New), a model login's or API key's rename
 * and delete, and the Tools picker's native MCP servers (add, manage, remove). For every reader — people at each
 * level, in the browser (a session minted per scope, as the console signs in) and as bearer tokens, and a task's
 * agent — the flag the list route returns equals what the action route then does, and both answers occur.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let broker: CredentialBroker;
let homes: ConfigHomeManager;
let payments: MockPaymentProvider;
let org: string;
let shop: { id: string; name: string };

const PEOPLE = ['owner', 'admin', 'shopMaintainer', 'shopDeveloper', 'viewer', 'shopPayer'] as const;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'console-control-flags-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  const grant = (user: string, scopeKey: AuthorizationScope, profileId: string) =>
    authorization.grant('system:test', { principalId: `user:${user}`, scopeKey, profileId });
  await grant('owner', organizationScope(org), 'superadmin');
  await grant('admin', organizationScope(org), 'administrator');
  await grant('shopMaintainer', projectScope(shop.id), 'maintainer');
  await grant('shopDeveloper', projectScope(shop.id), 'developer');
  await grant('viewer', organizationScope(org), 'viewer');
  // Manages payments in one project only: the organization's cards are not theirs to change.
  await grant('shopPayer', projectScope(shop.id), 'administrator');
  for (const user of PEOPLE.slice(1)) await store.setOrganizationMembership(org, user, 'member');
  broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
  homes = new ConfigHomeManager(path.join(directory, 'homes'));
  payments = new MockPaymentProvider(store);
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  // A browser session: the console's sign-in, whose token the gateway mints per request scope.
  const identity = { session: async (headers: Headers) => {
    const id = headers.get('x-test-user');
    return id ? { user: { id, name: id, email: `${id}@example.test` }, session: { id: `session-${id}` } } : null;
  }, sessionActive: async () => true, connectOrganizationNames: () => {}, listUsers: async () => [],
    userById: async (id: string) => ({ id, name: id, email: `${id}@example.test` }) } as any;
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, identity, payments, configHomes: homes,
    taskQueue: 'test', staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'console control flags' } });
  server = await gateway.listen(await findFreePortFrom(49_980));
});
afterAll(async () => {
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

type Reader = { label: string; headers: Record<string, string> };
/** Every reader: each person in the browser, each as a bearer token for the project, and a developer's task agent. */
async function readers(): Promise<Reader[]> {
  const list: Reader[] = [];
  for (const user of PEOPLE) list.push({ label: `${user} (browser)`, headers: { 'x-test-user': user } });
  for (const user of PEOPLE) {
    const caps = await authorization.capabilities(`user:${user}`, shop.id, org);
    const token = (await tokens.mintPrincipal(`user:${user}`, caps, shop.id, undefined, org)).token;
    list.push({ label: `${user} (token for Shop)`, headers: { authorization: `Bearer ${token}` } });
  }
  const task = await store.createTask({ projectId: shop.id, title: 'Work', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
  const caps = await authorization.capabilities('user:shopDeveloper', shop.id, org);
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:shopDeveloper', projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
  list.push({ label: 'task agent for shopDeveloper', headers: { authorization: `Bearer ${agent}` } });
  return list;
}

async function call(reader: Reader, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method,
    headers: { ...reader.headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

/** The action's outcome as a flag: done (2xx) or refused for authority (403) — anything else is a broken test. */
function worked(label: string, result: { status: number; body: unknown }): boolean {
  expect([200, 403], `${label}: ${JSON.stringify(result.body)}`).toContain(result.status);
  return result.status === 200;
}

/** Collects (flag, outcome) pairs and checks both answers occurred, so equality is never vacuous. */
function tally() {
  const seen = new Set<boolean>();
  return {
    check(label: string, flag: unknown, outcome: boolean) {
      expect(flag === true, `${label}: shown ${JSON.stringify(flag)}, works ${outcome}`).toBe(outcome);
      seen.add(outcome);
    },
    both(what: string) { expect([...seen].sort(), `${what}: someone may and someone may not`).toEqual([false, true]); },
  };
}

/** `GET /api/authorization/me?method&path`'s answer: what the console asks before showing an add button. */
async function gateSays(reader: Reader, method: string, target: string) {
  const answer = await call(reader, 'GET', `/api/authorization/me?method=${method}&path=${encodeURIComponent(target)}`);
  return answer.body?.check?.allowed;
}

describe('shown = works for the console\'s settings controls', () => {
  it('payment cards: Raise limit and Revoke follow their routes, in the organization\'s and a project\'s settings', async () => {
    const raise = tally(), revoke = tally();
    let n = 0;
    for (const reader of await readers()) {
      for (const [where, list] of [['organization', `?organizationId=${org}`], ['project', `?projectId=${shop.id}&organizationId=${org}`]] as const) {
        for (const scope of ['organization', 'project'] as const) {
          const card = await payments.provisionCard({ scope, scopeId: scope === 'project' ? shop.id : org, label: `Card ${n++}`, cap: 10_000 });
          const listed = await call(reader, 'GET', `/api/cards${list}`);
          const row = listed.status === 200 ? listed.body.find((c: any) => c.id === card.id) : undefined;
          // The organization's list has its own cards (a project's are in that project's settings): no buttons to compare.
          if (listed.status === 200 && !row) { expect(`${where}/${scope}`).toBe('organization/project'); continue; }
          const label = `${reader.label}, ${scope} card in ${where} settings`;
          raise.check(`${label} raise`, row?.mayRaiseLimit,
            worked(label, await call(reader, 'POST', `/api/cards/${card.id}/fund?organizationId=${org}`, { amount: 100 })));
          revoke.check(`${label} revoke`, row?.mayRevoke, worked(label, await call(reader, 'DELETE', `/api/cards/${card.id}?organizationId=${org}`)));
        }
      }
    }
    raise.both('Raise limit'); revoke.both('Revoke');
  });

  it('task templates: Edit and Delete follow /api/templates/:id; New follows its POST', async () => {
    const manage = tally(), add = tally();
    let n = 0;
    for (const reader of await readers()) {
      for (const [where, list] of [['project', `/api/projects/${shop.id}/templates`], ['organization', `/api/organizations/${org}/templates`]] as const) {
        const own = async () => store.createTaskTemplate({ organizationId: org, ...(where === 'project' ? { projectId: shop.id } : {}),
          name: `Template ${n++}`, createdBy: 'user:owner', workflow: 'just-do', params: { prompt: 'x' } } as any);
        const [edited, deleted] = [await own(), await own()];
        const listed = await call(reader, 'GET', list);
        const flag = (id: string) => listed.status === 200 ? listed.body.find((t: any) => t.id === id)?.canManage : undefined;
        const label = `${reader.label}, ${where} template`;
        manage.check(`${label} edit`, flag(edited.id), worked(label, await call(reader, 'PATCH', `/api/templates/${edited.id}`, { name: `Renamed ${n++}` })));
        manage.check(`${label} delete`, flag(deleted.id), worked(label, await call(reader, 'DELETE', `/api/templates/${deleted.id}`)));
        add.check(`${label} new`, await gateSays(reader, 'POST', list),
          worked(label, await call(reader, 'POST', list, { name: `New ${n++}`, workflow: 'just-do', params: { prompt: 'y' } })));
      }
    }
    manage.both('template Edit/Delete'); add.both('New template');
  });

  it('model logins and API keys: rename/edit and delete follow their routes, read from the organization\'s or a project\'s list', async () => {
    const logins = tally(), keys = tally();
    let n = 0;
    for (const reader of await readers()) {
      for (const list of [`/api/organizations/${org}/credentials`, `/api/organizations/${org}/credentials?projectId=${shop.id}`]) {
        const [renamed, removed] = [`a${n++}`, `a${n++}`];
        for (const account of [renamed, removed]) homes.ensure('claude', account, org);
        const [rekeyed, unkeyed] = [`k${n++}`, `k${n++}`];
        for (const account of [rekeyed, unkeyed]) await broker.registerHandle(`openai:${org}:${account}`, 'sk-test', vaultOrganizationScope(org));
        const listed = await call(reader, 'GET', list);
        const flag = (kind: string, account: string) => listed.status === 200
          ? listed.body.credentials.find((c: any) => c.kind === kind && c.account === account)?.canManage : undefined;
        const base = `/api/organizations/${org}/accounts`;
        const label = `${reader.label} via ${list}`;
        logins.check(`${label} rename login`, flag('login', renamed),
          worked(label, await call(reader, 'PATCH', `${base}/logins/claude/${renamed}`, { account: `${renamed}x` })));
        logins.check(`${label} delete login`, flag('login', removed), worked(label, await call(reader, 'DELETE', `${base}/logins/claude/${removed}`)));
        keys.check(`${label} edit key`, flag('key', rekeyed),
          worked(label, await call(reader, 'PATCH', `${base}/keys/openai/${rekeyed}`, { account: `${rekeyed}x` })));
        keys.check(`${label} delete key`, flag('key', unkeyed), worked(label, await call(reader, 'DELETE', `${base}/keys/openai/${unkeyed}`)));
      }
    }
    logins.both('login rename/delete'); keys.both('API key edit/delete');
  });

  it('the Tools picker: each native MCP server\'s Manage and remove, and adding one, follow their routes', async () => {
    const manage = tally(), add = tally();
    const connections = new McpConnections(store, broker, org);
    let n = 0;
    for (const reader of await readers()) {
      for (const picker of [`?projectId=${shop.id}`, `?organizationId=${org}`]) {
        for (const owner of [`?projectId=${shop.id}`, `?organizationId=${org}`]) {
          if (picker.includes('organizationId') && owner.includes('projectId')) continue; // not listed there
          const projectId = owner.includes('projectId') ? shop.id : undefined;
          const server = async () => connections.save({ label: `Server ${n++}`, transport: { type: 'http', url: 'https://example.com/mcp' } }, projectId);
          const [edited, removed] = [await server(), await server()];
          const listed = await call(reader, 'GET', `/api/mcp${picker}`);
          const flag = (id: string) => listed.status === 200 ? listed.body.find((c: any) => c.id === id)?.canManage : undefined;
          const label = `${reader.label}, ${owner} server in the ${picker} picker`;
          manage.check(`${label} edit`, flag(edited.id), worked(label, await call(reader, 'POST', `/api/mcp${owner}`,
            { id: edited.id, label: `Edited ${n++}`, transport: { type: 'http', url: 'https://example.com/mcp' } })));
          manage.check(`${label} remove`, flag(removed.id), worked(label, await call(reader, 'DELETE', `/api/mcp/${removed.id}${owner}`)));
        }
        const label = `${reader.label}, adding in the ${picker} picker`;
        add.check(label, await gateSays(reader, 'POST', `/api/mcp${picker}`),
          worked(label, await call(reader, 'POST', `/api/mcp${picker}`, { label: `Added ${n++}`, transport: { type: 'http', url: 'https://example.com/mcp' } })));
      }
    }
    manage.both('MCP Manage/remove'); add.both('MCP add');
  });
});
