/**
 * Route browsing through a person's computer, for real (wiki
 * features/browsing-relay § Live test): tavya's gateway and a real `tavya
 * relay` CLI process on this machine (the person's computer), and a real E2B
 * sandbox as the task's computer, on another network with another public IP.
 * The sandbox runs the shipped proxy (src/relay/world-proxy.mjs) under Node 22
 * and reaches public sites through it with curl, a raw TLS client and the real
 * browser (chrome-cdp-launcher.mjs + chrome-devtools-mcp + Chrome, as a task's
 * agent does). Checked: the site sees the relay's IP, not the sandbox's; TLS
 * stays end to end (the same certificate either way); a name resolving to a
 * private address is refused by the relay; stopping the relay sends the task
 * back to its own connection at once; and the latency it adds (printed).
 *
 * KARMAX_RUN_LIVE=1 E2B_API_KEY=… npx vitest run tests/browsing-relay-live.test.ts
 * The sandbox must reach this machine's gateway: KARMAX_LIVE_RELAY_PUBLIC_URL
 * is its public address with `{port}` for the port (default, inside an E2B
 * sandbox: https://{port}-$E2B_SANDBOX_ID.e2b.app). KARMAX_LIVE_RELAY_TEMPLATE
 * picks the sandbox template (default $E2B_TEMPLATE_ID, tavya's own, which has
 * Chrome and chrome-devtools-mcp baked in; with `base` the browser part is skipped).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sandbox } from 'e2b';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';

const publicTemplate = process.env.KARMAX_LIVE_RELAY_PUBLIC_URL
  ?? (process.env.E2B_SANDBOX_ID ? `https://{port}-${process.env.E2B_SANDBOX_ID}.e2b.app` : undefined);
const live = process.env.KARMAX_RUN_LIVE === '1' && !!process.env.E2B_API_KEY && !!publicTemplate;
const NODE = '/tmp/node-v22.16.0-linux-x64/bin/node';
const REMOTE = '/tmp/relay';
const PROXY_PORT = 18233;
const SOCKS = `--socks5-hostname 127.0.0.1:${PROXY_PORT}`;

let directory: string;
let store: Store;
let gateway: Gateway;
let server: Awaited<ReturnType<Gateway['listen']>>;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let sandbox: Sandbox | undefined;
let relay: ChildProcess | undefined;
let relayLog = '';
let gatewayUrl = '';
let taskId = '';
let taskNum = 0;
let agentToken = '';
let relayIp = '';
let sandboxIp = '';
const previousHost = process.env.KARMAX_HOST;

const sh = async (command: string, timeoutMs = 120_000) => {
  const result = await sandbox!.commands.run(command, { timeoutMs }).catch((error) => error);
  return { code: result.exitCode as number, out: String(result.stdout ?? '').trim(), err: String(result.stderr ?? '').trim() };
};
const until = async (check: () => boolean | Promise<boolean>, ms = 30_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error(`timed out waiting for ${what}`);
};
const status = async () => JSON.parse((await sh(`curl -s http://127.0.0.1:${PROXY_PORT}/status`)).out || '{}');
const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
const writeSession = (mode: string) => sandbox!.files.write(`${REMOTE}/session.json`, JSON.stringify({ gateway: gatewayUrl, token: agentToken, mode, taskId }));

describe.runIf(live)('browsing through a person’s computer, live (E2B task computer)', () => {
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-live-'));
    // Reachable from the sandbox through this machine's public port address.
    process.env.KARMAX_HOST = '0.0.0.0';
    store = await Store.create(':memory:');
    const org = (await store.createOrganization({ name: 'Live', ownerUserId: 'abhi' })).id;
    const project = await store.createProject('Research', {}, org);
    tokens = new TokenAuthority(store);
    authorization = await AuthorizationService.create(store);
    await authorization.grant('system:test', { principalId: 'user:abhi', scopeKey: projectScope(project.id), profileId: 'developer' });
    store.connectUserNames(() => [{ id: 'abhi', name: 'Abhimanyu' }]);
    const worlds = new WorldRegistry();
    const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined,
      executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
    const bus = new KarmaxBus();
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization, bus });
    gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, taskQueue: 'test', staticDir: path.resolve('web'), bus,
      contributions: new ContributionRegistry(), overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'relay live' } });
    server = await gateway.listen(await findFreePortFrom(52_400));
    gatewayUrl = publicTemplate!.replace('{port}', String(server.port));
    const task = await store.createTask({ projectId: project.id, title: 'Price research', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId: 'abhi' } });
    taskId = task.id;
    taskNum = task.num!;
    const caps = await authorization.capabilities('user:abhi', project.id, org);
    agentToken = (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:abhi', projectId: project.id, organizationId: org,
      ceiling: caps, grantorCaps: caps })).token;
    // The person's signed-in session: what `tavya login` gives the CLI.
    const sid = `session-abhi-${Date.now()}`;
    (gateway as any).sessions.set(sid, { user: 'Abhimanyu', userId: 'abhi', apiToken: (await tokens.mintPrincipal('user:abhi', caps, project.id, undefined, org)).token });
    relayIp = (await (await fetch('https://api.ipify.org')).text()).trim();

    // The person's computer: a real `tavya relay`, from the CLI's source.
    relay = spawn(process.execPath, [path.resolve('bin/tavya.js'), 'relay', '--name', 'live laptop'], {
      env: { ...process.env, TAVYA_URL: server.url.replace('0.0.0.0', '127.0.0.1'), TAVYA_TOKEN: sid, KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'] });
    relay.stderr!.on('data', (chunk) => { relayLog += chunk; });
    await until(() => relayLog.includes('Routing your agents’ browsing'), 20_000, 'the relay to come online');

    // The task's computer: an E2B sandbox with tavya's Node 22 runtime and the shipped proxy.
    sandbox = await Sandbox.create(process.env.KARMAX_LIVE_RELAY_TEMPLATE ?? process.env.E2B_TEMPLATE_ID ?? 'base',
      { apiKey: process.env.E2B_API_KEY, timeoutMs: 15 * 60_000, metadata: { purpose: 'browsing-relay-live-test' } });
    expect((await sh('curl -sL https://nodejs.org/dist/v22.16.0/node-v22.16.0-linux-x64.tar.xz | tar -xJ -C /tmp && ' + NODE + ' --version')).out).toBe('v22.16.0');
    for (const file of ['relay/tunnel.mjs', 'relay/world-proxy.mjs', 'autonomy/chrome-cdp-launcher.mjs'])
      await sandbox.files.write(`${REMOTE}/${path.basename(file)}`, fs.readFileSync(path.resolve('src', file), 'utf8'));
    await writeSession('always');
    await sandbox.commands.run(`KARMAX_RELAY_SESSION=${REMOTE}/session.json ${NODE} ${REMOTE}/world-proxy.mjs > ${REMOTE}/proxy.log 2>&1`, { background: true });
    await until(async () => (await status()).relay?.state === 'online', 30_000, 'the sandbox’s proxy to reach the relay');
    sandboxIp = (await sh('curl -s https://api.ipify.org')).out;
  }, 240_000);

  afterAll(async () => {
    relay?.kill('SIGINT');
    await sandbox?.kill().catch(() => undefined);
    await server?.close();
    await store?.close();
    if (previousHost === undefined) delete process.env.KARMAX_HOST; else process.env.KARMAX_HOST = previousHost;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('the site sees the relay’s IP, not the task computer’s; the relay shows which task reached which host', async () => {
    expect(sandboxIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(sandboxIp).not.toBe(relayIp);
    const through = await sh(`curl -s ${SOCKS} https://api.ipify.org`);
    console.log(`[relay-live] this machine (relay) ${relayIp}; E2B task computer ${sandboxIp}; site saw ${through.out} through the relay`);
    expect(through.out).toBe(relayIp);
    await until(() => relayLog.includes(`#${taskNum}  api.ipify.org`), 10_000, 'the relay log line');
  });

  it('TLS stays end to end: the browser’s TLS meets the site’s own certificate, the same one it sees directly', async () => {
    await sandbox!.files.write(`${REMOTE}/cert.mjs`, `
import net from 'node:net'; import tls from 'node:tls';
const [host, via] = process.argv.slice(2);
const socket = await new Promise((resolve, reject) => {
  if (via !== 'relay') return resolve(net.connect(443, host).once('connect', function () { resolve(this); }));
  const s = net.connect(${PROXY_PORT}, '127.0.0.1'); let stage = 0;
  s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
  s.on('data', function onData(d) {
    if (stage === 0) { stage = 1; const n = Buffer.from(host); s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, n.length]), n, Buffer.from([1, 187])])); return; }
    s.off('data', onData); d[1] === 0 ? resolve(s) : reject(new Error('socks ' + d[1]));
  });
});
const t = tls.connect({ socket, servername: host }, () => { const c = t.getPeerCertificate(); console.log(JSON.stringify({ authorized: t.authorized, fp: c.fingerprint256, subject: c.subject?.CN })); t.end(); });
`);
    const direct = JSON.parse((await sh(`${NODE} ${REMOTE}/cert.mjs www.wikipedia.org direct`)).out);
    const relayed = JSON.parse((await sh(`${NODE} ${REMOTE}/cert.mjs www.wikipedia.org relay`)).out);
    console.log(`[relay-live] certificate of www.wikipedia.org: direct ${direct.fp.slice(0, 23)}…, through the relay ${relayed.fp.slice(0, 23)}… (${relayed.subject})`);
    expect(relayed).toEqual(direct);
    expect(relayed.authorized).toBe(true);
  });

  it('a public name resolving to a private address is refused by the relay; the task falls back to its own connection', async () => {
    // 127.0.0.1.nip.io resolves, in public DNS, to 127.0.0.1: the person's own machine.
    await sh(`curl -s -m 10 -o /dev/null ${SOCKS} http://127.0.0.1.nip.io/`);
    await until(() => /127\.0\.0\.1\.nip\.io {2}refused: .*private network/.test(relayLog), 10_000, 'the refusal in the relay log');
    const notes = JSON.parse((await sh(`curl -s http://127.0.0.1:${PROXY_PORT}/notes`)).out).notes.map((n: { text: string }) => n.text).join('\n');
    expect(notes).toMatch(/nip\.io loaded through the task’s own connection, not the person’s computer: .*private network/);
  });

  it('the real browser, as a task’s agent drives it: pages load through the relay, and a blocked site switches by itself', async () => {
    const baked = (await sh('test -x /opt/karmax/bin/chrome-devtools-mcp && ls /opt/karmax/browsers')).code === 0;
    if (!baked) { console.log('[relay-live] template without tavya’s browser: skipped the browser part'); return; }
    await writeSession('blocked');
    await sandbox!.files.write(`${REMOTE}/drive.mjs`, `
import { spawn } from 'node:child_process'; import readline from 'node:readline'; import { createRequire } from 'node:module'; import path from 'node:path';
process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/karmax/browsers';
// As tavya runs the browser tools: its own Node first on PATH (remote-process.ts browserServers).
process.env.PATH = path.dirname(process.execPath) + ':' + process.env.PATH;
const chrome = createRequire('/opt/karmax/browser/node_modules/')('playwright').chromium.executablePath();
const child = spawn(process.execPath, ['${REMOTE}/chrome-cdp-launcher.mjs'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env,
  PLAYWRIGHT_BROWSERS_PATH: '/opt/karmax/browsers', KARMAX_CDP_MCP_BIN: '/opt/karmax/bin/chrome-devtools-mcp', KARMAX_CDP_CHROME: chrome,
  KARMAX_CDP_PORT: '9222', KARMAX_CDP_NO_SANDBOX: '1', KARMAX_CDP_SET_OVERCOMMIT: '1', KARMAX_CDP_KEEP_ALIVE: '0',
  KARMAX_RELAY_PROXY: '${REMOTE}/world-proxy.mjs', KARMAX_RELAY_SESSION: '${REMOTE}/session.json', KARMAX_RELAY_PORT: '${PROXY_PORT}' } });
const answers = new Map(); let id = 0;
readline.createInterface({ input: child.stdout }).on('line', (l) => { try { const m = JSON.parse(l); answers.get(m.id)?.(m); } catch {} });
const rpc = (method, params) => new Promise((r) => { const i = ++id; answers.set(i, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\\n'); });
const text = (m) => (m.result?.content ?? []).map((c) => c.text).join('\\n');
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
const out = { tool: tools.includes('use_person_computer') };
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const body = async () => /[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+/.exec(text(await call('evaluate_script', { function: '() => document.body.innerText' })))?.[0] ?? '';
await call('navigate_page', { type: 'url', url: 'https://api.ipify.org/' });
out.before = await body();
out.route = text(await call('use_person_computer', { site: 'api.ipify.org' }));
await call('navigate_page', { type: 'url', url: 'https://api.ipify.org/' });
out.after = await body();
// A site that answers 403: the launcher sees it, routes it through the relay and reloads; the next call says so.
const blocked = await call('navigate_page', { type: 'url', url: 'https://httpbin.org/status/403' });
await new Promise((r) => setTimeout(r, 4000));
out.blocked = text(blocked) + '\\n' + text(await call('list_pages', {}));
console.log(JSON.stringify(out)); child.kill(); process.exit(0);
`);
    const ran = await sh(`${NODE} ${REMOTE}/drive.mjs`, 180_000);
    const out = JSON.parse(ran.out.split('\n').filter((line) => line.startsWith('{')).at(-1) ?? '{}');
    if (!out.before) console.log('[relay-live] browser driver:', ran.code, ran.out.slice(-1500), ran.err.slice(-3000));
    console.log(`[relay-live] browser: before routing the page said ${out.before?.trim()}, after ${out.after?.trim()}`);
    expect(out.tool).toBe(true);
    expect(out.before.trim()).toBe(sandboxIp);
    expect(out.route).toMatch(/ipify\.org now loads through “live laptop”: the site sees their home connection/);
    expect(out.after.trim()).toBe(relayIp);
    expect(out.blocked).toMatch(/httpbin\.org turned the task’s computer away \(403\), so it now loads through “live laptop”/);
    await until(() => relayLog.includes(`#${taskNum}  httpbin.org`), 10_000, 'httpbin.org in the relay log')
      .catch(async (error) => { console.log('[relay-live] relay log:\n' + relayLog + '\nproxy:', JSON.stringify(await status()), (await sh(`cat ${REMOTE}/proxy.log`)).out, ran.err.slice(-2000)); throw error; });
  }, 240_000);

  it('adds this much latency (printed), and stopping the relay sends the task back to its own connection at once', async () => {
    await writeSession('always');
    await until(async () => (await status()).relay?.state === 'online', 20_000, 'online again');
    const sample = async (via: string) => {
      const times: number[] = [];
      for (let i = 0; i < 15; i++) {
        const r = await sh(`curl -s -o /dev/null ${via} -w '%{time_appconnect} %{time_total}' https://www.google.com/generate_204`);
        const [, total] = r.out.split(' ').map(Number);
        if (total) times.push(total * 1000);
      }
      return median(times);
    };
    const direct = await sample('');
    const relayed = await sample(SOCKS);
    const gatewayRtt = median(await Promise.all(Array.from({ length: 5 }, async () => {
      const r = await sh(`curl -s -o /dev/null -w '%{time_total}' ${gatewayUrl}/api/health/live`); return Number(r.out) * 1000; })));
    console.log(`[relay-live] https://www.google.com/generate_204 from the E2B task computer, median of 15 new connections: direct ${direct.toFixed(0)} ms, through the relay ${relayed.toFixed(0)} ms (+${(relayed - direct).toFixed(0)} ms); one HTTPS request to the gateway ${gatewayRtt.toFixed(0)} ms`);
    expect(relayed).toBeGreaterThan(0);

    const stopped = Date.now();
    relay!.kill('SIGINT');
    await until(async () => (await status()).relay?.state !== 'online', 15_000, 'the proxy to hear the relay stopped');
    const heard = Date.now() - stopped;
    const after = await sh(`curl -s ${SOCKS} https://api.ipify.org`);
    console.log(`[relay-live] relay stopped: the task computer knew in ${heard} ms (including one E2B command round trip); its next request came from ${after.out}`);
    expect(after.out).toBe(sandboxIp);
    expect(relayLog).toContain('Stopped. Tasks browse through their own computers again.');
  }, 180_000);
});
