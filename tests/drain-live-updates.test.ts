/**
 * Live updates from a draining app (wiki planned/deploy-drain, features/live-updates):
 * at a deploy the old app keeps running its agent turns while every browser
 * moves to the new one. What such a turn does must reach those browsers live:
 * its steps and messages (durable events, which every gateway's stream reads
 * from the database), and its Status card updates, which record no event: the
 * gateway that served the write says so in a change notice, and the notice
 * relay carries it to the other gateway's sockets.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import type { Store } from '../src/store/db.js';
import { paths } from '../src/config/paths.js';
import { foreignProcessesLive, probeForeignAnchors, resetProcessLivenessForTests } from '../src/util/process-liveness.js';
import { storeBackends } from './helpers/store-backends.js';

let port = 47_310;
/** One app's gateway on the shared store (its own bus, notices and relay, as a separate process has). */
async function app(store: Store, tokens: TokenAuthority, options: { beside?: () => boolean; ready?: () => boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-live-'));
  fs.writeFileSync(path.join(home, 'index.html'), '<!doctype html><title>tavya</title>');
  const gateway = await Gateway.create({ store, tokens, bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    client: {} as any, api: new KarmaxApi({ store, tokens, client: {} as any, taskQueue: 'test' }), taskQueue: 'test', staticDir: home,
    agentInfo: { provider: 'mock', reason: 'test' }, worlds: new WorldRegistry(), shareChangeNotices: true,
    besideAnotherApp: options.beside ?? (() => true), ...(options.ready ? { runtimeReady: options.ready } : {}) });
  const running = await gateway.listen(port);
  port = running.port + 1;
  return { gateway, base: running.internalUrl, async close() { await running.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

describe.each(storeBackends)('a draining app\'s turn, watched on the new app ($name)', ({ open }) => {
  it('reaches the new app\'s browsers live: its step, its message and its Status update', async () => {
    const store = await open();
    const tokens = new TokenAuthority(store);
    const draining = await app(store, tokens);
    const serving = await app(store, tokens);
    const sockets: WebSocket[] = [];
    try {
      const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'ana' });
      const project = await store.createProject('App', {}, organization.id);
      const task = await store.createTask({ projectId: project.id, title: 'Ship it', workflow: 'just-do', workflowVersion: '1.0.0',
        params: {} as any, createdBy: { kind: 'user', userId: 'ana' } });
      const { token, record } = await tokens.mintPrincipal('user:ana', ['*'], undefined, 3_600_000, organization.id);
      await store.putScopedToken(crypto.createHash('sha256').update(token).digest('hex'), record.id, { ...record,
        actor: { kind: 'autonomous', principal: 'user:ana' }, humanSubject: { kind: 'user', userId: 'ana', presence: 'delegated' } } as any,
      record.expiresAt);

      // Ana's browser is on the new app, as every browser is after the hand-off.
      const ws = new WebSocket(`${serving.base.replace('http:', 'ws:')}/ws`, { headers: { authorization: `Bearer ${token}` } });
      sockets.push(ws);
      const heard: any[] = [];
      ws.on('message', (data) => { const message = JSON.parse(String(data)); if (!['pong', 'timing.setting', 'hello'].includes(message.type)) heard.push(message); });
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      await new Promise<void>((resolve) => {
        const ping = setInterval(() => ws.send('{"type":"ping"}'), 20);
        ws.on('message', function pong(data) { if (String(data).includes('pong')) { clearInterval(ping); ws.off('message', pong); resolve(); } });
      });

      // The draining app's turn: a step and a message, written by its worker as events…
      await store.appendEvent({ taskId: task.id, type: 'agent.activity', ts: Date.now(),
        payload: { id: 'step-1', kind: 'command', phase: 'done', title: 'npm test', role: 'do' } });
      await store.appendEvent({ taskId: task.id, type: 'conversation.message', ts: Date.now(),
        payload: { message: { id: 'm-drain', role: 'agent', text: 'Tests pass.', ts: Date.now() } } });
      // …and a Status update, through its own gateway (a tool call served by the old app).
      const status = await fetch(`${draining.base}/api/tasks/${task.id}/status/now`, { method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Running the tests' }) });
      expect(status.status).toBe(200);

      const types = () => heard.map((message) => message.type === 'changed' ? `changed:${message.area}:${message.taskId}` : message.event?.type ?? message.type);
      await expect.poll(types, { timeout: 5_000 }).toEqual(expect.arrayContaining(['agent.activity', 'conversation.message', `changed:task:${task.id}`]));
    } finally {
      for (const ws of sockets) ws.terminate();
      await draining.close();
      await serving.close();
      await store.close();
    }
  }, 30_000);
});

/** Calls the relay makes to the store, counted. */
function counted(store: Store) {
  const calls = { append: 0, latest: 0, after: 0, prune: 0 };
  const wrap = <K extends 'appendChangeNotice' | 'latestChangeNoticeSeq' | 'changeNoticesAfter' | 'pruneChangeNotices'>(name: K, key: keyof typeof calls) => {
    const original = (store[name] as (...args: any[]) => any).bind(store);
    (store as any)[name] = (...args: any[]) => { calls[key]++; return original(...args); };
  };
  wrap('appendChangeNotice', 'append'); wrap('latestChangeNoticeSeq', 'latest'); wrap('changeNoticesAfter', 'after'); wrap('pruneChangeNotices', 'prune');
  return calls;
}

describe.each(storeBackends)('one app alone ($name)', ({ open }) => {
  it('relays no change notice: no write, no read of change_notices, until another app runs beside it', async () => {
    const store = await open();
    const tokens = new TokenAuthority(store);
    const calls = counted(store);
    let beside = false;
    const only = await app(store, tokens, { beside: () => beside });
    try {
      const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'ana' });
      const project = await store.createProject('App', {}, organization.id);
      const task = await store.createTask({ projectId: project.id, title: 'Ship it', workflow: 'just-do', workflowVersion: '1.0.0',
        params: {} as any, createdBy: { kind: 'user', userId: 'ana' } });
      const { token, record } = await tokens.mintPrincipal('user:ana', ['*'], undefined, 3_600_000, organization.id);
      await store.putScopedToken(crypto.createHash('sha256').update(token).digest('hex'), record.id, { ...record,
        actor: { kind: 'autonomous', principal: 'user:ana' }, humanSubject: { kind: 'user', userId: 'ana', presence: 'delegated' } } as any,
      record.expiresAt);
      const write = async (text: string) => expect((await fetch(`${only.base}/api/tasks/${task.id}/status/now`, { method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).status).toBe(200);
      for (let i = 0; i < 5; i++) await write(`step ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 1_500)); // three of the relay's passes
      expect(calls).toEqual({ append: 0, latest: 0, after: 0, prune: 0 });
      expect(await store.latestChangeNoticeSeq()).toBe(0);
      // A drain begins: from now on it shares what it writes and reads the other's.
      beside = true;
      await expect.poll(() => calls.after, { timeout: 5_000 }).toBeGreaterThan(0);
      await write('beside another');
      await expect.poll(() => store.latestChangeNoticeSeq(), { timeout: 5_000 }).toBeGreaterThan(0);
    } finally { await only.close(); await store.close(); }
  }, 30_000);
});

describe.each(storeBackends)('what the edge\'s health check hears ($name)', ({ open }) => {
  it('one app alone serves while it boots, as before the drain; beside another only once ready, and not after its hand-off', async () => {
    const store = await open();
    const tokens = new TokenAuthority(store);
    let ready = false;
    let beside = false;
    const one = await app(store, tokens, { beside: () => beside, ready: () => ready });
    const serving = async () => (await fetch(`${one.base}/api/health/serving`)).status;
    try {
      // Alone and booting: the edge sends it everything, and it answers as it always did.
      expect(await serving()).toBe(200);
      expect((await fetch(`${one.base}/`)).status).toBe(200);
      expect((await fetch(`${one.base}/api/meta`)).status).toBe(503);
      // Booting beside a draining app: the edge keeps sending requests to that one.
      beside = true;
      expect(await serving()).toBe(503);
      ready = true;
      expect(await serving()).toBe(200);
      // Its own drain handed off to a new release: no more requests.
      one.gateway.handOff();
      expect(await serving()).toBe(503);
      beside = false;
      expect(await serving()).toBe(503);
    } finally { await one.close(); await store.close(); }
  }, 30_000);
});

describe.each(storeBackends)('a lone app replaced in place ($name)', ({ open }) => {
  it('answers the edge\'s first check 200, not 503 from its predecessor\'s stale anchor', async () => {
    const store = await open();
    const tokens = new TokenAuthority(store);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-stale-anchor-'));
    const live = path.join(paths(home).state, 'instances', 'live');
    fs.mkdirSync(live, { recursive: true });
    // The previous container's anchor: another pid namespace, its process gone, so nothing holds its lock.
    const stale = (pid: number) => { const file = path.join(live, `1-${pid}-77.lock`); fs.writeFileSync(file, ''); return file; };
    resetProcessLivenessForTests();
    let one: Awaited<ReturnType<typeof app>> | undefined;
    try {
      // As main.ts boots: probe before listening.
      const first = stale(424_242);
      await probeForeignAnchors(home);
      expect(fs.existsSync(first)).toBe(false);
      one = await app(store, tokens, { beside: () => foreignProcessesLive(home), ready: () => false });
      expect((await fetch(`${one.base}/api/health/serving`)).status).toBe(200);
      // Unprobed, the same anchor would count as a live app beside it: the hazard the order avoids.
      stale(424_243);
      expect((await fetch(`${one.base}/api/health/serving`)).status).toBe(503);
    } finally { await one?.close(); await store.close(); resetProcessLivenessForTests(); fs.rmSync(home, { recursive: true, force: true }); }
  }, 30_000);

  it('main.ts probes other containers\' anchors before its gateway listens', () => {
    const main = fs.readFileSync(path.join(import.meta.dirname, '../src/main.ts'), 'utf8');
    const probe = main.indexOf('await probeForeignAnchors();');
    expect(probe).toBeGreaterThan(0);
    expect(probe).toBeLessThan(main.indexOf('await gateway.listen('));
  });
});
