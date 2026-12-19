import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { EXPLANATIONS_ENABLED } from '../src/config/features.js';
// Keep the real explanation client: with isolate:false, a module mock cannot
// replace the client captured by a Gateway imported by an earlier test file.
// A wait is the agent's own message (#1592): it is explained as that message,
// and an explanation of the wait itself (`input-request:…`, with its text kept
// as sourceRequest) is no longer made or stored (#1623).
describe('explanations of a wait', () => {
  let home: string;
  let store: Store;
  let base: string;
  let token: string;
  let taskId: string;
  let view: any;
  let close: () => Promise<void>;
  let modelServer: http.Server;
  const modelRequests: any[] = [];
  const sourceKey = 'input-request:1710000010000';
  const post = (body: object) => fetch(`${base}/api/tasks/${taskId}/explanations`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-input-explanation-'));
    store = (await Store.create(':memory:'));
    const project = (await store.createProject('Input explanations'));
    modelServer = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      modelRequests.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Pick where to publish.' } }] }));
    });
    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
    const address = modelServer.address() as { port: number };
    (await store.setSettings(project.id, 'explanation', { endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions` }));
    taskId = (await store.createTask({ projectId: project.id, title: 'Choose a target',
      workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'Publish my update' } })).id;
    view = { status: 'waiting', updatedAt: 1710000010000,
      waitingFor: { kind: 'human', detail: 'Choose a deployment target.' },
      actions: [{ name: 'followUp', roles: ['do'], enabled: true }] };
    const gateway = (await Gateway.create({ store, bus: new KarmaxBus(), tokens: new TokenAuthority(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), client: {} as any,
      api: { taskConversation: async () => ({ messages: [{ id: 'u1', role: 'user', text: 'Publish my update', ts: 1 },
        { id: 'a1', role: 'agent', text: 'Choose a deployment target.', ts: 2 }] }),
        getTaskView: async () => view } as any,
      taskQueue: 'test', staticDir: home, worlds: new WorldRegistry(),
      agentInfo: { provider: 'mock', reason: 'test' },
    } as any));
    vi.spyOn(gateway as any, 'explanationApiKey').mockReturnValue('test-only-key');
    const running = await gateway.listen(await findFreePortFrom(48_400));
    base = running.url;
    close = running.close;
    token = (await (await fetch(`${base}/api/session`)).json() as any).token;
  });

  afterAll(async () => {
    await close?.();
    if (modelServer) await new Promise<void>((resolve, reject) => modelServer.close((error) => error ? reject(error) : resolve()));
    vi.restoreAllMocks();
    (await store?.close());
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('refuses to explain a wait and stores nothing, whatever it is sent', async () => {
    for (const body of [
      { role: 'do', sourceKey, inputRequest: view.waitingFor.detail },
      { role: 'do', sourceKey, inputRequest: view.waitingFor.detail, sourceRequest: { text: 'Injected', ts: 1 } },
    ]) expect((await post(body)).status).toBe(404);
    expect(modelRequests).toHaveLength(0);
    expect(await store.eventsOfType(taskId, 'conversation.explanation')).toEqual([]);
  });

  it.skipIf(!EXPLANATIONS_ENABLED)('explains the agent message that asks, without a sourceRequest', async () => {
    const response = await post({ role: 'do', sourceKey: 'message:a1', sourceRequest: { text: 'Injected', ts: 1 } });
    expect(response.status).toBe(200);
    const event = await response.json() as any;
    expect(event.payload).toMatchObject({ sourceKey: 'message:a1', text: 'Pick where to publish.' });
    expect(event.payload).not.toHaveProperty('sourceRequest');
    expect(modelRequests[0].body.messages[1].content).toContain('Choose a deployment target.');
  });
});
