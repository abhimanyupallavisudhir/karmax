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
import { storeBackends } from './helpers/store-backends.js';

let port = 47_310;
/** One app's gateway on the shared store (its own bus, notices and relay, as a separate process has). */
async function app(store: Store, tokens: TokenAuthority) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-drain-live-'));
  const gateway = await Gateway.create({ store, tokens, bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
    client: {} as any, api: new KarmaxApi({ store, tokens, client: {} as any, taskQueue: 'test' }), taskQueue: 'test', staticDir: home,
    agentInfo: { provider: 'mock', reason: 'test' }, worlds: new WorldRegistry(), shareChangeNotices: true });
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
