import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import pg from 'pg';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { updateTodos } from '../src/platform/todo-tool.js';
import { platformToolHandlers, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { preserveReviewArtifacts } from '../src/store/review-artifacts.js';
import { STATUS_GUIDE } from '../src/agent/prompt.js';
import { coordinatorRolePrompt, COORDINATOR_ROLE_VERSION } from '../src/domain/coordinator.js';
import type { TaskView } from '../src/domain/types.js';

/**
 * Attachments on a Status item (wiki features/task-status § Attachments): an
 * agent backs an item with evidence, in create_review_info's shapes; each file
 * is saved when attached, through the same snapshot as a Review attachment.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/** The databases tavya runs on: SQLite always, PostgreSQL where CI provides one. */
const POSTGRES_URL = process.env.KARMAX_TEST_POSTGRES_URL;
type Backend = 'sqlite' | 'postgres';
let backend: Backend = 'sqlite';

async function openStore(root: string): Promise<Store> {
  if (backend === 'sqlite') return Store.create(path.join(root, 'state.sqlite'));
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: POSTGRES_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  cleanup.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const url = new URL(POSTGRES_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return Store.create(url.toString());
}

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'status-attachments-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = await openStore(root);
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'viewer', name: 'Vic' }]);
  const objects = new LocalObjectStore(path.join(root, 'objects'));
  const project = await store.createProject('Status attachments');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  const task = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run the firm' } as any });
  const other = await store.createTask({ projectId: project.id, title: 'Other', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'other' } as any });
  const worlds = new WorldRegistry();
  const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  cleanup.push(() => world.destroy());
  await world.writeFile('report.md', '# Weekly numbers\n\nLanded: 12');
  await world.writeFileBuffer!('shots/chart.png', PNG);
  const view: TaskView = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active', state: {},
    messages: [{ id: 'm0', role: 'user', text: 'run the firm', ts: 1 }], actions: [], updatedAt: 1, world: world.handle } as TaskView;
  await store.saveView(task.id, view);
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const agentCaps = ['task:read', 'task:conversation:message'] as any;
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: agentCaps, grantorCaps: agentCaps })).token;
  const otherAgent = (await tokens.mint({ taskId: other.id, profileId: 'do', role: 'do', principal: `task-agent:${other.id}`, projectId: project.id,
    ceiling: agentCaps, grantorCaps: agentCaps })).token;
  const client = { workflow: { getHandle: () => ({ query: async () => (await store.getTask(task.id))?.lastView, signal: async () => undefined }) } } as any;
  const bus = new KarmaxBus();
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus, worlds, objects });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, objects, taskQueue: 'test', authorization,
    bus, contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web', agentInfo: { provider: 'mock', reason: 'test' } } as any);
  const server = await gateway.listen(await findFreePortFrom(49_900));
  cleanup.push(() => server.close());
  const request = (token: string, url: string, body?: unknown) => fetch(`${server.url}${url}`, {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  /** Open an item's attachment as the console does, and read what it serves. */
  const open = async (token: string, itemId: string, pick: { target?: string; index?: number }) => {
    const resolved = await request(token, `/api/tasks/${task.id}/status/${itemId}/attachment`, pick);
    if (resolved.status !== 200) return { status: resolved.status, body: await resolved.json() as any };
    const answer = await resolved.json() as { url: string; external?: boolean; mediaType?: string; artifact?: string };
    if (answer.external) return { status: 200, answer };
    const served = await request(token, answer.url);
    return { status: served.status, answer, bytes: Buffer.from(await served.arrayBuffer()) };
  };
  const saved = async () => (await store.listPromotedArtifacts(task.id)).map((artifact) => artifact.id).sort();
  const objectExists = (key: string) => objects.get(key).then(() => true, () => false);
  return { root, store, objects, project, task, other, world, api, tokenFor, agentToken, otherAgent, request, open, saved, objectExists };
}

const EVIDENCE = [
  { kind: 'open', label: 'Report', target: 'report.md' },
  { kind: 'open', label: 'Chart', target: 'shots/chart.png' },
  { kind: 'open', label: 'Dashboard', target: 'https://example.com/dash' },
  { kind: 'run', label: 'Recount', command: 'node count.js' },
];

describe.each((POSTGRES_URL ? ['sqlite', 'postgres'] : ['sqlite']) as Backend[])('attachments on a Status item (%s)', (name) => {
  beforeAll(() => { backend = name; });
  it('an agent attaches files, pages and commands; each file is saved as it was then', async () => {
    const f = await fixture();
    const { item } = await f.api.addTodo(f.agentToken, f.task.id, { id: 'q-landed', section: 'answers', title: 'How many tasks landed?',
      body: 'Twelve this week.', attachments: EVIDENCE });
    expect(item.attachments).toEqual([
      { kind: 'open', label: 'Report', target: 'report.md', artifact: expect.stringMatching(/^review-/) },
      { kind: 'open', label: 'Chart', target: 'shots/chart.png', artifact: expect.stringMatching(/^review-/) },
      { kind: 'open', label: 'Dashboard', target: 'https://example.com/dash' },
      { kind: 'run', label: 'Recount', command: 'node count.js' },
    ]);
    // Saved through the Review's own path: the same table, and storage counted the same way.
    expect(await f.saved()).toEqual([item.attachments![0]!.artifact, item.attachments![1]!.artifact].sort());
    const usage = (await f.store.db.prepare("SELECT kind, quantity FROM usage_events WHERE id LIKE 'usage:artifact:%' ORDER BY quantity").all()) as any[];
    expect(usage.map((row) => [row.kind, Number(row.quantity)])).toEqual([['resource.storage', PNG.length], ['resource.storage', '# Weekly numbers\n\nLanded: 12'.length]]);

    // The world changes (and later goes): the item still opens what it showed.
    await f.world.writeFile('report.md', '# Rewritten');
    fs.rmSync(path.join(f.world.handle.root, 'shots'), { recursive: true });
    const owner = await f.tokenFor('user:owner');
    const report = await f.open(owner, 'q-landed', { target: 'report.md' });
    expect(report.status).toBe(200);
    expect(report.bytes!.toString()).toBe('# Weekly numbers\n\nLanded: 12');
    const chart = await f.open(owner, 'q-landed', { index: 1 });
    expect(chart).toMatchObject({ status: 200, answer: { mediaType: 'image/png', artifact: item.attachments![1]!.artifact } });
    expect(chart.bytes!.equals(PNG)).toBe(true);
    expect(await f.open(owner, 'q-landed', { index: 2 })).toMatchObject({ status: 200, answer: { url: 'https://example.com/dash', external: true } });
    // What the card lists carries them, for every reader.
    const listed = (await f.api.listTodos(await f.tokenFor('user:viewer'), f.task.id)).items.find((entry) => entry.id === 'q-landed');
    expect(listed?.attachments).toEqual(item.attachments);
  });

  it('saying the item again replaces its attachments, shows it as Updated, and deletes copies nothing shows', async () => {
    const f = await fixture();
    const viewer = await f.tokenFor('user:viewer');
    const first = (await f.api.addTodo(f.agentToken, f.task.id, { id: 'q', section: 'answers', title: 'Numbers?', attachments: EVIDENCE.slice(0, 2) })).item;
    const [report, chart] = first.attachments!.map((attachment) => attachment.artifact!);
    const chartKey = (await f.store.getPromotedArtifact(chart!))!.objectKey;
    await f.api.markTodosSeen(viewer, f.task.id, ['q']);
    // The same files, unchanged: nothing changes (no new copy, not Updated, nothing logged).
    const audits = async () => ((await f.store.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'todo.%'").all()) as any[]).length;
    const before = await audits();
    const same = (await f.api.addTodo(f.agentToken, f.task.id, { id: 'q', title: 'Numbers?', attachments: EVIDENCE.slice(0, 2) })).item;
    expect(same.attachments).toEqual(first.attachments);
    expect(same.changedAt).toBe(first.changedAt);
    expect(await audits()).toBe(before);
    expect((await f.api.listTodos(viewer, f.task.id)).items.find((entry) => entry.id === 'q')).not.toHaveProperty('unseen');

    // The report changed, attached again alone: a new copy, the old ones gone (row and bytes).
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.world.writeFile('report.md', '# Weekly numbers\n\nLanded: 13');
    const next = await f.api.updateTodo(f.agentToken, f.task.id, 'q', { attachments: [EVIDENCE[0]] });
    expect(next.attachments).toHaveLength(1);
    expect(next.attachments![0]!.artifact).not.toBe(report);
    expect(next.changedAt).toBeGreaterThan(first.changedAt);
    expect(await f.saved()).toEqual([next.attachments![0]!.artifact]);
    expect(await f.objectExists(chartKey)).toBe(false);
    // Changed since the reader marked it: tagged Updated, still seen (only a reply of theirs makes an edit news).
    const seenBy = await f.api.listTodos(viewer, f.task.id);
    expect(seenBy.items.find((entry) => entry.id === 'q')).toMatchObject({ updated: true, seenAt: expect.any(Number) });
    expect(seenBy.unseen).toBe(0);
    const audit = (await f.store.db.prepare("SELECT detail FROM audit_log WHERE action = 'todo.updated' ORDER BY seq DESC LIMIT 1").get()) as any;
    expect(JSON.parse(audit.detail).attachments).toEqual([{ kind: 'open', label: 'Report', target: 'report.md', artifact: next.attachments![0]!.artifact }]);

    // A copy the Review shows too is kept when the item lets it go.
    await preserveReviewArtifacts(f.store, f.objects, f.world, f.task.id, { actions: [EVIDENCE[0] as any] });
    const removed = await f.api.updateTodo(f.agentToken, f.task.id, 'q', { attachments: [] });
    expect(removed).not.toHaveProperty('attachments');
    expect(await f.saved()).toEqual([next.attachments![0]!.artifact]);
  });

  it('deleting the item deletes its saved copies; another item keeps a copy it shares', async () => {
    const f = await fixture();
    const a = (await f.api.addTodo(f.agentToken, f.task.id, { id: 'a', section: 'info', title: 'Plan', attachments: EVIDENCE.slice(0, 2) })).item;
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'b', section: 'work', title: 'Report', attachments: [EVIDENCE[0]] });
    const [report, chart] = a.attachments!.map((attachment) => attachment.artifact!);
    const keys = await Promise.all([report, chart].map(async (id) => (await f.store.getPromotedArtifact(id!))!.objectKey));
    await f.api.deleteTodo(f.agentToken, f.task.id, 'a');
    expect(await f.saved()).toEqual([report]);
    expect(await f.objectExists(keys[0]!)).toBe(true);
    expect(await f.objectExists(keys[1]!)).toBe(false);
    await f.api.deleteTodo(f.agentToken, f.task.id, 'b');
    expect(await f.saved()).toEqual([]);
    expect(await f.objectExists(keys[0]!)).toBe(false);
    expect((await f.open(await f.tokenFor('user:owner'), 'b', { index: 0 })).status).toBe(404);
  });

  it('only the task\'s own agents attach; whoever reads the task opens them; running needs review rights', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const viewer = await f.tokenFor('user:viewer');
    await f.api.addTodo(f.agentToken, f.task.id, { id: 'q', section: 'answers', title: 'Numbers?', attachments: EVIDENCE });
    // A person (even a maintainer), and another task's agent, are refused — before anything is saved.
    const count = (await f.saved()).length;
    await expect(f.api.addTodo(owner, f.task.id, { title: 'Mine', section: 'info', attachments: [EVIDENCE[0]] })).rejects.toThrow(/only the task's own agents attach/);
    await expect(f.api.addTodo(f.otherAgent, f.task.id, { id: 'x', title: 'Theirs', section: 'info', attachments: [EVIDENCE[0]] })).rejects.toThrow(/only the task's own agents attach/);
    await expect(f.api.updateTodo(owner, f.task.id, 'q', { attachments: [] })).rejects.toThrow(/only the task's own agents attach/);
    expect((await f.saved()).length).toBe(count);
    // Through HTTP too.
    const refused = await f.request(owner, `/api/tasks/${f.task.id}/status`, { title: 'Mine', section: 'info', attachments: [EVIDENCE[0]] });
    expect(refused.status).toBe(403);
    // An agent attaches only to its own items: a person's item is theirs.
    const persons = (await f.api.addTodo(owner, f.task.id, { title: 'Use the new logo', section: 'work' })).item;
    await expect(f.api.updateTodo(f.agentToken, f.task.id, persons.id, { attachments: [EVIDENCE[2]] })).rejects.toThrow(/only whoever added/);

    // A viewer opens files and pages…
    const opened = await f.open(viewer, 'q', { target: 'report.md' });
    expect(opened.status).toBe(200);
    expect(opened.bytes!.toString()).toContain('Landed: 12');
    // …but runs nothing (and nobody runs a command the client names).
    const run = await f.request(viewer, `/api/tasks/${f.task.id}/status/q/attachment`, { index: 3 });
    expect(run.status).toBe(403);
    expect(await f.request(viewer, `/api/tasks/${f.task.id}/status/q/attachment`, { index: 9 }).then((r) => r.status)).toBe(404);
    expect(await f.request(viewer, `/api/tasks/${f.task.id}/status/q/attachment`, { target: 'other.md' }).then((r) => r.status)).toBe(404);
    // Someone who cannot read the task opens nothing.
    const stranger = await f.tokenFor('user:stranger');
    expect(await f.request(stranger, `/api/tasks/${f.task.id}/status/q/attachment`, { index: 0 }).then((r) => r.status)).toBe(404);
    // The signed link a reader got names this task and this copy only.
    const linked = await f.request(viewer, `/api/tasks/${f.task.id}/status/q/attachment`, { index: 1 }).then((r) => r.json()) as { url: string };
    const [, , , token] = linked.url.split('/');
    const [body, signature] = token!.split('.');
    const moved = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), t: f.other.id })).toString('base64url');
    expect((await f.request(viewer, `/api/artifact-content/${moved}.${signature}/chart.png`)).status).toBe(403);
  });

  it('checks attachments as create_review_info checks its actions, and saves nothing for a refused change', async () => {
    const f = await fixture();
    const refuse = (attachments: unknown, message: RegExp) => expect(f.api.addTodo(f.agentToken, f.task.id, { id: 'q', title: 'Numbers?', attachments })).rejects.toThrow(message);
    await refuse('report.md', /attachments must be a list/);
    await refuse([{ kind: 'payment', label: 'Pay' }], /attachments\[0\]\.kind must be "run" or "open"/);
    await refuse([{ kind: 'open', label: 'Page', target: 'javascript:alert(1)' }], /attachments\[0\]\.target must be an absolute http\(s\) URL/);
    await refuse([{ kind: 'run', label: 'Go' }], /attachments\[0\]\.command is required/);
    await refuse(Array.from({ length: 21 }, (_, i) => ({ kind: 'open', label: `Page ${i}`, target: `https://example.com/${i}` })), /at most 20 actions/);
    // A file that is not there, or escapes the world, is refused with why; nothing is saved.
    await refuse([EVIDENCE[0], { kind: 'open', label: 'Missing', target: 'missing.png' }], /could not save missing\.png/);
    await refuse([{ kind: 'open', label: 'Escape', target: '../outside.txt' }], /could not save \.\.\/outside\.txt/);
    expect(await f.saved()).toEqual([]);
    // A change refused after the files were saved (an agent's Needs-you step must say how) leaves no copy behind.
    await expect(f.api.addTodo(f.agentToken, f.task.id, { id: 'step', section: 'you', title: 'Click Allow', attachments: [EVIDENCE[1]] }))
      .rejects.toThrow(/needs a body/);
    expect(await f.saved()).toEqual([]);
    // Over the organization's storage quota: refused, as a Review attachment is.
    await f.store.saveStorageLocation({ id: 'managed-test', organizationId: f.project.organizationId!, name: 'Managed', kind: 'managed', config: {},
      isDefault: true, status: 'ready', quotaBytes: 1, createdAt: Date.now(), updatedAt: Date.now() });
    await refuse([EVIDENCE[0]], /could not save report\.md: .*quota/);
    expect(await f.saved()).toEqual([]);
  });

  it('update_status takes them, on every surface, and reads them back as the agent named them', async () => {
    const f = await fixture();
    // The function tool's schema names them; its handler goes through the same routes.
    const schema = TOOL_SCHEMAS.find((tool) => tool.name === 'update_status') as any;
    expect(schema.parameters.properties.items.items.properties.attachments.items.properties.kind.enum).toEqual(['open', 'run']);
    expect(schema.description).toMatch(/attachments backs an item with evidence/);
    const calls: Array<[string, string, unknown]> = [];
    const out = await updateTodos(async (method, url, body) => {
      calls.push([method, url, body]);
      const at = url.replace(/^\/api\/tasks\/[^/]+\/status/, '');
      if (method === 'POST' && !at) return f.api.addTodo(f.agentToken, f.task.id, body as any);
      if (method === 'GET') return f.api.listTodos(f.agentToken, f.task.id);
      throw new Error(`unexpected ${method} ${url}`);
    }, f.task.id, [{ id: 'q', section: 'answers', title: 'Numbers?', body: 'Twelve.', attachments: EVIDENCE }]);
    expect(calls[0]![2]).toMatchObject({ attachments: EVIDENCE });
    expect(out.items).toEqual([{ id: 'q', section: 'answers', title: 'Numbers?', body: 'Twelve.', attachments: [
      { kind: 'open', label: 'Report', target: 'report.md' }, { kind: 'open', label: 'Chart', target: 'shots/chart.png' },
      { kind: 'open', label: 'Dashboard', target: 'https://example.com/dash' }, { kind: 'run', label: 'Recount', command: 'node count.js' },
    ] }]);
    const handlers = platformToolHandlers(undefined as any, { taskId: f.task.id, platformRequest: async (method: string, url: string, body?: unknown) => {
      const at = url.replace(/^\/api\/tasks\/[^/]+\/status/, '');
      if (method === 'PATCH') return f.api.updateTodo(f.agentToken, f.task.id, decodeURIComponent(at.slice(1)), body as any);
      if (method === 'GET') return f.api.listTodos(f.agentToken, f.task.id);
      throw new Error(`unexpected ${method} ${url}`);
    } } as any);
    const patched = JSON.parse(await handlers.update_status!({ task_id: f.task.id, items: [{ id: 'q', attachments: [] }] }));
    expect(patched.items[0]).not.toHaveProperty('attachments');
  });

  it('tells agents, co-ordinators above all, to attach their evidence', () => {
    expect(STATUS_GUIDE).toMatch(/attach the screenshot, report, chart or video to the item/);
    expect(COORDINATOR_ROLE_VERSION).toBe(3);
    for (const kind of ['project', 'organization', 'autonomous-organization'] as const)
      expect(coordinatorRolePrompt(kind)).toMatch(/You never go to Review, so your Status card is where people check your work: back each answer and finding on it with its evidence/);
  });
});
