/**
 * One `tavya relay` for every account signed in on the computer (wiki
 * features/cli-multi-account § Relay): the real CLI process against tavya's
 * real gateway and relay hub, with two people — Abhimanyu and Jane — signed in
 * on one computer. Each account has its own connection: online for that person
 * only, browsing for that person's tasks only, refused or signed out alone.
 * A task's computer is the real world proxy; the site it asks for answers
 * "relay" when reached through the person's computer, and a stand-in for the
 * task's own connection answers "direct".
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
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
import { findFreePortFrom } from '../src/util/ports.js';
import { createProxy } from '../src/relay/world-proxy.mjs';

let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let gateway: Gateway;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let org: string;
let shop: { id: string; name: string };
let port = 52_480;
let signals: Array<{ id: string; name: string; args: unknown[] }> = [];
let sitePort: number;
let directPort: number;
const cleanup: Array<() => unknown> = [];
const PEOPLE = [['abhi', 'Abhimanyu'], ['jane', 'Jane'], ['owner', 'Olga']] as const;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-relay-accounts-'));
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
  store.connectUserNames(() => PEOPLE.map(([id, name]) => ({ id, name })));
  signals = [];
  const client = { workflow: { getHandle: (id: string) => ({ terminate: async () => undefined,
    signal: async (name: string, ...args: unknown[]) => { signals.push({ id, name, args }); },
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const bus = new KarmaxBus();
  const worlds = new WorldRegistry();
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization, bus });
  gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, taskQueue: 'test',
    staticDir: path.resolve('web'), bus, contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'relays' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
  sitePort = await answering('relay');
  directPort = await answering('direct');
});
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** A web server that answers `word`. */
async function answering(word: string): Promise<number> {
  const s = http.createServer((_req, res) => res.end(word));
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((r) => s.close(r)));
  return (s.address() as net.AddressInfo).port;
}

/** A person's sign-in on this computer (its id is the bearer the CLI shows). */
async function session(userId: string): Promise<string> {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  const apiToken = (await tokens.mintPrincipal(`user:${userId}`, caps, shop.id, undefined, org)).token;
  const sid = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  (gateway as any).sessions.set(sid, { user: userId, userId, apiToken });
  return sid;
}
const signOut = (userId: string) => {
  for (const sid of (gateway as any).sessions.keys()) if (String(sid).startsWith(`session-${userId}-`)) (gateway as any).sessions.delete(sid);
};

/** The CLI's accounts.json for these people (as `tavya login` leaves it). */
async function signedIn(config: string, users: string[]) {
  fs.mkdirSync(config, { recursive: true });
  const sessions = Object.fromEntries(await Promise.all(users.map(async (id) => [id, await session(id)] as const)));
  const accounts = Object.fromEntries(users.map((id) => [id, { user: { id, name: PEOPLE.find(([p]) => p === id)![1], email: `${id}@example.test` },
    credential: { accessToken: sessions[id], expiresAt: Date.now() + 24 * 3600_000, clientId: 'tavya-cli' }, addedAt: Date.now() }]));
  const file = path.join(config, 'accounts.json');
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: 2, default: server.url, servers: { [server.url]: { active: users[0], accounts } } }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * site.test is this machine's own web server as the person's computer finds it
 * (its DNS answers 127.0.0.1: a LAN host, reachable only because the relay
 * names it with --allow-lan, as a person would). Loaded into the CLI process.
 */
const SITE = 'site.test';
const SITE_DNS = path.join(os.tmpdir(), `site-test-dns-${process.pid}.cjs`);
fs.writeFileSync(SITE_DNS, `const dns = require('node:dns/promises');
const lookup = dns.lookup;
dns.lookup = (host, options) => host === ${JSON.stringify(SITE)} ? Promise.resolve(options && options.all ? [{ address: '127.0.0.1', family: 4 }] : { address: '127.0.0.1', family: 4 }) : lookup(host, options);
`);
afterAll(() => fs.rmSync(SITE_DNS, { force: true }));

/** `tavya relay …` running: its output so far, and its exit. */
function relay(config: string, args: string[] = []) {
  let stderr = '';
  const child: ChildProcess = spawn(process.execPath, ['--require', SITE_DNS, path.resolve('bin/tavya.js'), 'relay', '--allow-lan', `${SITE}:${sitePort}`, ...args], {
    env: { ...process.env, TAVYA_URL: server.url, TAVYA_TOKEN: '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '', TAVYA_ACCOUNT: '',
      TAVYA_CONFIG_DIR: config, TAVYA_NO_KEYCHAIN: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  child.stdout!.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise<number>((resolve) => child.once('exit', (code) => resolve(code ?? -1)));
  cleanup.push(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]); child.kill('SIGKILL'); } });
  return { child, exited, output: () => stderr };
}

const hubRelays = (userId: string): any[] => [...((gateway.relayHub as any).relays.get(userId)?.values() ?? [])];
const until = async (check: () => boolean | Promise<boolean>, ms = 15_000, what = 'condition', log?: () => string) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 40)); }
  throw new Error(`timed out waiting for ${what}${log ? `\n${log()}` : ''}`);
};
async function relayView(userId: string) {
  const sid = await session(userId);
  const response = await fetch(`${server.url}/api/user/relay`, { headers: { authorization: `Bearer ${sid}` } });
  return (await response.json() as any).relay;
}

const task = async (userId: string, title = 'Research') => {
  const created = await store.createTask({ projectId: shop.id, title, workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
    createdBy: { kind: 'user', userId } });
  await store.numberTask(created.id);
  return (await store.getTask(created.id))!;
};
async function agent(taskId: string, userId: string) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
/** The task's computer: its proxy, whose own connection reaches the "direct" stand-in. */
async function computerOf(taskId: string, userId: string, mode = 'always') {
  const dir = fs.mkdtempSync(path.join(directory, 'proxy-'));
  const sessionFile = path.join(dir, 'session.json');
  const token = await agent(taskId, userId);
  fs.writeFileSync(sessionFile, JSON.stringify({ gateway: server.url, token, mode, taskId }));
  const p = createProxy({ port: 0, sessionFile, connect: () => net.connect({ host: '127.0.0.1', port: directPort }) });
  const proxyPort = await p.listen();
  cleanup.push(() => p.close());
  return { p, proxyPort, token };
}
/** One GET of the site through the task's proxy (SOCKS5): "relay" or "direct". */
function browse(proxyPort: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let stage = 0;
    let buffer = Buffer.alloc(0);
    const host = Buffer.from(SITE);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 2) {
        buffer = buffer.subarray(2); stage = 1;
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([sitePort >> 8, sitePort & 255])]));
      }
      if (stage === 1 && buffer.length >= 10) {
        if (buffer[1] !== 0) { socket.destroy(); reject(new Error(`socks ${buffer[1]}`)); return; }
        buffer = buffer.subarray(10); stage = 2;
        socket.write(`GET / HTTP/1.1\r\nHost: ${SITE}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('end', () => resolve(buffer.toString().split('\r\n\r\n')[1] ?? ''));
    socket.on('error', reject);
  });
}

describe('one `tavya relay` for several accounts', () => {
  it('serves every signed-in account, each online for its own person only, each task through its own person’s connection', async () => {
    const config = path.join(directory, 'config');
    await signedIn(config, ['abhi', 'jane']);
    const r = relay(config, ['--name', 'laptop']);
    await until(() => hubRelays('abhi').length === 1 && hubRelays('jane').length === 1, 20_000, 'both online', r.output);
    expect((await relayView('abhi'))).toMatchObject({ online: true, label: 'laptop' });
    expect((await relayView('jane'))).toMatchObject({ online: true, label: 'laptop' });
    expect((await relayView('owner')).online).toBe(false);
    // Two connections, one per person, each signed in as that person.
    expect(hubRelays('abhi')[0].ws).not.toBe(hubRelays('jane')[0].ws);
    await until(() => /Abhimanyu\s+Routing Abhimanyu’s agents’ browsing/.test(r.output()) && /Jane\s+Routing Jane’s agents’ browsing/.test(r.output()), 5000, 'said', r.output);

    const his = await task('abhi');
    const hers = await task('jane');
    const a = await computerOf(his.id, 'abhi');
    const j = await computerOf(hers.id, 'jane');
    await until(() => a.p.status().relay.state === 'online' && j.p.status().relay.state === 'online');
    expect(await browse(a.proxyPort)).toBe('relay');
    expect(await browse(j.proxyPort)).toBe('relay');
    // Each opening is told under the account whose connection carried it.
    await until(() => new RegExp(`Abhimanyu\\s+#${his.num}\\s+site\\.test`).test(r.output()) && new RegExp(`Jane\\s+#${hers.num}\\s+site\\.test`).test(r.output()), 5000, 'logged', r.output);
    expect(r.output()).not.toMatch(new RegExp(`Abhimanyu\\s+#${hers.num}\\s`));
    expect(r.output()).not.toMatch(new RegExp(`Jane\\s+#${his.num}\\s`));
  }, 60_000);

  it('`--account` limits it to one: another account’s task never browses through it', async () => {
    const config = path.join(directory, 'config');
    await signedIn(config, ['abhi', 'jane']);
    const r = relay(config, ['--name', 'laptop', '--account', 'abhi']);
    await until(() => hubRelays('abhi').length === 1, 20_000, 'online', r.output);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hubRelays('jane')).toEqual([]);
    expect((await relayView('jane')).online).toBe(false);
    const hers = await task('jane');
    const j = await computerOf(hers.id, 'jane');
    await until(() => j.p.status().relay.state !== 'connecting' && j.p.status().relay.state !== undefined, 5000);
    expect(await browse(j.proxyPort)).toBe('direct');
    const his = await task('abhi');
    const a = await computerOf(his.id, 'abhi');
    await until(() => a.p.status().relay.state === 'online');
    expect(await browse(a.proxyPort)).toBe('relay');
  }, 60_000);

  it('signing in to another account while it runs adds it, and that account’s “turn it on” step settles', async () => {
    const config = path.join(directory, 'config');
    await signedIn(config, ['abhi']);
    const r = relay(config, ['--name', 'laptop']);
    await until(() => hubRelays('abhi').length === 1, 20_000, 'online', r.output);
    // Jane's task needs her computer, which is off: a step for her, waiting.
    const hers = await task('jane', 'Book a table');
    await store.saveView(hers.id, { taskId: hers.id, title: hers.title, workflow: hers.workflow, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', reason: 'request', detail: 'Turn on browsing through your computer' }, actions: [{ name: 'followUp' }] } as any);
    const j = await computerOf(hers.id, 'jane', 'blocked');
    await until(() => j.p.status().relay.state === 'offline');
    const asked = await (await fetch(`http://127.0.0.1:${j.proxyPort}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner: 'person', why: 'The site blocks cloud servers.' }) })).json() as any;
    expect(asked).toMatchObject({ status: 'pending', online: false });
    // Her one step for her computer (wiki features/person-devices § The ask): one Inbox row, her own account in the command.
    const step = async () => (await store.listInbox('jane', org)).find((row) => (row.subject as any)?.kind === 'device' && (row.subject as any)?.device === 'computer');
    expect((await step())?.subject).toMatchObject({ title: 'Turn on browsing through your computer', command: expect.stringContaining('tavya relay --account jane') });

    // `tavya login` as Jane on this computer: the running relay starts serving her too, without a restart.
    await signedIn(config, ['abhi', 'jane']);
    await until(() => hubRelays('jane').length === 1, 15_000, 'Jane picked up', r.output);
    await until(async () => (await step()) === undefined, 10_000, 'the step ticked');
    await until(() => signals.some((s) => s.id === hers.id && s.name === 'followUp'));
    expect(signals.filter((s) => s.id === hers.id && s.name === 'followUp')).toHaveLength(1);
    expect(hubRelays('abhi')).toHaveLength(1);
    expect(r.child.exitCode).toBeNull();
  }, 60_000);

  it('an account whose sign-in ends stops alone; signed out here, it leaves; the others go on', async () => {
    const config = path.join(directory, 'config');
    await signedIn(config, ['abhi', 'jane']);
    const r = relay(config, ['--name', 'laptop']);
    await until(() => hubRelays('abhi').length === 1 && hubRelays('jane').length === 1, 20_000, 'both online', r.output);
    const abhiConn = hubRelays('abhi')[0];
    signOut('jane');
    await gateway.relayHub!.recheckRelays();
    await until(() => /Jane\s+Stopped: this sign-in to tavya was signed out/.test(r.output()), 10_000, 'Jane refused', r.output);
    expect(r.output()).toContain('`tavya login --account jane`');
    expect(hubRelays('jane')).toEqual([]);
    // Abhimanyu's connection is the same one, still serving.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(hubRelays('abhi')).toEqual([abhiConn]);
    expect(r.child.exitCode).toBeNull();
    const his = await task('abhi');
    const a = await computerOf(his.id, 'abhi');
    await until(() => a.p.status().relay.state === 'online');
    expect(await browse(a.proxyPort)).toBe('relay');
    // `tavya login` as Jane again: her relay comes back.
    await signedIn(config, ['abhi', 'jane']);
    await until(() => hubRelays('jane').length === 1, 15_000, 'Jane back', r.output);
    // `tavya logout abhi`: his relay leaves; Jane's stays.
    const file = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8'));
    delete file.servers[server.url].accounts.abhi;
    fs.writeFileSync(path.join(config, 'accounts.json'), JSON.stringify(file));
    await until(() => hubRelays('abhi').length === 0, 15_000, 'Abhimanyu gone', r.output);
    expect(r.output()).toContain('Abhimanyu: signed out here; its agents’ browsing no longer comes through this computer.');
    expect(hubRelays('jane')).toHaveLength(1);
    expect(r.child.exitCode).toBeNull();
  }, 60_000);

  it('a second relay of one account on the same computer takes it over once (no flapping) and the first keeps its other account; another computer’s stays beside it', async () => {
    const config = path.join(directory, 'config');
    await signedIn(config, ['abhi', 'jane']);
    const first = relay(config, ['--name', 'laptop']);
    await until(() => hubRelays('abhi').length === 1 && hubRelays('jane').length === 1, 20_000, 'first online', first.output);
    const janeConn = hubRelays('jane')[0];
    const second = relay(config, ['--name', 'laptop', '--account', 'abhi']);
    await until(() => /Took over from this computer’s other tavya relay/.test(second.output()), 20_000, 'took over', second.output);
    await until(() => /“laptop” now carries your agents’ browsing/.test(first.output()), 5000, 'first told', first.output);
    // Quiet for a while: no back-and-forth between the two.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(hubRelays('abhi')).toHaveLength(1);
    expect((first.output().match(/now carries your agents’ browsing/g) ?? [])).toHaveLength(1);
    expect((second.output().match(/Took over/g) ?? [])).toHaveLength(1);
    expect(hubRelays('jane')).toEqual([janeConn]);
    expect(first.child.exitCode).toBeNull();

    // A relay on another computer (another name) for the same account: a standby beside it, both online.
    await signedIn(path.join(directory, 'desktop'), ['abhi']);
    const other = relay(path.join(directory, 'desktop'), ['--name', 'desktop', '--account', 'abhi']);
    await until(() => hubRelays('abhi').length === 2, 20_000, 'standby online', other.output);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(hubRelays('abhi').map((c) => c.label).sort()).toEqual(['desktop', 'laptop']);
    expect(hubRelays('jane')).toEqual([janeConn]);
  }, 60_000);

  it('the installed service serves every account it has a sign-in for', async () => {
    const config = path.join(directory, 'config', 'relay-service');
    await signedIn(config, ['abhi', 'jane']);
    fs.writeFileSync(path.join(config, 'service.json'), JSON.stringify({ follow: true }));
    const r = relay(config, ['--service', '--name', 'laptop']);
    await until(() => hubRelays('abhi').length === 1 && hubRelays('jane').length === 1, 20_000, 'both online', r.output);
    expect(hubRelays('abhi')[0].service).toBe(true);
    expect((await relayView('jane'))).toMatchObject({ online: true });
    // A refused account waits (to be signed in again) instead of ending the service.
    signOut('jane');
    await gateway.relayHub!.recheckRelays();
    await until(() => /Jane\s+Stopped/.test(r.output()), 10_000, 'Jane refused', r.output);
    expect(r.output()).toContain('it retries every 5 minutes meanwhile');
    expect(hubRelays('abhi')).toHaveLength(1);
    expect(r.child.exitCode).toBeNull();
  }, 60_000);
});
