import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';

/**
 * #1852: a notification's button answers the ask it is about (POST /api/inbox/:id/answer), as its task-list row
 * does (POST /api/tasks/:id/asks/:item/answer): the same answers, through the ask's own route as the caller, so
 * only their browser decides; once only, a second tap or one after another's answer is "already"; the answer is
 * counted among the alert's receipts.
 */
let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); }, 60_000);
afterAll(async () => { await f?.g.close(); });

const statusOf = async (id: string) => (await new PermissionRequests(f.g.store, f.organization.id).requests()).find((r) => r.id === id)?.status;

async function permissionAsk(title: string, urgency = 'critical') {
  const { store } = f.g;
  const task = await store.createTask({ projectId: f.site.id, title, workflow: 'software-dev', workflowVersion: '1',
    params: { prompt: title }, createdBy: { kind: 'user', userId: f.user.id } } as never);
  await store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [], state: {}, updatedAt: Date.now() } as never);
  const request = await new PermissionRequests(store, f.organization.id).request({ taskId: task.id, projectId: f.site.id, role: 'do',
    capabilities: ['github:actions:write'] as never, audience: ['@creator'], recipients: [f.user.id], reason: 'To re-run CI', requestedBy: `task-agent:${task.id}:do` });
  await store.appendEvent({ taskId: task.id, type: 'permission.approval-requested', ts: Date.now(),
    payload: { requestId: request.id, recipients: [f.user.id], audience: ['@creator'], reason: 'To re-run CI', urgency } });
  const inbox = (await store.listInbox(f.user.id, f.organization.id)).find((row) => row.taskId === task.id && row.kind === 'approval-requested')!;
  expect(inbox, 'its inbox row').toBeTruthy();
  return { task, request, inbox };
}

describe('answering an ask from its notification', () => {
  it('reads the same answers as the row, gives one as the person\'s browser, once; the receipt says answered', async () => {
    const { task, request, inbox } = await permissionAsk('Re-run CI');
    const status = await f.call('GET', `/api/tasks/${task.id}/status?answers=1`);
    const item = status.body.items.find((candidate: any) => candidate.requestId === request.id);
    expect(item.inlineAnswers.map((a: any) => [a.id, a.label, !!a.unlock])).toEqual([['allow', 'Allow', true], ['deny', 'Deny', false]]);
    // The call stays on the server: the reader gets the words.
    expect(item.inlineAnswers[0]).not.toHaveProperty('route');

    const answered = await f.call('POST', `/api/inbox/${inbox.id}/answer`, undefined, { answer: 'deny', surface: 'push' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body).toMatchObject({ outcome: 'answered', label: 'Deny' });
    expect(await statusOf(request.id)).toBe('denied');
    // A second tap, another device's, or the row's after it: already answered, nothing done twice.
    expect((await f.call('POST', `/api/inbox/${inbox.id}/answer`, undefined, { answer: 'allow' })).body).toEqual({ outcome: 'already' });
    expect((await f.call('POST', `/api/tasks/${task.id}/asks/${encodeURIComponent(item.id)}/answer`, undefined, { answer: 'allow' })).body).toEqual({ outcome: 'already' });
    expect(await statusOf(request.id)).toBe('denied');
    expect((await f.g.store.alertReceiptsFor(f.user.id, inbox.id)).map((r) => `${r.surface}:${r.outcome}`)).toEqual(['inbox:asked', 'push:answered']);
  });

  it('an answer it no longer offers is "changed"; the row answers through the same endpoint', async () => {
    const { task, request } = await permissionAsk('Deploy');
    const itemId = encodeURIComponent(`permission:${request.id}`);
    const unknown = await f.call('POST', `/api/tasks/${task.id}/asks/${itemId}/answer`, undefined, { answer: 'always' });
    expect(unknown.status).toBe(409);
    expect(unknown.body.outcome).toBe('changed');
    const allowed = await f.call('POST', `/api/tasks/${task.id}/asks/${itemId}/answer`, undefined, { answer: 'allow' });
    expect(allowed.body, JSON.stringify(allowed.body)).toMatchObject({ outcome: 'answered', label: 'Allow' });
    expect(await statusOf(request.id)).toBe('granted');
  });

  it('only the person\'s browser decides: their CLI\'s token is offered nothing to answer, and nothing is answered (#1816)', async () => {
    const { request, inbox } = await permissionAsk('Rotate');
    const cli = await f.deviceLogin();
    const refused = await f.call('POST', `/api/inbox/${inbox.id}/answer`, { bearer: cli.access_token }, { answer: 'allow' });
    // To a token the ask offers no answers at all (it decides nothing): "changed", open it in the browser.
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.outcome).toBe('changed');
    expect(await statusOf(request.id)).toBe('pending');
    expect((await f.g.store.alertReceiptsFor(f.user.id, inbox.id)).map((r) => r.outcome)).not.toContain('answered');
  });

  it('answered, the task\'s next ask of theirs comes back as the notification to show in its place, with its answers', async () => {
    const first = await permissionAsk('Two asks');
    const { store } = f.g;
    const second = await new PermissionRequests(store, f.organization.id).request({ taskId: first.task.id, projectId: f.site.id, role: 'do',
      capabilities: ['github:issues:write'] as never, audience: ['@creator'], recipients: [f.user.id], reason: 'To file the bug', requestedBy: `task-agent:${first.task.id}:do` });
    await store.appendEvent({ taskId: first.task.id, type: 'permission.approval-requested', ts: Date.now() + 1,
      payload: { requestId: second.id, recipients: [f.user.id], audience: ['@creator'], reason: 'To file the bug', urgency: 'critical' } });
    // One inbox row stands for both (one per task and kind): its notification named the ask its buttons answer.
    const answered = await f.call('POST', `/api/inbox/${first.inbox.id}/answer`, undefined, { answer: 'deny', item: `permission:${first.request.id}` });
    expect(answered.body.outcome).toBe('answered');
    expect(await statusOf(first.request.id)).toBe('denied');
    expect(await statusOf(second.id)).toBe('pending');
    // A grant's buttons stand under what it grants: the request's own title, the task under it.
    expect(answered.body.next).toMatchObject({ title: `Let #${first.task.num}'s agent write GitHub issues?`, body: `#${first.task.num} · Two asks`,
      unlock: true, item: `permission:${second.id}`, ask: first.inbox.id,
      answers: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] });
    expect(answered.body.next.url).toContain(`item=${second.id}`);
    // Its own buttons answer it; then nothing is left to show.
    const last = await f.call('POST', `/api/inbox/${first.inbox.id}/answer`, undefined, { answer: 'allow', item: answered.body.next.item });
    expect(last.body).toEqual({ outcome: 'answered', label: 'Allow' });
    expect(await statusOf(second.id)).toBe('granted');
  });

  it('a code ask\'s Resend code (#1853) answers through its own route; once the code is in, "already"', async () => {
    const { store } = f.g;
    const task = await store.createTask({ projectId: f.site.id, title: 'Sign in to Google', workflow: 'software-dev', workflowVersion: '1',
      params: { prompt: 'Sign in' }, createdBy: { kind: 'user', userId: f.user.id } } as never);
    const form = { title: 'Google verification code', fields: [{ name: 'code', label: 'Code from Google', type: 'code' }] };
    const ask = { id: 'ask-1', role: 'agent', text: `Google texted you a code.\n\n\`\`\`form\n${JSON.stringify(form)}\n\`\`\``, ts: Date.now(), asks: true };
    const save = (messages: unknown[]) => store.saveView(task.id, { taskId: task.id, title: 'Sign in to Google', workflow: 'software-dev', stage: 'do',
      status: 'waiting', messages, actions: [], state: {}, updatedAt: Date.now() } as never);
    await save([ask]);
    const item = (await f.call('GET', `/api/tasks/${task.id}/status?answers=1`)).body.items.find((candidate: any) => candidate.id === 'form:ask-1:0');
    // Typing a code is not a tap: the one answer is tavya's own Resend code, which grants nothing (no unlock).
    expect(item.inlineAnswers.map((a: any) => [a.id, a.label, !!a.unlock])).toEqual([['resend-code', 'Resend code', false]]);
    const path = `/api/tasks/${task.id}/asks/${encodeURIComponent(item.id)}/answer`;
    const resent = await f.call('POST', path, undefined, { answer: 'resend-code' });
    expect(resent.body, JSON.stringify(resent.body)).toMatchObject({ outcome: 'answered', label: 'Resend code' });
    // The code arrives (typed, texted or from the form): the ask is answered, and its Resend has nothing left to do.
    await save([ask, { id: 'u2', role: 'user', text: '> Re: Question · form:ask-1:0\n\n- Code from Google: 871169', ts: Date.now() + 5, author: `user:${f.user.id}` }]);
    expect((await f.call('POST', path, undefined, { answer: 'resend-code' })).body.outcome).toBe('already');
  });

  it('someone else\'s inbox row, or none: "already", and nothing else said', async () => {
    expect((await f.call('POST', '/api/inbox/inbox_nope/answer', undefined, { answer: 'allow' })).body).toEqual({ outcome: 'already' });
  });
});
