import { describe, expect, it } from 'vitest';
import { itemAnswers, notificationAnswers, cleanOptionLabel, actionAnswers, answerId } from '../src/domain/ask-answers.js';
import { pushAnswers, pushMessage, linkedPushMessage } from '../src/collaboration/push-delivery.js';
import type { TodoItemView } from '../src/domain/todos.js';

// #1852: one list of an ask's one-tap answers for its task-list row and every notification.
const route = (action: string) => ({ method: 'POST' as const, path: '/api/x', body: { action } });
const item = (over: Partial<TodoItemView>): TodoItemView => ({ id: 'x', section: 'you', title: 'T', done: false, createdAt: 1, ...over } as TodoItemView);
const strip = (answers: ReturnType<typeof itemAnswers>) => answers.map(({ route: _route, ...rest }) => rest);

describe('itemAnswers: what one tap answers', () => {
  it('a request: its own answers; grants need unlock, refusals and "Charged" do not; a page elsewhere is not one tap', () => {
    const spend = item({ id: 'spend:s1', kind: 'spend', open: true, mayDecide: true, actions: [
      { label: 'Approve', primary: true, route: route('approve') }, { label: 'Deny', route: route('deny') },
      { label: 'Add funds', href: 'https://stripe.example' } as never, { label: 'Later', disabled: true, route: route('later') } as never] });
    expect(strip(itemAnswers('t1', spend))).toEqual([
      { id: 'approve', label: 'Approve', primary: true, unlock: true, pays: true }, { id: 'deny', label: 'Deny', negative: true }]);
    const lend = item({ id: 'credential:c1', kind: 'credential', open: true, mayDecide: true, actions: [{ label: 'Allow', primary: true, route: route('approve') }] });
    expect(strip(itemAnswers('t1', lend))).toEqual([{ id: 'allow', label: 'Allow', primary: true, unlock: true, grants: true }]);
    const charged = item({ id: 'spend:s2', kind: 'spend', open: true, mayDecide: true, actions: [{ label: 'Charged', route: route('kept') }, { label: 'No charge', route: route('release') }] });
    expect(itemAnswers('t1', charged).map((a) => [a.id, !!a.unlock])).toEqual([['charged', false], ['no-charge', false]]);
  });

  it('nobody else\'s: not its decider, closed, done, put aside or replaced → none', () => {
    const base = { id: 'permission:p', kind: 'permission' as const, open: true, mayDecide: true, actions: [{ label: 'Allow', route: route('approve') }] };
    expect(itemAnswers('t1', item(base))).toHaveLength(1);
    for (const over of [{ mayDecide: false }, { mayDecide: undefined }, { open: false }, { done: true }, { dismissed: true }, { replaced: true }, { withdrawn: true }] as Array<Partial<TodoItemView>>)
      expect(itemAnswers('t1', item({ ...base, ...over }))).toEqual([]);
  });

  it('a quick question: its options say the choice to the agent, headed by the question; a form that saves or asks words has none', () => {
    const q = item({ id: 'form:m1:0', kind: 'question', open: true, mayDecide: true, form: '{"fields": [{"name": "r", "label": "Region?", "type": "choice", "options": [{"label": "Europe", "value": "eu", "recommended": true}, "US"]}]}' });
    const answers = itemAnswers('t1', q);
    expect(answers.map((a) => [a.id, a.label, !!a.agentWords, !!a.recommended, !!a.unlock])).toEqual([['o0', 'Europe', true, true, false], ['o1', 'US', true, false, false]]);
    expect(answers[0]!.route).toEqual({ method: 'POST', path: '/api/tasks/t1/messages', body: { text: '> Re: Question · form:m1:0\n\nEurope (eu)' } });
    expect(itemAnswers('t1', { ...q, form: '{"fields": [{"name": "code", "label": "Code", "type": "code"}]}' })).toEqual([]);
    expect(itemAnswers('t1', { ...q, form: '{"fields": [{"name": "r", "type": "choice", "options": ["a", "b"]}], "save": {"method": "POST", "path": "/api/x", "body": {}}}' })).toEqual([]);
  });

  it('a question with its own actions (Resend code, #1853) offers them after its options', () => {
    const q = item({ id: 'form:m1:0', kind: 'question', open: true, mayDecide: true, form: '{"fields": [{"name": "code", "label": "Code", "type": "code"}]}',
      actions: [{ label: 'Resend code', route: { method: 'POST', path: '/api/tasks/t1/asks/form:m1:0/resend', body: {} } }] });
    expect(strip(itemAnswers('t1', q))).toEqual([{ id: 'resend-code', label: 'Resend code' }]);
    // No longer the task's wait (the agent waits on a timer): nobody is judged, its Resend still stands; never options.
    const later = { ...q, mayDecide: undefined, form: '{"fields": [{"name": "r", "type": "choice", "options": ["a", "b"]}]}' };
    expect(itemAnswers('t1', later).map((a) => a.id)).toEqual(['resend-code']);
    expect(itemAnswers('t1', { ...later, mayDecide: false })).toEqual([]);
  });

  it('a Needs-you step: Done; a Review: Finish only when the API says one tap finishes it, with its tip', () => {
    expect(itemAnswers('t1', item({ id: 'rrq_1' }))[0]).toEqual({ id: 'done', label: 'Done', primary: true,
      route: { method: 'PATCH', path: '/api/tasks/t1/status/rrq_1', body: { done: true } } });
    const review = item({ id: 'review:t1', kind: 'review', requestId: 't1', mayDecide: true });
    expect(itemAnswers('t1', review)).toEqual([]);
    expect(strip(itemAnswers('t1', review, { confirm: true }))).toEqual([{ id: 'confirm', label: 'Finish', primary: true, unlock: true }]);
    expect(strip(itemAnswers('t1', review, { confirm: true, confirmTip: 'Approve and merge the PRs' })))
      .toEqual([{ id: 'confirm', label: 'Finish', primary: true, unlock: true, tip: 'Approve and merge the PRs' }]);
    // A notification shows no tip: its answer is the label alone.
    expect(notificationAnswers(strip(itemAnswers('t1', review, { confirm: true, confirmTip: 'End the task' }))).answers)
      .toEqual([{ id: 'confirm', label: 'Finish', primary: true, unlock: true }]);
    // A sub-task's pull request reviewed here: its own task's Finish, not this one's.
    expect(itemAnswers('t1', { ...review, id: 'review:t2', requestId: 't2' }, { confirm: true })).toEqual([]);
    expect(itemAnswers('t1', item({ id: 'artifact:a', section: 'artifacts' as never }))).toEqual([]);
  });

  it('two answers of the same words stay apart', () => {
    expect(actionAnswers('relay', [{ label: 'Allow', route: route('a') }, { label: 'Allow', route: route('b') }]).map((a) => a.id)).toEqual(['allow', 'allow-']);
    expect(answerId('Raise limit and pay')).toBe('raise-limit-and-pay');
  });
});

describe('notificationAnswers: what a notification offers', () => {
  const answers = (labels: string[], extra: Record<string, object> = {}) => labels.map((label) => ({ id: answerId(label), label, ...extra[label] }));

  it('primary first, then the one that says no, at most three; unlock when any grants', () => {
    const offered = notificationAnswers(answers(['Always', 'Decline', 'Allow', 'Later'], { Allow: { primary: true, unlock: true }, Always: { unlock: true }, Decline: { negative: true } }));
    expect(offered).toEqual({ unlock: true, answers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'decline', label: 'Decline', negative: true },
      { id: 'always', label: 'Always', unlock: true }] });
    expect(notificationAnswers(answers(['Done'], { Done: { primary: true } }))).toEqual({ answers: [{ id: 'done', label: 'Done', primary: true }] });
  });

  it('never one that asks why', () => {
    expect(notificationAnswers(answers(['Deny', 'Not charged'], { 'Not charged': { reason: 'What happened?' } })).answers.map((a) => a.id)).toEqual(['deny']);
  });

  it('a quick question\'s options: all of them or none; agent words only when clean (no digits, links, amounts; short)', () => {
    const opts = (labels: string[]) => labels.map((label, index) => ({ id: `o${index}`, label, agentWords: true as const }));
    expect(notificationAnswers(opts(['Europe', 'US']))).toEqual({ whole: true, answers: [{ id: 'o0', label: 'Europe' }, { id: 'o1', label: 'US' }] });
    expect(notificationAnswers(opts(['a', 'b', 'c', 'd'])).answers).toEqual([]);
    for (const dirty of ['Pay $6.85', 'Use 4242', 'See https://x.io', 'mail me@x.io', 'An option with far too many words to fit'])
      expect(notificationAnswers(opts(['Yes', dirty])).answers).toEqual([]);
    // A question's Resend code rides only on its row when it has options: a notification shows the options.
    expect(notificationAnswers([...opts(['Yes', 'No']), { id: 'resend-code', label: 'Resend code' }]).answers.map((a) => a.id)).toEqual(['o0', 'o1']);
  });

  it('never one that pays: a notification cannot say how much, or to whom (Deny and Charged stay)', () => {
    expect(notificationAnswers(answers(['Pay', 'Deny'], { Pay: { primary: true, unlock: true, pays: true }, Deny: { negative: true } })))
      .toEqual({ answers: [{ id: 'deny', label: 'Deny', negative: true }] });
    expect(notificationAnswers(answers(['Raise limit and pay'], { 'Raise limit and pay': { primary: true, unlock: true, pays: true } })).answers).toEqual([]);
    expect(notificationAnswers(answers(['Charged'])).answers.map((a) => a.id)).toEqual(['charged']);
  });

  it('a grant only under its own title, as it stands: what Allow lends is on the notification, else it only opens', () => {
    const lend = answers(['Allow', 'Deny'], { Allow: { primary: true, unlock: true, grants: true }, Deny: { negative: true } });
    expect(notificationAnswers(lend, 'Use your Hall & Co. login')).toMatchObject({ title: 'Use your Hall & Co. login', unlock: true,
      answers: [{ id: 'allow' }, { id: 'deny' }] });
    expect(notificationAnswers(lend, 'Let agents use hallandco.com as you?').title).toBe('Let agents use hallandco.com as you?');
    expect(notificationAnswers(lend, "Let #12's agent write GitHub issues?").title).toBe("Let #12's agent write GitHub issues?");
    // A vault request as #1602 names it: the item in quotes, its site in brackets.
    for (const named of ['Use “wise.com” without seeing it?', 'Use “GitHub” (github.com) without seeing it?', 'Show “Signup contact details” to the agent?'])
      expect(notificationAnswers(lend, named).title).toBe(named);
    // No title, or one the scrub would change (a code, an amount, a link, an email), or too long to show whole: open-only.
    for (const vague of [undefined, '', 'Use the 4242 card', 'Sign in at https://x.io', 'Use me@x.io', 'Use '.repeat(30)])
      expect(notificationAnswers(lend, vague)).toEqual({ answers: [] });
    // Answers that grant nothing keep the notification's own words.
    expect(notificationAnswers(answers(['Done'], { Done: { primary: true } }), 'Plug in the key')).toEqual({ answers: [{ id: 'done', label: 'Done', primary: true }] });
  });

  it('pushMessage: a grant\'s notification says what it grants, the task under it with its number', () => {
    const envelope = { inbox: { id: 'i1', kind: 'approval-requested', taskId: 't1', userId: 'u1', organizationId: 'o1', urgency: 'critical', actionable: true },
      task: { id: 't1', num: 1731, title: 'Book the venue for the offsite' } } as never;
    const lend = [{ id: 'allow', label: 'Allow', primary: true as const, unlock: true as const, grants: true as const }, { id: 'deny', label: 'Deny', negative: true as const }];
    const said = pushMessage(envelope, { siteName: 'tavya', answers: lend, item: 'credential:c1', itemTitle: 'Use your Hall & Co. login' });
    expect(said).toMatchObject({ title: 'Use your Hall & Co. login', body: '#1731 · Book the venue for the offsite', item: 'credential:c1' });
    expect(said).not.toHaveProperty('said');
    const vague = pushMessage(envelope, { siteName: 'tavya', answers: lend, item: 'credential:c1', itemTitle: 'Use card 4242' });
    expect(vague).toMatchObject({ title: 'Approve a request for #1731', body: 'Book the venue for the offsite' });
    expect(vague).not.toHaveProperty('answers');
  });

  it('cleanOptionLabel', () => {
    expect(cleanOptionLabel('Ship it')).toBe(true);
    expect(cleanOptionLabel('v2')).toBe(false);
    expect(cleanOptionLabel('  ')).toBe(false);
  });

  it('pushAnswers rides on a push message; a linked account\'s device gets none', () => {
    const answered = pushAnswers([{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }]);
    expect(answered).toEqual({ unlock: true, answers: [{ id: 'allow', label: 'Allow', primary: true, unlock: true }, { id: 'deny', label: 'Deny', negative: true }] });
    expect(pushAnswers([])).toEqual({});
    expect(pushAnswers(undefined)).toEqual({});
    const linked = linkedPushMessage({ title: 'Allow?', body: 'Ship', url: 'https://tavya.io/t/1', tag: 'x', ...answered } as never, { id: 'u2', name: 'Bo' });
    expect(linked).not.toHaveProperty('answers');
    expect(linked).not.toHaveProperty('unlock');
  });
});
