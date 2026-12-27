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
import { platformToolHandlers, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { preserveReviewArtifacts, recordArtifactChanges } from '../src/store/review-artifacts.js';
import { STATUS_GUIDE } from '../src/agent/prompt.js';
import { updateTodos } from '../src/platform/todo-tool.js';
import type { Message, ReviewInfo, TaskView } from '../src/domain/types.js';

/**
 * #1629: evidence on an ask, and the task's Artifacts on its Status card (wiki
 * features/task-status § Evidence on an ask, § Artifacts). A question carries
 * the screenshots it asks about, saved when asked, served as a Status item's
 * attachments are; the task's review info shows as Artifacts, each new to
 * each person until they mark it seen, and new again when it changes.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-evidence-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = await openStore(root);
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'viewer', name: 'Vic' }]);
  const objects = new LocalObjectStore(path.join(root, 'objects'));
  const project = await store.createProject('Ask evidence');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' });
  const task = await store.createTask({ projectId: project.id, title: 'Design', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'design the home screen' } as any });
  const worlds = new WorldRegistry();
  const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  cleanup.push(() => world.destroy());
  await world.writeFileBuffer!('shots/home.png', PNG);
  await world.writeFile('report.md', '# Home v1');
  const base: TaskView = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active', state: {},
    messages: [{ id: 'm0', role: 'user', text: 'design the home screen', ts: 1 }], actions: [], updatedAt: 1, world: world.handle } as TaskView;
  await store.saveView(task.id, base);
  /** The task's view with these messages (and more) after its first. */
  const show = async (extra: Partial<TaskView> & { messages?: Message[] }) =>
    store.saveView(task.id, { ...base, ...extra, messages: [...base.messages, ...(extra.messages ?? [])], updatedAt: Date.now() } as TaskView);
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const agentCaps = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: agentCaps, grantorCaps: agentCaps })).token;
  const client = { workflow: { getHandle: () => ({ query: async () => (await store.getTask(task.id))?.lastView, signal: async () => undefined }) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus(), worlds, objects });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, objects, taskQueue: 'test', authorization,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: 'web', agentInfo: { provider: 'mock', reason: 'test' } } as any);
  const server = await gateway.listen(await findFreePortFrom(49_950));
  cleanup.push(() => server.close());
  const request = (token: string, url: string, body?: unknown) => fetch(`${server.url}${url}`, {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  /** What pause's handler gets from the gateway for its question's evidence. */
  const evidence = async (body: unknown, token = agentToken) => {
    const response = await request(token, '/api/agent/ask-attachments', body);
    return { status: response.status, body: await response.json() as any };
  };
  const open = async (token: string, itemId: string, pick: { target?: string; index?: number }) => {
    const resolved = await request(token, `/api/tasks/${task.id}/status/${encodeURIComponent(itemId)}/attachment`, pick);
    if (resolved.status !== 200) return { status: resolved.status };
    const answer = await resolved.json() as { url: string; external?: boolean };
    if (answer.external) return { status: 200, answer };
    const served = await request(token, answer.url);
    return { status: served.status, answer, bytes: Buffer.from(await served.arrayBuffer()) };
  };
  const saved = async () => (await store.listPromotedArtifacts(task.id)).map((artifact) => artifact.id).sort();
  return { store, objects, project, task, world, api, show, tokenFor, agentToken, request, evidence, open, saved };
}

const SHOT = { kind: 'open', label: 'Home', target: 'shots/home.png' };
const PAGE = { kind: 'open', label: 'Live', target: 'https://example.com/home' };
const RUN = { kind: 'run', label: 'Serve', command: 'npm start', server: true, openUrls: ['http://localhost:3000'] };
const FORM = 'Pick one\n```form\n{"label": "Which layout?", "options": ["Grid", "List"]}\n```';

describe.each((POSTGRES_URL ? ['sqlite', 'postgres'] : ['sqlite']) as Backend[])('evidence on an ask (%s)', (name) => {
  beforeAll(() => { backend = name; });

  it('is saved when asked, shows on its question and its form, and opens as it was for whoever reads the task', async () => {
    const f = await fixture();
    const { status, body } = await f.evidence({ attachments: [SHOT, PAGE, RUN] });
    expect(status).toBe(200);
    expect(body.attachments).toEqual([{ ...SHOT, artifact: expect.stringMatching(/^review-/) }, PAGE, RUN]);
    const now = Date.now();
    await f.show({ status: 'waiting', messages: [
      { id: 'ask-1', role: 'agent', text: 'Approve the home screen?', ts: now, asks: true, attachments: body.attachments },
      { id: 'ask-2', role: 'agent', text: FORM, ts: now + 1, asks: true, attachments: body.attachments },
    ] } as any);
    // The world moves on; the ask still shows what it was asked about.
    await f.world.writeFileBuffer!('shots/home.png', Buffer.from('v2'));
    const viewer = await f.tokenFor('user:viewer');
    const items = (await f.api.listTodos(viewer, f.task.id)).items;
    const question = items.find((item) => item.id === 'question:ask-1');
    const form = items.find((item) => item.id?.startsWith('form:ask-2'));
    expect(question?.attachments).toEqual(body.attachments);
    expect(form?.attachments).toEqual(body.attachments);
    for (const id of [question!.id, form!.id]) {
      const shot = await f.open(viewer, id, { target: 'shots/home.png' });
      expect(shot.status).toBe(200);
      expect(shot.bytes!.equals(PNG)).toBe(true);
      expect(await f.open(viewer, id, { index: 1 })).toMatchObject({ status: 200, answer: { url: 'https://example.com/home', external: true } });
      // A viewer runs nothing; someone who cannot read the task opens nothing.
      expect((await f.request(viewer, `/api/tasks/${f.task.id}/status/${encodeURIComponent(id)}/attachment`, { index: 2 })).status).toBe(403);
      const stranger = await f.tokenFor('user:stranger');
      expect((await f.request(stranger, `/api/tasks/${f.task.id}/status/${encodeURIComponent(id)}/attachment`, { index: 0 })).status).toBe(404);
    }
    // An ask with none: no attachments key at all (what an older console reads is unchanged).
    await f.show({ status: 'waiting', messages: [{ id: 'ask-3', role: 'agent', text: 'Ship it?', ts: Date.now(), asks: true }] } as any);
    const plain = (await f.api.listTodos(viewer, f.task.id)).items.find((item) => item.id === 'question:ask-3');
    expect(plain).toBeTruthy();
    expect(plain).not.toHaveProperty('attachments');
  });

  it('a question replacing another carries its evidence unless it names its own; [] asks without', async () => {
    const f = await fixture();
    const first = (await f.evidence({ attachments: [SHOT] })).body.attachments;
    await f.show({ status: 'waiting', messages: [{ id: 'ask-1', role: 'agent', text: 'Approve?', ts: Date.now(), asks: true, attachments: first }] } as any);
    expect((await f.evidence({ replaces: 'question:ask-1' })).body.attachments).toEqual(first);
    expect((await f.evidence({ replaces: 'question:ask-1', attachments: [] })).body.attachments).toEqual([]);
    expect((await f.evidence({ replaces: 'question:ask-1', attachments: [PAGE] })).body.attachments).toEqual([PAGE]);
    expect((await f.evidence({ replaces: 'question:nothing' })).body.attachments).toEqual([]);
  });

  it('only a task\'s own agent attaches, as create_review_info checks its actions, saving nothing for a refusal', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    expect((await f.evidence({ attachments: [SHOT] }, owner)).status).toBe(403);
    expect((await f.evidence({ attachments: 'shots/home.png' })).body.error).toMatch(/attachments must be a list/);
    expect((await f.evidence({ attachments: [{ kind: 'open', label: 'X', target: 'javascript:alert(1)' }] })).body.error).toMatch(/absolute http\(s\) URL/);
    expect((await f.evidence({ attachments: [SHOT, { kind: 'open', label: 'Gone', target: 'shots/gone.png' }] })).body.error).toMatch(/could not save shots\/gone\.png/);
    expect((await f.evidence({ attachments: [{ kind: 'open', label: 'Out', target: '../outside.txt' }] })).body.error).toMatch(/could not save \.\.\/outside\.txt/);
    expect(await f.saved()).toEqual([]);
  });

  it('an ask\'s copy outlives the Status item and the review info that shared it', async () => {
    const f = await fixture();
    const { item } = await f.api.addTodo(f.agentToken, f.task.id, { id: 'w', section: 'work', title: 'Home screen', attachments: [SHOT] });
    const asked = (await f.evidence({ attachments: [SHOT] })).body.attachments;
    // The same bytes: one copy, shared.
    expect(asked[0].artifact).toBe(item.attachments![0]!.artifact);
    await f.show({ status: 'waiting', messages: [{ id: 'ask-1', role: 'agent', text: 'Approve?', ts: Date.now(), asks: true, attachments: asked }] } as any);
    await f.api.deleteTodo(f.agentToken, f.task.id, 'w');
    expect(await f.saved()).toEqual([asked[0].artifact]);
    const opened = await f.open(await f.tokenFor('user:viewer'), 'question:ask-1', { index: 0 });
    expect(opened.bytes!.equals(PNG)).toBe(true);
  });

  it('pause and escalate_to_human take attachments; the guidance says to put the evidence on the ask', async () => {
    const f = await fixture();
    for (const tool of ['pause', 'escalate_to_human']) {
      const schema = TOOL_SCHEMAS.find((candidate) => candidate.name === tool) as any;
      expect(schema.parameters.properties.attachments.items.properties.kind.enum).toEqual(['open', 'run']);
      expect(schema.description).toMatch(/attach the evidence .* to the ask itself/);
    }
    expect(STATUS_GUIDE).toMatch(/attach the evidence .* to the ask itself/);
    // pause's handler saves them through the gateway and asks with them.
    let waited: any;
    const handlers = platformToolHandlers(f.world, { taskId: f.task.id,
      requestWait: async (wait: any) => { waited = wait; return {}; },
      platformRequest: async (method: string, url: string, body?: unknown) => {
        const response = await f.request(f.agentToken, url, method === 'POST' ? body ?? {} : undefined);
        const value = await response.json() as any;
        if (!response.ok) throw new Error(value.error);
        return value;
      } } as any);
    await handlers.pause!({ needs_input: true, message: 'Approve the home screen?', attachments: [SHOT] });
    expect(waited?.needsInput).toMatchObject({ message: 'Approve the home screen?', attachments: [{ ...SHOT, artifact: expect.stringMatching(/^review-/) }] });
    expect(await handlers.pause!({ minutes: 5, attachments: [SHOT] })).toMatch(/apply only with needs_input/);
  });
});

describe.each((POSTGRES_URL ? ['sqlite', 'postgres'] : ['sqlite']) as Backend[])('links to a task’s tabs (%s)', (name) => {
  beforeAll(() => { backend = name; });

  // #1812: admin-docs #12's link to its Tello tab showed its owner nothing. What an agent writes is resolved as it is
  // saved: a tab of its own that is open stays its Show tab link; anything else is plain text, and the agent is told.
  it('pause’s tab is its Show tab button; its words, escalate_to_human’s and a Status item’s are resolved', async () => {
    const f = await fixture();
    await f.store.kvSet(`person-browser:pages:owner:${f.task.id}`, JSON.stringify([
      { kind: 'computer', device: 'thinkpad', browser: 'tavya’s browser on ThinkPad', page: 1, title: 'Checkout | Tello', site: 'tello.com', at: Date.now() }]));
    const tabs = await (await f.request(f.agentToken, '/api/agent/tabs')).json() as any;
    const address = String(tabs.tabs[0].link).replace(/#tab-1$/, '');
    expect(tabs.tabs).toEqual([{ page: 1, title: 'Checkout | Tello', site: 'tello.com', link: `${address}#tab-1`, show_tab: `[Checkout | Tello](${address}#tab-1)` }]);
    let waited: any;
    const handlers = platformToolHandlers(f.world, { taskId: f.task.id,
      requestWait: async (wait: any) => { waited = wait; return {}; },
      platformRequest: async (method: string, url: string, body?: unknown) => {
        const response = await f.request(f.agentToken, url, method === 'POST' ? body ?? {} : undefined);
        const value = await response.json() as any;
        if (!response.ok) throw new Error(value.error);
        return value;
      } } as any);
    // As #12 wrote it (its page 1), and its `tab`.
    const said = `Please open [Tello checkout](${address}#tab-1), enter card ending 8390 privately and click **Finalize Order** once if the total is still **$6.85**.`;
    const answer = await handlers.pause!({ needs_input: true, message: said, tab: 1 });
    expect(answer).not.toMatch(/plain text/);
    expect(waited.needsInput).toMatchObject({ message: said, attachments: [{ kind: 'open', label: 'Checkout | Tello', target: `${address}#tab-1` }] });
    // A tab it does not have: the pause is refused, naming the ones it has; a link to one is plain text, and it is told now.
    expect(await handlers.pause!({ needs_input: true, message: 'Pay there', tab: 4 })).toMatch(/tab 4 is not one of this task's open tabs: its open tabs are 1 \(Checkout \| Tello\)/);
    const stale = await handlers.pause!({ needs_input: true, message: 'Pay in [the tab](#tab-4) please' });
    expect(waited.needsInput.message).toBe('Pay in the tab please');
    expect(stale).toContain(`names tab 4, which is not open, so it shows as plain text; this task's open tab is [Checkout | Tello](${address}#tab-1)`);
    // A Status item's body, as the agent writes it.
    const { item } = await f.api.addTodo(f.agentToken, f.task.id, { id: 'pay', section: 'work', title: 'Pay for the SIM', body: 'Waiting in #tab-1; old [one](#tab-9)' });
    expect(item.body).toBe(`Waiting in [Checkout | Tello](${address}#tab-1); old one`);
    expect(await f.store.kvGet(`tab-notice:${f.task.id}:do`)).toContain('names tab 9');
    // People's own words are theirs: never rewritten.
    const owner = await f.tokenFor('user:owner');
    const mine = await f.api.addTodo(owner, f.task.id, { id: 'mine', section: 'info', title: 'Note', body: 'see #tab-9' });
    expect(mine.item.body).toBe('see #tab-9');
  });
});

describe.each((POSTGRES_URL ? ['sqlite', 'postgres'] : ['sqlite']) as Backend[])('Artifacts on the Status card (%s)', (name) => {
  beforeAll(() => { backend = name; });

  /** Attach review info as create_review_info does: copies saved, then what changed recorded. */
  async function attach(f: Awaited<ReturnType<typeof fixture>>, actions: any[], supplied = actions) {
    const info: ReviewInfo = { actions };
    await preserveReviewArtifacts(f.store, f.objects, f.world, f.task.id, info);
    await recordArtifactChanges(f.store, f.task.id, info, supplied);
    await f.show({ reviewInfo: info } as any);
  }
  const artifacts = async (token: string, f: Awaited<ReturnType<typeof fixture>>) => {
    const list = await f.api.listTodos(token, f.task.id);
    return { unseen: list.unseen, items: list.items.filter((item) => item.section === 'artifacts') };
  };

  it('each is new to each person until they mark it seen, and new again only when it changes', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const viewer = await f.tokenFor('user:viewer');
    await attach(f, [SHOT, RUN]);
    const first = await artifacts(viewer, f);
    expect(first.items).toEqual([
      expect.objectContaining({ id: expect.stringMatching(/^artifact:o/), title: 'Home', unseen: true,
        action: expect.objectContaining({ ...SHOT, index: 0, artifact: expect.stringMatching(/^review-/) }) }),
      expect.objectContaining({ id: expect.stringMatching(/^artifact:r/), title: 'Serve', unseen: true, action: expect.objectContaining({ ...RUN, index: 1 }) }),
    ]);
    expect(first.unseen).toBe(2);
    await f.api.markTodosSeen(viewer, f.task.id, [first.items[0]!.id]);
    expect((await artifacts(viewer, f)).items.map((item) => !!item.unseen)).toEqual([false, true]);
    // Per person: the owner has seen neither.
    expect((await artifacts(owner, f)).items.map((item) => !!item.unseen)).toEqual([true, true]);
    // Attached again unchanged: still seen.
    await attach(f, [SHOT, RUN]);
    expect((await artifacts(viewer, f)).items.map((item) => !!item.unseen)).toEqual([false, true]);
    // New bytes: new to the viewer again.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.world.writeFileBuffer!('shots/home.png', Buffer.from('v2'));
    await attach(f, [SHOT, RUN]);
    expect((await artifacts(viewer, f)).items[0]).toMatchObject({ unseen: true });
    // A changed run command too.
    await f.api.markTodosSeen(viewer, f.task.id, (await artifacts(viewer, f)).items.map((item) => item.id));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await attach(f, [SHOT, { ...RUN, command: 'npm run serve' }]);
    expect((await artifacts(viewer, f)).items.map((item) => !!item.unseen)).toEqual([false, true]);
  });

  it('what was attached before Artifacts existed is seen by everyone; the agent\'s own card leaves them out', async () => {
    const f = await fixture();
    await attach(f, [SHOT], []);
    const listed = await artifacts(await f.tokenFor('user:viewer'), f);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).not.toHaveProperty('unseen');
    expect(listed.unseen).toBe(0);
    const forAgent = await updateTodos(async () => f.api.listTodos(f.agentToken, f.task.id), f.task.id, []);
    expect(JSON.stringify(forAgent)).not.toMatch(/artifact:/);
  });
});
