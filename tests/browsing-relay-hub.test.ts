/**
 * Route browsing through a person's computer (wiki features/browsing-relay),
 * end to end on loopback: a real relay (startRelay), the gateway's hub over
 * real WebSockets, and the real proxy a task's computer runs (SOCKS5), reaching
 * a test site (site.test, on 127.0.0.1) that answers with the address it was
 * reached from. The relay dials from 127.0.0.2 and the task's computer from
 * 127.0.0.1, so the site tells which way each request came. The relay may
 * reach site.test here only because the test allows exactly that LAN host —
 * the same explicit opt-in a person uses — and every other private address
 * stays refused.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { startRelay } from '../src/relay/tunnel.mjs';
import { createProxy } from '../src/relay/world-proxy.mjs';
import { RelayHub } from '../src/gateway/relay-hub.js';
import { DEFAULT_SHARING } from '../src/domain/personal-items.js';

let cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; ports.length = 0; });

function fakeStore(opts: { people?: Record<string, string>; members?: string[]; tasks?: Record<string, { person?: string; num: number }> } = {}) {
  const kv = new Map<string, string>();
  const people = opts.people ?? { ada: 'Ada', bob: 'Bob' };
  const members = new Set(opts.members ?? Object.keys(people));
  const tasks = opts.tasks ?? { t1: { person: 'ada', num: 1 }, t2: { person: 'bob', num: 2 } };
  return {
    kv,
    kvGet: async (k: string) => kv.get(k),
    kvSet: async (k: string, v: string) => { kv.set(k, v); },
    kvDelete: async (k: string) => { kv.delete(k); },
    kvEntries: async (prefix: string) => [...kv.entries()].filter(([k]) => k.startsWith(prefix)).sort().map(([key, value]) => ({ key, value })),
    getTask: async (id: string) => tasks[id] ? { id, num: tasks[id]!.num, title: `Task ${id}`, projectId: 'p1' } as any : undefined,
    getProject: async () => ({ id: 'p1', organizationId: 'o1' }) as any,
    getOrganization: async () => ({ id: 'o1', name: 'Acme' }) as any,
    taskPersonUserId: async (id: string) => tasks[id]?.person,
    userDisplayName: async (id: string) => people[id],
    hasOrganizationMembershipAsync: async (_org: string, userId: string) => members.has(userId),
  };
}

/** The hub behind a WebSocket server, admitting `/ws/relay?user=<id>` and `/ws/relay/task` with a bearer `task:<id>`. */
async function hubServer(store: ReturnType<typeof fakeStore>) {
  const hub = new RelayHub({ store: store as any, tokens: { verify: async (token: string) => token.startsWith('task:') && !revoked.has(token)
    ? { taskId: token.slice(5), kind: 'agent' } as any : undefined }, recheckMs: 200 });
  const revoked = new Set<string>();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, 'http://x');
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (url.pathname === '/ws/relay') hub.acceptRelay(ws, url.searchParams.get('user')!);
      else void hub.acceptTask(ws, String(req.headers.authorization).slice(7), String(req.headers.authorization).slice(12));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  cleanup.push(async () => { await hub.close(); for (const ws of wss.clients) ws.terminate(); await new Promise((r) => server.close(r)); });
  return { hub, url, revoked };
}

/** A site that says which address it was reached from. */
async function site() {
  const server = http.createServer((req, res) => { res.end(JSON.stringify({ from: req.socket.remoteAddress, path: req.url })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((r) => server.close(r)));
  ports.push((server.address() as net.AddressInfo).port);
  return (server.address() as net.AddressInfo).port;
}

const SITE = 'site.test';
const lookup = async (host: string) => host === SITE ? [{ address: '127.0.0.1', family: 4 }] : Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }));

/** Ports of site.test the relay may reach (its person's LAN exception, one host and port each). */
const ports: number[] = [];

function relay(url: string, user: string, extra: Partial<Parameters<typeof startRelay>[0]> = {}) {
  const events: any[] = [];
  const handle = startRelay({ url: `${url.replace('http', 'ws')}/ws/relay?user=${user}`, headers: async () => ({}), label: `${user}’s laptop`,
    lan: ports.map((port) => `${SITE}:${port}`), lookup, connect: (address, port) => net.connect({ host: address, port, localAddress: '127.0.0.2' }),
    onEvent: (event) => events.push(event), ...extra });
  cleanup.push(() => handle.stop());
  return { handle, events };
}

async function proxy(url: string, taskId: string, mode: 'off' | 'blocked' | 'always') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-proxy-'));
  const sessionFile = path.join(dir, 'session.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ gateway: url, token: `task:${taskId}`, mode, taskId }));
  const p = createProxy({ port: 0, sessionFile, connect: (host, port) => net.connect({ host: host === SITE ? '127.0.0.1' : host, port }) });
  const port = await p.listen();
  cleanup.push(() => { p.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const notes = async () => ((await (await fetch(`http://127.0.0.1:${port}/notes`)).json()) as { notes: Array<{ text: string }> }).notes.map((n) => n.text);
  return { p, port, sessionFile, notes };
}

/** A connection through a SOCKS5 proxy to a host name, once it is up. */
async function socksOpen(proxyPort: number, host: string, port: number): Promise<net.Socket> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  socket.on('error', () => {});
  cleanup.push(() => socket.destroy());
  await new Promise((r) => socket.once('connect', r));
  socket.write(Buffer.from([5, 1, 0]));
  await new Promise((r) => socket.once('data', r));
  const name = Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
  await new Promise((r) => socket.once('data', r));
  return socket;
}

/** GET http://host:port/path through a SOCKS5 proxy, as a browser would. */
function socksGet(proxyPort: number, host: string, port: number, pathname = '/'): Promise<{ status: number; body: string } | { socksError: number }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let stage = 0;
    let buffer = Buffer.alloc(0);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 2) {
        buffer = buffer.subarray(2);
        stage = 1;
        const name = Buffer.from(host);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
      }
      if (stage === 1 && buffer.length >= 10) {
        if (buffer[1] !== 0) { socket.destroy(); resolve({ socksError: buffer[1]! }); return; }
        buffer = buffer.subarray(10);
        stage = 2;
        socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('end', () => {
      const text = buffer.toString();
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0), body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n') });
    });
    socket.on('error', reject);
  });
}

const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out waiting');
};
const from = (answer: Awaited<ReturnType<typeof socksGet>>) => 'body' in answer ? JSON.parse(answer.body).from : `socks error ${answer.socksError}`;

describe('browsing through a person’s computer', () => {
  it('Always: the site sees the relay’s address, and the owner’s log names the task and host only', async () => {
    const store = fakeStore();
    const { url, hub } = await hubServer(store);
    const sitePort = await site();
    const { handle, events } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const { port, p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    const answer = await socksGet(port, SITE, sitePort, '/secret/path?q=1');
    expect(from(answer)).toBe('127.0.0.2');
    // The relay showed its person which task reached which host — no path.
    await until(() => events.some((e) => e.type === 'close'));
    const closed = events.find((e) => e.type === 'close');
    expect(closed).toMatchObject({ host: SITE, port: sitePort, task: { id: 't1', num: 1 }, outcome: 'done' });
    expect(JSON.stringify(events)).not.toContain('secret');
    await hub.flush();
    const rows = [...store.kv.entries()].filter(([k]) => k.startsWith('relay:log:ada:')).map(([, v]) => JSON.parse(v));
    expect(rows).toEqual([expect.objectContaining({ taskId: 't1', taskNum: 1, host: SITE, connections: 1 })]);
    expect(rows[0].bytes).toBeGreaterThan(100);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('Off and When blocked: straight out from the task’s own computer until a site is routed', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const off = await proxy(url, 't1', 'off');
    expect(from(await socksGet(off.port, SITE, sitePort))).toBe('127.0.0.1');
    const blocked = await proxy(url, 't1', 'blocked');
    await until(() => blocked.p.status().relay.state === 'online');
    expect(from(await socksGet(blocked.port, SITE, sitePort))).toBe('127.0.0.1');
    expect(from(await socksGet(blocked.port, 'localhost', sitePort))).toBe('127.0.0.1');
    // The task's own machine never goes through the relay, even routed.
    expect(blocked.p.route('localhost', 'relay').ok).toBe(false);
    // A site the launcher saw turn the browser away is routed; it then reaches the site from the relay.
    const report = await (await fetch(`http://127.0.0.1:${blocked.port}/blocked`, { method: 'POST', body: JSON.stringify({ host: 'relay-test.example', status: 403 }) })).json();
    expect(report).toMatchObject({ retry: true, site: 'relay-test.example' });
    expect(await blocked.notes()).toEqual([expect.stringContaining('relay-test.example turned the task’s computer away (403)')]);
    // The agent's own ask routes a site too.
    expect(blocked.p.route(`http://${SITE}:${sitePort}/x`, 'relay')).toMatchObject({ ok: true, site: SITE });
    expect(from(await socksGet(blocked.port, SITE, sitePort))).toBe('127.0.0.2');
    // Switching a site closes its open connections going the other way (a browser would keep reusing them).
    const pooled = await socksOpen(blocked.port, SITE, sitePort);
    const pooledClosed = new Promise((resolve) => pooled.once('close', resolve));
    expect(blocked.p.route(SITE, 'direct')).toMatchObject({ ok: true });
    await pooledClosed;
    expect(from(await socksGet(blocked.port, SITE, sitePort))).toBe('127.0.0.1');
  });

  it('pausing the relay stops routing at once: open connections end, new ones go straight out, and the agent is told', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    // A site that keeps a connection open.
    const holding = net.createServer((socket) => socket.on('data', () => socket.write('tick')));
    await new Promise<void>((r) => holding.listen(0, '127.0.0.1', r));
    cleanup.push(() => holding.close());
    ports.push((holding.address() as net.AddressInfo).port);
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    const held = await socksOpen(port, SITE, (holding.address() as net.AddressInfo).port);
    const closed = new Promise((resolve) => held.on('close', resolve));
    await until(() => handle.status().active === 1);
    const stoppedAt = Date.now();
    handle.stop();
    await closed;
    expect(Date.now() - stoppedAt).toBeLessThan(1000);
    await until(() => p.status().relay.state !== 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    expect((await notes()).join('\n')).toMatch(/through the task’s own connection/);
  });

  it('the relay refuses the person’s own network, and the task falls back to its own connection', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    // No LAN exception: site.test is on the person's own machine (127.0.0.1).
    const { handle, events } = relay(url, 'ada', { lan: [] });
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    expect(events.find((e) => e.type === 'close')).toMatchObject({ host: SITE, outcome: 'refused' });
    expect((await notes()).join('\n')).toMatch(/private network/);
  });

  it('serves only its owner’s tasks; another person’s task falls back until the owner allows it', async () => {
    const store = fakeStore();
    const { url, hub } = await hubServer(store);
    const sitePort = await site();
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const bobs = await proxy(url, 't2', 'always');
    // Bob has no relay of his own (offline); Ada's is one he may ask for.
    await until(() => bobs.p.status().relay.state === 'offline');
    expect(bobs.p.status().relay).toMatchObject({ state: 'offline', others: [{ userId: 'ada', name: 'Ada' }] });
    expect(from(await socksGet(bobs.port, SITE, sitePort))).toBe('127.0.0.1');
    // Ada allows Bob's task #2 (the request flow's grant).
    store.kv.set('relay:grant:t2', JSON.stringify({ owner: 'ada', by: 'user:ada', at: Date.now() }));
    await hub.recheckAll('t2');
    await until(() => bobs.p.status().relay.state === 'online');
    expect(bobs.p.status().relay).toMatchObject({ owner: 'Ada' });
    expect(from(await socksGet(bobs.port, SITE, sitePort))).toBe('127.0.0.2');
    // A private relay is not shown to others, and no grant reaches it.
    store.kv.set('relay:settings:ada', JSON.stringify({ sharing: { ...DEFAULT_SHARING, visibility: 'private' } }));
    await hub.recheckAll();
    await until(() => bobs.p.status().relay.state !== 'online');
    expect(bobs.p.status().relay.others ?? []).toEqual([]);
  });

  it('an organization that turned relays off gets none, and an ended turn’s session is refused', async () => {
    const store = fakeStore();
    const { url, hub, revoked } = await hubServer(store);
    const { handle } = relay(url, 'ada');
    await until(() => handle.status().status === 'online');
    const { p } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    store.kv.set('relay:org-off:o1', '1');
    await hub.recheckAll();
    await until(() => p.status().relay.state === 'disabled');
    expect(p.status().relay.message).toBe('Acme turned off browsing through people’s computers.');
    revoked.add('task:t1');
    await until(() => p.status().relay.state === 'unavailable', 2000);
  });

  it('one computer at a time: a second relay of the same person replaces the first', async () => {
    const store = fakeStore();
    const { url, hub } = await hubServer(store);
    const first = relay(url, 'ada');
    await until(() => first.handle.status().status === 'online');
    const second = relay(url, 'ada', { label: 'Ada’s desktop' });
    await until(() => second.handle.status().status === 'online');
    await until(() => first.handle.status().status === 'replaced');
    expect(first.handle.status().detail).toBe('“Ada’s desktop” now carries your agents’ browsing.');
    expect(hub.relayStatus('ada')).toMatchObject({ online: true, label: 'Ada’s desktop' });
  });

  it('caps: connections beyond the relay’s limit are refused and go straight out', async () => {
    const store = fakeStore();
    const { url } = await hubServer(store);
    const sitePort = await site();
    const holding = net.createServer(() => {});
    await new Promise<void>((r) => holding.listen(0, '127.0.0.1', r));
    cleanup.push(() => holding.close());
    ports.push((holding.address() as net.AddressInfo).port);
    const { handle } = relay(url, 'ada', { caps: { maxConnections: 1 } });
    await until(() => handle.status().status === 'online');
    const { port, p, notes } = await proxy(url, 't1', 'always');
    await until(() => p.status().relay.state === 'online');
    await socksOpen(port, SITE, (holding.address() as net.AddressInfo).port);
    await until(() => handle.status().active === 1);
    expect(from(await socksGet(port, SITE, sitePort))).toBe('127.0.0.1');
    expect((await notes()).join('\n')).toMatch(/limit of 1 connections/);
  });
});
