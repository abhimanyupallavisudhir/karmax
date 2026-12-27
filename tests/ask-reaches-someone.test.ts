import { describe, expect, it } from 'vitest';
import type { Store } from '../src/store/db.js';
import { ASKS_STAY_OPEN_FROM, CREATOR_ASK_PATIENCE_MS, askReach, conversationAsks, type TodoAsk } from '../src/domain/task-asks.js';
import { unansweredAskNote } from '../src/workflows/agent-wait.js';
import { askReachNoticeKey } from '../src/domain/alert-reach.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Every open ask reaches someone (task #1698, wiki features/task-status
 * § Every open ask reaches someone). #1531, created by the owner's chat task
 * #1427's agent while #1427 was already in Review, asked the owner two forms
 * with `pause(needs_input, minutes: 2)`. The question went to people
 * correctly (#1427's agent no longer worked), and For you listed it — for two
 * minutes: when the timed wait ended, the projection dropped the row, because
 * it kept a row past its wait only for a question "asked of people by name".
 * The forms then sat on #1531's card alone for five days while its agent,
 * on timers, told the owner they were "under Needs you". The production sweep
 * found six more such tasks: timed asks, forms asked in replies, questions put
 * to a creating task that went to Review, and a Responder's relay of a
 * question sent back to the agent that asked it.
 */

const T = ASKS_STAY_OPEN_FROM + 7 * 86_400_000;
const TOKEN_FORM = '```form\n' + JSON.stringify({ title: 'tavya-demo token', fields: [{ name: 'token', label: 'Personal token', type: 'secret' }],
  save: { method: 'POST', path: '/api/vault/items', body: { label: 'tavya-demo token', type: 'api-key', secrets: { secret: '{{token}}' } } } }) + '\n```';
const FUNDING_FORM = '```form\n' + JSON.stringify({ label: 'Funding for tavya-demo', options: ['My logins', 'Everything on credit'] }) + '\n```';
const PROMPT = { id: 'm0', role: 'user', text: 'Build the demo.', ts: T - 600_000, author: 'task:task_chat', authorLabel: 'Task #1427' };
const ASK = { id: 'ask-3', role: 'agent', text: `Only you can unblock this.\n\n${TOKEN_FORM}\n\n${FUNDING_FORM}`, ts: T, asks: true };

const works = (ids: string[]) => (id: string) => ids.includes(id);
const reach = (ask: Partial<TodoAsk>, context: Partial<Parameters<typeof askReach>[1]> = {}) =>
  askReach({ id: 'form:a1:0', kind: 'question', title: 'Q', done: false, createdAt: T, ...ask } as TodoAsk, { works: works([]), ...context });

describe('askReach: who has an open ask now', () => {
  it('the ask a task waits on is its wait\'s: people, the Responder, or the task asked while its agent works', () => {
    expect(reach({ wait: true }, { wait: { kind: 'human', audience: ['@owners'] } })).toEqual({ people: ['@owners'] });
    expect(reach({ wait: true }, { wait: { kind: 'human' } })).toEqual({ people: ['@creator'] });
    expect(reach({ wait: true }, { wait: { kind: 'responder' } })).toEqual({ agent: 'agent:responder' });
    // The agent above that created it, while it works; once it stops (in Review, done), people.
    expect(reach({ wait: true }, { wait: { kind: 'parent', reviewerTask: 'task_above' }, works: works(['task_above']) })).toEqual({ agent: 'task:task_above' });
    expect(reach({ wait: true }, { wait: { kind: 'parent', reviewerTask: 'task_above' } })).toEqual({ people: ['@creator'] });
    // A sub-task's parent: the same.
    expect(reach({ wait: true }, { wait: { kind: 'parent' }, parentTaskId: 'task_parent', works: works(['task_parent']) })).toEqual({ agent: 'task:task_parent' });
    expect(reach({ wait: true }, { wait: { kind: 'parent' }, parentTaskId: 'task_parent' })).toEqual({ people: ['@creator'] });
  });

  it('any other open ask is its message\'s: people named, a task still working, else the task\'s person', () => {
    // A timed ask whose minutes passed (#1531): no route recorded, its wait gone: the task's person.
    expect(reach({})).toEqual({ people: ['@creator'] });
    expect(reach({ to: ['user:ann', 'agent:do'] })).toEqual({ people: ['user:ann'] });
    expect(reach({ to: ['task:task_above'] }, { works: works(['task_above']) })).toEqual({ agent: 'task:task_above' });
    expect(reach({ to: ['task:task_above'] })).toEqual({ people: ['@creator'] });
    expect(reach({ to: ['agent:responder'], asker: 'do' })).toEqual({ agent: 'agent:responder' });
    // A Responder's form sent back to the agent that asked (#1693): nobody who answers has it.
    expect(reach({ to: ['agent:do'], asker: 'responder' })).toEqual({ people: ['@creator'] });
    // Answered, withdrawn, replaced or put aside: nobody's.
    for (const closed of [{ done: true }, { withdrawn: { by: 'agent', at: T } }, { replaced: { at: T } }, { dismissed: { by: 'user:ann', at: T } }])
      expect(reach(closed as Partial<TodoAsk>)).toBeUndefined();
  });

  it('conversationAsks keeps whom each ask was put to', () => {
    const asks = conversationAsks({ status: 'active', messages: [PROMPT, { ...ASK, to: ['task:task_chat'] }] } as any);
    expect(asks.map((ask) => [ask.id, ask.to])).toEqual([['form:ask-3:0', ['task:task_chat']], ['form:ask-3:1', ['task:task_chat']]]);
  });

  it('the timed resume note says where the question is', () => {
    expect(unansweredAskNote(2, ['form:ask-3:0'])).toContain('it stays in For you for the people you asked until they answer it.');
    expect(unansweredAskNote(2, ['form:ask-3:0'], undefined, true)).toContain('if that agent stops before answering, it goes to people, in their For you.');
  });
});

const view = (taskId: string, over: Record<string, unknown>) => ({ taskId, title: 'T', workflow: 'software-dev', stage: 'do', status: 'active',
  messages: [PROMPT], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: Date.now(), ...over }) as any;

async function fixture(open: () => Promise<Store>) {
  const store = await open();
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }]);
  const project = await store.createProject('Demo');
  const task = async (title: string, createdBy: object, more: object = {}) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
    workflowVersion: '1.30.0', createdBy: createdBy as any, params: { prompt: title } as any, ...more });
  // The owner's chat task, whose agent created the others.
  const chat = await task('Chat', { kind: 'user', userId: 'owner' });
  await store.saveView(chat.id, view(chat.id, { title: 'Chat' }));
  const byChat = { kind: 'task-agent', taskId: chat.id, role: 'do' };
  /** What For you lists for the owner: task id → the kinds of its rows. */
  const forYou = async () => Object.fromEntries([...await store.attentionAsks('owner', 'org_personal')].map(([id, ask]) => [id, ask.kinds]));
  const rows = async (taskId: string) => (await store.listInbox('owner', 'org_personal')).filter((item) => item.taskId === taskId && item.actionable);
  return { store, project, task, chat, byChat, forYou, rows };
}

describe.each(storeBackends)('every open ask reaches someone\'s For you ($name)', ({ open }) => {
  it('a timed ask stays in For you after its minutes pass, until it is answered (#1531)', async () => {
    const f = await fixture(open);
    await f.store.saveView(f.chat.id, view(f.chat.id, { title: 'Chat', stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }));
    const demo = await f.task('Showcase', f.byChat);
    // The question went to people (the chat task was in Review): Needs input, for two minutes.
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: [PROMPT, ASK],
      waitingFor: { kind: 'human', audience: ['@creator'], detail: ASK.text, until: T + 120_000, route: 'responder' } }));
    expect(await f.forYou()).toMatchObject({ [demo.id]: ['escalated'] });
    // The minutes passed: the agent works on, then waits on a timer. Its forms are still open: still listed.
    const resumed = [PROMPT, ASK, { id: 'wait-4', role: 'user', text: '(Resumed: nobody has answered yet…)', ts: T + 120_000 }];
    await f.store.saveView(demo.id, view(demo.id, { messages: resumed }));
    await f.store.saveView(demo.id, view(demo.id, { messages: [...resumed, { id: 'a5', role: 'agent', text: 'Progress while I wait.', ts: T + 200_000 }] }));
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: [...resumed, { id: 'a5', role: 'agent', text: 'Progress while I wait.', ts: T + 200_000 }],
      waitingFor: { kind: 'timer', detail: 'Waiting 4320 min', until: T + 3 * 86_400_000 } }));
    expect(await f.forYou()).toMatchObject({ [demo.id]: ['escalated'] });
    expect((await f.rows(demo.id)).map((row) => row.kind)).toEqual(['escalated']);
    // Answered (both forms): it leaves For you.
    const answered = [...resumed, { id: 'a5', role: 'agent', text: 'Progress while I wait.', ts: T + 200_000 },
      { id: 'u1', role: 'user', author: 'user:owner', authorLabel: 'Ann', ts: T + 300_000, text: '> Re: Question · form:ask-3:0\n\n- Personal token: saved' },
      { id: 'u2', role: 'user', author: 'user:owner', authorLabel: 'Ann', ts: T + 310_000, text: 'My logins' }];
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: answered, waitingFor: { kind: 'timer', detail: 'Waiting 4320 min', until: T + 3 * 86_400_000 } }));
    expect(await f.forYou()).not.toHaveProperty(demo.id);
  });

  it('a question put to the creating task\'s agent reaches the person once that task goes to Review', async () => {
    const f = await fixture(open);
    const demo = await f.task('Showcase', f.byChat);
    // Asked a minute ago (within CREATOR_ASK_PATIENCE_MS) of the chat task's agent (it works): nobody's For you, its agent has it.
    const asked = { ...ASK, ts: Date.now() - 60_000, to: [`task:${f.chat.id}`] };
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: [PROMPT, asked],
      waitingFor: { kind: 'parent', reviewerTask: f.chat.id, detail: ASK.text, until: T + 120_000 } }));
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: [PROMPT, asked], waitingFor: { kind: 'timer', detail: 'Waiting 60 min', until: T + 3_600_000 } }));
    expect(await f.forYou()).not.toHaveProperty(demo.id);
    // The chat task goes to Review without answering: the question is the person's now.
    await f.store.saveView(f.chat.id, view(f.chat.id, { title: 'Chat', stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }));
    await expect.poll(async () => (await f.forYou())[demo.id]).toEqual(['escalated']);
    const raised = (await f.store.eventsOfType(demo.id, 'ask.unreached')).at(-1);
    expect(raised?.payload).toMatchObject({ audience: ['@creator'], item: 'form:ask-3:0', wentTo: f.chat.id,
      because: 'the task it went to stopped before its agent answered' });
    // Its agent is told on its next turn that the question had reached no one.
    expect(await f.store.kvGet(askReachNoticeKey(demo.id, 'do'))).toMatch(/^Your question "form:ask-3:0" \(asked .+ UTC\) had reached no one: the task it went to stopped before its agent answered\. It is now in For you for this task's person/);
    // Said once: the row stands, nothing is raised again on the next change.
    await f.store.saveView(demo.id, view(demo.id, { status: 'active', messages: [PROMPT, asked] }));
    expect((await f.store.eventsOfType(demo.id, 'ask.unreached')).length).toBe(1);
  });

  // #1800: #1687's question sat with the CEO's agent, which worked on and never answered it.
  it('a question its working creator agent has not answered within the bound reaches the person', async () => {
    const f = await fixture(open);
    const demo = await f.task('Showcase', f.byChat);
    const asked = { ...ASK, ts: Date.now() - CREATOR_ASK_PATIENCE_MS - 60_000, to: [`task:${f.chat.id}`] };
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: [PROMPT, asked],
      waitingFor: { kind: 'parent', reviewerTask: f.chat.id, detail: ASK.text, until: T + 120_000 } }));
    await f.store.saveView(demo.id, view(demo.id, { status: 'waiting', messages: [PROMPT, asked], waitingFor: { kind: 'timer', detail: 'Waiting 60 min', until: T + 3_600_000 } }));
    await expect.poll(async () => (await f.forYou())[demo.id]).toEqual(['escalated']);
    expect((await f.store.eventsOfType(demo.id, 'ask.unreached')).at(-1)?.payload).toMatchObject({ audience: ['@creator'], item: 'form:ask-3:0',
      because: 'the agent it went to did not answer within 2 hours' });
  });

  it('a sub-task\'s question to a parent in Review reaches its person; to a working parent, nobody\'s', async () => {
    const f = await fixture(open);
    const parent = await f.task('Parent', f.byChat);
    await f.store.saveView(parent.id, view(parent.id, { title: 'Parent' }));
    const child = await f.task('Child', { kind: 'task-agent', taskId: parent.id, role: 'do' }, { parentTaskId: parent.id });
    const asked = { id: 'ask-2', role: 'agent', text: 'Which region should I deploy to?', ts: T, asks: true };
    await f.store.saveView(child.id, view(child.id, { status: 'waiting', messages: [PROMPT, asked], waitingFor: { kind: 'parent', detail: asked.text } }));
    expect(await f.forYou()).not.toHaveProperty(child.id);
    await f.store.saveView(parent.id, view(parent.id, { title: 'Parent', stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } }));
    await expect.poll(async () => (await f.forYou())[child.id]).toEqual(['escalated']);
    // Asked while the parent is already in Review: listed at once.
    const late = await f.task('Late child', { kind: 'task-agent', taskId: parent.id, role: 'do' }, { parentTaskId: parent.id });
    await f.store.saveView(late.id, view(late.id, { status: 'waiting', messages: [PROMPT, asked], waitingFor: { kind: 'parent', detail: asked.text } }));
    expect((await f.forYou())[late.id]).toEqual(['escalated']);
  });

  it('a form asked in a reply, and a Responder\'s relay sent back to the asking agent, are listed for the person', async () => {
    const f = await fixture(open);
    const ceo = await f.task('CEO', { kind: 'user', userId: 'owner' });
    const reply = { id: 'a1927', role: 'agent', ts: T, to: ['user:owner'], text: 'Should I apply for startup credits?\n\n```form\n{"label":"Apply for credits?","options":["Yes","No"]}\n```' };
    await f.store.saveView(ceo.id, view(ceo.id, { agentTurn: { state: 'running', role: 'do' }, messages: [PROMPT] }));
    await f.store.saveView(ceo.id, view(ceo.id, { messages: [PROMPT, reply] }));
    expect((await f.forYou())[ceo.id]).toEqual(['escalated']);

    const design = await f.task('Design', f.byChat);
    const asked = { id: 'ask-5', role: 'agent', ts: T, asks: true, text: 'The design is ready.\n\n```form\n{"title":"Multimedia forms design","fields":[{"name":"verdict","label":"Design","options":["GO","Needs changes"]}]}\n```' };
    const relay = { id: 'responder-7', role: 'agent', author: 'responder', ts: T + 60_000, to: ['agent:do'],
      text: 'The design is ready for your approval.\n\n```form\n{"label":"Build it?","options":["GO","Needs changes"]}\n```' };
    await f.store.saveView(design.id, view(design.id, { status: 'waiting', messages: [PROMPT, asked, relay], waitingFor: { kind: 'timer', detail: 'Waiting 1440 min', until: T + 86_400_000 } }));
    expect((await f.forYou())[design.id]).toEqual(['escalated']);
    expect((await f.store.eventsOfType(design.id, 'ask.unreached')).at(-1)?.payload).toMatchObject({ item: 'form:responder-7:0', asker: 'responder' });
  });

  it('nothing is listed for an ask an agent still holds, one withdrawn, or a task in Review', async () => {
    const f = await fixture(open);
    const t = await f.task('Helper', f.byChat);
    // Put to the creating task's agent, which works.
    // (Asked a minute ago: within CREATOR_ASK_PATIENCE_MS.)
    await f.store.saveView(t.id, view(t.id, { status: 'waiting', messages: [PROMPT, { ...ASK, ts: Date.now() - 60_000, to: [`task:${f.chat.id}`] }], waitingFor: { kind: 'timer', detail: 'Waiting 5 min', until: T + 300_000 } }));
    // Asked of this task's Responder, which answers at once.
    const r = await f.task('Responded', f.byChat);
    await f.store.saveView(r.id, view(r.id, { status: 'waiting', messages: [PROMPT, { ...ASK, to: ['agent:responder'] }], waitingFor: { kind: 'timer', detail: 'Waiting 5 min', until: T + 300_000 } }));
    // In Review: the Review is the person's ask.
    const rv = await f.task('Reviewed', f.byChat);
    await f.store.saveView(rv.id, view(rv.id, { stage: 'review', status: 'waiting', messages: [PROMPT, ASK], waitingFor: { kind: 'human' } }));
    const listed = await f.forYou();
    expect(listed).not.toHaveProperty(t.id);
    expect(listed).not.toHaveProperty(r.id);
    expect((await f.rows(rv.id)).map((row) => row.kind)).not.toContain('escalated');
    expect(await f.store.eventsOfType(rv.id, 'ask.unreached')).toEqual([]);
  });

  it('the boot and hourly net lists open asks older builds left unlisted, quietly and once', async () => {
    const f = await fixture(open);
    const old = await f.task('Showcase', f.byChat);
    // What production holds after the timed ask: open forms, a timer, no row (an older build dropped it).
    await f.store.saveView(old.id, view(old.id, { status: 'waiting', messages: [PROMPT, ASK], waitingFor: { kind: 'timer', detail: 'Waiting 4320 min', until: T + 3 * 86_400_000 } }),
      undefined, undefined, undefined, { lifecycleEvent: false });
    await f.store.db.prepare("DELETE FROM inbox WHERE taskId=?").run(old.id);
    await f.store.db.prepare("DELETE FROM events WHERE taskId=? AND type='ask.unreached'").run(old.id);
    expect(await f.forYou()).not.toHaveProperty(old.id);
    expect(await f.store.raiseUnreachedAsks()).toEqual({ org_personal: 1 });
    expect((await f.forYou())[old.id]).toEqual(['escalated']);
    // Quietly: listed, nobody alerted about a days-old ask.
    const [row] = await f.rows(old.id);
    expect(Number(((await f.store.db.prepare('SELECT COUNT(*) n FROM delivery_outbox WHERE inboxId=?').get(row!.id)) as any).n)).toBe(0);
    // Once: the next run finds it listed.
    expect(await f.store.raiseUnreachedAsks()).toEqual({});
    // The repair runs it too.
    await f.store.db.prepare("DELETE FROM inbox WHERE taskId=?").run(old.id);
    await f.store.pruneStaleInbox();
    expect((await f.forYou())[old.id]).toEqual(['escalated']);
  });
});
