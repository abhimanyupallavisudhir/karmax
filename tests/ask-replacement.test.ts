import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { conversationAsks, formIdentity } from '../src/domain/task-asks.js';
import { parseForm } from '../src/domain/message-forms.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import { TOOL_SCHEMAS } from '../src/agent/tools.js';
import { unansweredAskNote } from '../src/workflows/agent-wait.js';
import ASKED_1190 from './fixtures/ask-1190.json' with { type: 'json' };

/**
 * One open copy of a question (task #1203, wiki features/task-todos § One
 * copy of a question): #1190's agent asked the same three-question form with
 * `pause(needs_input, minutes)` three times as each timer ran out, and the
 * person saw it three times on the to-do card.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

const DO_ACTIONS = [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }];

async function fixture() {
  const store = await Store.create(':memory:');
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }]);
  const project = await store.createProject('Asks');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (principal: string) => (await tokens.mintPrincipal(
    principal, await authorization.capabilities(principal, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
  const signals: unknown[][] = [];
  const client = { workflow: {
    getHandle: () => ({ signal: async (...args: unknown[]) => { signals.push(args); }, query: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
  const task = await store.createTask({ projectId: project.id, title: 'Mobile', workflow: 'software-dev', workflowVersion: '1.30.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'ship the apps', 'agent:do': { provider: 'mock' } } as any });
  const save = (over: Record<string, unknown> = {}) => store.saveView(task.id, { taskId: task.id, title: 'Mobile', workflow: 'software-dev', stage: 'do',
    status: 'active', messages: [PROMPT], actions: DO_ACTIONS, state: {}, updatedAt: Date.now(), ...over } as any);
  await save();
  const caps = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
  const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
    ceiling: caps, grantorCaps: caps })).token;
  return { store, api, task, project, tokenFor, agentToken, save, signals };
}

const PROMPT = { id: 'm0', role: 'user', text: 'ship the apps', ts: 1, author: 'user:owner', authorLabel: 'Ann' };
/** #1190's form, as its agent asked it (abridged prose). */
const IOS_FORM = '```form\n' + JSON.stringify({ title: 'Fix the iOS profiles', fields: [
  { name: 'portal', label: 'Who does the portal step?', type: 'choice', options: ['I do it now', 'Give the agent an App Store Connect key'] },
  { name: 'rebuild', label: 'Then may the agent rebuild the profiles and re-run Mobile?', type: 'toggle' },
] }) + '\n```';
const ask = (id: string, ts: number, prose = 'The iOS signing profiles are stale.') => ({ id, role: 'agent', text: `${prose}\n\n${IOS_FORM}`, ts, asks: true });
const note = (id: string, ts: number, minutes: number) => ({ id, role: 'user', ts,
  text: `(Resumed: nobody answered within your ${minutes}-minute limit. Carry on without the answer, or pause again to keep waiting.)` });
const work = (id: string, ts: number, text: string) => ({ id, role: 'agent', text, ts });
const reply = (id: string, ts: number, text: string) => ({ id, role: 'user', text, ts, author: 'user:owner', authorLabel: 'Ann' });

/**
 * #1190 on 2026-12-03, verbatim: asked at 02:3x (45 min), again at 03:12
 * (60 min) and at 04:12 (180 min), never answered. Not identical: each copy
 * rewords a label or an option, as agents re-asking do; title and fields stay.
 */
const [ASK_9, ASK_12, ASK_15] = ASKED_1190.messages.map((m) => ({ ...m, asks: true as const }));
const SEQUENCE_1190 = [PROMPT,
  ASK_9, note('wait-10', ASK_9!.ts + 45 * 60_000, 45), work('a11', ASK_9!.ts + 45 * 60_000 + 1, 'Still blocked on the profiles; the Android build is green.'),
  ASK_12, note('wait-13', ASK_12!.ts + 60 * 60_000, 60), work('a14', ASK_12!.ts + 60 * 60_000 + 1, 'Checked the Android listing.'),
  ASK_15];

describe('one open copy of a question (#1190)', () => {
  it('three timed asks of the same form leave one open item, the latest; the earlier two are Replaced', async () => {
    const f = await fixture();
    await f.save({ status: 'waiting', messages: SEQUENCE_1190,
      waitingFor: { kind: 'human', reason: 'input', detail: SEQUENCE_1190.at(-1)!.text, until: Date.now() + 3 * 3_600_000 } });
    const items = (await f.api.listTodos(await f.tokenFor('user:owner'), f.task.id)).items.filter((item) => item.kind);
    const open = items.filter((item) => !item.done && !item.dismissed && !item.replaced && !item.withdrawn);
    expect(open.map((item) => [item.id, item.title, !!item.wait])).toEqual([['form:ask-15:0', 'Fix the iOS profiles', true]]);
    expect(open[0]!.body).toMatch(/^\*\*iOS 1\.0\.1 to TestFlight needs one step/);
    // The earlier copies fold as Replaced by the current one: listed after it, not answerable.
    expect(items.filter((item) => item.replaced).map((item) => [item.id, item.replaced!.by, !!item.dismissRoute, !!item.wait]))
      .toEqual([['form:ask-9:0', 'form:ask-15:0', false, false], ['form:ask-12:0', 'form:ask-15:0', false, false]]);
    expect(items.indexOf(open[0]!)).toBeLessThan(items.findIndex((item) => item.replaced));
  });

  it('the question stays open after a timed ask runs out; an answer reads as the current copy\'s only in its wording', async () => {
    const after = [...SEQUENCE_1190, note('wait-16', ASK_15!.ts + 180 * 60_000, 180), work('a17', ASK_15!.ts + 180 * 60_000 + 1, 'Working on the store listing meanwhile.')];
    // The timer ran out: the task is working again, the question still open.
    let asks = conversationAsks({ status: 'active', messages: after as any });
    expect(asks.filter((a) => !a.done && !a.replaced).map((a) => [a.id, !!a.wait])).toEqual([['form:ask-15:0', false]]);
    // An old tab answers the first copy in its own wording ("(1)"): not the current question's answer.
    const old = reply('u18', ASK_15!.ts + 200 * 60_000, '- Who does the portal step (1)?: Owner: I\'ll do it myself and reply when done\n- Then may the agent do steps 2 and 3?: Yes');
    asks = conversationAsks({ status: 'active', messages: [...after, old] as any });
    expect(asks.filter((a) => a.done)).toEqual([]);
    // Answered as the current copy asks it: done, by them; the copies stay Replaced.
    const answer = reply('u19', ASK_15!.ts + 201 * 60_000, '- Who does the portal step?: Me: I\'ll do it and reply when done\n- Then may the agent rebuild the profiles and re-run Mobile?: Yes');
    asks = conversationAsks({ status: 'active', messages: [...after, answer] as any });
    expect(asks.map((a) => [a.id, a.done, a.replaced?.by])).toEqual([
      ['form:ask-9:0', false, 'form:ask-15:0'], ['form:ask-12:0', false, 'form:ask-15:0'], ['form:ask-15:0', true, undefined]]);
    expect(asks[2]).toMatchObject({ doneBy: 'user:owner', doneByLabel: 'Ann' });
  });

  it('never merges different questions: another title, field, type or save target is another question', () => {
    const variant = (form: object) => '```form\n' + JSON.stringify(form) + '\n```';
    const id = (form: object) => formIdentity(parseForm(JSON.stringify(form)).form!);
    const base = { title: 'Pick a region', fields: [{ name: 'region', label: 'Region', type: 'choice', options: ['us', 'eu'] }] };
    const different = [
      { ...base, title: 'Pick a backup region' },
      { ...base, fields: [{ ...base.fields[0], name: 'zone' }] },
      { ...base, fields: [{ ...base.fields[0], type: 'text' }] },
      { ...base, fields: [...base.fields, { name: 'zone', label: 'Zone' }] },
      { ...base, save: { method: 'POST', path: '/api/projects/p1/secrets', body: { name: 'REGION', value: '{{region}}' } } },
    ];
    for (const other of different) expect(id(other), JSON.stringify(other)).not.toBe(id(base));
    // Its wording — a label, an option, a hint — may change: the same question.
    for (const same of [{ ...base, fields: [{ ...base.fields[0], label: 'Data region', options: ['us', 'eu', 'ap'], hint: 'Where your users are' }] }])
      expect(id(same)).toBe(id(base));
    // Without a title the labels say what it asks.
    expect(id({ label: 'Which database?', options: ['Postgres', 'SQLite'] })).not.toBe(id({ label: 'Which cache?', options: ['Postgres', 'SQLite'] }));
    expect(id({ label: 'Which database?', options: ['Postgres', 'SQLite'] })).toBe(id({ label: 'Which database?', options: ['Postgres', 'SQLite', 'MySQL'] }));
    const messages = [PROMPT, work('a1', 10, variant(base)), ...different.map((form, i) => work(`a${i + 2}`, 20 + i, variant(form)))];
    expect(conversationAsks({ status: 'active', messages: messages as any }).filter((a) => a.replaced)).toEqual([]);
  });

  it('a question in prose (a needs_input pause) is one open item too, answered by any reply', () => {
    const q = (id: string, ts: number) => ({ id, role: 'agent', text: 'Which Apple team should sign the apps?', ts, asks: true });
    const messages = [PROMPT, q('ask-1', 10), note('wait-2', 20, 30), q('ask-3', 30), note('wait-4', 40, 30)];
    let asks = conversationAsks({ status: 'active', messages: messages as any });
    expect(asks.map((a) => [a.id, a.done, a.replaced?.by])).toEqual([['question:ask-1', false, 'question:ask-3'], ['question:ask-3', false, undefined]]);
    asks = conversationAsks({ status: 'active', messages: [...messages, reply('u5', 50, 'The company team, ABCD1234.')] as any });
    expect(asks.map((a) => [a.id, a.done])).toEqual([['question:ask-1', false], ['question:ask-3', true]]);
    // An unmarked agent message is no question (asks from before stay as they were).
    expect(conversationAsks({ status: 'active', messages: [PROMPT, work('a1', 10, 'Which team?')] as any })).toEqual([]);
    // An ended task asks nothing.
    expect(conversationAsks({ status: 'done', messages: messages as any })).toEqual([]);
  });
});

describe('agents withdraw or replace what they asked', () => {
  const OPEN_FORM = [PROMPT, ask('ask-9', 100), note('wait-10', 200, 45)];

  it('withdraw_ask closes a question everywhere; only the asking task may', async () => {
    const f = await fixture();
    await f.save({ messages: OPEN_FORM });
    const owner = await f.tokenFor('user:owner');
    await expect(f.api.withdrawAsk(owner, 'form:ask-9:0')).rejects.toThrow(/Only the task that asked/);
    await expect(f.api.withdrawAsk(f.agentToken, 'form:ask-1:0')).rejects.toThrow(/no question or request form:ask-1:0 on this task; its open ones: form:ask-9:0/);
    const item = await f.api.withdrawAsk(f.agentToken, 'form:ask-9:0', { reason: 'Found the key in the vault' });
    expect(item).toMatchObject({ id: 'form:ask-9:0', done: false, withdrawn: { by: 'agent', byLabel: 'Agent', reason: 'Found the key in the vault' } });
    expect(item.dismissRoute).toBeUndefined();
    const list = (await f.api.listTodos(owner, f.task.id)).items;
    expect(list.filter((i) => i.kind).map((i) => [i.id, !!i.withdrawn])).toEqual([['form:ask-9:0', true]]);
    // Said again, it is the same: withdrawn once.
    expect((await f.api.withdrawAsk(f.agentToken, 'form:ask-9:0')).withdrawn?.reason).toBe('Found the key in the vault');
    const events = await f.store.eventsOfType(f.task.id, 'ask.withdrawn');
    expect(events.map((e: any) => e.payload)).toEqual([expect.objectContaining({ itemId: 'form:ask-9:0', how: 'withdrawn' })]);
    const audit = (await f.store.db.prepare("SELECT detail FROM audit_log WHERE action='ask.withdrawn'").all()) as any[];
    expect(audit).toHaveLength(1);
  });

  it('replaces: the old question closes as Replaced by the reworded one; an answer to the old wording no longer reads as an answer', async () => {
    const f = await fixture();
    await f.save({ messages: OPEN_FORM });
    const owner = await f.tokenFor('user:owner');
    // As pause(needs_input, replaces) does: closed first, the new ask said after.
    await f.api.withdrawAsk(f.agentToken, 'form:ask-9:0', { replaced: true });
    const reworded = { id: 'ask-12', role: 'agent', ts: Date.now() + 1, asks: true,
      text: 'Apple needs a portal step.\n\n```form\n{"title": "iOS signing", "fields": [{"name": "who", "label": "Who signs in to the Apple portal?"}]}\n```' };
    await f.save({ messages: [...OPEN_FORM, reworded] });
    let items = (await f.api.listTodos(owner, f.task.id)).items.filter((i) => i.kind);
    expect(items.map((i) => [i.id, i.done, i.replaced?.by])).toEqual([['form:ask-12:0', false, undefined], ['form:ask-9:0', false, 'form:ask-12:0']]);
    // An old tab answers the old form: it does not tick the new question.
    const stale = reply('u13', Date.now() + 2, '- Who does the portal step?: I do it now');
    await f.save({ messages: [...OPEN_FORM, reworded, stale] });
    items = (await f.api.listTodos(owner, f.task.id)).items.filter((i) => i.kind);
    expect(items.find((i) => i.id === 'form:ask-12:0')!.done).toBe(false);
    expect(items.find((i) => i.id === 'form:ask-9:0')!.done).toBe(false);
  });

  it('escalate_to_human replaces: checked first, closed once the new question is asked', async () => {
    const f = await fixture();
    await f.save({ messages: OPEN_FORM });
    // A wrong id stops the escalation before it asks anyone.
    await expect(f.api.escalateToHuman(f.agentToken, { audience: ['@creator'], message: 'Who signs?', replaces: 'form:nope:0' })).rejects.toThrow(/no question or request/);
    expect((await f.store.getTask(f.task.id))!.lastView!.messages.some((m: any) => m.text === 'Who signs?')).toBe(false);
  });

  it('withdraws a request of every kind the task raises; the person\'s list and For me drop it', async () => {
    const org = 'org_personal';
    const kinds = ['permission', 'credential', 'connection', 'project-account', 'spend', 'repository-access', 'relay'] as const;
    for (const kind of kinds) {
      const f = await fixture();
      const owner = await f.tokenFor('user:owner');
      const now = Date.now();
      const taskId = f.task.id;
      if (kind === 'permission') await (await import('../src/platform/permission-requests.js')).PermissionRequests.prototype.request.call(
        new (await import('../src/platform/permission-requests.js')).PermissionRequests(f.store, org), { taskId, projectId: f.project.id, role: 'do',
          capabilities: ['github:actions:write'] as any, audience: ['@creator'], recipients: ['owner'], reason: 'To re-run CI', requestedBy: `task-agent:${taskId}:do` });
      if (kind === 'credential') await new (await import('../src/autonomy/vault-items.js')).VaultItems(f.store, undefined, undefined, org)
        .request({ taskId, projectId: f.project.id, caps: [], itemId: 'deploy-key', why: 'To deploy' });
      if (kind === 'connection' || kind === 'project-account') await f.store.kvSet(`service-connection:conn_${kind}`, JSON.stringify({ id: `conn_${kind}`,
        organizationId: org, toolkit: 'gmail', label: 'Gmail', projectIds: [f.project.id], taskId, role: 'do', why: 'To read invoices', status: 'requested',
        createdAt: now, updatedAt: now, ...(kind === 'project-account' ? { ownerProjectId: f.project.id } : {}) }));
      if (kind === 'spend') await f.store.createPaymentSpendRequest({ organizationId: org, projectId: f.project.id, taskId, amount: 1200, currency: 'USD',
        merchant: 'Fly.io', why: 'A bigger machine', status: 'pending_approval' });
      if (kind === 'repository-access') await f.store.kvSet(`repository-access:request:${org}:${taskId}:racc_1`, JSON.stringify({ id: 'racc_1',
        type: 'repository-access', organizationId: org, taskId, projectId: f.project.id, repositoryId: 'repo', slug: 'acme/site', userId: 'dev', login: 'dev-gh',
        role: 'push', approvers: [{ userId: 'owner', login: 'ann-gh' }], recipients: ['owner'], status: 'pending', createdAt: now }));
      if (kind === 'relay') await f.store.kvSet('relay:request:rrq_1', JSON.stringify({ id: 'rrq_1', taskId, projectId: f.project.id, organizationId: org,
        owner: 'owner', requester: 'owner', why: 'Sign in to the bank', status: 'pending', createdAt: now, updatedAt: now }));
      const open = async () => (await f.api.listTodos(owner, taskId)).items.filter((i) => i.kind === kind && !i.done);
      const [item] = await open();
      expect(item, kind).toBeDefined();
      const withdrawn = await f.api.withdrawAsk(f.agentToken, item!.id, { reason: 'Not needed after all' });
      expect(withdrawn.done || (await open()).length === 0, kind).toBe(true);
      expect(await open(), `${kind}: still open after withdraw_ask`).toEqual([]);
      expect((await f.store.listInbox('owner', org)).filter((row) => row.taskId === taskId && row.kind === 'approval-requested'), kind).toEqual([]);
    }
  });

  it('refuses what the task did not ask: an error to look at, a Review, an app\'s question; a sign-in in progress', async () => {
    const f = await fixture();
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'error', detail: 'The deploy keeps failing.' } });
    await expect(f.api.withdrawAsk(f.agentToken, 'question:wait')).rejects.toThrow(/look at an error/);
    const now = Date.now();
    await f.save();
    await f.store.kvSet('service-connection:conn_mine', JSON.stringify({ id: 'conn_mine', organizationId: 'org_personal', toolkit: 'gmail', label: 'Gmail',
      projectIds: [], taskId: f.task.id, role: 'do', why: 'x', status: 'connecting', ownerId: 'owner', reconnects: 'conn_old', createdAt: now, updatedAt: now }));
    await expect(f.api.withdrawAsk(f.agentToken, 'account:conn_mine')).rejects.toThrow(/signing in to it now/);
  });
});

describe('superseded questions', () => {
  it('a question a person replied to and the agent then answered leaves with every copy it replaced', () => {
    const after = [...SEQUENCE_1190, reply('u16', ASK_15!.ts + 10, 'Hold off on iOS; do the desktop first.'), work('a17', ASK_15!.ts + 20, 'OK, desktop first.')];
    expect(conversationAsks({ status: 'active', messages: after as any })).toEqual([]);
  });
});

describe('what agents are told', () => {
  it('every agent: ask once, replace or withdraw; and the tools say so', () => {
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    const world = { kind: 'worktree', path: '/w', root: '/w', branch: 'b', base: 'main', handle: { id: 'w' } } as any;
    for (const role of ['do', 'responder', 'confirm']) {
      const prompt = assemblePrompt({ profile: { id: 'p', name: 'p', provider: 'claude', role, capabilities: [] } as any, role: role as any, task, world });
      expect(prompt, role).toContain('never send an unanswered question or request again');
      expect(prompt, role).toContain('withdraw_ask(id, reason?)');
      expect(prompt, role).toContain('with minutes too, you carry on without it once they pass, and the question stays open');
    }
    const tool = (name: string) => TOOL_SCHEMAS.find((schema) => schema.name === name)!;
    for (const name of ['pause', 'escalate_to_human', 'request_permission', 'request_credential', 'request_connection'])
      expect(JSON.stringify(tool(name)), name).toMatch(/never send it again/);
    expect(JSON.stringify(tool('request_spend'))).toContain('never request it again');
    expect(Object.keys((tool('pause').parameters as any).properties)).toContain('replaces');
    expect(Object.keys((tool('escalate_to_human').parameters as any).properties)).toContain('replaces');
    expect(tool('withdraw_ask').parameters).toMatchObject({ required: ['id'] });
  });

  it('a timed ask nobody answered: still open, named, never asked again', () => {
    expect(unansweredAskNote(45, ['form:ask-15:0'])).toBe('(Resumed: nobody has answered yet within your 45-minute limit. Your question ("form:ask-15:0") is still open: '
      + 'the people you asked see it on this task and can answer it at any time, and their answer will reach you as a message. Do not ask it again. '
      + 'Carry on with what you can without it; if it has changed, ask the new version with replaces: "form:ask-15:0"; if you no longer need it, withdraw it with withdraw_ask.)');
  });
});
