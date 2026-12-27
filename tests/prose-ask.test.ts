import { describe, expect, it } from 'vitest';
import { proseAsksPerson } from '../src/domain/prose-ask.js';
import { proseAskedPause, proseAskNotice } from '../src/platform/prose-ask-pause.js';
import { askReach, CREATOR_ASK_PATIENCE_MS, patienceWords, type TodoAsk } from '../src/domain/task-asks.js';

/**
 * #1800: a turn that pauses on a timer while its reply asks a person for
 * something reached nobody (admin-docs #12: "finish signup … and let me know",
 * then a seven-day pause). The phrasings below are shaped on the 5,788 timed
 * pauses tavya.io's agents ended turns with in 30 days, reworded.
 */
describe('a reply that asks a person (proseAsksPerson)', () => {
  const asks = [
    'You can also finish signup in the open tab and let me know when you are signed in.',
    'Please review the deck and drafts and send me any changes.',
    'Please approve the $5 spend under Needs you; I pay it the moment you do.',
    'Create the role and send me its id.',
    'Tell me which inbox should receive mail for the new domain.',
    'Submitting still waits for your approval.',
    'The cloud test is still pending, waiting on your approval of the E2B key.',
    'Building is on hold until the owner answers.',
    'I am now waiting for your word that both pull requests have landed.',
    'Once you approve it, I\'ll sign in to the developer site and do the setup.',
    'I\'ll resume when you confirm you\'re signed in.',
    'The new parts stay switched off until you answer it.',
    'This needs your OK before I build anything.',
    'I need you to turn the VPN off.',
    'Could you approve the listing?',
  ];
  const not = [
    'Nothing needs you, and I\'m paused until the next check.',
    'Nothing changed as of 08:25 UTC. I\'ll check again in 30 minutes.',
    'You don\'t need to turn the VPN off: no messages are waiting to go out.',
    'If you\'d like me to look sooner, turning it off would let me.',
    'I\'m waiting for #122 to tell me a few things so we don\'t both edit the same screen.',
    'The monitor will let me know when the job ends.',
    'While waiting I wrote a short report for the owner.',
    'Please note the deploy is at 17:00 UTC.',
    'Until the release is live, please still don\'t ask for a booking.',
    'Trial 6 is running; I\'ve paused until it finishes, or for up to 11 hours.',
    'The release is live on the site and every check passed.',
    '```\nplease send me the logs\n```',
  ];
  it.each(asks)('asks: %s', (text) => expect(proseAsksPerson(text)).toBeTruthy());
  it.each(not)('does not ask: %s', (text) => expect(proseAsksPerson(text)).toBeUndefined());
  it('answers the sentence that asks, in a longer reply', () => {
    expect(proseAsksPerson('I rechecked after the relay reconnected. The site still loops on verification.\n\nYou can also finish signup in the open tab and let me know.'))
      .toBe('You can also finish signup in the open tab and let me know.');
  });
});

describe('a pause that asks no one, ending such a reply, becomes an ask (proseAskedPause)', () => {
  const store = (asks: boolean) => ({ asksSomeone: async () => asks });
  const reply = 'Your extension needs updating. You can also finish signup in the open tab and let me know.';
  it('a timer or a job wait with a reply that asks, and nothing asked already', async () => {
    expect(await proseAskedPause(store(false), 't', { output: reply, wait: { minutes: 10_080 } })).toMatch(/let me know/);
    expect(await proseAskedPause(store(false), 't', { output: reply, wait: { minutes: 60, jobs: ['job-1'] } })).toMatch(/let me know/);
  });
  it('never an ask already, a reply that asks nothing, a form, a task that asks someone already, or a failed read', async () => {
    expect(await proseAskedPause(store(false), 't', { output: reply, wait: { minutes: 30, needsInput: {} } })).toBeUndefined();
    expect(await proseAskedPause(store(false), 't', { output: reply })).toBeUndefined();
    expect(await proseAskedPause(store(false), 't', { output: 'Nothing changed; checking again in 30 minutes.', wait: { minutes: 30 } })).toBeUndefined();
    expect(await proseAskedPause(store(false), 't', { output: `${reply}\n\n\`\`\`form\n{"label": "Signed in?", "options": ["Yes", "No"]}\n\`\`\``, wait: { minutes: 30 } })).toBeUndefined();
    expect(await proseAskedPause(store(true), 't', { output: reply, wait: { minutes: 30 } })).toBeUndefined();
    expect(await proseAskedPause({ asksSomeone: async () => { throw new Error('down'); } }, 't', { output: reply, wait: { minutes: 30 } })).toBeUndefined();
  });
  it('tells the agent what happened and how to undo it', () => {
    const notice = proseAskNotice('Let me know when you are signed in.', 10_080);
    expect(notice).toMatch(/asked it for you as your question/);
    expect(notice).toMatch(/withdraw_ask/);
    expect(notice).toMatch(/10080 minutes/);
  });
});

describe('a question left with a working agent above goes to people after CREATOR_ASK_PATIENCE_MS (askReach)', () => {
  const ask = (createdAt: number, to: string[]): TodoAsk => ({ id: 'question:a1', kind: 'question', title: 'Approve the design?', done: false, createdAt, to });
  const works = () => true;
  const now = 1_000_000_000;
  it('the agent above keeps it within the bound, people have it after', () => {
    expect(askReach(ask(now - CREATOR_ASK_PATIENCE_MS + 60_000, ['task:ceo']), { works, now })).toEqual({ agent: 'task:ceo' });
    expect(askReach(ask(now - CREATOR_ASK_PATIENCE_MS, ['task:ceo']), { works, now })).toEqual({ people: ['@creator'] });
    // Without a clock (older callers), as before.
    expect(askReach(ask(0, ['task:ceo']), { works })).toEqual({ agent: 'task:ceo' });
  });
  it("a sub-task's parent keeps its own question; a stopped agent's goes to people at once, as before", () => {
    expect(askReach(ask(now - 10 * CREATOR_ASK_PATIENCE_MS, ['task:parent']), { works, now, parentTaskId: 'parent' })).toEqual({ agent: 'task:parent' });
    expect(askReach(ask(now, ['task:ceo']), { works: () => false, now })).toEqual({ people: ['@creator'] });
  });
  it('says the bound in words', () => {
    expect(patienceWords(CREATOR_ASK_PATIENCE_MS)).toMatch(/hours?$/);
    expect(patienceWords(45 * 60_000)).toBe('45 minutes');
    expect(patienceWords(60 * 60_000)).toBe('1 hour');
  });
});
