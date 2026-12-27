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
import { setPersonalAvatar } from '../src/platform/personal-owner.js';
import { lentSites, revokeSite } from '../src/platform/lent.js';
import { TERMINAL_LEND_NOTE } from '../src/domain/person-screen.js';
import type { ScreenIdentity } from '../src/platform/person-screen.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * Lending an app on a person's own screen (wiki features/person-computer-use, features/simple-permissions): the
 * desktop tool's identity apps go through #1796's one identity request, site `app:<key>`, wired as the gateway wires
 * it. One yes lends the app to every task acting for the person until they revoke it; the Terminal only they lend,
 * never their Authorizer, which is not even asked.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let gateway: Gateway;
let api: KarmaxApi;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let org: string;
let shop: { id: string; name: string };
let port = 49_960;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'person-screen-lending-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  for (const user of ['abhi', 'jane']) {
    await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
    await store.setOrganizationMembership(org, user, 'member');
  }
  store.connectUserNames(() => ([['abhi', 'Abhimanyu'], ['jane', 'Jane'], ['owner', 'Olga']] as const).map(([id, name]) => ({ id, name })));
  const worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization });
  gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker: new CredentialBroker(new Vault(path.join(directory, 'vault'))),
    taskQueue: 'test', staticDir: path.resolve('web'), bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'person screen lending' } });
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
async function agent(taskId: string, userId: string, principal = `user:${userId}`) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal, projectId: shop.id, organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const task = (userId: string, title = 'Work', params: Record<string, unknown> = {}) => store.createTask({ projectId: shop.id, title, workflow: 'just-do',
  workflowVersion: '1', params: { prompt: '', ...params }, createdBy: { kind: 'user', userId } });
/** The screen service's identity, as the gateway built it. */
const identity = () => (gateway.personScreen as unknown as { deps: { identity: ScreenIdentity } }).deps.identity;
const borrow = (taskId: string, key: string, name: string, extra: Partial<Parameters<ScreenIdentity['borrow']>[0]> = {}) =>
  identity().borrow({ token: 'tok', taskId, projectId: shop.id, organizationId: org, owner: 'abhi', app: { key, name }, ...extra });
const requestOf = async (id: string) => {
  const listed = await call(await person('abhi', shop.id), 'GET', `/api/vault/requests?projectId=${shop.id}`);
  expect(listed.status).toBe(200);
  return listed.body.find((r: any) => r.id === id);
};

describe('lending an app on the person’s screen', () => {
  it('is one identity request; a yes lends it to every task acting for them, on every turn, until they revoke it', async () => {
    const first = await task('abhi');
    const told: string[] = [];
    vi.spyOn(api, 'resumeAfterCredentialDecision').mockImplementation(async (_taskId: string, text: string) => { told.push(text); return { resumed: true } as any; });
    expect(await identity().lent('abhi')).toEqual([]);
    const asked = await borrow(first.id, 'thunderbird', 'Thunderbird', { why: 'read the invoice' });
    expect(asked).toMatchObject({ status: 'needs_approval', requestId: expect.stringMatching(/^vreq/) });
    const requestId = (asked as { requestId: string }).requestId;
    // Asked again in the same task: the same request.
    expect(await borrow(first.id, 'thunderbird', 'Thunderbird')).toEqual({ status: 'needs_approval', requestId });
    const listed = await requestOf(requestId);
    expect(listed).toMatchObject({ ownerUserId: 'abhi', site: { site: 'app:thunderbird', reason: 'app', from: 'Thunderbird' }, why: 'read the invoice',
      ask: 'Let agents use Thunderbird as you?', label: 'Thunderbird' });
    expect(listed.site.personOnly).toBeUndefined();

    // Nobody else decides it: not Jane, not the Super-administrator, not Abhi's own agent.
    for (const token of [await person('jane'), await person('owner'), await agent(first.id, 'abhi')])
      expect((await call(token, 'POST', `/api/vault/requests/${requestId}/resolve`, { action: 'always' })).status).toBe(403);
    const lent = await call(await person('abhi'), 'POST', `/api/vault/requests/${requestId}/resolve`, { action: 'always' });
    expect(lent.status).toBe(200);
    expect(told.at(-1)).toMatch(/^\[tavya screen decision\]\n\nAbhimanyu lent Thunderbird to agents acting for your person\..* Repeat your last desktop call\.$/s);

    // The tavya app's policy names it; another task of Abhi's uses it without asking.
    expect(await identity().lent('abhi')).toEqual(['app:thunderbird']);
    expect(await borrow((await task('abhi', 'Other')).id, 'Thunderbird', 'Thunderbird')).toEqual({ status: 'granted' });
    expect(await lentSites(store, 'abhi')).toEqual([expect.objectContaining({ site: 'app:thunderbird', name: 'Thunderbird', via: 'approval', by: 'user:abhi' })]);

    // Revoked (Profile → Agents, Lent to agents; the route's own tests): the next use asks again.
    expect(await revokeSite(store, 'abhi', 'app:thunderbird')).toBe(true);
    expect(await identity().lent('abhi')).toEqual([]);
    expect((await borrow((await task('abhi', 'Third')).id, 'thunderbird', 'Thunderbird')).status).toBe('needs_approval');
  });

  it('a no stands for that task; another task asks anew', async () => {
    const first = await task('abhi');
    vi.spyOn(api, 'resumeAfterCredentialDecision').mockResolvedValue({ resumed: true } as any);
    const { requestId } = await borrow(first.id, 'keepassxc', 'KeePassXC') as { requestId: string };
    expect((await call(await person('abhi'), 'POST', `/api/vault/requests/${requestId}/resolve`, { action: 'deny' })).status).toBe(200);
    expect(await borrow(first.id, 'keepassxc', 'KeePassXC')).toEqual({ status: 'denied' });
    expect((await borrow((await task('abhi', 'Other')).id, 'keepassxc', 'KeePassXC')).status).toBe('needs_approval');
    expect(await identity().lent('abhi')).toEqual([]);
  });

  it('the Authorizer Abhi chose decides an ordinary identity app; the Terminal only Abhi lends, and the Authorizer is never asked', async () => {
    const avatar = await store.createTask({ projectId: shop.id, title: 'Abhi’s Authorizer', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: 'decide for me', avatar: { callableBy: [], roles: ['confirm'] } }, createdBy: { kind: 'user', userId: 'abhi' } });
    await setPersonalAvatar(store, 'abhi', org, avatar.id);
    const called: Array<{ title: string; prompt: string }> = [];
    vi.spyOn(api as any, 'callAvatar').mockImplementation(async (...args: any[]) => { called.push({ title: String(args[2]), prompt: String(args[3]) }); });
    vi.spyOn(api, 'resumeAfterCredentialDecision').mockResolvedValue({ resumed: true } as any);
    const decider = await agent((await task('abhi', 'decide', { _avatarRole: 'decide', _authorization: { calledFor: 'abhi' } })).id, 'abhi', `avatar:${avatar.id}`);
    const work = await task('abhi');

    const mail = await borrow(work.id, 'thunderbird', 'Thunderbird') as { requestId: string };
    expect(called).toHaveLength(1);
    expect(called[0]!.title).toMatch(/Let agents use Thunderbird as Abhimanyu\?/);
    expect(called[0]!.prompt).toMatch(/asks to use Thunderbird, which holds their signed-in identity/);
    expect(called[0]!.prompt).toMatch(/lends Thunderbird on Abhimanyu’s computer to every task acting for them/);
    expect((await call(decider, 'POST', `/api/vault/requests/${mail.requestId}/resolve`, { action: 'always' })).body).toMatchObject({ status: 'granted' });

    const terminal = await borrow(work.id, 'terminal', 'Terminal', { personOnly: true, note: TERMINAL_LEND_NOTE }) as { requestId: string };
    expect(terminal).toMatchObject({ status: 'needs_approval' });
    expect(called).toHaveLength(1);
    expect(await requestOf(terminal.requestId)).toMatchObject({ ask: 'Let agents use Terminal as you?',
      site: { site: 'app:terminal', reason: 'app', from: 'Terminal', personOnly: true, note: TERMINAL_LEND_NOTE } });
    // Passed on to it by name, it is refused; deciding by itself, too.
    const task_ = await store.getTask(work.id);
    const raised = (await requestOf(terminal.requestId));
    await expect(api.routeCredentialRequest('tok', { ...raised, taskId: task_!.id }, [avatar.id])).rejects.toThrow(/Only Abhimanyu can lend Terminal/);
    const refused = await call(decider, 'POST', `/api/vault/requests/${terminal.requestId}/resolve`, { action: 'always' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/Abhimanyu/);
    expect(await identity().lent('abhi')).toEqual(['app:thunderbird']);
    // Abhi himself lends it.
    expect((await call(await person('abhi'), 'POST', `/api/vault/requests/${terminal.requestId}/resolve`, { action: 'always' })).body).toMatchObject({ status: 'granted' });
    expect(await identity().lent('abhi')).toEqual(['app:terminal', 'app:thunderbird']);
  });
});
