import { describe, it, expect, vi } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';

/**
 * #1494 (2026-12-15): #1456 asked its owner for a Google SMS code (escalate_to_human,
 * critical, @creator). A minute later a message from the CEO task that created it
 * woke the task: the turn worked again, the lifecycle tick discharged the Inbox row
 * (and so the console's banner and popup), and the Status card read the CEO's note
 * as the answer. The owner saw nothing.
 *
 * One source now: the Inbox row of a question asked of people lives exactly as long
 * as that question is open on the Status card (conversationAsks). Waking, restarting
 * or a system note never closes it; only a person's answer, a withdrawal, a
 * replacement or "Not now" does.
 */

const SMS = '```form\n{"title": "Google SMS code", "fields": [{"name": "code", "label": "6-digit code"}]}\n```';
const START = Date.now() - 3_600_000;
const ASK = { id: 'ask-925a', role: 'agent', text: `Google has just texted a code. Reply with it now.\n\n${SMS}`, ts: START + 1, to: ['@creator'] };

async function fixture(open: StoreBackend['open']) {
  const store = await open();
  const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
  const project = await store.createProject('App', {}, organization.id);
  const ceo = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
    params: { prompt: 'run it' }, createdBy: { kind: 'user', userId: 'owner' } });
  const task = await store.createTask({ projectId: project.id, title: 'Verify the Google account', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'verify' }, createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' } as any });
  let now = START;
  const messages: any[] = [{ id: 'm0', role: 'user', text: 'verify', ts: START, author: `task:${ceo.id}` }];
  // The task's state as its workflow publishes it: saveView, then the lifecycle tick.
  const publish = async (status: 'active' | 'waiting', extra: Record<string, unknown> = {}) => {
    now += 1_000;
    const waitingFor = status === 'waiting' ? { kind: 'human', audience: ['@creator'], detail: ASK.text } : undefined;
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status,
      ...(waitingFor ? { waitingFor } : {}), messages: [...messages], actions: [], state: {}, updatedAt: now, ...extra } as any,
    undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: now, payload: { stage: 'do', status,
      waitingFor: waitingFor ? 'human' : null, waitingDetail: waitingFor ? ASK.text : null } });
  };
  // escalate_to_human, as production records it: the question said, the task waiting on people, then its urgency.
  const escalate = async () => {
    messages.push({ ...ASK, ts: now });
    await publish('waiting');
    await store.appendEvent({ taskId: task.id, type: 'task.escalated', ts: now,
      payload: { audience: ['@creator'], detail: ASK.text, urgency: 'critical' } });
  };
  const say = (message: Record<string, unknown>) => { messages.push({ id: `m${messages.length}`, ts: now, ...message }); };
  const row = async () => (await store.listInbox('owner', organization.id)).find((item) => item.taskId === task.id);
  return { store, task, ceo, publish, escalate, say, row };
}

describe.each(storeBackends)("a question asked of people keeps its Inbox row while it is open (#1494, $name)", ({ open }) => {
  it('survives a wake by the task it reports to, a turn restart and a system note; a person\'s answer closes it', async () => {
    const f = await fixture(open);
    await f.escalate();
    expect(await f.row()).toMatchObject({ kind: 'escalated', urgency: 'critical', actionable: true, unread: true });
    expect(await f.store.personAsksOpen(f.task.id)).toBe(true);

    // The CEO's message wakes it (20:51 on #1456): the turn works again.
    f.say({ role: 'user', author: `task:${f.ceo.id}`, text: 'Port 9222 is taken by #1492: use 9223.', to: ['agent:do'] });
    await f.publish('active');
    expect(await f.row()).toMatchObject({ kind: 'escalated', urgency: 'critical' });
    // Its turn restarts (port clash, retry): still open.
    await f.store.appendEvent({ taskId: f.task.id, type: 'turn.resumed', ts: Date.now(), payload: { role: 'do' } });
    await f.publish('active');
    expect(await f.row()).toMatchObject({ kind: 'escalated' });
    // A system note in the conversation: still open.
    f.say({ role: 'system', text: '[tavya] Agent stopped; resuming' });
    await f.publish('active');
    expect(await f.row()).toMatchObject({ kind: 'escalated' });
    // The agent's own progress message: still open.
    f.say({ role: 'agent', text: 'Waiting for the code; meanwhile checking the port.' });
    await f.publish('active');
    expect(await f.row()).toMatchObject({ kind: 'escalated' });

    // The owner answers, while the task keeps working (no lifecycle change): the row goes.
    f.say({ role: 'user', author: 'user:owner', text: '- 6-digit code: 482913' }); // the form's answer
    await f.publish('active');
    expect(await f.row()).toBeUndefined();
    expect(await f.store.personAsksOpen(f.task.id)).toBe(false);
  });

  it('closes with the question put aside ("Not now"), and once the task ends', async () => {
    const f = await fixture(open);
    await f.escalate();
    await f.publish('active');
    expect(await f.row()).toBeDefined();
    await f.store.kvSet(`todo-asks-dismissed:${f.task.id}`, JSON.stringify({ items: { 'form:ask-925a:0': { by: 'user:owner', at: Date.now() } }, waits: [] }));
    await f.publish('active');
    expect(await f.row()).toBeUndefined();

    const g = await fixture(open);
    await g.escalate();
    await g.publish('active', { status: 'done' });
    expect(await g.store.personAsksOpen(g.task.id)).toBe(false);
  });

  // A lifecycle tick is on every task's hot path: its asks are derived (the whole conversation read and
  // parsed) only when there is an escalation row to keep.
  it('never derives the asks of a task with no escalation row, on any tick or save', async () => {
    const f = await fixture(open);
    const derive = vi.spyOn(f.store, 'personAsksOpen');
    f.say({ role: 'agent', text: 'Working on it.' });
    await f.publish('active');
    f.say({ role: 'agent', text: 'Which port should I use?', asks: true, to: ['agent:responder'] });
    await f.publish('active');
    f.say({ role: 'user', author: `task:${f.ceo.id}`, text: 'Use 9223.', to: ['agent:do'] });
    await f.publish('active');
    await f.store.appendEvent({ taskId: f.task.id, type: 'turn.resumed', ts: Date.now(), payload: { role: 'do' } });
    await f.publish('active');
    expect(derive).not.toHaveBeenCalled();
    // With one, it is: the row stays only while its question is open.
    await f.escalate();
    await f.publish('active');
    expect(derive).toHaveBeenCalled();
    expect(await f.row()).toBeDefined();
  });

  it('an ask to an agent (a needs_input pause) is not kept: the task working again discharges it as before', async () => {
    const f = await fixture(open);
    f.say({ role: 'agent', text: 'Which port should I use?', asks: true, to: ['agent:responder'] });
    await f.publish('waiting');
    await f.publish('active');
    expect(await f.store.personAsksOpen(f.task.id)).toBe(false);
    expect(await f.row()).toBeUndefined();
  });
});
