import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdentityService } from '../src/auth/identity.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { LoginManager } from '../src/autonomy/login.js';
import { Vault } from '../src/autonomy/vault.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Gateway } from '../src/gateway/server.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { loginUseKey } from '../src/platform/login-use.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Overlays } from '../src/store/overlays.js';
import { Store } from '../src/store/db.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { WorldRegistry } from '../src/world/registry.js';

/** Adding, showing and switching logins, as the people of a team do it, signed in. */
const closers: Array<() => Promise<void>> = [];
// This machine's own sign-ins and keys are not part of these tests.
const HOST = { CLAUDE_CONFIG_DIR: '/nonexistent/claude/home', CODEX_HOME: '/nonexistent/codex', XDG_DATA_HOME: '/nonexistent/data', ANTHROPIC_API_KEY: undefined };
const saved = Object.fromEntries(Object.keys(HOST).map((name) => [name, process.env[name]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const [name, value] of Object.entries(values)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
};
let team: Awaited<ReturnType<typeof boot>>; // one for the file: sign-ins are rate-limited
beforeAll(async () => { setEnv(HOST); team = await boot(); });
afterAll(async () => { for (const close of closers) await close().catch(() => {}); setEnv(saved); });

/** Olivia owns org_personal; Jane and Dev are developers there, Vic a viewer. */
async function boot() {
  const port = await findFreePortFrom(48630);
  const identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
  const store = await Store.create(':memory:');
  store.connectUserNames(async () => identity.listUsers());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-personal-logins-'));
  const configHomes = new ConfigHomeManager(path.join(dir, 'homes'));
  // Each sign-in finishes at once, on the plan its account is named for.
  const login = new LoginManager(configHomes, (provider, home) => ({ cmd: process.execPath, env: { HOME_DIR: home, PROVIDER: provider }, args: ['-e', `
    const fs = require('node:fs'), path = require('node:path'), home = process.env.HOME_DIR;
    const plan = ['max', 'team'].find((name) => path.basename(home).includes(name));
    if (process.env.PROVIDER === 'opencode') { fs.mkdirSync(path.join(home, 'data', 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(home, 'data', 'opencode', 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'x' } })); }
    else fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r',
      expiresAt: Date.now() + 3600000, ...(plan ? { subscriptionType: plan } : {}) } }));
    console.log('open https://example.com/login');`] }));
  const authorization = await AuthorizationService.create(store);
  const tokens = new TokenAuthority();
  const gateway = await Gateway.create({
    api: {} as any, store, bus: new KarmaxBus(), tokens, contributions: new ContributionRegistry(),
    overlays: new Overlays(), client: undefined as any, taskQueue: 'test', staticDir: process.cwd(),
    agentInfo: { provider: 'mock', reason: 'personal logins test' }, identity, authorization, worlds: new WorldRegistry(),
    broker: new CredentialBroker(new Vault(path.join(dir, 'vault'))), configHomes, login, hosted: false,
  });
  const running = await gateway.listen(port);
  closers.push(async () => { await running.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cookieOf = (response: Response) => response.headers.get('set-cookie')?.match(/better-auth\.session_token=[^;]+/)?.[0] ?? '';
  const password = 'long-enough-password';
  const setup = await fetch(`${running.url}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Olivia', email: 'olivia@example.com', password }) });
  expect(setup.status).toBe(200);
  const people: Record<string, { id: string; cookie: string }> = { olivia: { id: (await identity.listUsers())[0]!.id, cookie: cookieOf(setup) } };
  for (const [name, level] of [['Jane', 'developer'], ['Dev', 'developer'], ['Vic', 'viewer']] as const) {
    const email = `${name.toLowerCase()}@example.com`;
    const user = await identity.createUser({ name, email, password });
    await store.setOrganizationMembership('org_personal', user.id, 'member');
    await authorization.grant('system:test', { principalId: `user:${user.id}`, scopeKey: 'organization:org_personal', profileId: level });
    const signedIn = await fetch(`${running.url}/api/auth/sign-in/email`, { method: 'POST',
      headers: { origin: running.url, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    people[name.toLowerCase()] = { id: user.id, cookie: cookieOf(signedIn) };
  }
  const call = async (who: string, method: string, route: string, body?: unknown, headers: Record<string, string> = { cookie: people[who]!.cookie }) => {
    const response = await fetch(`${running.url}/api/organizations/org_personal${route}`, { method,
      headers: { ...headers, origin: running.url, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => undefined) as any };
  };
  const connect = async (who: string, body: Record<string, unknown>) => {
    const result = await call(who, 'POST', '/accounts/connect', { provider: 'claude', force: true, ...body });
    if (result.status === 200) await expect.poll(async () => (await row('olivia', String(body.account)))?.signedOut !== true
      && !(JSON.parse((await store.kvGet(loginUseKey((await row('olivia', String(body.account)))!.key)))!).signingIn), { timeout: 8_000 }).toBe(true);
    return result;
  };
  const row = async (who: string, account: string) =>
    (await call(who, 'GET', '/credentials')).body.credentials.find((credential: any) => credential.account === account);
  const readiness = async (who: string, projectId: string) => (await (await fetch(`${running.url}/api/projects/${projectId}/readiness?agent=claude`,
    { headers: { cookie: people[who]!.cookie } })).json() as any).agents[0];
  return { store, people, call, connect, row, tokens, readiness };
}

describe('personal logins, as a team uses them', () => {
  it('a developer adds their own and manages it; nobody else can sign in to it or share it', async () => {
    const { call, connect, row, people, store } = team;
    expect((await connect('jane', { account: 'jane-max' })).status).toBe(200);
    expect((await row('jane', 'jane-max')).use).toEqual({ kind: 'personal', name: 'Jane', mine: true, plan: 'max', switchable: false,
      locked: 'This is a max plan, which is for one person', signIn: true, manage: true });
    // An administrator sees whose it is and may remove it, not sign in to it or share it.
    expect((await row('olivia', 'jane-max')).use).toMatchObject({ kind: 'personal', name: 'Jane', switchable: false, signIn: false, manage: true });
    expect((await row('dev', 'jane-max')).use).toMatchObject({ name: 'Jane', switchable: false, signIn: false, manage: false });
    for (const who of ['olivia', 'dev']) {
      const again = await call(who, 'POST', '/accounts/connect', { provider: 'claude', account: 'jane-max', force: true });
      expect(again).toMatchObject({ status: 409, body: { error: 'Only Jane can sign in to jane-max again. Add your own under another name.' } });
      expect((await call(who, 'POST', '/accounts/connect/code', { provider: 'claude', account: 'jane-max', code: 'x' })).status).toBe(409);
      expect((await call(who, 'POST', '/accounts/use', { accountId: 'login:claude:jane-max', use: 'team' })).status).toBe(403);
    }
    expect((await call('dev', 'DELETE', '/accounts/logins/claude/jane-max')).status).toBe(403);
    expect((await call('dev', 'PATCH', '/accounts/logins/claude/jane-max', { account: 'mine' })).status).toBe(403);
    // Its record moves with its name, and goes with it.
    expect((await call('jane', 'PATCH', '/accounts/logins/claude/jane-max', { account: 'jane max 2' })).status).toBe(200);
    expect((await row('jane', 'jane-max-2')).use).toMatchObject({ kind: 'personal', mine: true });
    expect((await call('jane', 'POST', '/accounts/connect', { provider: 'claude', account: 'jane max 2', force: true })).status).toBe(200);
    expect(JSON.parse((await store.kvGet(loginUseKey('login:claude:jane-max-2')))!).userId).toBe(people.jane!.id);
    // Developers still cannot touch the organization's own accounts; viewers add none.
    expect((await call('jane', 'POST', '/accounts', { provider: 'openai', account: 'k', apiKey: 'sk' })).status).toBe(403);
    expect((await call('vic', 'POST', '/accounts/connect', { provider: 'claude', account: 'vic-max' })).status).toBe(403);
    expect((await call('olivia', 'DELETE', '/accounts/logins/claude/jane-max-2')).status).toBe(200);
    expect(await store.kvGet(loginUseKey('login:claude:jane-max-2'))).toBeUndefined();
  });

  it('never takes another login\'s name, and with it its person', async () => {
    const { call, connect, row } = team;
    await connect('jane', { account: 'jane-max' });
    await connect('dev', { account: 'dev-max' });
    expect((await call('dev', 'PATCH', '/accounts/logins/claude/dev-max', { account: 'jane-max' })).status).toBe(409);
    expect([(await row('jane', 'jane-max')).use.mine, (await row('dev', 'dev-max')).use.mine]).toEqual([true, true]);
  });

  it('a team plan is the organization’s only when someone who manages its accounts says so, and one control switches it', async () => {
    const { call, connect, row } = team;
    await connect('olivia', { account: 'company-team' });
    expect((await row('olivia', 'company-team')).use).toMatchObject({ kind: 'personal', plan: 'team', switchable: true });
    expect((await call('olivia', 'POST', '/accounts/use', { accountId: 'login:claude:company-team', use: 'team' })).status).toBe(200);
    expect((await row('jane', 'company-team')).use).toMatchObject({ kind: 'team', plan: 'team', name: 'Olivia', switchable: false });
    expect((await row('olivia', 'company-team')).use).toMatchObject({ kind: 'team', switchable: true });
    const set = (who: string, account: string, use: string) => call(who, 'POST', '/accounts/use', { accountId: `login:claude:${account}`, use });
    expect((await set('jane', 'company-team', 'personal')).status).toBe(403);
    expect(await set('olivia', 'company-team', 'personal')).toMatchObject({ status: 200, body: { use: { kind: 'personal', name: 'Olivia' } } });
    expect(await set('olivia', 'company-team', 'team')).toMatchObject({ status: 200, body: { use: { kind: 'team' } } });
    expect((await set('olivia', 'company-team', 'everyone')).status).toBe(400);
    expect((await set('olivia', 'missing', 'team')).status).toBe(404);
    // A developer's seat of a team plan stays their own.
    await connect('jane', { account: 'jane-team' });
    expect((await row('jane', 'jane-team')).use).toMatchObject({ kind: 'personal', plan: 'team', mine: true, switchable: false });
    // A plan for one person is never shared, whatever is asked.
    await connect('olivia', { account: 'olivia-max', use: 'team' });
    expect((await row('olivia', 'olivia-max')).use).toMatchObject({ kind: 'personal', locked: expect.stringMatching(/for one person/) });
    expect((await set('olivia', 'olivia-max', 'team')).body.error).toMatch(/for one person/);
  });

  it('asks whose plan a sign-in that does not say is for, "Just me" unless told otherwise', async () => {
    const { call, connect, row } = team;
    const copilot = { provider: 'opencode', modelProvider: 'github-copilot' };
    await connect('olivia', { ...copilot, account: 'unsaid' });
    await connect('olivia', { ...copilot, account: 'business', use: 'team' });
    expect((await row('olivia', 'unsaid')).use).toMatchObject({ kind: 'personal', name: 'Olivia', switchable: true });
    expect((await row('olivia', 'business')).use).toMatchObject({ kind: 'team' });
    expect((await connect('jane', { ...copilot, account: 'janes', use: 'team' })).status).toBe(403);
    expect((await connect('jane', { ...copilot, account: 'janes' })).status).toBe(200);
    expect((await row('jane', 'janes')).use).toMatchObject({ kind: 'personal', mine: true });
    expect((await call('olivia', 'POST', '/accounts/connect', { ...copilot, account: 'x', use: 'all' })).status).toBe(400);
  });

  it('an agent adds or changes a login only with credential:write: its work would run on it', async () => {
    const { call, connect, people, tokens, row } = team;
    await connect('jane', { account: 'jane-max' });
    const human = await tokens.mintPrincipal(`user:${people.jane!.id}`, ['*'], undefined, undefined, 'org_personal');
    const delegation = (await tokens.delegateHuman(human.token, { taskId: 'task_agent', organizationId: 'org_personal' }))!;
    const agent = async (caps: string[]) => ({ authorization: `Bearer ${(await tokens.mint({ taskId: 'task_agent', profileId: 'do',
      principal: `user:${people.jane!.id}`, organizationId: 'org_personal', ceiling: caps as any, grantorCaps: caps as any, delegationId: delegation.id })).token}` });
    const developer = await agent(['vault:store', 'credential:read']);
    expect((await call('jane', 'POST', '/accounts/connect', { provider: 'claude', account: 'planted', force: true }, developer)).status).toBe(403);
    expect((await call('jane', 'POST', '/accounts/connect', { provider: 'claude', account: 'jane-max', force: true }, developer)).status).toBe(409);
    expect((await call('jane', 'DELETE', '/accounts/logins/claude/jane-max', undefined, developer)).status).toBe(403);
    expect(await row('jane', 'jane-max')).toBeTruthy();
    const administrator = await agent(['vault:store', 'credential:read', 'credential:write']);
    expect((await call('jane', 'DELETE', '/accounts/logins/claude/jane-max', undefined, administrator)).status).toBe(200);
  });

  it('automation that names no person renews the login it added; a person is not let in by that', async () => {
    const { call, connect, row, tokens } = team;
    const service = { authorization: `Bearer ${(await tokens.mintPrincipal('system:setup', ['credential:*', 'vault:store'] as any,
      undefined, undefined, 'org_personal')).token}` };
    const signIn = (account: string) => call('olivia', 'POST', '/accounts/connect', { provider: 'claude', account, force: true }, service);
    expect((await signIn('service')).status).toBe(200);
    await expect.poll(async () => (await row('olivia', 'service'))?.signedOut !== true, { timeout: 8_000 }).toBe(true);
    expect((await signIn('service')).status).toBe(200);
    // It falls to the owner, never to a developer, and the service cannot take over a person's.
    expect((await row('olivia', 'service')).use).toMatchObject({ kind: 'personal', name: 'Olivia', mine: true });
    expect((await row('dev', 'service')).use).toMatchObject({ signIn: false, manage: false });
    await connect('jane', { account: 'jane-again-max' });
    expect((await signIn('jane-again-max')).status).toBe(409);
    for (const account of ['service', 'jane-again-max']) await call('olivia', 'DELETE', `/accounts/logins/claude/${account}`);
  });

  it('readiness names whose login it is to a teammate, and is ready for its person', async () => {
    const { call, connect, store, readiness } = team;
    for (const account of ['dev-max', 'jane-team']) await call('olivia', 'DELETE', `/accounts/logins/claude/${account}`);
    await connect('jane', { account: 'jane-max' });
    const project = await store.createProject('Web', {}, 'org_personal');
    for (const account of ['company-team', 'olivia-max']) await call('olivia', 'DELETE', `/accounts/logins/claude/${account}`);
    expect(await readiness('jane', project.id)).toMatchObject({ ready: true });
    expect(await readiness('dev', project.id)).toMatchObject({ ready: false,
      need: { provider: 'claude', personal: { message: "Add your own Claude account (Jane's is personal)" } } });
  });
});
