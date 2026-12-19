/**
 * Several tavya accounts in one CLI (wiki features/cli-multi-account): the real
 * `tavya` binary against a real hosted gateway (Better Auth, authorization, the
 * OAuth server) with two people — Ada (organization Acme) and
 * NiṣādaHermaphroditarchaṃśa (organization Nisada) — each confirming their own
 * device codes in their own browser session.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { accountName, Credentials, matchAccounts } from '../src/cli/config.js';
import { selectorFor } from '../src/cli/api.js';
import { displayWidth, output } from '../src/cli/util.js';
import { install } from '../src/cli/commands/relay.js';
import { serviceConfigDir, serviceCredentials } from '../src/cli/service-accounts.js';
import { organizationScope } from '../src/platform/authorization.js';
import type { ServiceHost } from '../src/cli/relay-service.js';

const NISADA = 'NiṣādaHermaphroditarchaṃśa';
let f: AppGrantFixture;
let nisada: { user: { id: string; name: string; email: string }; organization: { id: string }; cookie: string };
let lab: { id: string };
/** Nisada's own task in Lab, #1: it acts for Nisada. */
let labTask: string;
const dirs: string[] = [];

beforeAll(async () => {
  f = await appGrantFixture();
  const owner = await f.g.owner({ name: NISADA, email: 'nisada@example.test', password: f.password, organization: 'Nisada' });
  nisada = { user: owner.user as any, organization: owner.organization, cookie: await cookieOf('nisada@example.test') };
  lab = await f.g.store.createProject('Lab', undefined, owner.organization.id);
  const task = await f.g.store.createTask({ projectId: lab.id, title: 'Weave', workflow: 'just-do', workflowVersion: '1.0.0',
    params: { prompt: '' } as any, createdBy: { kind: 'user', userId: owner.user.id } });
  await f.g.store.numberTask(task.id);
  labTask = task.id;
}, 60_000);
afterAll(async () => { await f.g.close(); for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

async function cookieOf(email: string): Promise<string> {
  const response = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST',
    headers: { origin: f.g.url, 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${crypto.randomInt(2, 250)}` },
    body: JSON.stringify({ email, password: f.password }) });
  if (response.status !== 200) throw new Error(`sign-in ${response.status}`);
  return response.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
}

const fresh = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-accounts-')); dirs.push(dir); return dir; };

interface Run { code: number; stdout: string; stderr: string }
function tavya(config: string, args: string[], options: { env?: Record<string, string>; url?: string; onStderr?: (text: string) => void; signal?: AbortSignal } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), ...args], {
      env: { ...process.env, TAVYA_URL: options.url ?? f.g.url, TAVYA_TOKEN: '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '', TAVYA_ACCOUNT: '',
        TAVYA_CONFIG_DIR: config, TAVYA_NO_KEYCHAIN: '1', ...options.env }, stdio: ['ignore', 'pipe', 'pipe'], ...(options.signal ? { signal: options.signal } : {}) });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; options.onStderr?.(stderr); });
    child.on('error', (error) => { if (error.name !== 'AbortError') reject(error); });
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** `tavya login`, confirmed in the browser session `cookie` (whoever that is). */
function login(config: string, cookie: string, args: string[] = [], options: { url?: string } = {}): Promise<Run> {
  let approved = false;
  return tavya(config, ['login', '--no-browser', ...args], { ...options, onStderr: (text) => {
    const code = /confirm the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
    if (code && !approved) { approved = true; void f.call('POST', '/api/oauth/device/approve', { cookie }, { code }); }
  } });
}

/** A CLI sign-in confirmed by `cookie`'s person, as the device flow gives it. */
async function signIn(cookie: string, name = 'laptop') {
  const start = await f.form('/oauth/device', { client_id: 'tavya-cli', name });
  const approved = await f.call('POST', '/api/oauth/device/approve', { cookie }, { code: start.body.user_code });
  if (approved.status !== 200) throw new Error(`approve ${approved.status}`);
  const token = await f.form('/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: start.body.device_code, client_id: 'tavya-cli' });
  return { accessToken: token.body.access_token as string, refreshToken: token.body.refresh_token as string,
    expiresAt: Date.now() + token.body.expires_in * 1000, clientId: 'tavya-cli' };
}

type Credential = Awaited<ReturnType<typeof signIn>>;
/** accounts.json as this CLI writes it: Ada and Nisada signed in on the fixture's server. */
function seed(config: string, accounts: Array<{ user: { id: string; name: string; email: string }; credential: Credential }>, active: string, server = f.g.url) {
  fs.writeFileSync(path.join(config, 'accounts.json'), JSON.stringify({ version: 2, default: server, servers: { [server]: { active,
    accounts: Object.fromEntries(accounts.map(({ user, credential }) => [user.id, { user: { id: user.id, name: user.name, email: user.email }, credential, addedAt: 1 }])) } } }), { mode: 0o600 });
}
const stored = (config: string, server = f.g.url) => JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8')).servers[server];
const works = async (token: string) => (await f.call('GET', '/api/user/me', { bearer: token })).status === 200;
const ada = () => ({ id: f.user.id, name: 'Ada', email: 'ada@example.test' });

describe('accounts', () => {
  it('login adds and activates; use switches; --account and TAVYA_ACCOUNT pick one; the same account again renews in place; logout <x> ends only x', async () => {
    const config = fresh();
    const first = await login(config, f.cookie, ['--name', 'laptop']);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain(`Signed in to ${f.g.url} as Ada.`);
    // Another account: confirmed in a browser signed in as Nisada.
    const second = await login(config, nisada.cookie, ['--name', 'laptop']);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stderr).toContain('To add another account, confirm in a browser signed in as it');
    expect(second.stdout).toContain(`as ${NISADA}.`);
    expect(second.stdout).toContain('2 accounts here; this one is active (`tavya use ada` switches back).');
    expect(Object.keys(stored(config).accounts).sort()).toEqual([f.user.id, nisada.user.id].sort());
    expect(stored(config).active).toBe(nisada.user.id);

    const listed = JSON.parse((await tavya(config, ['accounts', '--json'])).stdout);
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: f.user.id, name: 'Ada', active: false, relay: expect.objectContaining({ online: false }) }),
      expect.objectContaining({ id: nisada.user.id, name: NISADA, email: 'nisada@example.test', active: true })]));
    const table = (await tavya(config, ['accounts'])).stdout;
    expect(table).toMatch(new RegExp(`\\* ${NISADA}\\s+nisada@example.test`));
    expect((await tavya(config, ['accounts', '--names'])).stdout.split('\n').filter(Boolean).sort()).toEqual(['ada', 'nisadahermaphroditarchamsa']);

    // Commands act as the active account; whoami says there are others.
    const whoami = await tavya(config, ['whoami']);
    expect(whoami.stdout).toContain(NISADA);
    expect(whoami.stdout).toContain('active; 2 accounts here (`tavya accounts`)');
    // A selector without accents or case, a unique start of the name.
    expect((await tavya(config, ['use', 'nisada'])).code).toBe(0);
    expect((await tavya(config, ['use', 'ADA'])).stdout).toContain('Ada');
    expect(JSON.parse((await tavya(config, ['whoami', '--json'])).stdout).user.name).toBe('Ada');
    expect(JSON.parse((await tavya(config, ['whoami', '--json', '--account', 'nisada'])).stdout).user.name).toBe(NISADA);
    expect(JSON.parse((await tavya(config, ['whoami', '--json'], { env: { TAVYA_ACCOUNT: 'nisada@example.test' } })).stdout).user.name).toBe(NISADA);
    expect(stored(config).active).toBe(f.user.id);
    const unknown = await tavya(config, ['whoami', '--account', 'bob']);
    expect(unknown.code).toBe(5);
    expect(unknown.stderr).toContain(`no account “bob” on ${f.g.url}; here: Ada, ${NISADA}`);
    // A token decides its own account: naming another too is a usage error, never a silent choice.
    const both = await tavya(config, ['whoami', '--account', 'ada'], { env: { TAVYA_TOKEN: stored(config).accounts[f.user.id].credential.accessToken } });
    expect(both.code).toBe(2);
    expect(both.stderr).toContain('TAVYA_TOKEN decides the account; drop --account');

    const nisadaTokenBefore = stored(config).accounts[nisada.user.id].credential.accessToken;
    // Ada again: renewed in place, the older sign-in revoked (one per account on a computer).
    const before = stored(config).accounts[f.user.id].credential;
    const again = await login(config, f.cookie, ['--name', 'laptop']);
    expect(again.stdout).toContain('That was Ada again');
    expect(Object.keys(stored(config).accounts)).toHaveLength(2);
    expect(await works(before.accessToken)).toBe(false);
    expect(await works(stored(config).accounts[f.user.id].credential.accessToken)).toBe(true);
    // Signing Nisada in again, confirmed in Ada's browser: the page refuses it (it was started for another account).
    const stop = new AbortController();
    let refusal: { status: number; body: any } | undefined;
    const wrong = await tavya(config, ['login', '--no-browser', '--account', 'nisada'], { signal: stop.signal, onStderr: (text) => {
      const code = /confirm the code ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1];
      if (code && !refusal) { refusal = { status: 0, body: null }; void f.call('POST', '/api/oauth/device/approve', { cookie: f.cookie }, { code })
        .then((answer) => { refusal = answer; stop.abort(); }); }
    } });
    expect(wrong.stderr).toContain(`Confirm in a browser signed in to tavya as ${NISADA} (nisada@example.test).`);
    expect(refusal).toMatchObject({ status: 403, body: { error: expect.stringContaining('This sign-in was started for another account') } });
    expect(stored(config).accounts[nisada.user.id].credential.accessToken).toBe(nisadaTokenBefore);

    // logout <x>: only x's sign-in ends; the other keeps working.
    const nisadaToken = stored(config).accounts[nisada.user.id].credential.accessToken;
    const out = await tavya(config, ['logout', 'nisada']);
    expect(out.code, out.stderr).toBe(0);
    expect(await works(nisadaToken)).toBe(false);
    expect(Object.keys(stored(config).accounts)).toEqual([f.user.id]);
    expect(JSON.parse((await tavya(config, ['whoami', '--json'])).stdout).user.name).toBe('Ada');
  }, 150_000);

  it('a revoked account is marked signed out, named in the error with how to sign it in again; the others go on', async () => {
    const config = fresh();
    const adaSignIn = await signIn(f.cookie, 'revoked laptop');
    const nisadaSignIn = await signIn(nisada.cookie);
    seed(config, [{ user: ada(), credential: { ...adaSignIn, expiresAt: Date.now() - 1 } }, { user: nisada.user, credential: nisadaSignIn }], f.user.id);
    const grants = await f.call('GET', '/api/user/app-grants');
    const grant = (grants.body.grants ?? grants.body).find((g: any) => g.name === 'revoked laptop');
    expect((await f.call('DELETE', `/api/user/app-grants/${grant.id}`)).status).toBeLessThan(300);
    const refused = await tavya(config, ['api', 'GET', '/api/projects']);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain('Ada');
    expect(refused.stderr).toContain('`tavya login --account ada`');
    expect(stored(config).accounts[f.user.id].signedOut).toMatchObject({ reason: expect.any(String) });
    // Nisada's account is untouched, by name or by switching.
    expect((await tavya(config, ['api', 'GET', '/api/projects', '--account', 'nisada'])).code).toBe(0);
    const accounts = await tavya(config, ['accounts']);
    expect(accounts.stdout).toMatch(/Ada .*signed out .*`tavya login --account ada`/);
  }, 30_000);

  it('two signed-in accounts with the same name are told apart by email', () => {
    const one = { id: 'u1', name: 'Ada', email: 'ada@work.test' };
    const two = { id: 'u2', name: 'ada', email: 'ada@home.test' };
    expect(accountName(one, [one, two])).toBe('Ada (ada@work.test)');
    expect(accountName(two, [one])).toBe('ada (ada@home.test)');
    expect(accountName(one, [one])).toBe('Ada');
    // The same email too (two servers' worth of one person): the id.
    expect(accountName(one, [one, { ...two, email: 'ada@work.test' }])).toBe('Ada (u1)');
    expect(matchAccounts([one, two], 'ada').map((a) => a.id)).toEqual(['u1', 'u2']);
    expect(matchAccounts([one, two], 'ada@home.test').map((a) => a.id)).toEqual(['u2']);
    const n = { id: 'u3', name: NISADA, email: 'n@x.test' };
    expect(matchAccounts([one, n], 'NISADA').map((a) => a.id)).toEqual(['u3']);
    expect(matchAccounts([one, n], 'nisadaherm').map((a) => a.id)).toEqual(['u3']);
    expect(selectorFor(n, [one, n])).toBe('nisadahermaphroditarchamsa');
    expect(selectorFor(one, [one, two])).toBe('ada@work.test');
    // Tables line up under names that take more code points than columns.
    expect(displayWidth(NISADA)).toBe(26);
  });
});

describe('the account a task, URL or organization needs (auto-pick never raises privilege)', () => {
  let config: string;
  beforeAll(async () => {
    config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
  });

  it('a task only another account can see is resolved as that one, read first, and the organization is remembered', async () => {
    const ref = 'nisada/lab#1';
    const status = await tavya(config, ['task', 'status', ref]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stderr).toMatch(new RegExp(`as ${NISADA} \\(#1 acts for this account|as ${NISADA} \\(Ada cannot see it`));
    expect(stored(config).routes?.[nisada.organization.id]).toMatchObject({ account: nisada.user.id, slug: 'nisada' });
    // A write goes as the account the read settled on, once.
    const added = await tavya(config, ['task', 'status', 'add', ref, 'Thread the loom']);
    expect(added.code, added.stderr).toBe(0);
    const items = (await f.call('GET', `/api/tasks/${labTask}/status`, { cookie: nisada.cookie })).body.items;
    expect(items.find((item: any) => item.title === 'Thread the loom')).toBeDefined();
    // The active account did not change: it is the command that picked.
    expect(stored(config).active).toBe(f.user.id);
    // A console URL works the same.
    const url = await tavya(config, ['task', 'status', `${f.g.url}/nisada/lab/tasks/1`]);
    expect(url.code, url.stderr).toBe(0);
  }, 30_000);

  it('a 403 where the account can see the task stays an error naming it, and nothing is done as the other account', async () => {
    // Ada sees Nisada's organization as a Viewer: she may read the task, not write to it.
    await f.g.authorization.grant('system:test', { principalId: `user:${f.user.id}`, scopeKey: organizationScope(nisada.organization.id), profileId: 'viewer' });
    await f.g.store.setOrganizationPlan(nisada.organization.id, 'team');
    await f.g.store.setOrganizationMembership(nisada.organization.id, f.user.id, 'member');
    try {
      const before = (await f.call('GET', `/api/tasks/${labTask}/status`, { cookie: nisada.cookie })).body.items.length;
      const pinned = await tavya(config, ['task', 'status', 'add', 'nisada/lab#1', 'As Ada', '--account', 'ada']);
      expect(pinned.code).toBe(1);
      expect(pinned.stderr).toContain('as Ada; another account: --account nisadahermaphroditarchamsa');
      expect((await f.call('GET', `/api/tasks/${labTask}/status`, { cookie: nisada.cookie })).body.items).toHaveLength(before);

      // A task acting for nobody both can see: never guessed off a terminal.
      const shared = await f.g.store.createTask({ projectId: lab.id, title: 'Shared', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '' } as any });
      await f.g.store.numberTask(shared.id);
      const num = (await f.g.store.getTask(shared.id))!.num;
      const fresher = fresh();
      // Nothing remembered for the organization yet (an earlier command here remembered Nisada for it).
      const copy = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8'));
      delete copy.servers[f.g.url].routes;
      fs.writeFileSync(path.join(fresher, 'accounts.json'), JSON.stringify(copy), { mode: 0o600 });
      const both = await tavya(fresher, ['task', 'status', `nisada/lab#${num}`]);
      expect(both.code).toBe(2);
      expect(both.stderr).toContain(`Ada and ${NISADA} can all see nisada/lab#${num}; say which: --account ada or --account nisadahermaphroditarchamsa (or TAVYA_ACCOUNT)`);
      // Said once with --account, it is that account; a refusal is not retried as the other.
      const asAda = await tavya(fresher, ['task', 'status', 'add', `nisada/lab#${num}`, 'Nope', '--account', 'ada']);
      expect(asAda.code).toBe(1);
      expect(asAda.stderr).toMatch(/as Ada; another account: --account nisada/);
      expect((await f.call('GET', `/api/tasks/${shared.id}/status`, { cookie: nisada.cookie })).body.items).toEqual([]);
    } finally {
      await f.g.authorization.revoke('system:test', `user:${f.user.id}`, organizationScope(nisada.organization.id));
      await f.g.store.removeOrganizationMembership(nisada.organization.id, f.user.id);
    }
  }, 40_000);

  it('a remembered organization is dropped once its account loses access; none can see it: says which accounts looked, never whose it is', async () => {
    const shadow = fresh();
    fs.copyFileSync(path.join(config, 'accounts.json'), path.join(shadow, 'accounts.json'));
    // Remembered for Ada (as if chosen when she had access): she has none now, so it goes to the one that can.
    const file = JSON.parse(fs.readFileSync(path.join(shadow, 'accounts.json'), 'utf8'));
    file.servers[f.g.url].routes = { [nisada.organization.id]: { account: f.user.id, slug: 'nisada' } };
    fs.writeFileSync(path.join(shadow, 'accounts.json'), JSON.stringify(file));
    const status = await tavya(shadow, ['task', 'status', 'nisada/lab#1']);
    expect(status.code, status.stderr).toBe(0);
    expect(stored(shadow).routes[nisada.organization.id].account).toBe(nisada.user.id);

    const missing = await tavya(shadow, ['task', 'status', 'nobody/nothing#3']);
    expect(missing.code).toBe(5);
    expect(missing.stderr).toContain(`none of your accounts on ${f.g.url} (Ada, ${NISADA}) can see nobody/nothing#3`);
  }, 30_000);
});

describe('moving sign-ins in from an older tavya', () => {
  it('hosts.json (and its keychain item) moves in as an account without signing in again; the old token is moved, not copied', async () => {
    const config = fresh();
    const credential = await signIn(f.cookie, 'old cli');
    // What tavya ≤1.x wrote: one sign-in per server, its token in the keychain.
    fs.writeFileSync(path.join(config, 'hosts.json'), JSON.stringify({ default: f.g.url, hosts: { [f.g.url]: { user: { name: 'Ada' }, keychain: true } } }));
    const keychain = fakeKeychain();
    keychain.set({ service: 'tavya', server: f.g.url }, JSON.stringify(credential));
    const run = await tavya(config, ['whoami', '--json'], { env: keychain.env });
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).user.name).toBe('Ada');
    // Now under server + user id; the older item is gone.
    expect(keychain.get({ service: 'tavya-account', server: f.g.url, user: f.user.id })).toContain(credential.refreshToken);
    expect(keychain.get({ service: 'tavya', server: f.g.url })).toBeUndefined();
    expect(stored(config).accounts[f.user.id]).toMatchObject({ keychain: true, user: { name: 'Ada' } });
    expect(stored(config).active).toBe(f.user.id);
    const legacy = JSON.parse(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).hosts[f.g.url];
    expect(legacy.credential).toBeUndefined();
    expect(legacy.keychain).toBeUndefined();
    expect(await works(credential.accessToken)).toBe(true);
  }, 30_000);

  it('an older tavya signing in again later: imported on the next run, deduped by user id, newest token wins, the older one revoked', async () => {
    const config = fresh();
    const current = await signIn(f.cookie, 'new cli');
    seed(config, [{ user: ada(), credential: current }, { user: nisada.user, credential: await signIn(nisada.cookie) }], nisada.user.id);
    // The older CLI (a downgrade) signs Ada in again: it writes hosts.json, knowing her id.
    const newer = await signIn(f.cookie, 'old cli again');
    fs.writeFileSync(path.join(config, 'hosts.json'), JSON.stringify({ default: f.g.url,
      hosts: { [f.g.url]: { user: { id: f.user.id, name: 'Ada', email: 'ada@example.test' }, keychain: false, credential: newer } } }));
    const run = await tavya(config, ['accounts', '--json']);
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toHaveLength(2);
    expect(stored(config).accounts[f.user.id].credential.refreshToken).toBe(newer.refreshToken);
    expect(JSON.parse(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).hosts[f.g.url].credential).toBeUndefined();
    expect(await works(current.accessToken)).toBe(false);
    expect(await works(newer.accessToken)).toBe(true);
    // The older CLI's default server was this one, and Ada its sign-in: she is active again.
    expect(stored(config).active).toBe(f.user.id);
  }, 30_000);

  it('the desktop app’s own device token beside the CLI’s files is never touched', async () => {
    const config = fresh();
    const token = crypto.randomBytes(64);
    fs.writeFileSync(path.join(config, 'device-token.bin'), token, { mode: 0o600 });
    const stamp = fs.statSync(path.join(config, 'device-token.bin')).mtimeMs;
    fs.writeFileSync(path.join(config, 'hosts.json'), JSON.stringify({ default: f.g.url, hosts: { [f.g.url]: { user: { name: 'Ada' }, keychain: false,
      credential: await signIn(f.cookie, 'desktop neighbour') } } }));
    expect((await tavya(config, ['whoami'])).code).toBe(0);
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
    expect((await tavya(config, ['use', 'nisada'])).code).toBe(0);
    expect((await tavya(config, ['logout', '--all'])).code).toBe(0);
    expect(fs.readFileSync(path.join(config, 'device-token.bin')).equals(token)).toBe(true);
    expect(fs.statSync(path.join(config, 'device-token.bin')).mtimeMs).toBe(stamp);
  }, 30_000);
});

describe('renewing a sign-in from several processes', () => {
  it('two processes renewing the same account at once: one renews, the other reads it; reuse detection revokes nothing', async () => {
    const config = fresh();
    const credential = await signIn(f.cookie, 'busy laptop');
    seed(config, [{ user: ada(), credential: { ...credential, expiresAt: Date.now() - 1 } }, { user: nisada.user, credential: { ...await signIn(nisada.cookie), expiresAt: Date.now() - 1 } }], f.user.id);
    const runs = await Promise.all([
      tavya(config, ['api', 'GET', '/api/projects']), tavya(config, ['api', 'GET', '/api/projects']),
      tavya(config, ['api', 'GET', '/api/projects', '--account', 'nisada']), tavya(config, ['api', 'GET', '/api/projects', '--account', 'nisada'])]);
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const renewed = stored(config).accounts[f.user.id].credential;
    expect(renewed.refreshToken).not.toBe(credential.refreshToken);
    // Still signed in afterwards: had a refresh token been presented twice, the server would have revoked the sign-in.
    expect(await works(renewed.accessToken)).toBe(true);
    expect((await tavya(config, ['api', 'GET', '/api/projects', '--account', 'nisada'])).code).toBe(0);
    const grants = await f.call('GET', '/api/user/app-grants');
    expect((grants.body.grants ?? grants.body).find((g: any) => g.name === 'busy laptop')?.revokedAt ?? null).toBeNull();
  }, 30_000);

  it('a lock left by a process that crashed is taken over at once', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: { ...await signIn(f.cookie), expiresAt: Date.now() - 1 } }], f.user.id);
    const lock = path.join(config, `renew-${crypto.createHash('sha256').update(`${f.g.url}\0${f.user.id}`).digest('hex').slice(0, 16)}.lock`);
    // A pid no process has (the holder died holding it).
    fs.writeFileSync(lock, '2147483646');
    fs.writeFileSync(path.join(config, 'accounts.lock'), '2147483646');
    const started = Date.now();
    const run = await tavya(config, ['api', 'GET', '/api/projects']);
    expect(run.code, run.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(fs.existsSync(lock)).toBe(false);
  }, 30_000);
});

describe('a server without the multi-account additions (deployed before them)', () => {
  it('the CLI probes for the account instead, checks who signed in itself, and installing the service asks for no browser sign-in', async () => {
    const old = await oldServer();
    try {
    const config = fresh();
    const first = await login(config, f.cookie, [], { url: old.url });
    expect(first.code, first.stderr).toBe(0);
    const second = await login(config, nisada.cookie, [], { url: old.url });
    expect(second.code, second.stderr).toBe(0);
    expect((await tavya(config, ['use', 'ada'], { url: old.url })).code).toBe(0);
    // No actsFor: probing finds the one account that can see it.
    const status = await tavya(config, ['task', 'status', 'nisada/lab#1'], { url: old.url });
    expect(status.code, status.stderr).toBe(0);
    expect(status.stderr).toContain(`as ${NISADA} (Ada cannot see it)`);
    expect(old.seen.some((line) => line.includes('/tasks/by-num/1'))).toBe(true);
    // A re-sign-in for Nisada the old server cannot steer: confirmed as Ada, the CLI refuses it itself and saves nothing.
    const nisadaBefore = stored(config, old.url).accounts[nisada.user.id].credential.refreshToken;
    const wrong = await login(config, f.cookie, ['--account', 'nisada'], { url: old.url });
    expect(wrong.code).toBe(3);
    expect(wrong.stderr).toContain(`that was Ada, not ${NISADA}`);
    expect(stored(config, old.url).accounts[nisada.user.id].credential.refreshToken).toBe(nisadaBefore);
    // No token exchange: installing the service says so, and starts no device sign-in.
    const devices = old.seen.filter((line) => line.startsWith('POST /oauth/device')).length;
    const written: string[] = [];
    const host: ServiceHost = { platform: 'linux', home: config, user: 'ada', uid: 1000, writeFile: (file) => { written.push(file); },
      removeFile: () => false, run: () => ({ code: 0, output: '' }) };
    await expect(install(old.url, output(true), {}, new Credentials(config, { keychain: false }), host, undefined, '/opt/tavya/tavya.mjs'))
      .rejects.toThrow('cannot give the relay service sign-ins of its own (it needs a newer tavya). Until it is updated, run `tavya relay` in a terminal.');
    expect(old.seen.filter((line) => line.startsWith('POST /oauth/device')).length).toBe(devices);
    expect(written).toEqual([]);
    expect(serviceCredentials(serviceConfigDir(config)).accounts()).toEqual([]);
    } finally { await old.close(); }
  }, 60_000);

  it('on a current server, installing mints the service its own sign-in per account by token exchange, listed as the relay service', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
    const host: ServiceHost = { platform: 'linux', home: config, user: 'ada', uid: 1000, writeFile: () => undefined,
      removeFile: () => false, run: () => ({ code: 0, output: '' }) };
    const store = new Credentials(config, { keychain: false });
    expect(await install(f.g.url, output(true), {}, store, host, undefined, '/opt/tavya/tavya.mjs')).toBe(0);
    const service = serviceCredentials(serviceConfigDir(config));
    expect(service.accounts(f.g.url).map((a) => a.id).sort()).toEqual([f.user.id, nisada.user.id].sort());
    for (const account of service.accounts(f.g.url)) {
      const own = service.get(f.g.url, account.id)!;
      expect(own.accessToken).not.toBe(store.get(f.g.url, account.id)!.accessToken);
      expect(JSON.parse(JSON.stringify((await f.call('GET', '/api/user/me', { bearer: own.accessToken })).body)).id).toBe(account.id);
    }
    const grants = await f.call('GET', '/api/user/app-grants');
    expect((grants.body.grants ?? grants.body).map((g: any) => g.name)).toContain(`relay service on ${os.hostname()}`.slice(0, 80));
    // The person signs out of Nisada: the service's sign-in for her ends too.
    const nisadaService = service.get(f.g.url, nisada.user.id)!;
    expect((await tavya(config, ['logout', 'nisada'])).code).toBe(0);
    expect(await works(nisadaService.accessToken)).toBe(false);
    expect(serviceCredentials(serviceConfigDir(config)).accounts(f.g.url).map((a) => a.id)).toEqual([f.user.id]);
  }, 40_000);
});

/** In front of the gateway: answers as a tavya from before several accounts (no actsFor, no token exchange). */
async function oldServer() {
  const seen: string[] = [];
  const target = new URL(f.g.url);
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      // The older device endpoint knew no login_hint: it ignored it.
      if (req.url === '/oauth/device') body = Buffer.from(new URLSearchParams([...new URLSearchParams(body.toString())].filter(([k]) => k !== 'login_hint')).toString());
      const upstream = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method,
        headers: { ...req.headers, host: target.host, 'content-length': String(body.length) } }, (answer) => {
        const parts: Buffer[] = [];
        answer.on('data', (chunk) => parts.push(chunk));
        answer.on('end', () => {
          let text = Buffer.concat(parts).toString();
          if (/json/.test(String(answer.headers['content-type']))) try {
            const value = JSON.parse(text);
            const strip = (v: any): any => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object'
              ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'actsFor').map(([k, x]) => [k, strip(x)])) : v;
            const older = strip(value);
            if (Array.isArray(older?.grant_types_supported)) older.grant_types_supported = older.grant_types_supported.filter((g: string) => !g.includes('token-exchange'));
            text = JSON.stringify(older);
          } catch { /* not JSON after all */ }
          const headers = { ...answer.headers };
          delete headers['content-length'];
          res.writeHead(answer.statusCode ?? 502, headers);
          res.end(text);
        });
      });
      upstream.on('error', () => { res.writeHead(502); res.end(); });
      upstream.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise((r) => server.close(r)) };
}

/** A `secret-tool` on PATH keeping items in a file: libsecret's keychain, as the CLI drives it. */
function fakeKeychain() {
  const dir = fresh();
  const items = path.join(dir, 'items.json');
  fs.writeFileSync(items, '[]');
  const tool = path.join(dir, 'secret-tool');
  fs.writeFileSync(tool, `#!${process.execPath}
const fs = require('fs');
const file = ${JSON.stringify(items)};
const args = process.argv.slice(2);
const all = JSON.parse(fs.readFileSync(file, 'utf8'));
const attrs = (list) => { const out = {}; for (let i = 0; i + 1 < list.length; i += 2) out[list[i]] = list[i + 1]; return out; };
const same = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
if (args[0] === '--version') { console.log('secret-tool 0.21'); process.exit(0); }
if (args[0] === 'lookup') { const want = attrs(args.slice(1)); const hit = all.find((i) => same(i.attrs, want)); if (!hit) process.exit(1); process.stdout.write(hit.secret); process.exit(0); }
if (args[0] === 'clear') { const want = attrs(args.slice(1)); fs.writeFileSync(file, JSON.stringify(all.filter((i) => !same(i.attrs, want)))); process.exit(0); }
if (args[0] === 'store') { const want = attrs(args.slice(3)); const secret = fs.readFileSync(0, 'utf8');
  fs.writeFileSync(file, JSON.stringify([...all.filter((i) => !same(i.attrs, want)), { attrs: want, secret }])); process.exit(0); }
process.exit(2);
`, { mode: 0o755 });
  const read = () => JSON.parse(fs.readFileSync(items, 'utf8')) as Array<{ attrs: Record<string, string>; secret: string }>;
  const same = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
  return {
    env: { PATH: `${dir}:${process.env.PATH}`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', TAVYA_NO_KEYCHAIN: '' },
    set: (attrs: Record<string, string>, secret: string) => fs.writeFileSync(items, JSON.stringify([...read().filter((i) => !same(i.attrs, attrs)), { attrs, secret }])),
    get: (attrs: Record<string, string>) => read().find((i) => same(i.attrs, attrs))?.secret,
  };
}
