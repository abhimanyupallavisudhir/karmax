/**
 * MCP elicitation through the gateway's routes (wiki features/mcp-elicitation):
 * an agent's app call waits on a card in its task; the account's owner answers
 * it from their session — the agent's own token cannot — and it reaches their
 * For me and the task's "You" items like every request of people.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections } from '../src/integrations/service-connections.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { ELICITING_URL, startElicitingServer } from './helpers/eliciting-mcp-http.js';

describe('an app server\'s question, through the gateway', () => {
  let store: Store, tokens: TokenAuthority, home: string, base: string, close: () => Promise<void>;
  let org: string, project: string, taskId: string, agent: string, mcp: Awaited<ReturnType<typeof startElicitingServer>>;
  const signal = vi.fn(async () => {});
  const request = (p: string, options: { method?: string; body?: unknown; token?: string; user?: string } = {}) =>
    fetch(base + p, { method: options.method ?? 'GET', headers: { 'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : { cookie: `test-user=${options.user ?? 'alice'}` }) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'elicitation-gateway-'));
    store = await Store.create(':memory:'); tokens = new TokenAuthority();
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    taskId = (await store.createTask({ projectId: project, title: 'Filter mail', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'Filter mail' }, createdBy: { kind: 'user', userId: 'alice' } })).id;
    agent = (await tokens.mint({ taskId, profileId: 'developer', role: 'do', principal: 'user:alice', projectId: project, organizationId: org,
      ceiling: ['task:read', 'task:edit', 'credential:read', 'connection:use'], grantorCaps: ['task:read', 'task:edit', 'credential:read', 'connection:use'] })).token;
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    await store.kvSet('service-connection:conn_gmail', JSON.stringify({ id: 'conn_gmail', organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    const client = { workflow: { getHandle: () => ({ signal, query: async () => ({ status: 'waiting', stage: 'do' }) }) } } as any;
    const worlds = new WorldRegistry();
    const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', contentDir: home });
    const gateway = await Gateway.create({ store, tokens, api, client, worlds, broker, serviceConnections: new ServiceConnections(store, broker, () => { throw new Error('Composio used'); }),
      bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'test' },
      identity: { sessionActive: async (id: string, userId: string) => id === userId, connectOrganizationNames: () => {}, listUsers: () => [], session: async (headers: Headers) => {
        const user = headers.get('cookie')?.split('=')[1];
        return user ? { user: { id: user, name: user, email: `${user}@test.invalid` }, session: { id: user } } : undefined;
      } } as any,
      authorization: { capabilitiesAsync: async (principal: string) => principal === 'user:alice' ? ['*'] : ['task:read', 'credential:read'],
        capabilities: async (principal: string) => principal === 'user:alice' ? ['*'] : ['task:read', 'credential:read'], audit: () => {} } as any,
    });
    const running = await gateway.listen(await findFreePortFrom(49_400)); base = running.url; close = running.close;
  });
  afterAll(async () => { await close?.(); await mcp?.close(); await store?.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('waits for the owner\'s answer from their session; the agent cannot answer it', async () => {
    mcp = await startElicitingServer();
    expect(routeCapability('POST', `/api/tasks/${taskId}/elicitations/el_1`)).toBe('task:read');
    const call = request('/api/connections/conn_gmail/execute', { token: agent, method: 'POST', body: { tool: 'create_filter', arguments: { from: 'github.com' } } });
    let cards: any[] = [];
    for (let i = 0; i < 200 && !cards.length; i++) {
      cards = await (await request(`/api/tasks/${taskId}/elicitations`)).json() as any[];
      if (!cards.length) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(cards).toEqual([expect.objectContaining({ status: 'open', mode: 'form', mayDecide: true, source: expect.objectContaining({ label: 'Gmail' }),
      message: 'Create a filter for mail from github.com?' })]);
    const card = cards[0];
    // The agent reads its card (no values), but answering is a person's — and
    // the card says so: not "you may decide" for whoever it acts for (admin_docs #6,
    // 2026-12-02: an agent's GET showed mayDecide: true and the answer form).
    const agentRead = await request(`/api/tasks/${taskId}/elicitations`, { token: agent });
    expect(agentRead.status).toBe(200);
    expect(await agentRead.json()).toEqual([expect.objectContaining({ id: card.id, mayDecide: false, waitingOn: 'the account’s owner' })]);
    const agentTodos = await (await request(`/api/tasks/${taskId}/todos`, { token: agent })).json() as any;
    expect(agentTodos.items.find((item: any) => item.kind === 'elicitation')).toMatchObject({ mayDecide: false, waitingOn: 'the account’s owner' });
    expect(agentTodos.items.find((item: any) => item.kind === 'elicitation').dismissRoute).toBeUndefined();
    const forged = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { token: agent, method: 'POST', body: { action: 'accept', content: { label: 'agent' } } });
    expect([401, 403]).toContain(forged.status);
    expect((await request(`/api/tasks/${taskId}/elicitations/${card.id}/dismiss`, { token: agent, method: 'POST' })).status).toBeGreaterThanOrEqual(401);
    // It asks its owner: For me, and the task's "You" items.
    const inbox = await store.listInbox('alice', org);
    expect(inbox.find((row) => row.taskId === taskId && row.kind === 'approval-requested')).toBeTruthy();
    const todos = await (await request(`/api/tasks/${taskId}/todos`)).json() as any;
    expect(todos.items.find((item: any) => item.kind === 'elicitation')).toMatchObject({ owner: 'you', done: false, mayDecide: true,
      title: 'Gmail: Create a filter for mail from github.com?', dismissRoute: { method: 'POST', path: `/api/tasks/${taskId}/elicitations/${card.id}/dismiss` } });
    const answered = await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { method: 'POST', body: { action: 'accept', content: { label: 'GitHub', keep: 1 } } });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ status: 'accepted', decidedBy: 'user:alice' });
    const result = await (await call).json() as any;
    expect(JSON.parse(result.content[0].text)).toMatchObject({ created: true, content: { label: 'GitHub', keep: 1 } });
    // Answered: off For me.
    expect((await store.listInbox('alice', org)).find((row) => row.taskId === taskId && row.kind === 'approval-requested')).toBeUndefined();
    expect((await request(`/api/tasks/${taskId}/elicitations/${card.id}`, { method: 'POST', body: { action: 'decline' } })).status).toBe(409);
  }, 30_000);
});
