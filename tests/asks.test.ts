import { describe, it, expect } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';
import { clipTitle, desiredHoldAsks, firstSentence, questionTitle, requestTitle, rollUpRequest } from '../src/domain/asks.js';

/**
 * Asks (wiki features/asks-and-requests): one thing a person must do, one row
 * each. Every hold a task already places becomes an ask with no agent change —
 * review, a question, an escalation, an error, each approval or app request, an
 * assignment — and closes the moment its action happens. Agents add their own
 * without pausing. #1060/#1072: a question and a permission request on one task
 * were one inbox row, so the second hid the first; they are two asks now.
 */
async function setup(store: Store) {
  const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
  await store.setOrganizationMembership(organization.id, 'bob', 'member');
  const project = await store.createProject('App', {}, organization.id);
  const make = (title: string, extra: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: title }, createdBy: { kind: 'user', userId: 'owner' }, ...extra });
  const view = async (taskId: string, patch: Record<string, unknown>) => {
    const next = { taskId, title: taskId, workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [],
      state: {}, updatedAt: Date.now(), ...patch } as any;
    await store.saveView(taskId, next, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId, type: 'view.updated', ts: Date.now(),
      payload: { stage: next.stage, status: next.status, waitingFor: next.waitingFor?.kind ?? null } });
  };
  const open = async (taskId: string) => (await store.asksOfTask(taskId)).map((ask) => ({ key: ask.key, source: ask.source, title: ask.title, kind: ask.action.kind }));
  return { organization, project, make, view, open };
}

describe('ask titles and roll-up (pure)', () => {
  it('titles a question by its form, else the sentence that asks', () => {
    expect(questionTitle('I set it up.\n\n```form\n{"label": "Default computer for new tavya tasks?", "options": ["8 GB", "4 GB"]}\n```', 'x'))
      .toBe('Default computer for new tavya tasks?');
    expect(questionTitle('The build passed. Which region should it deploy to? Tell me.', 'x')).toBe('Which region should it deploy to?');
    expect(clipTitle('a'.repeat(100)).length).toBeLessThanOrEqual(60);
    expect(clipTitle('## Let **#1060**’s agent use `admin_docs` and *now*')).toBe('Let #1060’s agent use admin_docs and now');
    expect(requestTitle('0) Fix the changed files list.\n1) Build the apps')).toBe('0) Fix the changed files list.');
    expect(firstSentence('Requests now say what they grant, e.g. "Let #1060 in?" Done.', 120)).toBe('Requests now say what they grant, e.g. "Let #1060 in?"');
  });

  it('asks a failed top-level task to be retried, not a failed sub-task', () => {
    expect(desiredHoldAsks({ id: 't', title: 'Release', status: 'failed' }, []).map((a) => a.key)).toEqual(['error']);
    expect(desiredHoldAsks({ id: 't', title: 'Release', status: 'failed', parentTaskId: 'p' }, [])).toEqual([]);
    expect(desiredHoldAsks({ id: 't', title: 'Release', status: 'failed', archived: true }, [])).toEqual([]);
  });

  it('rolls a request up from its tasks and asks', () => {
    expect(rollUpRequest({ tasks: [{ status: 'active', stage: 'do' }], openAsks: 1 })).toBe('needs-you');
    expect(rollUpRequest({ tasks: [{ status: 'active', stage: 'do' }, { status: 'waiting', stage: 'review' }], openAsks: 0 })).toBe('in-progress');
    expect(rollUpRequest({ tasks: [{ status: 'waiting', stage: 'review' }, { status: 'done' }], openAsks: 0 })).toBe('in-review');
    expect(rollUpRequest({ tasks: [{ status: 'done' }, { status: 'cancelled' }], openAsks: 0 })).toBe('done');
    expect(rollUpRequest({ tasks: [{ status: 'cancelled' }], openAsks: 0 })).toBe('declined');
    expect(rollUpRequest({ tasks: [], openAsks: 0 })).toBe('in-progress');
    expect(rollUpRequest({ tasks: [], openAsks: 0, answered: true })).toBe('done');
    expect(rollUpRequest({ tasks: [{ status: 'active' }], openAsks: 0, declined: true })).toBe('declined');
  });
});

describe.each(storeBackends)('asks from holds ($name)', ({ open: openStore }) => {
  it('review: opens while the task waits for review, closes when it is confirmed', async () => {
    const store = await openStore();
    const { make, view, open } = await setup(store);
    const task = await make('Fix the login');
    await view(task.id, { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });
    expect(await open(task.id)).toEqual([{ key: 'review', source: 'review', title: 'Review: Fix the login', kind: 'review' }]);
    const [ask] = await store.asksOfTask(task.id);
    expect(await store.askRecipients(ask!.id)).toEqual(['owner']);
    // A restated wait keeps the same ask.
    await view(task.id, { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });
    expect((await store.asksOfTask(task.id)).map((a) => a.id)).toEqual([ask!.id]);
    await view(task.id, { stage: 'merge', status: 'active' });
    expect(await open(task.id)).toEqual([]);
    expect((await store.getAsk(ask!.id))).toMatchObject({ state: 'done' });
  });

  it('needs input: the question is its title, its form its action; a permission request beside it is a second ask (#1060)', async () => {
    const store = await openStore();
    const { make, view, open } = await setup(store);
    const task = await make('Gmail filters');
    const question = 'Which computer?\n\n```form\n{"label": "Default computer for new tasks?", "options": ["8 GB", "4 GB"]}\n```';
    await view(task.id, { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: question } });
    await store.appendEvent({ taskId: task.id, type: 'permission.approval-requested', ts: Date.now(),
      payload: { requestId: 'preq_1', ask: 'Let #1’s agent work in admin_docs too (as Developer)?', recipients: ['owner'] } });
    expect(await open(task.id)).toEqual([
      { key: 'input', source: 'input', title: 'Default computer for new tasks?', kind: 'form' },
      { key: 'approval:preq_1', source: 'approval', title: 'Let #1’s agent work in admin_docs too (as Developer)?', kind: 'decide' },
    ]);
    // The decision closes its ask, done, by whoever decided; the question stays.
    await store.appendEvent({ taskId: task.id, type: 'permission.approval-resolved', ts: Date.now(),
      payload: { requestId: 'preq_1', action: 'approve', resolvedBy: 'user:owner' } });
    expect((await open(task.id)).map((a) => a.key)).toEqual(['input']);
    const closed = (await store.asksOfTask(task.id, { state: 'all' })).find((a) => a.key === 'approval:preq_1')!;
    expect(closed).toMatchObject({ state: 'done', closedBy: 'user:owner' });
    // Answering moves the task on: the question's ask is done.
    await view(task.id, { stage: 'do', status: 'active' });
    expect(await open(task.id)).toEqual([]);
  });

  it('escalation: asks only the people it names', async () => {
    const store = await openStore();
    const { make, view } = await setup(store);
    const task = await make('Publish the app');
    await view(task.id, { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: 'Approve the store listing?', audience: ['user:bob'] } });
    const [ask] = await store.asksOfTask(task.id);
    expect(ask).toMatchObject({ source: 'input', title: 'Approve the store listing?' });
    expect(await store.askRecipients(ask!.id)).toEqual(['bob']);
    expect((await store.openAsksFor('owner', ask!.organizationId))).toEqual([]);
    expect((await store.openAsksFor('bob', ask!.organizationId)).map((a) => a.id)).toEqual([ask!.id]);
  });

  it('error: a stopped task and a failed one ask to be retried; Retry or archiving closes it', async () => {
    const store = await openStore();
    const { make, view, open } = await setup(store);
    const blocked = await make('Deploy');
    await view(blocked.id, { stage: 'do', status: 'blocked', waitingFor: { kind: 'human', reason: 'error', detail: 'Out of disk' } });
    expect(await open(blocked.id)).toEqual([{ key: 'error', source: 'error', title: 'Retry: Deploy', kind: 'retry' }]);
    await view(blocked.id, { stage: 'do', status: 'active' });
    expect(await open(blocked.id)).toEqual([]);

    const failed = await make('Release');
    await view(failed.id, { stage: 'do', status: 'failed', error: 'Claude Code exited with code 1' });
    expect(await open(failed.id)).toEqual([{ key: 'error', source: 'error', title: 'Retry: Release', kind: 'retry' }]);
    await store.setTaskArchived(failed.id, true);
    expect(await open(failed.id)).toEqual([]);
    expect((await store.asksOfTask(failed.id, { state: 'all' }))[0]).toMatchObject({ state: 'done' });

    const child = await make('Sub-step', { parentTaskId: failed.id });
    await view(child.id, { stage: 'do', status: 'failed' });
    expect(await open(child.id)).toEqual([]);
  });

  it('approvals: one ask per request of every kind; an ignored one is withdrawn', async () => {
    const store = await openStore();
    const { make, open } = await setup(store);
    const task = await make('Firebase');
    const raise = (type: string, payload: Record<string, unknown>) => store.appendEvent({ taskId: task.id, type, ts: Date.now(), payload });
    await raise('connection.requested', { requestId: 'conn_1', connectionId: 'conn_1', toolkit: 'gmail' });
    await raise('credential.approval-requested', { requestId: 'vreq_1', mode: 'use', kind: 'access', name: 'Play Console' });
    await raise('authorization.approval-requested', { requestId: 'areq_1', recipients: ['owner'] });
    await raise('repository-access.approval-requested', { requestId: 'racc_1', login: 'ann', slug: 'acme/app', recipients: ['owner'] });
    expect((await open(task.id)).map((a) => [a.source, a.title, a.kind])).toEqual([
      ['connection', 'Connect Gmail', 'connect'],
      ['credential', `Let #${task.num} use “Play Console”?`, 'decide'],
      ['approval', `Let #${task.num} run with the access it asks for?`, 'decide'],
      ['repository', 'Give ann access to acme/app?', 'decide'],
    ]);
    await raise('connection.dismissed', { requestId: 'conn_1', by: 'user:owner' });
    await raise('credential.approval-resolved', { requestId: 'vreq_1', resolvedBy: 'user:owner' });
    const all = await store.asksOfTask(task.id, { state: 'all' });
    expect(all.find((a) => a.key === 'approval:conn_1')).toMatchObject({ state: 'withdrawn', closedBy: 'user:owner' });
    expect(all.find((a) => a.key === 'approval:vreq_1')).toMatchObject({ state: 'done', closedBy: 'user:owner' });
    expect((await open(task.id)).length).toBe(2);
  });

  it('assignment: asks the assignee until the task finishes; cancelling withdraws every ask', async () => {
    const store = await openStore();
    const { make, view, open } = await setup(store);
    const task = await make('Write the docs');
    await store.setTaskResponsibility(task.id, { assignee: { kind: 'user', userId: 'bob' } });
    const [ask] = await store.asksOfTask(task.id);
    expect(ask).toMatchObject({ source: 'assigned' });
    expect(await store.askRecipients(ask!.id)).toEqual(['bob']);
    await view(task.id, { stage: 'cancelled', status: 'cancelled' });
    expect(await open(task.id)).toEqual([]);
    expect(await store.getAsk(ask!.id)).toMatchObject({ state: 'withdrawn' });
  });

  it('counts each ask in For me, several on one task', async () => {
    const store = await openStore();
    const { organization, make, view } = await setup(store);
    const task = await make('CEO');
    await view(task.id, { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: 'Pick one?' } });
    await store.appendEvent({ taskId: task.id, type: 'permission.approval-requested', ts: Date.now(),
      payload: { requestId: 'preq_9', ask: 'Let it?', recipients: ['owner'] } });
    await store.addAgentAsk({ taskId: task.id, key: 'redirect', title: 'Add the redirect URI in the Google console',
      action: { kind: 'step', link: 'https://console.cloud.google.com/auth/clients' }, askedBy: 'do', blocking: true,
      urgency: 'normal', audience: ['@creator'], users: ['owner'] });
    const attention = await store.attentionAsks('owner', organization.id);
    expect(attention.get(task.id)).toMatchObject({ asks: 3 });
  });

  it('rebuilds asks a build missed, at boot', async () => {
    const store = await openStore();
    const { make, view } = await setup(store);
    const task = await make('Old hold');
    await view(task.id, { stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });
    await store.db.prepare('DELETE FROM ask_recipients').run();
    await store.db.prepare('DELETE FROM asks').run();
    await store.pruneStaleInbox();
    expect((await store.asksOfTask(task.id)).map((a) => a.key)).toEqual(['review']);
  });
});

describe.each(storeBackends)('agent asks ($name)', ({ open: openStore }) => {
  it('restates by key, supersedes, and is withdrawn when its task ends', async () => {
    const store = await openStore();
    const { make, view } = await setup(store);
    const task = await make('CEO');
    const add = (key: string, title: string, supersedes?: string[]) => store.addAgentAsk({ taskId: task.id, key, title,
      action: { kind: 'step' }, askedBy: 'do', blocking: false, urgency: 'normal', audience: ['@creator'], users: ['owner'],
      ...(supersedes ? { supersedes } : {}) });
    const first = await add('redirect', 'Add the redirect URI');
    const again = await add('redirect', 'Add https://tavya.io/mcp-callback as a redirect URI');
    expect(again.ask.id).toBe(first.ask.id);
    expect(again.created).toBe(false);
    const other = await add('dismiss', 'Close the wrong Composio form', [first.ask.id]);
    expect(other.superseded).toEqual([first.ask.id]);
    expect(await store.getAsk(first.ask.id)).toMatchObject({ state: 'withdrawn', closedNote: 'superseded' });
    await view(task.id, { stage: 'done', status: 'done' });
    expect(await store.getAsk(other.ask.id)).toMatchObject({ state: 'withdrawn', closedNote: 'task ended' });
  });
});

describe.each(storeBackends)('requests ($name)', ({ open: openStore }) => {
  it('records a request once per message part, and the tasks it produced', async () => {
    const store = await openStore();
    const { organization, project, make } = await setup(store);
    const ceo = await make('CEO');
    const base = { organizationId: organization.id, projectId: project.id, userId: 'owner', taskId: ceo.id, messageId: 'u1', createdAt: Date.now() };
    const request = await store.createRequest({ ...base, title: 'Fix the changed files' });
    expect((await store.createRequest({ ...base, title: 'again' })).id).toBe(request.id);
    const second = await store.createRequest({ ...base, part: 1, title: 'Build the apps' });
    const task = await make('Changed files fix');
    await store.linkRequestTask(request.id, task.id);
    const listed = await store.requestsFor('owner', organization.id);
    expect(listed.map((r) => [r.title, r.taskIds])).toEqual([['Fix the changed files', [task.id]], ['Build the apps', []]]);
    expect((await store.requestsInTask(ceo.id))[0]!.id).toBe(request.id);
    expect((await store.requestsOfTask(task.id)).map((r) => r.id)).toEqual([request.id]);
    expect(second.part).toBe(1);
    expect(await store.requestsFor('bob', organization.id)).toEqual([]);
  });

  it('backfills last week\'s requests once: people\'s own tasks, and messages to a co-ordinator with the tasks it made after each', async () => {
    const store = await openStore();
    const { organization, project, make } = await setup(store);
    const now = Date.now();
    const ceo = await make('CEO', { params: { prompt: 'Run it', coordinator: { wakeHours: 24 } } });
    await store.saveView(ceo.id, { taskId: ceo.id, title: 'CEO', workflow: 'software-dev', stage: 'do', status: 'waiting', state: {}, actions: [], updatedAt: now,
      messages: [
        { id: 'm0', role: 'user', text: 'Run it', ts: now - 5000 },
        { id: 'u1', role: 'user', author: 'user:owner', text: 'Fix the changed files list please', ts: now - 4000 },
        { id: 'u2', role: 'user', author: 'task:other', text: 'Task #9 is ready for your review', ts: now - 3500 },
        { id: 'u3', role: 'user', author: 'user:owner', text: 'Then build the desktop app', ts: now - 3000 },
        { id: 'u4', role: 'user', author: 'user:owner', text: 'ok thanks', ts: now - 2000 },
      ] } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    const byCeo = async (title: string, createdAt: number) => {
      const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0',
        params: { prompt: title }, createdBy: { kind: 'task-agent', taskId: ceo.id } as any });
      await store.db.prepare('UPDATE tasks SET createdAt=? WHERE id=?').run(createdAt, task.id);
      return task;
    };
    const fix = await byCeo('Changed files fix', now - 3800);
    const app = await byCeo('Desktop app', now - 2500);
    await make('Write the release notes');
    expect(await store.backfillRequests(now - 86_400_000)).toBe(3);
    const listed = await store.requestsFor('owner', organization.id);
    expect(listed.map((r) => [r.title, r.taskIds.length])).toEqual(expect.arrayContaining([
      ['Fix the changed files list please', 1], ['Then build the desktop app', 1], ['Write the release notes', 1]]));
    expect(listed.find((r) => r.title === 'Then build the desktop app')!.taskIds).toEqual([app.id]);
    expect(listed.find((r) => r.title.startsWith('Fix'))!.taskIds).toEqual([fix.id]);
    // Once.
    expect(await store.backfillRequests(now - 86_400_000)).toBe(0);
  });
});
