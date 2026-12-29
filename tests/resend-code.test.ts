import { describe, expect, it } from 'vitest';
import { RESEND_ANSWERS, asksResend, parseForm } from '../src/domain/message-forms.js';
import { askOpen, conversationAsks, withFormAnswerRef } from '../src/domain/task-asks.js';
import { GLOBAL_INSTRUCTIONS } from '../src/agent/instructions.js';
import { liveFlowFacts } from '../src/platform/live-flow-facts.js';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import type { Message, TaskView } from '../src/domain/types.js';

/**
 * A time-limited ask's built-in "Resend code" (wiki features/time-limited-asks
 * § Resend; #1853, 28 Dec 2026). The owner's answer to a code ask was often
 * "resend code", which agents never offered: he had to type it, and his words
 * then closed a prose ask or sat beside an open form. Now every code ask (a
 * `code` field, or any ask with expires_in_minutes: "Send again") carries
 * tavya's own answer for it. Pressing it does not close the ask: the agent
 * reads it under the ask's head, the ask stays open with its time limit
 * restarted, and the new code goes into the same ask.
 */

const CODE_FORM = { title: 'Google verification code', fields: [{ name: 'code', label: '6-digit code from Google', type: 'code' }] };
/** 28 Dec 2026 23:00 UTC: asks from 10 Dec on stay open until answered (ASKS_STAY_OPEN_FROM). */
const T = Date.parse('2026-12-28T23:00:00Z');
const fence = (spec: object) => `\`\`\`form\n${JSON.stringify(spec)}\n\`\`\``;
const ASK: Message = { id: 'ask-1', role: 'agent', text: `Google texted you a code.\n\n${fence(CODE_FORM)}`, ts: T + 1_000, asks: true };
const person = (id: string, text: string, ts: number): Message => ({ id, role: 'user', text, ts, author: 'user:ada', authorLabel: 'Ada' });
const view = (messages: Message[], extra: Partial<TaskView> = {}) => ({ messages, status: 'waiting', waitingFor: undefined, ...extra }) as Pick<TaskView, 'messages' | 'waitingFor' | 'status'>;

describe('the built-in answer: one definition', () => {
  it('a code form carries Resend code; any other time-limited form Send again; an ordinary one none', () => {
    expect(parseForm(JSON.stringify(CODE_FORM)).form!.resend).toBe('code');
    expect(parseForm(JSON.stringify({ expiresInMinutes: 3, fields: [{ name: 'ok', options: ['Approved on my phone'] }] })).form!.resend).toBe('again');
    expect(parseForm(JSON.stringify({ fields: [{ name: 'db', options: ['Postgres', 'SQLite'] }] })).form!.resend).toBeUndefined();
    expect(RESEND_ANSWERS).toEqual({ code: { label: 'Resend code', reply: 'Resend the code' }, again: { label: 'Send again', reply: 'Send it again' } });
    for (const answer of Object.values(RESEND_ANSWERS)) expect(answer.label.split(' ')).toHaveLength(2);
  });

  it('an option or toggle the agent added for it gives way to it; one that says something else stays', () => {
    const phone = parseForm(JSON.stringify({ expiresInMinutes: 3, fields: [{ name: 'ok', options: ['Approved', 'Send it again', 'Resend'] }] })).form!;
    expect(phone.fields[0]!.options!.map((option) => option.label)).toEqual(['Approved']);
    const lone = parseForm(JSON.stringify({ expiresInMinutes: 3, fields: [{ name: 'ok', options: ['Resend'] }] })).form!;
    expect(lone.fields[0]!.options!.map((option) => option.label)).toEqual(['Resend']);
    const ordinary = parseForm(JSON.stringify({ fields: [{ name: 'pick', options: ['Resend code', 'Other'] }] })).form!;
    expect(ordinary.fields[0]!.options!.map((option) => option.label)).toEqual(['Resend code', 'Other']);
    const toggle = parseForm(JSON.stringify({ fields: [{ name: 'code', type: 'code' }, { name: 'none', type: 'toggle', label: 'Didn\'t get it? Resend' },
      { name: 'remember', type: 'toggle', label: 'Remember this device' }] })).form!;
    expect(toggle.fields.map((field) => field.name)).toEqual(['code', 'remember']);
  });

  it('reads typed words that only ask for it again, never a code or a sentence', () => {
    for (const words of ['Resend code', 'resend the code', 'Send it again', 'send again.', 'please resend', 'New code please', 'resend the SMS'])
      expect(asksResend(words), words).toBe(true);
    for (const words of ['871169', 'Resend the code: 871169', 'I did not get it', 'Sent again', 'ok'])
      expect(asksResend(words), words).toBe(false);
  });

  it('agents are told in one line that tavya adds it, what it means, and not to ask again', () => {
    const lines = GLOBAL_INSTRUCTIONS.split('\n').filter((line) => /Resend code/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/adds a "Resend code" \(or "Send again"\) answer to such an ask itself: that reply means use the site's resend, then pause with minutes and no needs_input, since the same ask stays open for the new code; never ask again\./);
  });
});

describe('pressing it does not close the ask', () => {
  it('a code form: Resend keeps it open with its time limit restarted; the code then answers it', () => {
    const resend = person('u1', '> Re: Question · form:ask-1:0\n\nResend the code', T + 5_000);
    const [ask] = conversationAsks(view([ASK, resend]));
    expect(ask).toMatchObject({ id: 'form:ask-1:0', resend: 'code', resentAt: T + 5_000, done: false });
    expect(askOpen(ask!)).toBe(true);
    const code = person('u2', '> Re: Question · form:ask-1:0\n\n- 6-digit code from Google: 871169', T + 9_000);
    const [answered] = conversationAsks(view([ASK, resend, { id: 'a2', role: 'agent', text: 'Sent a new one.', ts: T + 6_000 }, code]));
    expect(answered).toMatchObject({ done: true, doneAt: T + 9_000, resentAt: T + 5_000 });
  });

  it('typed words without a head ask the latest open time-limited ask again', () => {
    const [ask] = conversationAsks(view([ASK, person('u1', 'resend', T + 5_000)]));
    expect(ask).toMatchObject({ resentAt: T + 5_000, done: false });
  });

  it('a prose ask with expires_in_minutes carries Send again; it stays open for it, and any other reply answers it', () => {
    const phone: Message = { id: 'ask-2', role: 'agent', text: 'Approve the sign-in prompt Google just showed on your phone.', ts: T + 1_000, asks: true, expiresInMinutes: 3 };
    const [ask] = conversationAsks(view([phone]));
    expect(ask).toMatchObject({ id: 'question:ask-2', resend: 'again' });
    const [again] = conversationAsks(view([phone, person('u1', '> Re: Question · question:ask-2\n\nSend it again', T + 4_000)]));
    expect(again).toMatchObject({ resentAt: T + 4_000, done: false });
    const [done] = conversationAsks(view([phone, person('u1', 'Approved', T + 4_000)]));
    expect(done).toMatchObject({ done: true });
    // A prose ask for a code says Resend code; an ordinary prose ask carries nothing.
    const code: Message = { id: 'ask-3', role: 'agent', text: 'Send me the 6-digit verification code Google texted you.', ts: T + 1_000, asks: true, expiresInMinutes: 5 };
    expect(conversationAsks(view([code]))[0]).toMatchObject({ resend: 'code' });
    expect(conversationAsks(view([{ ...code, expiresInMinutes: undefined }]))[0]!.resend).toBeUndefined();
  });

  it('the agent reads it headed by the ask, in the words it knows, however it was said', () => {
    const typed = person('u1', 'resend code please', T + 5_000);
    expect(withFormAnswerRef(view([ASK]), typed, {}, T + 5_000)).toBe('> Re: Question · form:ask-1:0 · asked 28 Dec 23:00 UTC — Google verification code\n\nResend the code');
    const phone: Message = { id: 'ask-2', role: 'agent', text: 'Approve the prompt on your phone.', ts: T + 1_000, asks: true, expiresInMinutes: 3 };
    expect(withFormAnswerRef(view([phone]), person('u1', '> Re: Question · question:ask-2\n\nSend it again', T + 4_000), {}, T + 4_000))
      .toBe('> Re: Question · question:ask-2 · asked 28 Dec 23:00 UTC — Approve the prompt on your phone.\n\nSend it again');
    // Not a time-limited ask: the words are the person's, as said.
    const plain: Message = { id: 'ask-4', role: 'agent', text: 'Which plan?', ts: T + 1_000, asks: true };
    expect(withFormAnswerRef(view([plain]), person('u1', 'resend', T + 4_000), {}, T + 4_000)).toBe('resend');
  });
});

describe('POST /api/tasks/:id/asks/:itemId/resend (KarmaxApi.resendAsk) and the Status item that offers it', () => {
  async function fixture() {
    const store = await Store.create(':memory:');
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    store.connectUserNames(() => [{ id: 'ada', name: 'Ada' }]);
    const project = await store.createProject('Site', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    await store.setOrganizationMembership(organization.id, 'ada', 'member');
    await authorization.grant('system:test', { principalId: 'user:ada', scopeKey: projectScope(project.id), profileId: 'developer' });
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(organization.id), profileId: 'administrator' });
    const tokens = new TokenAuthority(store);
    const signals: Array<{ taskId: string; name: string; message: any }> = [];
    const client = { workflow: {
      getHandle: (id: string) => ({
        describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
        query: async (name: string) => { const v = name === 'view' ? (await store.getTask(id))?.lastView : undefined; if (!v) throw new Error('no live query'); return v; },
        signal: async (name: string, message: any) => { signals.push({ taskId: id, name, message }); },
        executeUpdate: async () => undefined, terminate: async () => undefined,
      }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const task = await store.createTask({ projectId: project.id, title: 'Trader profile', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'ada' }, params: { prompt: 'register' } });
    const caps = await authorization.capabilities('user:ada', project.id, organization.id);
    const ada = (await tokens.mintPrincipal('user:ada', caps, project.id, undefined, organization.id)).token;
    const save = (messages: Message[], extra: Partial<TaskView> = {}) => store.saveView(task.id, { taskId: task.id, title: 'T', workflow: 'software-dev',
      stage: 'do', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'], detail: ASK.text, urgency: 'critical' }, messages,
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1, ...extra } as unknown as TaskView);
    const followUps = () => signals.filter((s) => s.name === 'followUp').map((s) => s.message);
    return { store, api, task, ada, save, followUps };
  }
  const prompt: Message = { id: 'm0', role: 'user', text: 'register', ts: T + 500 };

  it('the open ask offers it to whoever may answer; pressing posts the reply headed by the ask, and the ask stays open', async () => {
    const f = await fixture();
    await f.save([prompt, ASK]);
    const item = (await f.api.listTodos(f.ada, f.task.id)).items.find((candidate: any) => candidate.id === 'form:ask-1:0');
    expect(item).toMatchObject({ resend: 'code', open: true,
      actions: [{ label: 'Resend code', route: { method: 'POST', path: `/api/tasks/${f.task.id}/asks/form%3Aask-1%3A0/resend`, body: {} } }] });

    expect(await f.api.resendAsk(f.ada, f.task.id, 'form:ask-1:0')).toMatchObject({ ok: true });
    const [sent] = f.followUps();
    expect(sent.text).toMatch(/^> Re: Question · form:ask-1:0 · asked .+ — Google verification code\n\nResend the code$/);
    expect(sent.author).toBe('user:ada');

    // The workflow says it in the conversation: the ask is still open, its time limit counting from now.
    await f.save([prompt, ASK, sent]);
    const after = (await f.api.listTodos(f.ada, f.task.id)).items.find((candidate: any) => candidate.id === 'form:ask-1:0');
    expect(after).toMatchObject({ open: true, done: false, resentAt: sent.ts, actions: [{ label: 'Resend code' }] });

    // Its time limit restarts: the quota planner reads it as asked when it was asked again.
    expect((await liveFlowFacts(f.store, f.task.id, sent.ts + 1_000))?.timeLimited).toEqual([{ askedAt: sent.ts, minutes: 10 }]);
    // Pressed again (the row and the notification) before the agent said anything: asked once.
    expect(await f.api.resendAsk(f.ada, f.task.id, 'form:ask-1:0')).toEqual({ ok: true, already: true });
    expect(f.followUps()).toHaveLength(1);
    // The agent sent a new code, said so, and waits (pause with minutes): the same ask is open, still offering it.
    await f.save([prompt, ASK, sent, { id: 'a3', role: 'agent', text: 'Sent a new code.', ts: sent.ts + 1 }],
      { waitingFor: { kind: 'timer', until: sent.ts + 600_000 } as any });
    expect((await f.api.listTodos(f.ada, f.task.id)).items.find((candidate: any) => candidate.id === 'form:ask-1:0'))
      .toMatchObject({ open: true, actions: [{ label: 'Resend code' }] });
    expect(await f.api.resendAsk(f.ada, f.task.id, 'form:ask-1:0')).toMatchObject({ ok: true });
    expect(f.followUps()).toHaveLength(2);
  });

  it('an ask answered, withdrawn or gone says so: Already answered (409), no such ask (404), not time-limited (400)', async () => {
    const f = await fixture();
    const answered = person('u9', '> Re: Question · form:ask-1:0\n\n- 6-digit code from Google: 871169', T + 2_000);
    await f.save([prompt, ASK, answered], { status: 'active', waitingFor: undefined });
    await expect(f.api.resendAsk(f.ada, f.task.id, 'form:ask-1:0')).rejects.toMatchObject({ status: 409, message: 'Already answered' });
    await expect(f.api.resendAsk(f.ada, f.task.id, 'form:nope:0')).rejects.toMatchObject({ status: 404 });
    const plain: Message = { id: 'ask-5', role: 'agent', text: 'Which plan?', ts: T + 3_000, asks: true };
    await f.save([prompt, plain], { waitingFor: { kind: 'human', audience: ['@creator'], detail: plain.text } as any });
    await expect(f.api.resendAsk(f.ada, f.task.id, 'question:ask-5')).rejects.toMatchObject({ status: 400 });
    expect((await f.api.listTodos(f.ada, f.task.id)).items.find((candidate: any) => candidate.id === 'question:ask-5')?.actions).toBeUndefined();
    expect(f.followUps()).toEqual([]);
  });
});
