import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { conversationAsks, formAnswerHead, formAnswerRef, formAskedAt, withFormAnswerRef } from '../src/domain/task-asks.js';
import type { Message } from '../src/domain/types.js';
import { assemblePrompt } from '../src/agent/prompt.js';

/**
 * A form's answer names its question (wiki features/message-forms § Answers).
 * On 16 Dec 2026 at 08:01 UTC the CEO (personal/ceo #2, message a1160) asked
 * a one-click {label, options} form, "Hosting: what next?". Twelve hours and
 * several other questions later the owner clicked "Nothing for now" on the
 * Status card, and the CEO read the bare text "Nothing for now" — no label, no
 * link — and took it as the answer to a later question. The console wrote a
 * form's answer itself, per surface, and only the conversation's form quoted
 * what it asked; the Status card, the For me row and a typed reply sent the
 * bare answer. Now the server heads every answer, whichever way it came.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

const ASKED = Date.parse('2026-12-16T08:01:00Z');
const form = (spec: object) => '```form\n' + JSON.stringify(spec) + '\n```';
const HOSTING = form({ label: 'Hosting: what next?', options: ['Add a prompt line', 'That, plus move shares and previews', 'Nothing for now'] });
const agent = (id: string, ts: number, text: string, more: Partial<Message> = {}): Message => ({ id, role: 'agent', text, ts, ...more } as Message);
const person = (id: string, ts: number, text: string): Message => ({ id, role: 'user', text, ts, author: 'user:owner', authorLabel: 'Ann' } as Message);
const PROMPT = person('m0', ASKED - 3_600_000, 'Run the organization.');

/** The CEO's day, abridged: the hosting form, then twelve hours of other talk, another question among it. */
const CEO_1216: Message[] = [PROMPT,
  agent('a1160', ASKED, `Hosting other people's sites: here is what it would take.\n\n${HOSTING}`),
  person('u1', ASKED + 11 * 3_600_000, 'I still have tasks asking me to add things into the project settings environment.'),
  agent('a1195', ASKED + 11.5 * 3_600_000, 'This also deletes the 13 untouched drafts in nisada-personal. If you\'d rather leave those alone, say so.'),
  person('u2', ASKED + 12 * 3_600_000, 'Do you know what this Blogger error is about?'),
  agent('a1199', ASKED + 12.5 * 3_600_000, 'It came from tavya\'s side; #1524 fixes it.'),
];
const view = (messages: Message[], more: object = {}) => ({ status: 'active', messages, ...more }) as any;
const HEAD = '> Re: Question · form:a1160:0 · asked 16 Dec 08:01 UTC — Hosting: what next?';

describe('the head that names the question an answer answers', () => {
  it('the CEO\'s one-click form: answered twelve hours and several messages later, it still names its question', () => {
    const answer = person('u3', ASKED + 12.6 * 3_600_000, 'Nothing for now');
    expect(withFormAnswerRef(view(CEO_1216), answer)).toBe(`${HEAD}\n\nNothing for now`);
    // The Status card closes the same question.
    const asks = conversationAsks(view([...CEO_1216, { ...answer, text: `${HEAD}\n\nNothing for now` }]));
    expect(asks.find((ask) => ask.id === 'form:a1160:0')).toMatchObject({ done: true, doneAt: answer.ts });
  });

  it('a form with a title and several fields: its title, its "- Label: value" lines kept', () => {
    const deploy = agent('a1', ASKED, form({ title: 'Deploy settings', fields: [
      { name: 'region', label: 'Region', type: 'choice', options: ['US East', 'EU West'] },
      { name: 'notes', label: 'Notes', type: 'paragraph', optional: true }] }));
    const later = agent('a2', ASKED + 60_000, 'Meanwhile: CI is green.');
    const answer = person('u1', ASKED + 3_600_000, '- Region: EU West\n- Notes: before Friday');
    expect(withFormAnswerRef(view([PROMPT, deploy, later]), answer))
      .toBe('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Deploy settings\n\n- Region: EU West\n- Notes: before Friday');
  });

  it('toggles and several choices, without a title: what it asks is its labels', () => {
    const prefs = agent('a1', ASKED, form({ fields: [
      { name: 'alerts', label: 'Email alerts', type: 'toggle' },
      { name: 'days', label: 'Days', type: 'choice', multiple: true, options: ['Mon', 'Tue', 'Wed'] }] }));
    const answer = person('u1', ASKED + 60_000, '- Email alerts: No\n- Days: Mon, Wed');
    expect(withFormAnswerRef(view([PROMPT, prefs]), answer))
      .toBe('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Email alerts · Days\n\n- Email alerts: No\n- Days: Mon, Wed');
  });

  it('a secure form: its answer names the question and says only "saved"', () => {
    const SECRET = 'sk-live-0123456789abcdef';
    const key = agent('a1', ASKED, form({ title: 'OpenAI key', fields: [{ name: 'key', label: 'OpenAI API key', type: 'secret' }],
      save: { method: 'POST', path: '/api/projects/p1/secrets', body: { name: 'OPENAI_API_KEY', value: '{{key}}' } } }));
    // As the console sends it (web/app.js messageFormAnswer): the head's first part, the field said saved.
    const answer = person('u1', ASKED + 60_000, '> Re: Question · form:a1:0\n\n- OpenAI API key: saved\n\nSaved to Project secrets.');
    const text = withFormAnswerRef(view([PROMPT, key]), answer);
    expect(text).toBe('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — OpenAI key\n\n- OpenAI API key: saved\n\nSaved to Project secrets.');
    expect(text).not.toContain(SECRET);
  });

  it('the form the console names is the one answered, though the words fit a later one too', () => {
    const first = agent('a1', ASKED, form({ label: 'Ship the docs?', options: ['Yes', 'No'] }));
    const second = agent('a2', ASKED + 60_000, form({ label: 'Ship the app?', options: ['Yes', 'No'] }));
    const answer = person('u1', ASKED + 120_000, '> Re: Question · form:a1:0\n\nYes');
    const text = withFormAnswerRef(view([PROMPT, first, second]), answer);
    expect(text).toBe('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Ship the docs?\n\nYes');
    const asks = conversationAsks(view([PROMPT, first, second, { ...answer, text }]));
    expect(asks.map((ask) => [ask.id, ask.done])).toEqual([['form:a1:0', true], ['form:a2:0', false]]);
    // Typed without a head, a reply answers the latest open form it fits, as before.
    expect(withFormAnswerRef(view([PROMPT, first, second]), person('u1', ASKED + 120_000, 'Yes')))
      .toBe('> Re: Question · form:a2:0 · asked 16 Dec 08:02 UTC — Ship the app?\n\nYes');
  });

  it('asked with escalate_to_human (people by name) or as a wait never said in the conversation', () => {
    const escalated = agent('a1', ASKED, `Need a decision.\n\n${HOSTING}`, { to: ['user:owner'], asks: true });
    expect(withFormAnswerRef(view([PROMPT, escalated]), person('u1', ASKED + 1000, 'Add a prompt line')))
      .toBe('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Hosting: what next?\n\nAdd a prompt line');
    // A pause(needs_input) whose question is only its wait's (asks from before #1060), answered on the Status card:
    // the console names it; it has no time of asking to give (its item's time is the wait's deadline).
    const waiting = view([PROMPT], { status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: `Which?\n\n${HOSTING}`, until: ASKED + 86_400_000 } });
    expect(withFormAnswerRef(waiting, person('u1', ASKED + 1000, '> Re: Question · form:wait:0\n\nNothing for now')))
      .toBe('> Re: Question · form:wait:0 — Hosting: what next?\n\nNothing for now');
  });

  it('a dictated reply (marked [narrated:] after any head) still answers the form, its mark kept for the agent', () => {
    const answer = person('u3', ASKED + 60_000, '[narrated:] nothing for now');
    expect(withFormAnswerRef(view(CEO_1216), answer)).toBe(`${HEAD}\n\n[narrated:] nothing for now`);
    const deploy = agent('a1', ASKED, form({ title: 'Why', fields: [{ name: 'why', label: 'Why', type: 'voice' }] }));
    const voice = person('u1', ASKED + 60_000, '> Re: Question · form:a1:0\n\n- Why: [narrated:] “it brakes on log in” (.karmax-injection/answers/a1-0/voice.webm, 0:04)');
    expect(withFormAnswerRef(view([PROMPT, deploy]), voice)).toMatch(/^> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Why\n\n- Why: \[narrated:\] “it brakes/);
  });

  it('anything else is as said: a reply to no form, a Status reply, a head naming no form here (dropped)', () => {
    const v = view(CEO_1216);
    expect(withFormAnswerRef(v, person('u9', ASKED + 13 * 3_600_000, 'Thanks, carry on.'))).toBe('Thanks, carry on.');
    const status = '> Re: Status · answers · q-db — Which database?\n\nPostgres.';
    expect(withFormAnswerRef(v, person('u9', ASKED + 13 * 3_600_000, status))).toBe(status);
    expect(withFormAnswerRef(v, person('u9', ASKED + 13 * 3_600_000, '> Re: Question · form:nope:0\n\nSure'))).toBe('Sure');
    // Answered already: a second "Nothing for now" answers nothing open.
    const answered = [...CEO_1216, person('u3', ASKED + 12.6 * 3_600_000, `${HEAD}\n\nNothing for now`)];
    expect(withFormAnswerRef(view(answered), person('u4', ASKED + 13 * 3_600_000, 'Nothing for now'))).toBe('Nothing for now');
  });

  it('the agent prompt says how an answer arrives', () => {
    const task = { taskId: 't', projectId: 'p', title: 'T', prompt: 'p', project: {} } as any;
    const world = { kind: 'worktree', path: '/w', root: '/w', branch: 'b', base: 'main', handle: { id: 'w' } } as any;
    const prompt = assemblePrompt({ profile: { id: 'p', name: 'p', provider: 'claude', role: 'do', capabilities: [] } as any, role: 'do', task, world });
    expect(prompt).toContain('headed by the question it answers, however late or wherever they answered: "> Re: Question · form:<message>:<n> · asked <when> — <what it asked>"');
    expect(prompt).toContain('then the option chosen, or one "- Label: value" line per field');
  });

  it('reads back what it writes; the year only when it is not this one', () => {
    expect(formAnswerRef(`${HEAD}\n\nNothing for now`)).toEqual({ id: 'form:a1160:0', asked: '16 Dec 08:01 UTC', subject: 'Hosting: what next?', rest: 'Nothing for now' });
    expect(formAnswerRef('> Re: Question · form:a1:0\n\nYes')).toEqual({ id: 'form:a1:0', rest: 'Yes' });
    expect(formAnswerRef('Hello\n> Re: Question · form:a1:0')).toBeNull();
    expect(formAskedAt(ASKED, Date.parse('2027-01-02T00:00:00Z'))).toBe('16 Dec 2026 08:01 UTC');
    expect(formAnswerHead({ id: 'form:a1:0', title: 'Two\nlines', createdAt: ASKED }, ASKED)).toBe('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Two lines');
  });
});

/** The one place every answer passes (KarmaxApi.deliverSignal): each way a person's reply comes in. */
describe('every reply to a task is headed on the server', () => {
  async function fixture() {
    const store = await Store.create(':memory:');
    cleanup.push(() => store.close());
    await store.claimPersonalOrganization('owner');
    store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }]);
    const project = await store.createProject('Leadership');
    const authorization = await AuthorizationService.create(store);
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
    const tokens = new TokenAuthority(store);
    const owner = (await tokens.mintPrincipal('user:owner', await authorization.capabilities('user:owner', project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
    const signals: Array<{ name: string; args: any[] }> = [];
    const client = { workflow: { getHandle: () => ({ signal: async (name: any, ...args: any[]) => { signals.push({ name: typeof name === 'string' ? name : name?.name, args }); }, query: async () => undefined }), start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
    const task = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'run it', 'agent:do': { provider: 'mock' } } as any });
    await store.saveView(task.id, { taskId: task.id, title: 'CEO', workflow: 'software-dev', stage: 'do', status: 'active', messages: CEO_1216,
      participants: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: Date.now() } as any);
    const caps = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
    const agentToken = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
      ceiling: caps, grantorCaps: caps })).token;
    const delivered = () => JSON.stringify(signals.map((signal) => signal.args));
    return { api, task, owner, agentToken, signals, delivered };
  }

  it('a message (the console, a phone, a chat or e-mail reply, the For me row): the agent reads which question it answers', async () => {
    const f = await fixture();
    const posted = await f.api.postTaskMessage(f.owner, f.task.id, { text: 'Nothing for now', to: ['agent:do'] });
    expect(posted.message?.text).toMatch(/^> Re: Question · form:a1160:0 · asked 16 Dec(?: 2026)? 08:01 UTC — Hosting: what next\?\n\nNothing for now$/);
    expect(f.delivered()).toContain('Re: Question · form:a1160:0');
  });

  it('a follow-up signal (a conversation of its own) and the console\'s own head alike', async () => {
    const f = await fixture();
    const sent = await f.api.signalFollowUp(f.owner, f.task.id, { text: '> Re: Question · form:a1160:0\n\nAdd a prompt line' });
    expect(sent.message?.text).toMatch(/^> Re: Question · form:a1160:0 · asked [^\n]+ — Hosting: what next\?\n\nAdd a prompt line$/);
  });

  it('the agent\'s own words are as it said them', async () => {
    const f = await fixture();
    const own = await f.api.postTaskMessage(f.agentToken, f.task.id, { text: 'Nothing for now', to: ['user:owner'] });
    expect(own.message?.text ?? 'Nothing for now').toBe('Nothing for now');
    expect(f.delivered()).not.toContain('Re: Question');
  });
});
