import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxApi } from '../src/platform/api.js';
import { NotFoundError, ValidationError } from '../src/platform/errors.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { isTaskReference, resolveTaskRef, taskRefLabel, taskRefPlace, taskSenderLabel } from '../src/platform/task-ref.js';
import { normalizePlatformPath } from '../src/platform/platform-request.js';
import { stubGateway } from './helpers/stub-gateway.js';

/**
 * Naming a task across projects (src/platform/task-ref.ts, wiki
 * features/task-references). A number means a different task in each project,
 * so the tools took it only in the caller's own — and some refused even a full
 * id from another project: a work item naming another project's task by number,
 * message_agent("2") from a sub-task to its creator's task (#1505), and
 * import_task_branch(<task id>) across projects ("no task").
 */
async function fixture() {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const acme = await store.createOrganization({ name: 'Acme', slug: 'acme', ownerUserId: 'owner' });
  const other = await store.createOrganization({ name: 'Elsewhere', slug: 'elsewhere', ownerUserId: 'stranger' });
  const ceo = await store.createProject('Board', {}, acme.id);
  const site = await store.createProject('Site', {}, acme.id);
  const hidden = await store.createProject('Secret', {}, other.id);
  const task = (projectId: string, title: string, userId = 'owner') => store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId }, params: { prompt: title } as any });
  // Each project numbers its own tasks: #1 and #2 exist in both.
  const ceo1 = await task(ceo.id, 'CEO');
  const ceo2 = await task(ceo.id, 'CEO 2');
  const p1 = await task(site.id, 'P1');
  const p2 = await task(site.id, 'P2');
  const secret = await task(hidden.id, 'Secret', 'stranger');
  const tokens = new TokenAuthority(store);
  /** An agent of `taskId`, with authority across its organization (as a CEO's). */
  const agent = async (taskId: string, organizationId = acme.id, caps = ['task:*', 'project:*']) => (await tokens.mint({
    taskId, organizationId, profileId: 'do', role: 'do', principal: `task-agent:${taskId}:do`, ceiling: caps, grantorCaps: caps })).token;
  return { store, tokens, agent, acme, other, ceo, site, hidden, ceo1, ceo2, p1, p2, secret };
}

describe('resolveTaskRef', () => {
  it('reads an id anywhere, a number in the caller\'s project, and <project>#n, <org>/<project>#n, proj_…#n and links elsewhere', async () => {
    const f = await fixture();
    const place = await taskRefPlace(f.store, { kind: 'agent', taskId: f.p1.id, organizationId: f.acme.id });
    expect(place).toEqual({ projectId: f.site.id, organizationIds: [f.acme.id] });
    const id = async (ref: string) => (await resolveTaskRef(f.store, ref, place)).id;
    expect(await id(f.ceo2.id)).toBe(f.ceo2.id);
    expect(await id('2')).toBe(f.p2.id);
    expect(await id('#2')).toBe(f.p2.id);
    expect(await id('board#2')).toBe(f.ceo2.id);
    expect(await id('Board#2')).toBe(f.ceo2.id);
    expect(await id('acme/board#2')).toBe(f.ceo2.id);
    expect(await id(`${f.ceo.id}#2`)).toBe(f.ceo2.id);
    expect(await id('https://tavya.io/acme/board/tasks/2')).toBe(f.ceo2.id);
    expect(await id('/acme/board/tasks/2')).toBe(f.ceo2.id);
    expect(await id(`https://tavya.io/acme/board/tasks/${f.ceo1.id}`)).toBe(f.ceo1.id);
  });

  it('says where it looked and how to name another project\'s task', async () => {
    const f = await fixture();
    const place = { ...await taskRefPlace(f.store, { kind: 'agent', taskId: f.p1.id, organizationId: f.acme.id }), readsProject: async () => true };
    const refused = (ref: string) => resolveTaskRef(f.store, ref, place).then(() => new Error('resolved'), (error: Error) => error);
    const missing = await refused('#9');
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.message).toBe('There is no task #9 in project site. A task of another project: <project>#9 (e.g. board#9), or its id.');
    // The example names only a project the caller may read; none when it may read no other.
    const unread = await resolveTaskRef(f.store, '#9', { ...place, readsProject: async (id: string) => id !== f.ceo.id }).catch((error: Error) => error);
    expect((unread as Error).message).toBe('There is no task #9 in project site. A task of another project: <project>#9, or its id.');
    expect((await refused('board#9')).message).toBe('There is no task #9 in project board.');
    expect((await refused('nope#2')).message).toMatch(/^There is no project "nope" in your organization\. Name a task as <project>#<number>/);
    // A project of an organization the caller is not in is no project it can name (nor told exists).
    expect((await refused('secret#1')).message).toMatch(/^There is no project "secret"/);
    expect((await refused('elsewhere/secret#1')).message).toMatch(/^There is no project "elsewhere\/secret"/);
    expect((await refused(`${f.hidden.id}#1`)).message).toMatch(/^There is no project/);
    expect(await refused('task_nope')).toBeInstanceOf(NotFoundError);
    expect(await refused('board#x')).toBeInstanceOf(ValidationError);
    expect(await refused('')).toBeInstanceOf(ValidationError);
    // No project to read a bare number in: say how to name one.
    const nowhere = await resolveTaskRef(f.store, '#2', { organizationIds: [f.acme.id] }).then(() => new Error('resolved'), (error: Error) => error);
    expect(nowhere).toBeInstanceOf(ValidationError);
    expect(nowhere.message).toBe('Task #2: which project? Name it as <project>#2 (or <organization>/<project>#2), or by its id.');
  });

  it('labels a task as a reader in another project can pass it back', async () => {
    const f = await fixture();
    expect(await taskRefLabel(f.store, f.ceo2, f.ceo.id)).toBe('#2');
    expect(await taskRefLabel(f.store, f.ceo2, f.site.id)).toBe('board#2');
    expect(await taskRefLabel(f.store, f.secret, f.site.id)).toBe('elsewhere/secret#1');
    expect(await taskSenderLabel(f.store, f.ceo2, f.site.id)).toBe('Task board#2');
    expect(await taskSenderLabel(f.store, f.ceo2)).toBe('Task #2');
    expect(isTaskReference(f.ceo2.id)).toBe(false);
    expect(['12', '#12', 'board#12', 'a/b#1', 'https://x/a/b/tasks/3'].every(isTaskReference)).toBe(true);
  });
});

describe('tools naming a task in another project', () => {
  it('message_agent reaches the CEO\'s task from a sub-task in another project, signed so it can answer', async () => {
    const f = await fixture();
    const signal = vi.fn(async () => undefined);
    const api = new KarmaxApi({ store: f.store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens: f.tokens });
    const view = { title: 'x', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 };
    for (const task of [f.ceo2, f.p2]) await f.store.saveView(task.id, { ...view, taskId: task.id } as any);
    const sub = await f.agent(f.p1.id);
    // A bare number is the sub-task's own project's: site #2, never the CEO's.
    expect((await api.messageAgent(sub, '2', 'to site #2')).message).toMatchObject({ authorLabel: 'Task #1' });
    expect(signal).toHaveBeenLastCalledWith('followUp', expect.objectContaining({ text: 'to site #2' }), undefined);
    // The CEO's task by its qualified number, and by its id.
    const { message } = await api.messageAgent(sub, 'board#2', 'done');
    expect(message).toMatchObject({ author: `task:${f.p1.id}`, authorLabel: 'Task site#1' });
    await api.messageAgent(sub, f.ceo2.id, 'done again');
    expect(signal).toHaveBeenCalledTimes(3);
    // The CEO's agent answers with the label it read.
    const ceo = await f.agent(f.ceo2.id);
    await api.messageAgent(ceo, 'site#1', 'thanks').catch(() => undefined);
    expect(await api.taskByRef(ceo, 'site#1')).toMatchObject({ id: f.p1.id });
    await expect(api.messageAgent(sub, '#9', 'x')).rejects.toThrow('There is no task #9 in project site. A task of another project: <project>#9 (e.g. board#9), or its id.');
    // Another organization's task stays out of reach, by id as before.
    await expect(api.messageAgent(sub, f.secret.id, 'x')).rejects.toThrow();
  });

  it('a Status work item names another project\'s task as <project>#n, and shows it so', async () => {
    const f = await fixture();
    const api = new KarmaxApi({ store: f.store, client: { workflow: { getHandle: () => ({ signal: async () => undefined }) } } as any, taskQueue: 'test', tokens: f.tokens });
    await f.store.saveView(f.ceo1.id, { taskId: f.ceo1.id, title: 'CEO', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], state: {} } as any);
    const ceo = await f.agent(f.ceo1.id);
    const { item } = await api.addTodo(ceo, f.ceo1.id, { id: 'site-work', title: 'Site work', task: 'site#2' });
    expect(item).toMatchObject({ task: f.p2.id, taskLink: { num: 2, label: 'site#2' } });
    // A bare number is still the card's project's.
    const own = await api.addTodo(ceo, f.ceo1.id, { id: 'own', title: 'Own', task: '#2' });
    expect(own.item).toMatchObject({ task: f.ceo2.id, taskLink: { label: '#2' } });
    const blocked = await api.addTodo(ceo, f.ceo1.id, { id: 'blocked', title: 'Blocked', status: 'blocked', waits_on: 'site#1' });
    expect(blocked.item).toMatchObject({ waitsOn: f.p1.id, waitsOnLink: { label: 'site#1' } });
    await expect(api.addTodo(ceo, f.ceo1.id, { id: 'x', title: 'X', task: 'site#99' })).rejects.toThrow('task site#99: There is no task #99 in project site.');
  });

  it('import_task_branch takes another project\'s task by id or <project>#n, no longer "no task"', async () => {
    const f = await fixture();
    const api = new KarmaxApi({ store: f.store, client: {} as any, taskQueue: 'test', tokens: f.tokens });
    const world = { id: 'w1', provider: 'worktree', root: '/nowhere', branch: 'b', repos: [] };
    await f.store.saveView(f.ceo1.id, { taskId: f.ceo1.id, title: 'CEO', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], state: {}, world } as any);
    const ceo = await f.agent(f.ceo1.id);
    // Resolved across projects: it gets as far as the source's own state (it has no world).
    await expect(api.importTaskBranch(ceo, f.p2.id)).rejects.toThrow('Task site#2 has no world yet, so it has no branch to import.');
    await expect(api.importTaskBranch(ceo, 'site#2')).rejects.toThrow('Task site#2 has no world yet');
    await expect(api.importTaskBranch(ceo, '#2')).rejects.toThrow('Task #2 has no world yet');
  });

  it('routes take /api/tasks/<project>#<n>/…, and platform_request keeps the # in the path', async () => {
    const f = await fixture();
    const signal = vi.fn(async () => undefined);
    const api = new KarmaxApi({ store: f.store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens: f.tokens });
    await f.store.saveView(f.ceo2.id, { taskId: f.ceo2.id, title: 'CEO 2', workflow: 'software-dev', stage: 'do', status: 'active', messages: [],
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 } as any);
    expect(normalizePlatformPath('/api/tasks/board#2/messages')).toBe('/api/tasks/board%232/messages');
    const h = await stubGateway({ store: f.store, tokens: f.tokens, api, client: { workflow: { getHandle: () => ({ signal }) } } as any });
    try {
      const token = await f.agent(f.p1.id);
      const call = async (method: string, ref: string, suffix: string, body?: unknown) => {
        const res = await fetch(`${h.base}${normalizePlatformPath(`/api/tasks/${ref}${suffix}`)}`, { method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, body: await res.json() as any };
      };
      expect(await call('POST', 'board#2', '/messages', { text: 'hello CEO' })).toMatchObject({ status: 200 });
      expect(signal).toHaveBeenLastCalledWith('followUp', expect.objectContaining({ text: 'hello CEO', authorLabel: 'Task site#1' }), undefined);
      expect((await call('GET', encodeURIComponent('acme/board#2'), '/params')).body).toMatchObject({ taskId: f.ceo2.id });
      expect((await call('GET', '2', '/params')).body).toMatchObject({ taskId: f.p2.id });
      expect(await call('GET', 'board#9', '/params')).toEqual({ status: 404, body: { error: 'There is no task #9 in project board.' } });
    } finally {
      await h.close();
    }
  });

  // A number names a task the caller may not see exactly as a missing one, by
  // route, by explain and by tool (#1102): never "you may not" for a task that is there.
  it('answers a number naming a task the caller may not read exactly as a missing one', async () => {
    const f = await fixture();
    const signal = vi.fn(async () => undefined);
    const api = new KarmaxApi({ store: f.store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens: f.tokens });
    for (const task of [f.ceo2, f.p2]) await f.store.saveView(task.id, { taskId: task.id, title: 'x', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 } as any);
    // An agent of site with authority in site only: board#2 exists, but it may not read it.
    const caps = ['task:*'];
    const narrow = (await f.tokens.mint({ taskId: f.p1.id, projectId: f.site.id, profileId: 'do', role: 'do', principal: `task-agent:${f.p1.id}:do`,
      ceiling: caps, grantorCaps: caps })).token;
    const h = await stubGateway({ store: f.store, tokens: f.tokens, api, client: { workflow: { getHandle: () => ({ signal }) } } as any });
    try {
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${h.base}${normalizePlatformPath(path)}`, { method,
          headers: { authorization: `Bearer ${narrow}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, body: await res.json() as any };
      };
      const there = await call('GET', '/api/tasks/board#2/params');
      const absent = await call('GET', '/api/tasks/board#9/params');
      expect(there).toEqual({ status: 404, body: { error: 'There is no task #2 in project board.' } });
      expect(absent).toEqual({ status: 404, body: { error: 'There is no task #9 in project board.' } });
      expect(await call('POST', '/api/tasks/board#2/messages', { text: 'x' })).toEqual(there);
      // Its own project's numbers still work.
      expect((await call('GET', '/api/tasks/2/params')).body).toMatchObject({ taskId: f.p2.id });
      // explain says the same, and never the id it resolved to.
      const explain = async (task: string) => call('GET', `/api/authorization/explain?task=${encodeURIComponent(task)}&capability=task:read`);
      expect(await explain('board#2')).toEqual(there);
      expect(await explain('board#9')).toEqual(absent);
      expect(JSON.stringify(await explain('board#2'))).not.toContain(f.ceo2.id);
      // Tools alike; and a refusal's example names no project it cannot read.
      await expect(api.messageAgent(narrow, 'board#2', 'x')).rejects.toThrow(/^There is no task #2 in project board\.$/);
      await expect(api.messageAgent(narrow, '#9', 'x')).rejects.toThrow(/^There is no task #9 in project site\. A task of another project: <project>#9, or its id\.$/);
      expect(signal).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});

describe('what the tools tell an agent about naming another project\'s task', () => {
  it('update_status\'s work-item task and waits_on name the <project>#12 form, in the MCP server and the tool list', async () => {
    const { createPlatformMcpServer } = await import('../src/platform/mcp.js');
    const { TOOL_SCHEMAS } = await import('../src/agent/tools.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = createPlatformMcpServer({} as any);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(clientT);
    onTestFinished(async () => client.close());
    const tool = (await client.listTools()).tools.find((each) => each.name === 'update_status')!;
    const mcpItem = (tool.inputSchema.properties as any).items.items.properties;
    const listedItem = (TOOL_SCHEMAS.find((each) => each.name === 'update_status')!.parameters as any).properties.items.items.properties;
    for (const item of [mcpItem, listedItem])
      for (const field of ['task', 'waits_on']) expect(item[field].description, field).toMatch(/<project>#12/);
  });

  it('import_task_branch says where a repository the world has no checkout of goes', async () => {
    const { IMPORT_TASK_BRANCH } = await import('../src/domain/task-files.js');
    expect(IMPORT_TASK_BRANCH).toContain('.karmax-injection/imports/<repo>');
  });
});
