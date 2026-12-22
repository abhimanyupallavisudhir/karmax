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
import { accountName, Credentials, holding, matchAccounts } from '../src/cli/config.js';
import { selectorFor } from '../src/cli/api.js';
import { displayWidth, output } from '../src/cli/util.js';
import { install } from '../src/cli/commands/relay.js';
import { serviceConfigDir, serviceCredentials } from '../src/cli/service-accounts.js';
import { organizationScope } from '../src/platform/authorization.js';
import { digest } from '../src/auth/app-grants.js';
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
function tavya(config: string, args: string[], options: { env?: Record<string, string>; url?: string; cwd?: string; onStderr?: (text: string) => void; signal?: AbortSignal } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), ...args], {
      env: { ...process.env, TAVYA_URL: options.url ?? f.g.url, TAVYA_TOKEN: '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '', TAVYA_ACCOUNT: '',
        TAVYA_CONFIG_DIR: config, TAVYA_NO_KEYCHAIN: '1', ...options.env }, stdio: ['ignore', 'pipe', 'pipe'], ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.signal ? { signal: options.signal } : {}) });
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

  it('a workspace whose account was signed out says so, naming it; it never runs as the active account instead', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
    // Cloned as Nisada while Ada is active.
    const folder = fresh();
    fs.mkdirSync(path.join(folder, '.tavya'));
    fs.writeFileSync(path.join(folder, '.tavya', 'workspace.json'), JSON.stringify({ version: 1, server: f.g.url, manifest: {}, resources: {},
      secretFiles: {}, account: nisada.user.id }));
    const asNisada = await tavya(config, ['api', 'GET', '/api/user/me'], { cwd: folder });
    expect(asNisada.code, asNisada.stderr).toBe(0);
    expect(JSON.parse(asNisada.stdout).id).toBe(nisada.user.id);
    // Her sign-in ended (renewal refused on an earlier run): an error naming her, not Ada's answer.
    const file = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8'));
    file.servers[f.g.url].accounts[nisada.user.id].signedOut = { at: Date.now(), reason: 'This sign-in was revoked or signed out elsewhere' };
    fs.writeFileSync(path.join(config, 'accounts.json'), JSON.stringify(file), { mode: 0o600 });
    const ended = await tavya(config, ['api', 'GET', '/api/user/me'], { cwd: folder });
    expect(ended.code).toBe(3);
    expect(ended.stderr).toContain(`${NISADA}’s sign-in to ${f.g.url} ended`);
    expect(ended.stderr).toContain('`tavya login --account nisadahermaphroditarchamsa`');
    expect(ended.stdout).not.toContain(f.user.id);
    // Signed out here altogether (logout): still an error, never the active account.
    expect((await tavya(config, ['logout', 'nisada'])).code).toBe(0);
    const gone = await tavya(config, ['api', 'GET', '/api/user/me'], { cwd: folder });
    expect(gone.code).toBe(3);
    expect(gone.stderr).toContain(`this workspace was cloned as an account (${nisada.user.id}) that is not signed in to ${f.g.url} here`);
    expect(gone.stdout).toBe('');
    // Saying which account is the way out.
    expect((await tavya(config, ['api', 'GET', '/api/user/me', '--account', 'ada'], { cwd: folder })).code).toBe(0);
  }, 30_000);

  // The owner, 2026-12-21: a workspace cloned before 1.5.0 recorded no account, so with Nisada signed in and active
  // `tavya pull` asked for the project as Nisada and printed the server's bare "Not found".
  it('a workspace that recorded no account settles on the one that can see it, records it; a 404 always says what, as whom, and what to run', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
    const folder = fresh();
    const cloned = await tavya(config, ['clone', lab.id, 'lab', '--account', 'nisada'], { cwd: folder });
    expect(cloned.code, cloned.stderr).toBe(0);
    const ws = path.join(folder, 'lab');
    const file = path.join(ws, '.tavya', 'workspace.json');
    const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(state().account).toBe(nisada.user.id);
    // As an older tavya left it: no account; Ada is active, and cannot see Lab.
    const older = state(); delete older.account; fs.writeFileSync(file, JSON.stringify(older));
    const pulled = await tavya(config, ['pull'], { cwd: ws });
    expect(pulled.code, pulled.stderr).toBe(0);
    expect(pulled.stderr).toContain(`as ${NISADA} (Ada cannot see this workspace; it acts as this account from now on)`);
    expect(state().account).toBe(nisada.user.id);
    expect(stored(config).active).toBe(f.user.id);
    // Recorded: later commands act as Nisada without asking anyone else.
    const status = await tavya(config, ['status', '--json'], { cwd: ws });
    expect(status.code, status.stderr).toBe(0);
    expect(status.stderr).not.toContain('cannot see');

    // The other way round: recorded as Ada, who cannot see it, while Nisada can. Never acted as Nisada by itself;
    // the error says what was not found, as whom, and the exact command.
    fs.writeFileSync(file, JSON.stringify({ ...state(), account: f.user.id }));
    const wrong = await tavya(config, ['pull'], { cwd: ws });
    expect(wrong.code).toBe(5);
    expect(wrong.stderr).toContain(`tavya: project nisada/Lab (${lab.id}) is not visible as Ada; ${NISADA} can see it: \`tavya pull --account nisadahermaphroditarchamsa\``);
    expect(wrong.stderr).not.toMatch(/tavya: Not found/i);
    expect(state().account).toBe(f.user.id);
    expect((await tavya(config, ['pull', '--account', 'nisada'], { cwd: ws })).code).toBe(0);

    // Nobody here can see it: said, with both accounts named.
    const gone = JSON.parse(fs.readFileSync(file, 'utf8'));
    gone.manifest.project = { ...gone.manifest.project, id: 'proj_gone' }; delete gone.account;
    fs.writeFileSync(file, JSON.stringify(gone));
    const none = await tavya(config, ['pull'], { cwd: ws });
    expect(none.code).toBe(5);
    expect(none.stderr).toContain(`tavya: project nisada/Lab (proj_gone) is not visible as Ada (nor as ${NISADA}): it was deleted, or this account lost access.`);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).account).toBeUndefined();

    // Any other 404: the path asked for and the account, never the bare "Not found".
    const api = await tavya(config, ['api', 'GET', `/api/projects/${lab.id}`, '--account', 'ada']);
    expect(api.code).toBe(5);
    expect(api.stderr).toContain(`/api/projects/${lab.id}: not found, or you cannot see it (as Ada; another account: --account nisadahermaphroditarchamsa)`);
  }, 60_000);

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

  it('an ended sign-in is never taken for “cannot see it”: a write as the active account whose sign-in was revoked fails naming it, done as nobody', async () => {
    const shadow = fresh();
    const revoked = await signIn(f.cookie, 'revoked for a write');
    seed(shadow, [{ user: ada(), credential: { ...revoked, expiresAt: Date.now() - 1 } }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
    const grant = (await f.call('GET', '/api/user/app-grants')).body.grants.find((g: any) => g.name === 'revoked for a write');
    expect((await f.call('DELETE', `/api/user/app-grants/${grant.id}`)).status).toBe(200);
    const write = await tavya(shadow, ['task', 'status', 'add', 'nisada/lab#1', 'Not as anyone']);
    expect(write.code).toBe(3);
    expect(write.stderr).toContain(`Ada was signed out of ${f.g.url}`);
    expect(write.stderr).toContain('`tavya login --account ada`');
    expect((await f.call('GET', `/api/tasks/${labTask}/status`, { cookie: nisada.cookie })).body.items.map((item: any) => item.title)).not.toContain('Not as anyone');
    expect(stored(shadow).routes?.[nisada.organization.id]).toBeUndefined();
    // And once marked signed out: still the same error on the next run, not a quiet switch.
    const again = await tavya(shadow, ['task', 'status', 'add', 'nisada/lab#1', 'Not as anyone']);
    expect(again.code).toBe(3);
    expect(again.stderr).toContain('`tavya login --account ada`');
    expect(stored(shadow).routes?.[nisada.organization.id]).toBeUndefined();
  }, 30_000);

  it('an organization chosen before for an account whose sign-in ended: an error naming it, nothing done as another, the choice kept', async () => {
    // Ada can see and write in Nisada's organization; it was chosen for Nisada, whose sign-in has since ended.
    await f.g.authorization.grant('system:test', { principalId: `user:${f.user.id}`, scopeKey: organizationScope(nisada.organization.id), profileId: 'developer' });
    await f.g.store.setOrganizationPlan(nisada.organization.id, 'team');
    await f.g.store.setOrganizationMembership(nisada.organization.id, f.user.id, 'member');
    try {
      const shared = await f.g.store.createTask({ projectId: lab.id, title: 'Routed', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '' } as any });
      await f.g.store.numberTask(shared.id);
      const num = (await f.g.store.getTask(shared.id))!.num;
      const shadow = fresh();
      const file = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8'));
      const entry = file.servers[f.g.url];
      entry.active = f.user.id;
      entry.routes = { [nisada.organization.id]: { account: nisada.user.id, slug: 'nisada' } };
      entry.accounts[nisada.user.id].signedOut = { at: Date.now(), reason: 'This sign-in was revoked or signed out elsewhere' };
      delete entry.accounts[nisada.user.id].credential;
      fs.writeFileSync(path.join(shadow, 'accounts.json'), JSON.stringify(file), { mode: 0o600 });
      const routes = JSON.stringify(stored(shadow).routes);
      // By the organization's name, and by the project's alone (the organization learnt from the task).
      for (const ref of [`nisada/lab#${num}`, `lab#${num}`]) {
        const write = await tavya(shadow, ['task', 'status', 'add', ref, 'As Ada by mistake']);
        expect(write.code, write.stderr).toBe(3);
        expect(write.stderr).toContain(`goes to ${NISADA} (chosen before for its organization), whose sign-in to ${f.g.url} ended`);
        expect(write.stderr).toContain('`tavya login --account nisadahermaphroditarchamsa`, or act as another account for this command: --account ada');
      }
      expect((await f.call('GET', `/api/tasks/${shared.id}/status`, { cookie: nisada.cookie })).body.items).toEqual([]);
      expect(JSON.stringify(stored(shadow).routes)).toBe(routes);
      // Said with --account, it is Ada's to do.
      const chosen = await tavya(shadow, ['task', 'status', 'add', `nisada/lab#${num}`, 'As Ada on purpose', '--account', 'ada']);
      expect(chosen.code, chosen.stderr).toBe(0);
    } finally {
      await f.g.authorization.revoke('system:test', `user:${f.user.id}`, organizationScope(nisada.organization.id));
      await f.g.store.removeOrganizationMembership(nisada.organization.id, f.user.id);
    }
  }, 40_000);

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

  it('a token renewed while moving in is kept at once: a failure right after loses nothing, and the next run moves it in', async () => {
    const config = fresh();
    const credential = await signIn(f.cookie, 'renewed on the way');
    // Its access token expired on the server: asking who it is renews it.
    const key = `app-token:${digest(credential.accessToken)}`;
    await f.g.store.kvSet(key, JSON.stringify({ ...JSON.parse((await f.g.store.kvGet(key))!), expiresAt: Date.now() - 1000 }));
    const flaky = await forwarder();
    try {
      // An older CLI's sign-in, not knowing whose it is.
      fs.writeFileSync(path.join(config, 'hosts.json'), JSON.stringify({ default: flaky.url, hosts: { [flaky.url]: { user: { name: 'Ada' }, keychain: false, credential } } }));
      // The server answers the renewal, then fails the question asked with the renewed token.
      flaky.failAfterRenewal = true;
      const first = await tavya(config, ['accounts', '--json'], { url: flaky.url });
      expect(first.stderr).toContain(`your sign-in to ${flaky.url} (from an older tavya) moves in once`);
      const kept = JSON.parse(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).hosts[flaky.url].credential;
      expect(kept.refreshToken).not.toBe(credential.refreshToken);
      flaky.failAfterRenewal = false;
      const second = await tavya(config, ['whoami', '--json'], { url: flaky.url });
      expect(second.code, second.stderr).toBe(0);
      expect(JSON.parse(second.stdout).user.id).toBe(f.user.id);
      expect(stored(config, flaky.url).accounts[f.user.id].credential.refreshToken).toBe(kept.refreshToken);
      // The spent token was never presented again: the sign-in stands.
      expect((await f.call('GET', '/api/user/app-grants')).body.grants.map((g: any) => g.name)).toContain('renewed on the way');
    } finally { await flaky.close(); }
  }, 30_000);

  it('a token renewed while moving in from the keychain goes back into the keychain, never into a file', async () => {
    const config = fresh();
    const credential = await signIn(f.cookie, 'renewed in the keychain');
    const key = `app-token:${digest(credential.accessToken)}`;
    await f.g.store.kvSet(key, JSON.stringify({ ...JSON.parse((await f.g.store.kvGet(key))!), expiresAt: Date.now() - 1000 }));
    const flaky = await forwarder();
    try {
      const legacy = JSON.stringify({ default: flaky.url, hosts: { [flaky.url]: { user: { name: 'Ada' }, keychain: true } } });
      fs.writeFileSync(path.join(config, 'hosts.json'), legacy, { mode: 0o600 });
      const keychain = fakeKeychain();
      keychain.set({ service: 'tavya', server: flaky.url }, JSON.stringify(credential));
      flaky.failAfterRenewal = true;
      const first = await tavya(config, ['accounts', '--json'], { url: flaky.url, env: keychain.env });
      expect(first.stderr).toContain('moves in once');
      expect(first.stderr).not.toContain('hosts.json, readable only by you');
      expect(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).toBe(legacy);
      const kept = JSON.parse(keychain.get({ service: 'tavya', server: flaky.url })!);
      expect(kept.refreshToken).not.toBe(credential.refreshToken);
      flaky.failAfterRenewal = false;
      const second = await tavya(config, ['whoami', '--json'], { url: flaky.url, env: keychain.env });
      expect(second.code, second.stderr).toBe(0);
      expect(JSON.parse(keychain.get({ service: 'tavya-account', server: flaky.url, user: f.user.id })!).refreshToken).toBe(kept.refreshToken);
      expect((await f.call('GET', '/api/user/app-grants')).body.grants.map((g: any) => g.name)).toContain('renewed in the keychain');
    } finally { await flaky.close(); }
  }, 30_000);

  it('a keychain that refuses the renewed token: into hosts.json (said), the spent item removed only after; nothing removed when that write cannot be made', async () => {
    const keychain = fakeKeychain({ refuseStore: true });
    const saved = { PATH: process.env.PATH, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, TAVYA_NO_KEYCHAIN: process.env.TAVYA_NO_KEYCHAIN };
    Object.assign(process.env, keychain.env);
    try {
      const original = { accessToken: 'tva_old', refreshToken: 'tvr_old', expiresAt: 1, clientId: 'tavya-cli' };
      const renewed = { accessToken: 'tva_new', refreshToken: 'tvr_new', expiresAt: Date.now() + 60_000, clientId: 'tavya-cli' };
      const server = 'https://elsewhere.test';
      for (const corrupt of [true, false]) {
        const config = fresh();
        fs.writeFileSync(path.join(config, 'hosts.json'), JSON.stringify({ hosts: { [server]: { user: { name: 'Ada' }, keychain: true } } }), { mode: 0o600 });
        keychain.set({ service: 'tavya', server }, JSON.stringify(original));
        const result = await new Credentials(config).migrate(async (_server, _credential, keep) => {
          // hosts.json becomes unreadable between being read and the renewed token being written back.
          if (corrupt) fs.writeFileSync(path.join(config, 'hosts.json'), '{ not json');
          await keep(renewed);
          return undefined;
        });
        expect(result.left).toEqual([{ server, why: 'offline' }]);
        if (corrupt) {
          // Written nowhere: the keychain's item is the only copy there is, and stays.
          expect(JSON.parse(keychain.get({ service: 'tavya', server })!).refreshToken).toBe('tvr_old');
          expect(result.plaintext).toEqual([]);
        } else {
          expect(JSON.parse(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).hosts[server]).toMatchObject({ keychain: false, credential: renewed });
          expect(keychain.get({ service: 'tavya', server })).toBeUndefined();
          expect(result.plaintext).toEqual([server]);
        }
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  it('a sign-in in a keychain this session cannot read is left where it is and said; it moves in where the keychain can be read', async () => {
    const config = fresh();
    const credential = await signIn(f.cookie, 'locked keychain');
    const legacy = JSON.stringify({ default: f.g.url, hosts: { [f.g.url]: { user: { name: 'Ada' }, keychain: true } } });
    fs.writeFileSync(path.join(config, 'hosts.json'), legacy);
    // Over SSH, say: no keychain at all.
    const locked = await tavya(config, ['accounts']);
    expect(locked.stderr).toContain(`your sign-in to ${f.g.url} (from an older tavya) is in a keychain this session cannot read`);
    expect(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).toBe(legacy);
    expect(await works(credential.accessToken)).toBe(true);
    // Back at the desk.
    const keychain = fakeKeychain();
    keychain.set({ service: 'tavya', server: f.g.url }, JSON.stringify(credential));
    const run = await tavya(config, ['whoami', '--json'], { env: keychain.env });
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).user.id).toBe(f.user.id);
    expect(keychain.get({ service: 'tavya-account', server: f.g.url, user: f.user.id })).toContain(credential.refreshToken);
  }, 30_000);

  it('shell completion (`accounts --names`) never reaches the network, so never moves a sign-in in', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }], f.user.id);
    const legacy = JSON.stringify({ hosts: { 'http://127.0.0.1:9': { user: { name: 'Elsewhere' }, keychain: false, credential: { accessToken: 'tva_x', refreshToken: 'tvr_x' } } } });
    fs.writeFileSync(path.join(config, 'hosts.json'), legacy, { mode: 0o600 });
    const names = await tavya(config, ['accounts', '--names']);
    expect(names.code).toBe(0);
    expect(names.stdout.trim()).toBe('ada');
    expect(names.stderr).toBe('');
    expect(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).toBe(legacy);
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
    // A revoked grant is deleted, so still being listed is what says it was never revoked.
    const grants = await f.call('GET', '/api/user/app-grants');
    expect((grants.body.grants ?? grants.body).map((g: any) => g.name)).toContain('busy laptop');
  }, 30_000);

  it('a holder kept busy past the stale age (a slow keychain) keeps its lock: several waiters, exactly one renewal, nothing revoked', async () => {
    const config = fresh();
    const keychain = fakeKeychain({ slowStoreMs: 4000 });
    const credential = await signIn(f.cookie, 'slow keychain');
    keychain.set({ service: 'tavya-account', server: f.g.url, user: f.user.id }, JSON.stringify({ ...credential, expiresAt: Date.now() - 1 }));
    fs.writeFileSync(path.join(config, 'accounts.json'), JSON.stringify({ version: 2, default: f.g.url, servers: { [f.g.url]: { active: f.user.id,
      accounts: { [f.user.id]: { user: ada(), keychain: true, addedAt: 1 } } } } }), { mode: 0o600 });
    // Stale after 1.5 s: the holder's keychain write alone takes 4 s, on a thread it cannot use meanwhile.
    const env = { ...keychain.env, TAVYA_LOCK_STALE_MS: '1500' };
    const runs = await Promise.all(Array.from({ length: 4 }, () => tavya(config, ['api', 'GET', '/api/projects'], { env })));
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    expect(keychain.stores().filter((attrs) => attrs.user === f.user.id)).toHaveLength(1);
    const renewed = JSON.parse(keychain.get({ service: 'tavya-account', server: f.g.url, user: f.user.id })!);
    expect(renewed.refreshToken).not.toBe(credential.refreshToken);
    expect(await works(renewed.accessToken)).toBe(true);
    expect((await f.call('GET', '/api/user/app-grants')).body.grants.map((g: any) => g.name)).toContain('slow keychain');
    expect(fs.readdirSync(config).filter((name) => name.endsWith('.lock') || name.endsWith('.stale'))).toEqual([]);
  }, 60_000);

  it('the lock: many processes over a stale lock never hold it at once, and each deletes only its own', async () => {
    const dir = fresh();
    const lock = path.join(dir, 'renew-test.lock');
    // Left by a holder that died: everyone below finds it stale at once and races to take it over.
    fs.writeFileSync(lock, '2147483646 dead');
    const log = path.join(dir, 'log');
    const script = path.join(dir, 'hold.mts');
    fs.writeFileSync(script, `import fs from 'node:fs';
import { holding } from ${JSON.stringify(path.resolve('src/cli/config.ts'))};
for (let i = 0; i < 5; i++) await holding(${JSON.stringify(lock)}, async () => {
  fs.appendFileSync(${JSON.stringify(log)}, 'in ' + process.pid + '\\n');
  await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
  fs.appendFileSync(${JSON.stringify(log)}, 'out ' + process.pid + '\\n');
}, { fresh: true });
`);
    const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', script], { env: { ...process.env, TAVYA_LOCK_STALE_MS: '300' }, stdio: 'ignore' });
      child.on('close', (code) => resolve(code ?? -1));
    })));
    expect(runs).toEqual([0, 0, 0, 0, 0, 0]);
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(6 * 5 * 2);
    // Strictly alternating: one holder at a time.
    lines.forEach((line, i) => expect(line.startsWith(i % 2 ? 'out ' : 'in ')).toBe(true));
    for (let i = 0; i < lines.length; i += 2) expect(lines[i + 1]!.slice(4)).toBe(lines[i]!.slice(3));
    expect(fs.readdirSync(dir).filter((name) => name.includes('.lock'))).toEqual([]);

    // A holder whose lock was taken over meanwhile (judged stale elsewhere) leaves the new holder's lock alone.
    await holding(lock, () => { fs.writeFileSync(lock, `${process.pid} someone-else`); });
    expect(fs.readFileSync(lock, 'utf8')).toBe(`${process.pid} someone-else`);
    fs.rmSync(lock);
  }, 60_000);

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

describe('`tavya relay --account <x>` from any state (wiki features/person-devices § Exact commands)', () => {
  it('a device sign-in started for “nisada” names her on the page: approving as Ada is refused, as Nisada it signs in', async () => {
    const start = await f.form('/oauth/device', { client_id: 'tavya-cli', name: 'laptop', account_hint: 'nisada' });
    expect(start.status).toBe(200);
    const shownToAda = await f.call('GET', `/api/oauth/device?code=${start.body.user_code}`, { cookie: f.cookie });
    expect(shownToAda.body).toMatchObject({ forAnotherAccount: true, signInAs: 'nisada' });
    expect((await f.call('POST', '/api/oauth/device/approve', { cookie: f.cookie }, { code: start.body.user_code })).status).toBe(403);
    const shownToNisada = await f.call('GET', `/api/oauth/device?code=${start.body.user_code}`, { cookie: nisada.cookie });
    expect(shownToNisada.body.forAnotherAccount).toBeUndefined();
    expect(shownToNisada.body.signInAs).toBeUndefined();
    expect((await f.call('POST', '/api/oauth/device/approve', { cookie: nisada.cookie }, { code: start.body.user_code })).status).toBe(200);
    // Matched as the CLI matches: accents and case do not matter, a word of the email counts, another name does not.
    const hinted = async (hint: string) => (await f.call('GET', `/api/oauth/device?code=${(await f.form('/oauth/device',
      { client_id: 'tavya-cli', account_hint: hint })).body.user_code}`, { cookie: nisada.cookie })).body.forAnotherAccount ?? false;
    expect(await hinted('NIṢĀDA')).toBe(false);
    expect(await hinted('nisada@example.test')).toBe(false);
    expect(await hinted('ada')).toBe(true);
  }, 30_000);

  it('`tavya login --account nisada` with only Ada here: confirmed as Ada it is refused, naming her, and nothing is saved; as Nisada it is added', async () => {
    // Through a server that ignores the hint, so the CLI's own check is what refuses.
    const old = await oldServer();
    try {
      const config = fresh();
      expect((await login(config, f.cookie, [], { url: old.url })).code).toBe(0);
      const wrong = await login(config, f.cookie, ['--account', 'nisada'], { url: old.url });
      expect(wrong.code).toBe(3);
      expect(wrong.stderr).toContain('Confirm in a browser signed in to tavya as nisada');
      expect(wrong.stderr).toContain('that was Ada, not “nisada”; nothing was saved');
      expect(Object.keys(stored(config, old.url).accounts)).toEqual([f.user.id]);
      const right = await login(config, nisada.cookie, ['--account', 'nisada'], { url: old.url });
      expect(right.code, right.stderr).toBe(0);
      expect(Object.keys(stored(config, old.url).accounts).sort()).toEqual([f.user.id, nisada.user.id].sort());
    } finally { await old.close(); }
  }, 60_000);

  it('with no terminal, `tavya relay --account nisada` (and --install) says the exact sign-in command instead of relaying as anyone else', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }], f.user.id);
    for (const install of [false, true]) {
      const run = await tavya(config, ['relay', ...(install ? ['--install'] : []), '--account', 'nisada']);
      expect(run.code).toBe(3);
      expect(run.stderr).toContain(`no account “nisada” is signed in to ${f.g.url} here; run \`tavya login --account nisada\`, then \`tavya relay${install ? ' --install' : ''} --account nisada\``);
      expect(run.stderr).not.toContain('Routing');
    }
  }, 30_000);

  it('on a terminal it signs in as the named account first (refusing another), then relays: signInNamed', async () => {
    const config = fresh();
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }], f.user.id);
    const store = new Credentials(config, { keychain: false });
    const tty = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY, ci: process.env.CI };
    Object.assign(process.stdin, { isTTY: true }); Object.assign(process.stderr, { isTTY: true }); delete process.env.CI;
    const asked: Array<string | undefined> = [];
    try {
      // The person confirms in the wrong browser first: refused, nothing saved, so the relay would not start.
      const confirmAs = (cookie: string) => async (server: string, _out: any, options: any) => {
        asked.push(options.account);
        const start = await f.form('/oauth/device', { client_id: 'tavya-cli', account_hint: options.account });
        const approved = await f.call('POST', '/api/oauth/device/approve', { cookie }, { code: start.body.user_code });
        if (approved.status !== 200) throw new Error(`refused: ${approved.body.error}`);
        return { id: nisada.user.id, server, active: true } as any;
      };
      const { signInNamed } = await import('../src/cli/commands/relay.js');
      await expect(signInNamed(f.g.url, store, ['nisada'], output(true), {}, confirmAs(f.cookie)))
        .rejects.toThrow('refused: This sign-in was started for another account');
      expect(asked).toEqual(['nisada']);
      // Already signed in as the named account: nothing is asked.
      seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: nisada.user, credential: await signIn(nisada.cookie) }], f.user.id);
      await signInNamed(f.g.url, new Credentials(config, { keychain: false }), ['nisada', 'ada'], output(true), {}, confirmAs(nisada.cookie));
      expect(asked).toEqual(['nisada']);
    } finally {
      Object.assign(process.stdin, { isTTY: tty.stdin }); Object.assign(process.stderr, { isTTY: tty.stderr });
      if (tty.ci !== undefined) process.env.CI = tty.ci;
    }
  }, 30_000);

  it('the step’s `--account <email>` never resolves to another account signed in here, even one with the same name (CEO, 2026-12-20)', async () => {
    const config = fresh();
    // Someone else, also called Niṣāda, is signed in on this computer; the person whose step it is is not.
    const other = { id: 'u_other_nisada', name: 'Niṣāda Other', email: 'nisada.other@example.test' };
    seed(config, [{ user: ada(), credential: await signIn(f.cookie) }, { user: other as any, credential: await signIn(f.cookie) }], f.user.id);
    const store = new Credentials(config, { keychain: false });
    expect(matchAccounts(store.accounts(f.g.url), 'nisada').map((a) => a.id)).toEqual([other.id]);
    expect(matchAccounts(store.accounts(f.g.url), 'nisada@example.test')).toEqual([]);
    expect(matchAccounts(store.accounts(f.g.url), 'nisada@example')).toEqual([]);
    // No terminal: the exact sign-in command, never a relay as the other Niṣāda.
    const run = await tavya(config, ['relay', '--account', 'nisada@example.test']);
    expect(run.code).toBe(3);
    expect(run.stderr).toContain('no account “nisada@example.test” is signed in');
    expect(run.stderr).not.toContain('Routing');
    // A terminal: a sign-in for that email only; confirmed as anyone else it is refused.
    const tty = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY, ci: process.env.CI };
    Object.assign(process.stdin, { isTTY: true }); Object.assign(process.stderr, { isTTY: true }); delete process.env.CI;
    const asked: Array<string | undefined> = [];
    try {
      const confirmAs = (cookie: string) => async (server: string, _out: any, options: any) => {
        asked.push(options.account);
        const start = await f.form('/oauth/device', { client_id: 'tavya-cli', account_hint: options.account });
        const approved = await f.call('POST', '/api/oauth/device/approve', { cookie }, { code: start.body.user_code });
        if (approved.status !== 200) throw new Error(`refused: ${approved.body.error}`);
        return { id: nisada.user.id, server, active: true } as any;
      };
      const { signInNamed } = await import('../src/cli/commands/relay.js');
      await expect(signInNamed(f.g.url, store, ['nisada@example.test'], output(true), {}, confirmAs(f.cookie)))
        .rejects.toThrow('refused: This sign-in was started for another account');
      expect(asked).toEqual(['nisada@example.test']);
      await signInNamed(f.g.url, store, ['nisada@example.test'], output(true), {}, confirmAs(nisada.cookie));
      expect(asked).toEqual(['nisada@example.test', 'nisada@example.test']);
    } finally {
      Object.assign(process.stdin, { isTTY: tty.stdin }); Object.assign(process.stderr, { isTTY: tty.stderr });
      if (tty.ci !== undefined) process.env.CI = tty.ci;
    }
  }, 30_000);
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
      if (req.url === '/oauth/device') body = Buffer.from(new URLSearchParams([...new URLSearchParams(body.toString())].filter(([k]) => k !== 'login_hint' && k !== 'account_hint')).toString());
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

/** In front of the gateway: passes everything through, or (`failAfterRenewal`) fails every request that follows a renewal. */
async function forwarder() {
  const target = new URL(f.g.url);
  const state = { failAfterRenewal: false, renewed: false };
  const server = http.createServer((req, res) => {
    if (state.failAfterRenewal && state.renewed) { res.writeHead(503); res.end(); return; }
    if (req.url === '/oauth/token') state.renewed = true;
    const upstream = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
      (answer) => { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res); });
    upstream.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(state, { url, close: () => new Promise((r) => server.close(r)) }) as typeof state & { url: string; close: () => Promise<unknown> };
}

/** A `secret-tool` on PATH keeping items in a file: libsecret's keychain, as the CLI drives it. */
function fakeKeychain(options: { slowStoreMs?: number; refuseStore?: boolean } = {}) {
  const dir = fresh();
  const stores = path.join(dir, 'stores.log');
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
  if (${options.refuseStore ? 'true' : 'false'}) process.exit(1);
  // A keychain that takes its time (macOS asking for a password): the CLI's thread is blocked meanwhile.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${options.slowStoreMs ?? 0});
  fs.appendFileSync(${JSON.stringify(stores)}, JSON.stringify(want) + '\\n');
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify([...all.filter((i) => !same(i.attrs, want)), { attrs: want, secret }])); process.exit(0); }
process.exit(2);
`, { mode: 0o755 });
  const read = () => JSON.parse(fs.readFileSync(items, 'utf8')) as Array<{ attrs: Record<string, string>; secret: string }>;
  const same = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
  return {
    env: { PATH: `${dir}:${process.env.PATH}`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', TAVYA_NO_KEYCHAIN: '' },
    set: (attrs: Record<string, string>, secret: string) => fs.writeFileSync(items, JSON.stringify([...read().filter((i) => !same(i.attrs, attrs)), { attrs, secret }])),
    get: (attrs: Record<string, string>) => read().find((i) => same(i.attrs, attrs))?.secret,
    /** Every store, in order (its attributes). */
    stores: () => fs.existsSync(stores) ? fs.readFileSync(stores, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, string>) : [],
  };
}
