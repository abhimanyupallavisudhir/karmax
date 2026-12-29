import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { TODO_GUIDE, assemblePrompt } from '../src/agent/prompt.js';
import { TOOL_SCHEMAS } from '../src/agent/tools.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { DECISION_KINDS, DECISION_KIND_NAMES, type DecisionKind } from '../src/domain/decision-kinds.js';
import { conversationAsks } from '../src/domain/task-asks.js';
import { TODO_TITLE_SPLIT, splitTodoText } from '../src/domain/todos.js';
import { WorldRegistry } from '../src/world/registry.js';

/**
 * To-do v2 (wiki features/task-status): items with a title and a markdown
 * body, and — derived from the asks themselves, never copied — every form,
 * question and request the task waits on from people, as "You" items, each
 * shown as decidable only to whoever may decide it.
 */

const DO_ACTIONS = [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }];
const REVIEW_ACTIONS = [{ name: 'confirm', kind: 'signal', label: 'Finish', tip: 'Approve and merge the PR', enabled: true }, ...DO_ACTIONS];

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; vi.restoreAllMocks(); });

async function fixture(opts: { stage?: string; actions?: unknown[]; confirmationPolicy?: unknown; file?: string } = {}) {
  const stage = opts.stage ?? 'do';
  const store = await Store.create(opts.file ?? ':memory:');
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'dev', name: 'Dev' }]);
  const project = await store.createProject('Asks');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  // Ann may decide everything here, spending included (payment:write is a Super-administrator's).
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const signals: unknown[][] = [];
  const client = { workflow: {
    getHandle: () => ({ signal: async (...args: unknown[]) => { signals.push(args); }, query: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
  const task = await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'ship', 'agent:do': { provider: 'mock' } } as any,
    ...(opts.confirmationPolicy ? { confirmationPolicy: opts.confirmationPolicy as any } : {}) });
  const save = (over: Record<string, unknown> = {}) => store.saveView(task.id, { taskId: task.id, title: 'Ship', workflow: 'software-dev', stage,
    status: 'active', messages: [{ id: 'm0', role: 'user', text: 'ship', ts: 1, author: 'user:owner', authorLabel: 'Ann' }],
    actions: opts.actions ?? DO_ACTIONS, state: {}, updatedAt: Date.now(), ...over } as any);
  await save(stage === 'review' ? { status: 'waiting', waitingFor: { kind: 'human' } } : {});
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  const followUps = () => signals.filter(([name]) => name === 'followUp').map(([, message]) => message as { text: string });
  const followUpRoles = () => signals.filter(([name]) => name === 'followUp').map(([, , role]) => role);
  // The task's own Responder (a participant of its shared conversation).
  const responderToken = (await tokens.mint({ taskId: task.id, profileId: 'responder', role: 'responder', participant: 'responder',
    principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  return { store, api, task, project, tokenFor, agentToken, responderToken, save, followUps, followUpRoles };
}

const FORM = '```form\n{"title": "Which domain?", "fields": [{"name": "domain", "label": "Domain"}]}\n```';
const asked = (id: string, text: string, ts = 2) => ({ id, role: 'agent', text, ts });
const answer = (id: string, text: string, ts = 3) => ({ id, role: 'user', text, ts, author: 'user:owner', authorLabel: 'Ann' });

describe('forms and questions become "You" items by themselves', () => {
  it('a form in the agent\'s final message is a "You" item, titled from the form, and ticks when answered', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const question = asked('a1', `I need the domain to deploy to.\n\n${FORM}`);
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: question.text }, messages: [
      { id: 'm0', role: 'user', text: 'ship', ts: 1, author: 'user:owner' }, question] });
    const open = (await f.api.listTodos(owner, f.task.id)).items;
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ id: 'form:a1:0', kind: 'question', owner: 'you', title: 'Which domain?', done: false, wait: true,
      body: 'I need the domain to deploy to.', messageId: 'a1', mayDecide: true, dismiss: 'not-now' });
    expect(open[0]!.form).toContain('"Which domain?"');
    // Nothing was written to the list: the item is the form itself.
    expect(await f.store.todoRows(f.task.id)).toEqual([]);
    // Answered in the conversation (or inline, which sends the same reply): ticked, by them.
    await f.save({ status: 'active', messages: [{ id: 'm0', role: 'user', text: 'ship', ts: 1 }, question, answer('u1', '- Domain: example.com')] });
    expect((await f.api.listTodos(owner, f.task.id)).items).toMatchObject([
      { id: 'form:a1:0', done: true, doneBy: 'user:owner', doneByLabel: 'Ann' }]);
    // And it cannot be ticked, edited or deleted through the list.
    await expect(f.api.updateTodo(owner, f.task.id, 'form:a1:0', { done: true })).rejects.toThrow(/answer it where it was asked/);
    await expect(f.api.deleteTodo(owner, f.task.id, 'form:a1:0')).rejects.toThrow(/answer it where it was asked/);
  });

  it('a question asked again supersedes the old one; a question without a form is listed from the wait', () => {
    const first = asked('a1', FORM);
    const second = asked('a2', 'Which region should it run in?', 5);
    const asks = conversationAsks({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: second.text },
      messages: [first, answer('u1', 'what do you mean?', 3), asked('a1b', 'I meant the apex domain.', 4), second] as any });
    expect(asks.map((ask) => [ask.id, ask.title, ask.done, !!ask.wait])).toEqual([['question:a2', 'Which region should it run in?', false, true]]);
  });

  it('a raise to the parent is listed as whom it waits on', async () => {
    const f = await fixture();
    const parent = await f.store.createTask({ projectId: f.project.id, title: 'Parent', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: {} as any });
    await f.store.db.prepare('UPDATE tasks SET parentTaskId=? WHERE id=?').run(parent.id, f.task.id);
    await f.save({ status: 'waiting', waitingFor: { kind: 'parent', detail: 'Should I also migrate the old rows?' },
      messages: [asked('a1', 'Should I also migrate the old rows?')] });
    const [item] = (await f.api.listTodos(await f.tokenFor('user:owner'), f.task.id)).items;
    expect(item).toMatchObject({ kind: 'question', title: 'Should I also migrate the old rows?', mayDecide: false, waitingOn: `Task #${parent.num}'s agent` });
  });
});

describe('what agents are told', () => {
  it('asks with a form, never with a "you" item; a "you" item is a step outside tavya, with a body', () => {
    expect(TODO_GUIDE).toContain('Never use it to ask for input');
    expect(TODO_GUIDE).toContain('a form in your message, or pause with needs_input');
    expect(TODO_GUIDE).toContain('appear under Needs you by themselves and tick themselves when answered');
    expect(TODO_GUIDE).toContain('only a step a person must take outside');
    expect(TODO_GUIDE).toContain('with a body saying exactly how');
    expect(TODO_GUIDE).not.toMatch(/add a "you" item as well as asking/);
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    const world = { kind: 'worktree', path: '/w', root: '/w', branch: 'b', base: 'main', handle: { id: 'w' } } as any;
    expect(assemblePrompt({ profile: { id: 'p', name: 'p', provider: 'claude', role: 'do', capabilities: [] } as any, role: 'do', task, world }))
      .toContain('Never use it to ask for input');
    const tool = JSON.stringify(TOOL_SCHEMAS.find((candidate) => candidate.name === 'update_status'));
    expect(tool).toContain('only a step a person must take outside tavya, with a body saying exactly how');
    expect(tool).toContain('never a question');
  });

  it('refuses an agent\'s "you" item without a body saying how; a person\'s is theirs to word', async () => {
    const f = await fixture();
    await expect(f.api.addTodo(f.agentToken, f.task.id, { id: 'pick', title: 'Pick a region', owner: 'you' }))
      .rejects.toThrow(/only for a step a person must take outside tavya.*ask with a form/s);
    expect((await f.api.addTodo(f.agentToken, f.task.id, { id: 'uri', title: 'Add the redirect URI in Google Cloud', owner: 'you',
      body: '1. Open [Credentials](https://console.cloud.google.com/apis/credentials)\n2. Add `https://example.com/cb`' })).item)
      .toMatchObject({ owner: 'you', body: expect.stringContaining('1. Open [Credentials]') });
    expect((await f.api.addTodo(await f.tokenFor('user:owner'), f.task.id, { title: 'Call the bank', owner: 'you' })).item).toMatchObject({ owner: 'you' });
  });
});

describe('titles, bodies and order', () => {
  it('a body is markdown kept as written; the agent hears a person\'s body with their item', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const body = '- one\n- two\n\n```sh\nnpm test\n```\n<script>alert(1)</script>';
    const { item } = await f.api.addTodo(owner, f.task.id, { title: 'Also run the tests', body });
    expect(item).toMatchObject({ title: 'Also run the tests', body });
    expect(await f.api.takeTodoNotice(f.task.id)).toBe(`Status card changes since your last turn:\n- Ann added "Also run the tests" (Agent's work, id ${item.id}, Not started)\n  - one\n  - two\n  \n  \`\`\`sh\n  npm test\n  \`\`\`\n  <script>alert(1)</script>`);
    expect(await f.api.updateTodo(owner, f.task.id, item.id, { body: '' })).not.toHaveProperty('body');
    await expect(f.api.updateTodo(owner, f.task.id, item.id, { title: 'x'.repeat(121) })).rejects.toThrow(/at most 120/);
  });

  it('lists newest first; a hand-made order is refused (the card reads newest first, wiki features/task-status § Order)', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    for (const id of ['a', 'b', 'c']) { await f.api.addTodo(f.agentToken, f.task.id, { id, title: id.toUpperCase() }); await new Promise((resolve) => setTimeout(resolve, 3)); }
    expect((await f.api.listTodos(owner, f.task.id)).items.map((item) => item.id)).toEqual(['c', 'b', 'a']);
    await expect(f.api.orderTodos(owner, f.task.id)).rejects.toThrow(/newest first/);
    expect((await f.api.listTodos(owner, f.task.id)).items.map((item) => item.id)).toEqual(['c', 'b', 'a']);
  });

  it('items from before titles keep their text as the title; long ones are split into a title and a body', async () => {
    expect(splitTodoText('Add the DNS record')).toEqual({ title: 'Add the DNS record' });
    const long = 'Add the TXT record for the domain verification. Then wait for propagation, which can take up to an hour on some registrars.';
    expect(splitTodoText(long)).toEqual({ title: 'Add the TXT record for the domain verification.', body: 'Then wait for propagation, which can take up to an hour on some registrars.' });
    const run = 'x'.repeat(40) + ' ' + 'y'.repeat(60) + ' ' + 'z'.repeat(60);
    const split = splitTodoText(run);
    expect([...split.title].length).toBeLessThanOrEqual(TODO_TITLE_SPLIT);
    expect(split.body).toBe(run);

    // The migration itself, on a database written before bodies.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-migrate-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'karmax.db');
    const before = await Store.create(file);
    await before.db.exec('ALTER TABLE task_todos DROP COLUMN body');
    await before.db.exec('ALTER TABLE task_todos DROP COLUMN position');
    await before.db.prepare(`INSERT INTO task_todos (taskId, id, text, owner, done, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, 'agent', 0, 'agent', 1, 1)`)
      .run('t1', 'short', 'Run the tests');
    await before.db.prepare(`INSERT INTO task_todos (taskId, id, text, owner, done, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, 'you', 0, 'agent', 2, 2)`)
      .run('t1', 'long', long);
    await before.close();
    const after = await Store.create(file);
    cleanup.push(() => after.close());
    expect((await after.todoRows('t1')).map(({ id, title, body }) => ({ id, title, body }))).toEqual([
      { id: 'short', title: 'Run the tests', body: undefined },
      { id: 'long', title: 'Add the TXT record for the domain verification.', body: 'Then wait for propagation, which can take up to an hour on some registrars.' }]);
  });
});

/**
 * One request of each kind on a task, as a real request record: what every
 * kind of task #1093's catalogue looks like when it waits on someone.
 */
async function seedEveryKind(f: Awaited<ReturnType<typeof fixture>>, kind: DecisionKind): Promise<void> {
  const org = 'org_personal';
  const taskId = f.task.id;
  const now = Date.now();
  const connection = (over: Record<string, unknown>) => f.store.kvSet(`service-connection:${over.id}`, JSON.stringify({ organizationId: org, toolkit: 'gmail',
    label: 'Gmail', projectIds: [f.project.id], taskId, role: 'do', why: 'To read invoices', status: 'requested', createdAt: now, updatedAt: now, ...over }));
  switch (kind) {
    case 'question': return void await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: 'Which region?' }, messages: [asked('a1', 'Which region?')] });
    case 'attention': return void await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'error', detail: 'The deploy keeps failing: the API key was rejected.' } });
    case 'permission': return void await new PermissionRequests(f.store, org).request({ taskId, projectId: f.project.id, role: 'do', capabilities: ['github:actions:write'] as any,
      audience: ['@creator'], recipients: ['owner'], reason: 'To re-run CI', requestedBy: `task-agent:${taskId}:do` });
    case 'authorization': return void await new AuthorizationRequests(f.store, org).request({ target: { kind: 'task', taskId }, projectId: f.project.id,
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] } as any, capabilities: [], missingCapabilities: [],
      audience: ['@creator'], recipients: ['owner'], reason: 'To merge', requestedBy: 'user:dev' } as any);
    case 'credential': return void await new VaultItems(f.store, undefined, undefined, org).request({ taskId, projectId: f.project.id, caps: [], itemId: 'deploy-key', why: 'To deploy' });
    case 'connection': return void await connection({ id: 'conn_new' });
    case 'account': return void await connection({ id: 'conn_mine', ownerId: 'owner', reconnects: 'conn_old', status: 'connecting' });
    case 'project-account': return void await connection({ id: 'conn_project', ownerProjectId: f.project.id });
    case 'spend': return void await f.store.createPaymentSpendRequest({ organizationId: org, projectId: f.project.id, taskId, amount: 1200, currency: 'USD',
      merchant: 'Fly.io', why: 'A bigger machine', status: 'pending_approval' });
    case 'repository-access': return void await f.store.kvSet(`repository-access:request:${org}:${taskId}:racc_1`, JSON.stringify({ id: 'racc_1',
      type: 'repository-access', organizationId: org, taskId, projectId: f.project.id, repositoryId: 'repo', slug: 'acme/site', userId: 'dev', login: 'dev-gh',
      role: 'push', approvers: [{ userId: 'owner', login: 'ann-gh' }], recipients: ['owner'], status: 'pending', createdAt: now }));
    case 'elicitation': return void await f.store.kvSet(`mcp-elicitation:${taskId}:el_1`, JSON.stringify({ id: 'el_1', organizationId: org, projectId: f.project.id,
      taskId, role: 'do', source: { kind: 'account', connectionId: 'conn_mine', label: 'Gmail', server: 'gmailmcp.googleapis.com' }, deciders: { userId: 'owner' },
      tool: 'create_filter', request: { mode: 'form', message: 'Create a filter for mail from github.com?', requestedSchema: { type: 'object', properties: {} } },
      fingerprint: 'f', status: 'open', createdAt: now }));
    // Browsing through Ann's computer (wiki features/browsing-relay): hers alone to decide.
    case 'relay': return void await f.store.kvSet('relay:request:rrq_1', JSON.stringify({ id: 'rrq_1', taskId, projectId: f.project.id, organizationId: org,
      owner: 'owner', requester: 'dev', why: 'The shop blocks cloud servers', status: 'pending', createdAt: now, updatedAt: now }));
    // An environment change asking for approval (wiki features/project-environment): whoever may change the project's settings.
    case 'environment': return void await f.store.kvSet(`environment-change:${taskId}:env_1`, JSON.stringify({ id: 'env_1', taskId, projectId: f.project.id,
      organizationId: org, change: { setup: ['apt-get install -y texlive'] }, before: { setup: [] },
      checks: [], checkState: 'passed',
      via: 'approval', status: 'pending', audience: ['@creator'], createdAt: now, updatedAt: now }));
    case 'review': case 'review-named': return;
  }
}

describe('every kind of decision in the catalogue reaches the to-do list', () => {
  it('maps each kind to a "You" item, shown to whoever may decide it and as "Waiting on …" to others', async () => {
    const reached: Record<string, { decider?: unknown; other?: unknown }> = {};
    for (const kind of DECISION_KIND_NAMES) {
      const review = kind === 'review' || kind === 'review-named';
      const f = await fixture(review ? { stage: 'review', actions: REVIEW_ACTIONS,
        ...(kind === 'review-named' ? { confirmationPolicy: { targets: [{ kind: 'user', userId: 'owner' }], rule: 'any' } } : {}) } : {});
      await seedEveryKind(f, kind);
      const read = async (user: string) => (await f.api.listTodos(await f.tokenFor(user), f.task.id)).items.find((item) => item.kind === kind);
      const decider = await read('user:owner');
      reached[kind] = { decider: decider && { owner: decider.owner, done: decider.done, mayDecide: decider.mayDecide, titled: !!decider.title } };
      // Only the owner decides each of these here (a maintainer's capabilities,
      // their own account, the GitHub admin, the named reviewer); the developer sees whom it waits on.
      if (!['question', 'attention', 'connection'].includes(kind)) {
        const other = await read('user:dev');
        reached[kind]!.other = other && { mayDecide: other.mayDecide, waitingOn: other.waitingOn, dismissible: !!other.dismissRoute };
      }
    }
    for (const kind of DECISION_KIND_NAMES) {
      expect(reached[kind]?.decider, `${kind}: no "You" item`).toEqual({ owner: 'you', done: false, mayDecide: true, titled: true });
      if (reached[kind]!.other !== undefined)
        expect(reached[kind]!.other, `${kind}: the developer may not decide it`).toEqual({ mayDecide: false, waitingOn: 'Ann', dismissible: false });
    }
  }, 60_000);

  it('the kinds For you answers through their items carry one-click answers for their decider alone (task #1567)', async () => {
    const answers: Record<string, unknown> = {};
    for (const kind of ['elicitation', 'spend', 'relay', 'environment'] as const) {
      const f = await fixture();
      await seedEveryKind(f, kind);
      const read = async (user: string) => (await f.api.listTodos(await f.tokenFor(user), f.task.id)).items.find((item) => item.kind === kind);
      const decider = await read('user:owner');
      answers[kind] = { owner: decider?.actions?.map((action) => `${action.label} ${action.route?.method} ${action.route?.path.replace(f.task.id, ':task')} ${JSON.stringify(action.route?.body ?? {})}`),
        dev: (await read('user:dev'))?.actions };
    }
    expect(answers).toEqual({
      // An app's plain confirmation (a browser card: tests/for-you-request-answers.test.ts).
      elicitation: { owner: ['Accept POST /api/tasks/:task/elicitations/el_1 {"action":"accept"}', 'Decline POST /api/tasks/:task/elicitations/el_1 {"action":"decline"}'], dev: undefined },
      spend: { owner: [expect.stringMatching(/^Approve POST \/api\/payments\/requests\/[^/]+\/approve \{\}$/), expect.stringMatching(/^Deny POST \/api\/payments\/requests\/[^/]+\/deny \{\}$/)], dev: undefined },
      relay: { owner: ['Allow POST /api/relay/requests/rrq_1/allow {}', 'Always POST /api/relay/requests/rrq_1/allow {"always":true}', 'Decline POST /api/relay/requests/rrq_1/deny {}'], dev: undefined },
      environment: { owner: ['Apply POST /api/tasks/:task/environment-changes/env_1/apply {}', 'Decline POST /api/tasks/:task/environment-changes/env_1/decline {}'], dev: undefined },
    });
  }, 60_000);

  it('every request event tavya raises is a kind of the catalogue, with a label and a ✕ rule', () => {
    const covered = new Set(Object.values(DECISION_KINDS).flatMap((info) => info.events));
    const raised = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(at);
        // An event's type in code (`type: '…'`, record(task, '…')): not a comment, nor an audit action of the same shape.
        else if (at.endsWith('.ts')) for (const line of fs.readFileSync(at, 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)))
          for (const match of line.matchAll(/(action:\s*)?['`]([a-z][a-z-]*\.(?:approval-requested|requested))['`]/g)) if (!match[1]) raised.add(match[2]!);
      }
    };
    walk(path.resolve('src'));
    expect(raised.size).toBeGreaterThan(4);
    for (const type of raised) expect(covered, `${type} has no decision kind (src/domain/decision-kinds.ts) and so no to-do item`).toContain(type);
    for (const kind of DECISION_KIND_NAMES) {
      expect(DECISION_KINDS[kind].label).toMatch(/\S/);
      // A Review is decided, never put aside; everything else has a ✕.
      expect(DECISION_KINDS[kind].dismiss === undefined).toBe(kind === 'review' || kind === 'review-named');
    }
  });
});

describe('Not now: a question put aside', () => {
  it('leaves the open items and For me, tells the agent, and comes back when asked again', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const until = Date.now() + 3_600_000;
    const wait = { kind: 'human', reason: 'input', detail: 'Reminder: Apple and Google take days to verify you.', until };
    await f.save({ status: 'waiting', waitingFor: wait, messages: [asked('a1', wait.detail)] });
    const rows = async () => (await f.store.listInbox('owner', 'org_personal')).filter((row) => row.taskId === f.task.id && row.kind === 'escalated');
    expect(await rows()).toHaveLength(1);
    const [item] = (await f.api.listTodos(owner, f.task.id)).items;
    expect(item).toMatchObject({ id: 'question:a1', dismiss: 'not-now', dismissRoute: { method: 'POST', path: `/api/tasks/${f.task.id}/todos/question%3Aa1/dismiss` } });

    const after = await f.api.dismissTodo(owner, f.task.id, 'question:a1');
    expect(after.items).toMatchObject([{ id: 'question:a1', done: false, dismissed: { by: 'user:owner', byLabel: 'Ann' } }]);
    expect(await rows()).toEqual([]);
    // A later tick of the same wait does not bring it back to For me.
    await f.save({ status: 'waiting', waitingFor: { ...wait, summary: 'still' }, messages: [asked('a1', wait.detail)] });
    expect(await rows()).toEqual([]);
    // The agent carries on at its deadline: told on its next turn, not woken.
    expect(f.followUps()).toEqual([]);
    expect(await f.api.takeTodoNotice(f.task.id)).toBe('Ann put aside "Reminder: Apple and Google take days to verify you." (Not now) without answering it.');
    // Asked again, it is a new question: open, and in For me again.
    const again = { ...wait, detail: 'Have Apple and Google verified you yet?', until: until + 1 };
    await f.save({ status: 'waiting', waitingFor: again, messages: [asked('a1', wait.detail), asked('a2', again.detail, 9)] });
    expect((await f.api.listTodos(owner, f.task.id)).items.map((entry) => [entry.id, !!entry.dismissed])).toEqual([['question:a2', false]]);
    expect(await rows()).toHaveLength(1);
    const audit = (await f.store.db.prepare("SELECT detail FROM audit_log WHERE action='todo.dismissed'").all()) as any[];
    expect(JSON.parse(audit[0].detail)).toMatchObject({ itemId: 'question:a1', kind: 'question', by: 'user:owner' });
  });

  it('a question with no deadline is told to the agent at once; a Review is not put aside; a request is ignored through its own route', async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: 'Which plan should I buy?' }, messages: [asked('a1', 'Which plan should I buy?')] });
    await f.api.dismissTodo(owner, f.task.id, 'question:a1');
    expect(f.followUps().map((message) => message.text)).toEqual(['Ann put aside "Which plan should I buy?" (Not now) without answering it. Carry on without it, or ask again later if you still need it.']);

    await new PermissionRequests(f.store, 'org_personal').request({ taskId: f.task.id, projectId: f.project.id, role: 'do', capabilities: ['github:actions:write'] as any,
      audience: ['@creator'], recipients: ['owner'], reason: 'To re-run CI', requestedBy: `task-agent:${f.task.id}:do` });
    const request = (await f.api.listTodos(owner, f.task.id)).items.find((entry) => entry.kind === 'permission')!;
    expect(request.dismissRoute).toEqual({ method: 'POST', path: `/api/permission-requests/${request.requestId}/resolve?organizationId=org_personal`, body: { action: 'dismiss' } });
    await expect(f.api.dismissTodo(owner, f.task.id, request.id)).rejects.toThrow(/ignore it with its own route/);

    const review = await fixture({ stage: 'review', actions: REVIEW_ACTIONS });
    await expect(review.api.dismissTodo(await review.tokenFor('user:owner'), review.task.id, `review:${review.task.id}`)).rejects.toThrow(/A Review is not put aside/);
  });
});

describe('the routes', () => {
  it('GET returns titles, bodies and derived items; PUT {order} is refused; POST …/dismiss puts a question aside', async () => {
    const f = await fixture();
    const { Gateway } = await import('../src/gateway/server.js');
    const { ContributionRegistry } = await import('../src/contrib/registry.js');
    const { Overlays } = await import('../src/store/overlays.js');
    const { findFreePortFrom } = await import('../src/util/ports.js');
    const gateway = await Gateway.create({ store: f.store, tokens: (f.api as any).deps.tokens, worlds: new WorldRegistry(), client: (f.api as any).deps.client,
      api: f.api, authorization: (f.api as any).deps.authorization, bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(),
      taskQueue: 'test', staticDir: path.resolve('web'), agentInfo: { provider: 'mock', reason: 'routes' } } as any);
    const running = await gateway.listen(await findFreePortFrom(49175));
    cleanup.push(() => running.close());
    const owner = await f.tokenFor('user:owner');
    const call = async (method: string, at: string, body?: unknown) => {
      const res = await fetch(`${running.url}/api/tasks/${f.task.id}/todos${at}`, { method, headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: FORM }, messages: [asked('a1', FORM)] });
    expect(await call('POST', '', { title: 'Check staging', body: 'At **staging.example.com**' })).toMatchObject({ status: 201, body: { title: 'Check staging', body: 'At **staging.example.com**' } });
    await new Promise((resolve) => setTimeout(resolve, 3));
    const second = (await call('POST', '', { title: 'Check prod' })).body.id;
    const listed = await call('GET', '');
    expect(listed.body.items.map((item: any) => [item.title, item.kind ?? null])).toEqual([['Which domain?', 'question'], ['Check prod', null], ['Check staging', null]]);
    expect(listed.body.items[0]).toMatchObject({ path: `/personal/asks/tasks/${f.task.num}`, form: expect.stringContaining('Which domain?') });
    // Newest first: a hand-made order is refused, saying why (a console from before still offers dragging).
    expect(await call('PUT', '', { order: [second] })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/newest first/) } });
    expect((await call('POST', '/form%3Aa1%3A0/dismiss')).body.items[0]).toMatchObject({ id: 'form:a1:0', dismissed: { byLabel: 'Ann' } });
    expect((await call('GET', '/form%3Aa1%3A0/dismiss')).status).toBe(405);
  });
});

/**
 * Task #1128 (admin_docs #6): a task has one card per app, so one "You" item
 * per app. Records stacked before that rule fold into one on the next sweep;
 * an Ignored request asked again is heard again (as a question's Not now is).
 */
describe('connection requests: one "You" item per app', () => {
  const connections = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const { ServiceConnections } = await import('../src/integrations/service-connections.js');
    return new ServiceConnections(f.store, { deleteHandle: async () => {} } as any);
  };
  const record = (f: Awaited<ReturnType<typeof fixture>>, over: Record<string, unknown>) => f.store.kvSet(`service-connection:${over.id}`, JSON.stringify({
    organizationId: 'org_personal', toolkit: 'mcp:gmailmcp.googleapis.com', label: 'Gmail', mcp: { url: 'https://gmailmcp.googleapis.com/mcp', auth: 'oauth' },
    projectIds: [], taskId: f.task.id, role: 'do', ownerId: 'owner', status: 'expired', ...over }));
  const items = async (f: Awaited<ReturnType<typeof fixture>>) =>
    (await f.api.listTodos(await f.tokenFor('user:owner'), f.task.id)).items.filter((item) => item.kind === 'connection' || item.kind === 'account');

  it('folds #6\'s four stacked requests into one item, which stays open on the newest ask', async () => {
    const f = await fixture();
    // As admin_docs #6 recorded them: an expired request, three sign-ins again of it.
    await record(f, { id: 'conn_mx08', why: 'Create the Gmail filters', createdAt: 1, updatedAt: 1 });
    await record(f, { id: 'conn_mx09', reconnects: 'conn_mx08', why: 'Expired; sign in again', createdAt: 2, updatedAt: 2 });
    await record(f, { id: 'conn_mx0v', reconnects: 'conn_mx08', why: 'Create the filters', createdAt: 3, updatedAt: 3 });
    await record(f, { id: 'conn_mx0x', reconnects: 'conn_mx08', why: 'Add the redirect URI first', status: 'requested', createdAt: 4, updatedAt: 4 });
        await (await connections(f)).reconcile(async () => true);
    const after = (await (await connections(f)).all()).filter((c) => ['requested', 'connecting', 'expired'].includes(c.status));
    expect(after.map((c) => c.id)).toEqual(['conn_mx0x']);
    expect(after[0]!.supersedes).toEqual(['conn_mx08', 'conn_mx09', 'conn_mx0v']);
    expect((await items(f)).map((item) => [item.id, item.done])).toEqual([['account:conn_mx0x', false]]);
  });

  it('an Ignored request comes back as the same item when the agent asks again', async () => {
    const f = await fixture();
    await record(f, { id: 'conn_gmail', toolkit: 'gmail', mcp: undefined, ownerId: undefined, projectIds: [f.project.id], status: 'requested',
      why: 'To read invoices', createdAt: 1, updatedAt: 1 });
    const service = await connections(f);
    await service.dismiss('org_personal', 'conn_gmail', 'user:owner');
    // Put off, it asks nobody and no longer holds the agent's turn; it stays on the card, folded, still decidable.
    expect((await items(f)).map((item) => [item.id, item.done, !!item.dismissed, item.mayDecide])).toEqual([['connection:conn_gmail', false, true, true]]);
    const again = await service.request('org_personal', 'gmail', f.task.id, 'do', 'To read this month\'s invoices');
    expect(again).toMatchObject({ id: 'conn_gmail', why: 'To read this month\'s invoices' });
    expect(again.dismissed).toBeUndefined();
    expect((await items(f)).map((item) => [item.id, item.done, !!item.dismissed])).toEqual([['connection:conn_gmail', false, false]]);
  });
});

/**
 * #1391: a question answered through its route closes everywhere, and one
 * routed to an agent is never a person's step unless it is escalated to them.
 */
describe('a question routed to an agent', () => {
  const STAGING = '```form\n{"title": "Staging server", "fields": [{"name": "choice", "label": "Which option?", "type": "choice", "options": ["A", "B", "Both"]}]}\n```';
  const responderSays = (id: string, text: string, ts: number, to: string[] = ['agent:do']) => ({ id, role: 'agent', author: 'responder', text, ts, to });

  it("the Responder's answer — its reply or its message to the agent — closes that agent's form, in words", () => {
    const form = asked('ask-9', `Pick one.\n\n${STAGING}`, 2);
    for (const reply of [responderSays('responder-12', 'Both: watch cx33 for 7 days, then one.com M.', 3),
      // Its message_agent to the main agent, said as itself (KarmaxApi.messageAgent).
      responderSays('u-msg', 'DECISION: Both.', 3)]) {
      const asks = conversationAsks({ status: 'active', messages: [form, reply] as any });
      expect(asks).toMatchObject([{ id: 'form:ask-9:0', done: true, doneBy: 'agent:responder', doneByLabel: 'Responder', asker: 'do' }]);
    }
    // Its own question to someone else answers nothing, and is not closed by itself.
    const own = responderSays('ask-13', 'Which option, CEO?', 3, []);
    const asks = conversationAsks({ status: 'active', messages: [form, { ...own, asks: true }] as any });
    expect(asks.map((ask) => [ask.id, ask.done, ask.asker])).toEqual([['form:ask-9:0', false, 'do'], ['question:ask-13', false, 'responder']]);
  });

  it('the task that created it answers a form in words: its message to the agent that asked closes it', () => {
    const form = asked('ask-9', `Pick one.\n\n${STAGING}`, 2);
    const ceo = { id: 'u-ceo', role: 'user', author: 'task:ceo', authorLabel: 'Task #2', text: 'DECISION: Both. Watch cx33 for 7 days.', ts: 3 };
    expect(conversationAsks({ status: 'active', messages: [form, ceo] as any }, { answeringTasks: ['ceo'] }))
      .toMatchObject([{ id: 'form:ask-9:0', done: true, doneBy: 'task:ceo', doneByLabel: 'Task #2' }]);
    // A task it does not report to answers nothing.
    expect(conversationAsks({ status: 'active', messages: [form, { ...ceo, author: 'task:other' }] as any }, { answeringTasks: ['ceo'] }))
      .toMatchObject([{ id: 'form:ask-9:0', done: false }]);
  });

  it('a question asked of people by name (escalate_to_human) is theirs: a message from the task it reports to answers nothing (#1494)', () => {
    const sms = '```form\n{"title": "Google SMS code", "fields": [{"name": "code", "label": "6-digit code"}]}\n```';
    const form = { ...asked('ask-925a', `Google has just texted a code. Reply with it now.\n\n${sms}`, 2), to: ['@creator'] };
    const question = { ...asked('ask-77', 'Is the phone with +44 7771 next to you?', 2), to: ['@creator'], asks: true };
    // The CEO's note about a port clash, to the agent that asked (20:51 on #1456).
    const ceo = { id: 'u-ceo', role: 'user', author: 'task:ceo', authorLabel: 'Task #2', text: 'Port 9222 is taken by #1492: use 9223.', ts: 3, to: ['agent:do'] };
    for (const ask of [form, question]) {
      const [open] = conversationAsks({ status: 'active', messages: [ask, ceo] as any }, { answeringTasks: ['ceo'], openFrom: 0 });
      expect(open).toMatchObject({ done: false, people: true });
      // A person's answer closes it.
      const [done] = conversationAsks({ status: 'active', messages: [ask, ceo, answer('u-1', '- 6-digit code: 482913', 4)] as any }, { answeringTasks: ['ceo'], openFrom: 0 });
      expect(done).toMatchObject({ done: true, doneBy: 'user:owner' });
    }
    // The same form asked of no one by name stays the CEO's to answer in words (#1391).
    const [routed] = conversationAsks({ status: 'active', messages: [{ ...form, to: undefined }, ceo] as any }, { answeringTasks: ['ceo'], openFrom: 0 });
    expect(routed).toMatchObject({ done: true, doneBy: 'task:ceo' });
    expect(routed!.people).toBeUndefined();
  });

  it("while its agent Responder answers it, the main agent's question waits on the Responder, not on a person", async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const form = asked('ask-9', `Pick one.\n\n${STAGING}`, 2);
    await f.save({ status: 'waiting', waitingFor: { kind: 'responder', detail: form.text }, messages: [form] });
    expect((await f.api.listTodos(owner, f.task.id)).items).toMatchObject([
      { id: 'form:ask-9:0', done: false, mayDecide: false, waitingOn: 'the Responder' }]);
    // The Responder asks a question of its own, put to the agent that created the task:
    // the main agent's form still waits on the Responder; the Responder's on that task's agent.
    const ceo = await f.store.createTask({ projectId: f.project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: {} as any });
    const own = { ...responderSays('ask-13', 'Which option, CEO?', 3, []), asks: true };
    await f.save({ status: 'waiting', waitingFor: { kind: 'parent', reviewerTask: ceo.id, participant: 'responder', detail: own.text }, messages: [form, own] });
    expect((await f.api.listTodos(owner, f.task.id)).items.map((item) => [item.id, item.mayDecide, item.waitingOn])).toEqual([
      ['question:ask-13', false, `Task #${ceo.num}'s agent`], ['form:ask-9:0', false, 'the Responder']]);
    // Escalated to people, it is theirs.
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', audience: ['user:owner'], participant: 'responder', detail: own.text }, messages: [form, own] });
    expect((await f.api.listTodos(owner, f.task.id)).items.find((item) => item.id === 'question:ask-13')).toMatchObject({ mayDecide: true });
  });

  it("Not now on the Responder's own question tells the Responder, whose pause it ends — not the main agent", async () => {
    const f = await fixture();
    const owner = await f.tokenFor('user:owner');
    const own = { ...responderSays('ask-13', 'Which option?', 3, []), asks: true };
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', audience: ['user:owner'], participant: 'responder', detail: own.text },
      messages: [asked('ask-9', 'Pick one.', 2), own] });
    await f.api.dismissTodo(owner, f.task.id, 'question:ask-13');
    expect(f.followUps().map((message) => message.text)).toEqual([expect.stringContaining('(Not now) without answering it.')]);
    expect(f.followUpRoles()).toEqual(['responder']);
  });

  it("the Responder's message_agent to its own task is said as the Responder, to the agent it names — not as an anonymous person", async () => {
    const f = await fixture();
    await f.api.messageAgent(f.responderToken, f.task.id, 'DECISION: Both.');
    expect(f.followUps()).toMatchObject([{ role: 'agent', author: 'responder', to: ['agent:do'], text: 'DECISION: Both.' }]);
    // The main agent's own message_agent stays as it was.
    await f.api.messageAgent(f.agentToken, f.task.id, 'note to self');
    expect(f.followUps()[1]).not.toHaveProperty('author');
  });
});

// #1852 (src/domain/ask-answers.ts): one list of an ask's one-tap answers, which a task-list row and every
// notification offer, computed per reader. Only for whoever may decide it; grants need an unlocked device.
describe('one-tap answers: the one list rows and notifications offer', () => {
  it('each kind of the catalogue offers its decider exactly its one-tap answers, and nobody else any', async () => {
    const shown: Record<string, unknown> = {};
    const QUICK = '```form\n{"fields": [{"name": "region", "label": "Which region?", "type": "choice", "options": ["EU", "US"]}]}\n```';
    for (const kind of DECISION_KIND_NAMES) {
      const review = kind === 'review' || kind === 'review-named';
      const f = await fixture(review ? { stage: 'review', actions: REVIEW_ACTIONS,
        ...(kind === 'review-named' ? { confirmationPolicy: { targets: [{ kind: 'user', userId: 'owner' }], rule: 'any' } } : {}) } : {});
      await seedEveryKind(f, kind);
      if (kind === 'question') await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: `Which region?\n\n${QUICK}` }, messages: [asked('a1', `Which region?\n\n${QUICK}`)] });
      const read = async (user: string) => (await f.api.listTodos(await f.tokenFor(user), f.task.id, { answers: true })).items.find((item) => item.kind === kind);
      const words = (item: Awaited<ReturnType<typeof read>>) => item?.inlineAnswers?.map((a) => `${a.label}${a.primary ? '*' : ''}${a.unlock ? ' 🔒' : ''}`);
      shown[kind] = { owner: words(await read('user:owner')), dev: words(await read('user:dev')) };
      // Without asking for them, a read carries none (the task page's reads stay as they were).
      expect((await f.api.listTodos(await f.tokenFor('user:owner'), f.task.id)).items.some((item) => item.inlineAnswers)).toBe(false);
    }
    expect(shown).toEqual({
      question: { owner: ['EU', 'US'], dev: undefined },
      attention: { owner: undefined, dev: undefined },
      permission: { owner: ['Allow* 🔒', 'Deny'], dev: undefined },
      authorization: { owner: ['Allow* 🔒', 'Deny'], dev: undefined },
      // Not in the vault: only Deny is one tap; Allow is the fill-in card's.
      credential: { owner: ['Deny'], dev: undefined },
      // Connecting signs in (or reuses an account): on the task or the row's own Connect, never one tap here.
      connection: { owner: undefined, dev: undefined },
      account: { owner: undefined, dev: undefined },
      'project-account': { owner: undefined, dev: undefined },
      spend: { owner: ['Approve* 🔒', 'Deny'], dev: undefined },
      'repository-access': { owner: ['Give access* 🔒', 'Deny'], dev: undefined },
      elicitation: { owner: ['Accept* 🔒', 'Decline'], dev: undefined },
      relay: { owner: ['Allow* 🔒', 'Always 🔒', 'Decline'], dev: undefined },
      environment: { owner: ['Apply* 🔒', 'Decline'], dev: undefined },
      review: { owner: ['Finish* 🔒'], dev: undefined },
      'review-named': { owner: ['Finish* 🔒'], dev: undefined },
    });
  }, 90_000);

  it('an answer is read again when given: open, changed for an answer no longer offered, answered once decided', async () => {
    const f = await fixture();
    await seedEveryKind(f, 'permission');
    const owner = await f.tokenFor('user:owner');
    const item = (await f.api.listTodos(owner, f.task.id, { answers: true })).items.find((candidate) => candidate.kind === 'permission')!;
    const open = await f.api.inlineAnswer(owner, f.task.id, item.id, 'deny');
    expect(open.state).toBe('open');
    expect(open.state === 'open' && open.answer.route).toEqual({ method: 'POST', body: { action: 'deny' },
      path: `/api/permission-requests/${item.requestId}/resolve?organizationId=org_personal` });
    expect((await f.api.inlineAnswer(owner, f.task.id, item.id, 'always')).state).toBe('changed');
    // The developer may not decide it: no answer is theirs, whatever they name.
    expect((await f.api.inlineAnswer(await f.tokenFor('user:dev'), f.task.id, item.id, 'deny')).state).toBe('changed');
    await new PermissionRequests(f.store, 'org_personal').resolve(item.requestId!, { action: 'deny', by: 'user:owner' });
    expect((await f.api.inlineAnswer(owner, f.task.id, item.id, 'deny')).state).toBe('answered');
    expect((await f.api.inlineAnswer(owner, f.task.id, 'permission:nope', 'deny')).state).toBe('answered');
  }, 30_000);

  it('a notification finds its ask: a request by its id, a question, a Review', async () => {
    const f = await fixture({ stage: 'review', actions: REVIEW_ACTIONS });
    const list = await f.api.listTodos(await f.tokenFor('user:owner'), f.task.id, { answers: true });
    const review = f.api.inboxAskItem({ kind: 'review-requested', taskId: f.task.id }, undefined, list);
    expect(review?.inlineAnswers?.map((a) => a.id)).toEqual(['confirm']);
    // Its row's Finish says what it does, as the task's own Finish does.
    expect(review?.inlineAnswers?.[0]).toMatchObject({ label: 'Finish', tip: 'Approve and merge the PR' });
    expect(f.api.inboxAskItem({ kind: 'mentioned', taskId: f.task.id }, undefined, list)).toBeUndefined();
  });
});
