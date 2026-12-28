// tavya-error 98e52be33b8bfc42: an agent's message_agent goes through the gateway (POST /api/tasks/:id/messages), whose
// route gate refused the answer to a task of another project before the API could judge it. The gate asks the same
// `answer-task` rule; GET /api/authorization/me (my_authorization) says the same.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway/server.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { storeBackends } from './helpers/store-backends.js';

describe.each(storeBackends)('answering a task of another project over HTTP ($name)', ({ open }) => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it('the gate lets an agent answer the task that wrote to its task, and nothing else of that project', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-task-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const store = await open();
    cleanups.push(() => store.close());
    const authorization = await AuthorizationService.create(store);
    const ceo = await store.createProject('CEO', {}, 'org_personal', { coordinator: true });
    const work = await store.createProject('Work');
    for (const project of [ceo, work]) await authorization.grant('root', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'developer' });
    const create = (projectId: string, title: string) => store.createTask({ projectId, title,
      workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: title } as any });
    const sender = await create(ceo.id, 'CEO');
    const stranger = await create(ceo.id, 'Another');
    const mine = await create(work.id, 'Mine');
    const view = { title: 'x', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 };
    for (const task of [sender, stranger, mine]) await store.saveView(task.id, { ...view, taskId: task.id } as any);
    const tokens = new TokenAuthority(store);
    const signals: Array<{ workflowId: string; signal: string; payload: any }> = [];
    const client = { workflow: { getHandle: (workflowId: string) => ({ signal: async (signal: string, payload: unknown) => { signals.push({ workflowId, signal, payload }); } }) } };
    const api = new KarmaxApi({ store, client: client as any, taskQueue: 'test', tokens, authorization } as any);
    const gateway = await Gateway.create({ store, api, bus: new KarmaxBus(), tokens, authorization, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: client as any, taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'answer-task' }, worlds: new WorldRegistry() } as any);
    const running = await gateway.listen(await findFreePortFrom(48_950));
    cleanups.push(() => running.close());
    const agent = async (taskId: string, projectIds: string[]) => (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner',
      ...(projectIds.length === 1 ? { projectId: projectIds[0] } : { projectIds }), ceiling: ['task:*', 'project:*'],
      grantorCaps: await authorization.capabilities('user:owner', projectIds[0]!) })).token;
    const ceoAgent = await agent(sender.id, [ceo.id, work.id]);
    const myAgent = await agent(mine.id, [work.id]);
    const post = async (token: string, ref: string, text: string) => {
      const response = await fetch(`${running.url}/api/tasks/${encodeURIComponent(ref)}/messages`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text, role: 'do' }) });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    };
    const may = async (token: string, ref: string) => ((await (await fetch(`${running.url}/api/authorization/me?method=POST&path=${encodeURIComponent(`/api/tasks/${ref}/messages`)}`,
      { headers: { authorization: `Bearer ${token}` } })).json()) as any).check?.allowed;

    expect((await post(myAgent, sender.id, 'Before anyone asked')).status).toBe(403);
    expect(await may(myAgent, sender.id)).toBe(false);
    const asked = await post(ceoAgent, mine.id, 'Status updates, please');
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(await may(myAgent, sender.id)).toBe(true);
    const answered = await post(myAgent, sender.id, 'Here is where it stands');
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(signals.at(-1)).toMatchObject({ signal: 'followUp', payload: { text: 'Here is where it stands', author: `task:${mine.id}` } });
    // Named as it read it ("Task ceo#1").
    expect((await post(myAgent, `ceo#${sender.num}`, 'By its number')).status).toBe(200);
    // Nothing else of the CEO project.
    expect((await post(myAgent, stranger.id, 'Not to me')).status).toBe(403);
    expect(await may(myAgent, stranger.id)).toBe(false);
    expect((await fetch(`${running.url}/api/tasks/${sender.id}`, { headers: { authorization: `Bearer ${myAgent}` } })).status).not.toBe(200);
  });
});
