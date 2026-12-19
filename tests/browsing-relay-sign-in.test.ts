/**
 * A browsing relay is bound to the sign-in it connected with, not to the
 * one-hour access token it showed (wiki features/browsing-relay § Sign-in;
 * task #1500: `tavya relay` stopped an hour after its token was issued with
 * "Your sign-in ended" while the CLI's sign-in was fine). Real hosted gateway
 * (Better Auth, app grants, the OAuth server), a real relay over WebSockets,
 * and the real `tavya relay` process.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startRelay } from '../src/relay/tunnel.mjs';
import { ACCESS_TOKEN_TTL_MS } from '../src/auth/app-grants.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); });
afterAll(async () => { await f.g.close(); });
const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.useRealTimers(); for (const step of cleanup.splice(0).reverse()) await step(); });

const hub = () => f.g.gateway.relayHub!;
const until = async (check: () => boolean | Promise<boolean>, ms = 8000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${what}`);
};

/** A relay signed in with `headers` (a bearer, or the browser's cookie as the desktop app without a keychain). */
function relay(headers: (opts?: { renew?: boolean }) => Promise<Record<string, string>>, extra: Partial<Parameters<typeof startRelay>[0]> = {}) {
  const events: any[] = [];
  const url = new URL('/ws/relay', f.g.url);
  url.protocol = 'ws:';
  const handle = startRelay({ url: url.href, headers, label: 'ThinkPad', onEvent: (event) => events.push(event), ...extra });
  cleanup.push(() => handle.stop());
  return { handle, events, statuses: () => events.filter((e) => e.type === 'status').map((e) => e.status) };
}
const bearer = (token: string) => async () => ({ authorization: `Bearer ${token}` });

/** A fresh browser sign-in of the owner (its own console session). */
async function browserSession(): Promise<string> {
  const response = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST',
    headers: { origin: f.g.url, 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${crypto.randomInt(2, 250)}` },
    body: JSON.stringify({ email: f.user.email, password: f.password }) });
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
}

describe('a relay’s sign-in re-check', () => {
  it('outlives its access token’s hour while the CLI’s sign-in holds; revoking the sign-in stops it within one re-check, saying why', async () => {
    const login = await f.deviceLogin({}, 'relay laptop');
    const { handle, events } = relay(bearer(login.access_token));
    await until(() => handle.status().status === 'online', 8000, 'online');

    // Two hours later (only the clock moves): the access token it connected with has expired …
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * ACCESS_TOKEN_TTL_MS });
    expect((await f.call('GET', '/api/projects', { bearer: login.access_token })).status).toBe(401);
    // … but the sign-in behind it has not: the re-check keeps the relay.
    await hub().recheckRelays();
    await hub().recheckRelays();
    await new Promise((r) => setTimeout(r, 200));
    expect(handle.status().status).toBe('online');
    expect(events.filter((e) => e.type === 'status' && e.status === 'refused')).toEqual([]);
    vi.useRealTimers();

    // `tavya logout` (or Profile → Sign-ins → Revoke): its grant goes, and with it the relay, at the next re-check.
    expect((await f.form('/oauth/revoke', { token: login.refresh_token, client_id: 'tavya-cli' })).status).toBe(200);
    await hub().recheckRelays();
    await until(() => handle.status().status === 'refused', 8000, 'refused');
    expect(handle.status().detail).toBe('Stopped: this computer’s sign-in to tavya was revoked or signed out elsewhere.');
    expect(events.find((e) => e.type === 'status' && e.status === 'refused')).toMatchObject({ reason: 'revoked' });
  }, 30_000);

  it('a re-check that fails or hangs keeps the relay: only a definite answer signs it out', async () => {
    const login = await f.deviceLogin({}, 'blip laptop');
    const { handle } = relay(bearer(login.access_token));
    await until(() => handle.status().status === 'online', 8000, 'online');
    const store = f.g.store;
    const kvGet = store.kvGet.bind(store);
    // The database blips: every read of a grant or account fails.
    store.kvGet = (async (key: string) => {
      if (key.startsWith('app-grant:') || key.startsWith('account-closed:')) throw new Error('connection terminated unexpectedly');
      return kvGet(key);
    }) as typeof store.kvGet;
    cleanup.push(() => { store.kvGet = kvGet; });
    await hub().recheckRelays();
    await new Promise((r) => setTimeout(r, 200));
    expect(handle.status().status).toBe('online');
    // Back: and once the grant is really revoked, the next re-check says so.
    store.kvGet = kvGet;
    expect((await f.form('/oauth/revoke', { token: login.refresh_token, client_id: 'tavya-cli' })).status).toBe(200);
    await hub().recheckRelays();
    await until(() => handle.status().status === 'refused', 8000, 'refused');
  }, 30_000);

  it('a relay signed in with the browser’s session (desktop app without a keychain) stops when that session is signed out', async () => {
    const cookie = await browserSession();
    const { handle, events } = relay(async () => ({ cookie }));
    await until(() => handle.status().status === 'online', 8000, 'online');
    await hub().recheckRelays();
    expect(handle.status().status).toBe('online');
    const out = await fetch(`${f.g.url}/api/auth/sign-out`, { method: 'POST', headers: { origin: f.g.url, cookie, 'content-type': 'application/json' }, body: '{}' });
    expect(out.status).toBe(200);
    await hub().recheckRelays();
    await until(() => handle.status().status === 'refused', 8000, 'refused');
    expect(handle.status().detail).toBe('Stopped: this sign-in to tavya was signed out, here or elsewhere.');
    expect(events.find((e) => e.type === 'status' && e.status === 'refused')).toMatchObject({ reason: 'signed-out' });
  }, 30_000);

  it('a closed account stops its relays, saying so', async () => {
    const login = await f.deviceLogin({}, 'closing laptop');
    const { handle } = relay(bearer(login.access_token));
    await until(() => handle.status().status === 'online', 8000, 'online');
    await f.g.store.kvSet(`account-closed:${f.user.id}`, '1');
    cleanup.push(() => f.g.store.kvDelete(`account-closed:${f.user.id}`));
    await hub().recheckRelays();
    await until(() => handle.status().status === 'refused', 8000, 'refused');
    expect(handle.status().detail).toBe('Stopped: your tavya account was closed.');
  }, 30_000);

  it('a refused sign-in is renewed once and the relay reconnects; the renewal refused too, it stops with the reason', async () => {
    const login = await f.deviceLogin({}, 'renewing laptop');
    let current = login.access_token;
    let renewals = 0;
    // An older tavya signs the relay out at its token's hour: the relay renews and carries on.
    const { handle, statuses } = relay(async ({ renew } = {}) => {
      if (renew) { renewals++; current = (await f.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: login.refresh_token, client_id: 'tavya-cli' })).body.access_token; }
      return { authorization: `Bearer ${current}` };
    });
    await until(() => handle.status().status === 'online', 8000, 'online');
    const [conn] = [...(hub() as any).relays.get(f.user.id).values()];
    conn.ws.close(4401, 'signed out');
    await until(() => renewals === 1 && handle.status().status === 'online' && statuses().filter((s) => s === 'online').length === 2, 8000, 'renewed');
    expect(statuses()).not.toContain('refused');
    expect(current).not.toBe(login.access_token);
  }, 30_000);
});

describe('a deploy', () => {
  it('a relay comes through a whole deploy (closed for the restart, dropped while tavya is down, undecided while it warms up) and never spends its renewal on it', async () => {
    const login = await f.deviceLogin({}, 'deploy laptop');
    let renewals = 0;
    // `random: () => 0`: every wait is the backoff's floor (0.5 s), so the test sees each phase without waiting out real jitter.
    const { handle, statuses, events } = relay(async ({ renew } = {}) => {
      if (renew) renewals++;
      return { authorization: `Bearer ${login.access_token}` };
    }, { random: () => 0 });
    await until(() => handle.status().status === 'online', 8000, 'online');
    const gateway = (f.g.gateway as any);
    const ready = gateway.deps.runtimeReady;
    const store = f.g.store;
    const kvGet = store.kvGet.bind(store);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    cleanup.push(() => { gateway.deps.runtimeReady = ready; store.kvGet = kvGet; warn.mockRestore(); });
    const undecided = () => warn.mock.calls.filter(([line]) => String(line).startsWith('[relay] could not admit a relay socket')).length;

    // 1. The old process stops: RelayHub.close tells every relay tavya is restarting (1001); 2. the new one is not ready
    // yet, so its upgrades are dropped (as Caddy's 502 while nothing listens).
    let dropped = 0;
    gateway.deps.runtimeReady = () => { dropped++; return false; };
    for (const conn of (hub() as any).relays.get(f.user.id).values()) { conn.endedBy = 'restarting'; conn.ws.close(1001, 'tavya is restarting'); }
    await until(() => handle.status().status === 'offline', 8000, 'offline');
    expect(events.filter((e) => e.type === 'status' && e.status === 'offline')[0].detail).toBe('tavya is restarting; reconnecting.');
    // (Here nothing answers in its place, so the relay's 15-s handshake watchdog ends that try; behind Caddy it is a 502 at once.)
    await until(() => dropped >= 1, 15_000, 'a try while tavya is down');
    // 3. Up, but its database is not answering yet: the relay's sign-in cannot be read, twice in a row. Before, each was a
    // 4401 "sign in again": the first spent the renewal, the second stopped the relay for good (exit 3 in the CLI).
    store.kvGet = (async (key: string) => {
      if (key.startsWith('app-token:') || key.startsWith('app-grant:')) throw new Error('the database system is starting up');
      return kvGet(key);
    }) as typeof store.kvGet;
    gateway.deps.runtimeReady = ready;
    // Each undecided admission is answered 1013 "try again later", which the relay hears as an offline status and
    // a jittered retry — never as a refusal. (The gateway logs the warning before it answers, and the relay is
    // `connecting` again half a second later, so its status at any one instant is no evidence: count what it heard.)
    const toldToRetry = () => events.filter((e) => e.type === 'status' && e.status === 'offline'
      && e.detail === 'tavya asked to try again shortly; reconnecting.').length;
    await until(() => undecided() >= 2 && toldToRetry() >= 2, 30_000, 'two undecided admissions, each heard as "try again"');
    expect(statuses()).not.toContain('refused');
    expect(statuses()).not.toContain('stopped');
    // 4. Ready: back online, the same sign-in, no renewal spent, never refused.
    store.kvGet = kvGet;
    await until(() => handle.status().status === 'online', 15_000, 'online after the deploy');
    expect(renewals).toBe(0);
    expect(statuses()).not.toContain('refused');
    expect(statuses().filter((s) => s === 'online')).toHaveLength(2);
  }, 60_000);
});

describe('`tavya relay` (the CLI process)', () => {
  let config: string;
  let child: ChildProcess | undefined;
  beforeAll(() => { config = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-relay-cli-')); });
  afterAll(() => { child?.kill('SIGKILL'); fs.rmSync(config, { recursive: true, force: true }); });

  it('renews and reconnects when signed out at its token’s hour; exits saying why once its sign-in is revoked', async () => {
    const login = await f.deviceLogin({}, 'cli relay laptop');
    fs.writeFileSync(path.join(config, 'hosts.json'), JSON.stringify({ default: f.g.url, hosts: { [f.g.url]: { user: { name: 'Ada' }, keychain: false,
      credential: { accessToken: login.access_token, refreshToken: login.refresh_token, expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS, clientId: 'tavya-cli' } } } }));
    let stderr = '';
    child = spawn(process.execPath, [path.resolve('bin/tavya.js'), 'relay', '--name', 'ThinkPad'], {
      env: { ...process.env, TAVYA_URL: f.g.url, TAVYA_TOKEN: '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '', TAVYA_CONFIG_DIR: config, TAVYA_NO_KEYCHAIN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr!.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise<number>((resolve) => child!.once('exit', (code) => resolve(code ?? -1)));
    const online = () => (hub() as any).relays.get(f.user.id)?.size === 1;
    await until(() => online() && /Routing your agents’ browsing/.test(stderr), 15_000, 'online');

    // tavya restarting (a deploy) closes it: it stays up and comes back (1.4.11 exited silently here).
    const [before] = [...(hub() as any).relays.get(f.user.id).values()];
    before.ws.close(1001, 'tavya is restarting');
    await until(() => [...((hub() as any).relays.get(f.user.id)?.values() ?? [])].some((c: any) => c !== before), 15_000, 'back after a restart')
      .catch((e) => { throw new Error(`${e.message} exit=${child?.exitCode}\n${stderr}`); });
    await until(() => (stderr.match(/Routing your agents’ browsing/g) ?? []).length === 2, 8000, 'online after the restart');

    // An older tavya refusing the access token at its hour (what 1.4.11 met): the CLI renews it and reconnects.
    const [first] = [...(hub() as any).relays.get(f.user.id).values()];
    first.ws.close(4401, 'signed out');
    await until(() => [...((hub() as any).relays.get(f.user.id)?.values() ?? [])].some((c: any) => c !== first), 15_000, 'reconnected').catch((e) => { throw new Error(`${e.message} exit=${child?.exitCode}\n${stderr}`); });
    await until(() => (stderr.match(/Routing your agents’ browsing/g) ?? []).length === 3, 8000, 'online again');
    expect(stderr).toContain('Renewing the sign-in and reconnecting…');
    // The older CLI's sign-in (hosts.json, no user id) was moved in as Ada's account, and renewed there.
    const saved = JSON.parse(fs.readFileSync(path.join(config, 'accounts.json'), 'utf8')).servers[f.g.url].accounts[f.user.id].credential;
    expect(JSON.parse(fs.readFileSync(path.join(config, 'hosts.json'), 'utf8')).hosts[f.g.url].credential).toBeUndefined();
    expect(saved.refreshToken).not.toBe(login.refresh_token);
    expect(child.exitCode).toBeNull();

    // Signed out elsewhere (the grant revoked): the re-check stops it, the renewal is refused, and it says why.
    const grants = await f.call('GET', '/api/user/app-grants');
    const grant = grants.body.grants?.find?.((g: any) => g.name === 'cli relay laptop') ?? grants.body.find?.((g: any) => g.name === 'cli relay laptop');
    expect(grant).toBeDefined();
    expect((await f.call('DELETE', `/api/user/app-grants/${grant.id}`)).status).toBeLessThan(300);
    await hub().recheckRelays();
    expect(await exited).toBe(3);
    expect(stderr).toContain('Stopped: this computer’s sign-in to tavya was revoked or signed out elsewhere.');
    expect(stderr).toContain('`tavya login --account ada`');
    expect(stderr).not.toContain('Your sign-in ended');
  }, 60_000);
});
