// Asks and requests through the gateway (wiki features/asks-and-requests):
// an agent adds asks without pausing, only the people they name see and answer
// them, ticking one closes it and tells the agent, For me's numbers count asks,
// and what a person asks for lists the tasks it became.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, DEFAULT_AUTHORIZATION_PROFILES } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import { turnPlatformRequest } from '../src/agent/platform-request.js';

const caps = (id: string) => DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === id)!.capabilities;

describe('asks and requests through the gateway', () => {
  let home: string;
  let store: Store;
  let tokens: TokenAuthority;
  let close: () => Promise<void>;
  let base: string;
  let org: string;
  let site: string;
  let owner: string;
  let colleague: string;
  let ceoId: string;
  const previousGateway = process.env.KARMAX_GATEWAY_URL;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-asks-'));
    store = (await Store.create(':memory:'));
    tokens = new TokenAuthority();
    const acme = (await store.createOrganization({ name: 'Acme', ownerUserId: 'a' }));
    org = acme.id;
    await store.setOrganizationMembership(org, 'd', 'member');
    site = (await store.createProject('Site', {}, acme.id)).id;
    const client = { workflow: { start: async () => ({}), signalWithStart: async () => ({}), getHandle: () => ({ signal: async () => {}, query: async () => undefined, describe: async () => ({ status: { name: 'RUNNING' } }) }) } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, contentDir: home, worlds: new WorldRegistry() });
    const running = await (await Gateway.create({
      api, store, tokens, client,
      bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
      authorization: (await AuthorizationService.create(store)),
      taskQueue: 'test', staticDir: home, agentInfo: { provider: 'mock', reason: 'asks test' },
      worlds: new WorldRegistry(),
    } as any)).listen(await findFreePortFrom(49_300));
    base = running.url;
    close = running.close;
    process.env.KARMAX_GATEWAY_URL = base;
    const ceo = await store.createTask({ projectId: site, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: 'a' },
      params: { prompt: 'Run it', coordinator: { wakeHours: 24 }, _authorization: { level: 'maintainer', scope: 'projects', projectIds: [site], organizationId: acme.id, capabilities: caps('maintainer') } } as any });
    ceoId = ceo.id;
    owner = (await tokens.mintPrincipal('user:a', [...caps('maintainer'), 'inbox:read', 'inbox:write'], site, 600_000, acme.id)).token;
    colleague = (await tokens.mintPrincipal('user:d', [...caps('developer'), 'inbox:read'], site, 600_000, acme.id)).token;
  }, 30_000);

  afterAll(async () => {
    if (previousGateway === undefined) delete process.env.KARMAX_GATEWAY_URL; else process.env.KARMAX_GATEWAY_URL = previousGateway;
    await close?.();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const call = (token: string, method: string, p: string, body?: unknown) => fetch(`${base}${p}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).then(async (res) => ({ status: res.status, body: await res.json() as any }));
  const agentOf = async (taskId: string) => (await tokens.mint({ taskId, profileId: 'claude', role: 'do', principal: 'user:a', projectIds: [site],
    organizationId: org, ceiling: ['*'], grantorCaps: [...caps('maintainer'), 'task:escalate'] })).token;
  const toolsOf = (token: string) => platformToolHandlers({} as any, { platformRequest: (method: string, p: string, body?: unknown) =>
    turnPlatformRequest({ token, method, path: p, body }) } as any);

  it('an agent asks without pausing; only the person asked sees and answers it; the agent hears it', async () => {
    const tools = toolsOf(await agentOf(ceoId));
    const added = JSON.parse(await tools.add_ask!({ title: 'Add the redirect URI in Google Cloud',
      link: 'https://console.cloud.google.com/auth/clients', steps: ['Open the client', 'Add https://tavya.io/mcp-callback'] }));
    expect(added).toMatchObject({ created: true, asked: ['a'], ask: { source: 'agent', state: 'open', askedBy: 'do', action: { kind: 'step' } } });
    // Asked again (a co-ordinator re-posting what it still needs): the same ask.
    const again = JSON.parse(await tools.add_ask!({ title: 'Add the redirect URI in Google Cloud', detail: 'Google refuses the sign-in without it.' }));
    expect(again).toMatchObject({ created: false, ask: { id: added.ask.id } });
    // A title that is a paragraph is refused, saying how to ask.
    await expect(tools.add_ask!({ title: 'x'.repeat(200) })).rejects.toThrow(/at most 60 characters/);

    const mine = await call(owner, 'GET', `/api/asks?organizationId=${org}`);
    expect(mine.status).toBe(200);
    expect(mine.body.map((ask: any) => ask.title)).toEqual(['Add the redirect URI in Google Cloud']);
    expect(mine.body[0].task).toMatchObject({ id: ceoId, title: 'CEO' });
    // Someone it does not ask neither sees it nor can tick it.
    expect((await call(colleague, 'GET', `/api/asks?organizationId=${org}`)).body).toEqual([]);
    expect((await call(colleague, 'POST', `/api/asks/${added.ask.id}/done`, {})).status).toBe(404);

    const done = await call(owner, 'POST', `/api/asks/${added.ask.id}/done`, {});
    expect(done.status).toBe(200);
    expect(done.body.ask).toMatchObject({ state: 'done', closedBy: 'user:a' });
    // It reaches the agent as the person's message (kept until the task takes messages).
    const pending = await call(owner, 'GET', `/api/tasks/${ceoId}/pending-messages`);
    expect(JSON.stringify(pending.body)).toContain('Done: Add the redirect URI in Google Cloud');
    expect((await call(owner, 'GET', `/api/asks?organizationId=${org}`)).body).toEqual([]);
  });

  it('an agent withdraws its ask; a person may decline one and the agent is told', async () => {
    const tools = toolsOf(await agentOf(ceoId));
    const first = JSON.parse(await tools.add_ask!({ title: 'Answer the app-store form', form: '{"label": "Which account?", "options": ["Individual", "Company"]}' }));
    expect(first.ask.action).toMatchObject({ kind: 'form' });
    const withdrawn = JSON.parse(await tools.withdraw_ask!({ ask_id: first.ask.id, note: 'Decided myself' }));
    expect(withdrawn.ask).toMatchObject({ state: 'withdrawn', closedBy: 'do' });
    const second = JSON.parse(await tools.add_ask!({ title: 'Close the wrong Composio form' }));
    const declined = await call(owner, 'POST', `/api/asks/${second.ask.id}/withdraw`, { note: 'Already closed' });
    expect(declined.body.ask).toMatchObject({ state: 'withdrawn', closedBy: 'user:a' });
    const pending = await call(owner, 'GET', `/api/tasks/${ceoId}/pending-messages`);
    expect(JSON.stringify(pending.body)).toContain("Won't do: Close the wrong Composio form");
    // A form ask needs its answer.
    const third = JSON.parse(await tools.add_ask!({ title: 'Pick a computer size', form: '{"label": "Size?", "options": ["8 GB", "4 GB"]}' }));
    expect((await call(owner, 'POST', `/api/asks/${third.ask.id}/done`, {})).status).toBe(400);
    expect((await call(owner, 'POST', `/api/asks/${third.ask.id}/done`, { answer: '8 GB' })).body.ask).toMatchObject({ state: 'done' });
  });

  it('counts asks, not tasks, in For me (sidebar, tray, phone widget)', async () => {
    const tools = toolsOf(await agentOf(ceoId));
    await tools.add_ask!({ title: 'Approve the store listing' });
    await tools.add_ask!({ title: 'Renew the Apple account' });
    const counted = await call(owner, 'GET', `/api/organizations/${org}/search?q=${encodeURIComponent('for:me -is:archived')}&countBy=project`);
    expect(counted.body).toMatchObject({ total: 2, counts: { [site]: 2 } });
    const listed = await call(owner, 'GET', `/api/organizations/${org}/search?q=${encodeURIComponent('for:me -is:archived')}`);
    expect(listed.body.asks[ceoId].map((ask: any) => ask.title).sort()).toEqual(['Approve the store listing', 'Renew the Apple account']);
    // Nobody else's list carries them.
    const theirs = await call(colleague, 'GET', `/api/organizations/${org}/search?q=${encodeURIComponent('for:me -is:archived')}&countBy=project`);
    expect(theirs.body.total).toBe(0);
  });

  it('what a person asks for lists the tasks it became; an agent splits a numbered message', async () => {
    // A message to a CEO is a request; tasks its agent creates while answering are linked to it.
    const ceo = await store.createTask({ projectId: site, title: 'Second CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: 'a' }, params: { prompt: 'Run it', coordinator: { wakeHours: 24 } } as any });
    const ceoId = ceo.id;
    const sent = await call(owner, 'POST', `/api/tasks/${ceoId}/messages`, { text: '1) Fix the changed files list\n2) Build the desktop app' });
    expect(sent.status).toBe(200);
    const [request] = (await call(owner, 'GET', `/api/requests?organizationId=${org}`)).body;
    expect(request).toMatchObject({ title: '1) Fix the changed files list', status: 'in-progress', tasks: [] });
    const ceoAgent = await agentOf(ceoId);
    const created = await call(ceoAgent, 'POST', `/api/projects/${site}/tasks`, { title: 'Changed files fix', prompt: 'Fix it', draft: true });
    expect(created.body).toMatchObject({ title: 'Changed files fix' });
    const app = await call(ceoAgent, 'POST', `/api/projects/${site}/tasks`, { title: 'Desktop app', prompt: 'Build it', draft: true });
    let listed = (await call(owner, 'GET', `/api/requests?organizationId=${org}`)).body;
    expect(listed[0].tasks.map((t: any) => t.title)).toEqual(['Changed files fix', 'Desktop app']);
    // Two things asked: two requests, each with its task.
    const split = JSON.parse(await toolsOf(ceoAgent).link_request!({ split: [
      { title: 'Fix the changed files list', task_ids: [created.body.id] }, { title: 'Build the desktop app', task_ids: [app.body.id] }] }));
    expect(split.requests.map((r: any) => [r.title, r.tasks.map((t: any) => t.title)])).toEqual([
      ['Fix the changed files list', ['Changed files fix']], ['Build the desktop app', ['Desktop app']]]);
    listed = (await call(owner, 'GET', `/api/requests?organizationId=${org}`)).body;
    expect(listed.map((r: any) => r.title).sort()).toEqual(['Build the desktop app', 'Fix the changed files list']);
    // The colleague asked for nothing.
    expect((await call(colleague, 'GET', `/api/requests?organizationId=${org}`)).body).toEqual([]);
    // Answering what a task asks is not a request.
    await toolsOf(ceoAgent).add_ask!({ title: 'Choose the app name' });
    await call(owner, 'POST', `/api/tasks/${ceoId}/messages`, { text: 'Call it tavya please' });
    expect((await call(owner, 'GET', `/api/requests?organizationId=${org}`)).body.length).toBe(2);
    // A person's own new task is a request whose work is that task.
    const own = await call(owner, 'POST', `/api/projects/${site}/tasks`, { title: 'Write the release notes', prompt: 'Write them' });
    expect(own.body).toMatchObject({ title: 'Write the release notes' });
    listed = (await call(owner, 'GET', `/api/requests?organizationId=${org}`)).body;
    expect(listed.find((r: any) => r.title === 'Write the release notes')?.tasks.map((t: any) => t.id)).toEqual([own.body.id]);
  });
});
