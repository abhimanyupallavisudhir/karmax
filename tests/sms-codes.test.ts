import { describe, expect, it } from 'vitest';
import { codeAnswerText, codeAskOf, codeInText, pickCodeAsk, smsSiteWords, type CodeAskCandidate } from '../src/domain/sms-codes.js';

/**
 * #1855: a text forwarded from a person's phone answers their open code ask only when it carries a one-time code,
 * and only the ask it names (wiki features/sms-codes). Pure rules: what counts as a code, which ask it is for.
 */
describe('codeInText: a one-time code, or nothing', () => {
  const cases: Array<[string, string | undefined]> = [
    ['G-482913 is your Google verification code.', '482913'],
    ['Your Amazon OTP is 553201. Do not share it with anyone.', '553201'],
    ['Use 7731 to verify your Uber account', '7731'],
    ['Your verification code is: 123 456', '123456'],
    ['Your Microsoft security code is 90412873', '90412873'],
    ['Stripe: your login code is 330-918. It expires in 10 minutes.', '330918'],
    ['Your code is X7K9P2', 'X7K9P2'],
    ['482913 is your Instagram code. Don\'t share it.', '482913'],
    ['Your one-time passcode for Chase is 81723655 and expires in 10 min. Never share this code. Chase will never call you for it.', '81723655'],
    ['Tu código de verificación de WhatsApp es 391-204', '391204'],
    ['Dein Bestätigungscode lautet 123456', '123456'],
    ['Your PIN for Acme Bank sign-in is 2841', '2841'],
    ['@accounts.example.com #774102 Your code is 774102', '774102'],
    // Ordinary texts: no code, nothing kept.
    ['Hey, are we still on for 7:30 tonight?', undefined],
    ['Your package 12345678 will arrive tomorrow', undefined],
    ['You paid $1234 to Acme on 2026-12-29', undefined],
    ['Call me back at 415 555 0123', undefined],
    ['Your order #482913 has shipped', undefined],
    ['Reply STOP to opt out. Promo code SAVE20 for 20% off', undefined],
    ['Your table for 4 is booked at 19:00', undefined],
    // Two different codes and nothing to tell them apart: never a guess.
    ['Your code is 111111. Your backup code is 222222.', undefined],
    ['', undefined],
  ];
  for (const [text, code] of cases) it(`${JSON.stringify(text).slice(0, 60)} → ${code ?? 'nothing'}`, () => {
    expect(codeInText(text)?.code).toBe(code);
  });

  it('a very long text is no code message (codes come in short texts)', () => {
    expect(codeInText(`Your code is 482913. ${'lorem ipsum '.repeat(200)}`)).toBeUndefined();
  });
});

describe('smsSiteWords: who sent it, in words an ask might say', () => {
  it('the sender id, the service named in the text, a WebOTP domain', () => {
    expect(smsSiteWords('G-482913 is your Google verification code.', '22000')).toContain('google');
    expect(smsSiteWords('Your code is 774102', 'AMAZON')).toContain('amazon');
    expect(smsSiteWords('@accounts.example.com #774102', undefined)).toContain('example');
    expect(smsSiteWords('Your Stripe login code is 330918', '+14155550123')).toEqual(['stripe']);
    // Generic words of every code text are nobody's name.
    expect(smsSiteWords('Your verification code is 123456. Do not share it with anyone.', undefined)).toEqual([]);
  });
});

const form = (fields: unknown[], title?: string) => '```form\n' + JSON.stringify({ ...(title ? { title } : {}), fields }) + '\n```';
const ask = (id: string, words: string, extra: Partial<CodeAskCandidate> = {}): CodeAskCandidate => ({
  taskId: `task_${id}`, item: `form:${id}:0`, asker: 'do', createdAt: 1, title: words, form: form([{ name: 'code', type: 'code', label: 'Code' }], words), ...extra });

describe('codeAskOf: which forms a texted code answers', () => {
  it('a code field; answered alone when nothing else is required', () => {
    expect(codeAskOf(form([{ name: 'code', type: 'code', label: 'Google code' }]))).toEqual({ field: 'code', label: 'Google code', alone: true });
    expect(codeAskOf(form([{ name: 'sms', label: '6-digit code from the SMS' }]))).toMatchObject({ field: 'sms', alone: true });
    expect(codeAskOf(form([{ name: 'code', type: 'code', label: 'Code' }, { name: 'note', label: 'Anything else', optional: true }]))?.alone).toBe(true);
    expect(codeAskOf(form([{ name: 'code', type: 'code', label: 'Code' }, { name: 'name', label: 'Account name' }]))?.alone).toBe(false);
  });
  it('not a form without a code field, nor one asking for an e-mailed or authenticator code', () => {
    expect(codeAskOf(form([{ name: 'name', label: 'Name' }]))).toBeUndefined();
    expect(codeAskOf(form([{ name: 'code', type: 'code', label: 'Code from the e-mail we sent' }]))).toBeUndefined();
    expect(codeAskOf(form([{ name: 'totp', type: 'code', label: 'Code from your authenticator app' }]))).toBeUndefined();
    expect(codeAskOf(form([{ name: 'code', type: 'code', label: 'Code' }], 'Email verification code'))).toBeUndefined();
    expect(codeAskOf('no form here')).toBeUndefined();
  });
});

describe('pickCodeAsk: which open ask a texted code is for — never a guess', () => {
  const sms = { text: 'G-482913 is your Google verification code.', from: '22000' };
  it('one open code ask: that one', () => {
    expect(pickCodeAsk(sms, [ask('a', 'Stripe sign-in code')])).toEqual({ ask: expect.objectContaining({ item: 'form:a:0' }) });
  });
  it('several: the one naming the sender', () => {
    const picked = pickCodeAsk(sms, [ask('a', 'Stripe sign-in code'), ask('b', 'Google sign-in', { taskTitle: 'Set up Google Cloud' })]);
    expect(picked).toEqual({ ask: expect.objectContaining({ item: 'form:b:0' }) });
    // The task's title counts as the ask's words.
    expect(pickCodeAsk(sms, [ask('a', 'Code'), ask('b', 'Code', { taskTitle: 'Google Workspace signup' })]))
      .toEqual({ ask: expect.objectContaining({ item: 'form:b:0' }) });
  });
  it('several, and none or more than one names it: the person chooses', () => {
    const none = pickCodeAsk(sms, [ask('a', 'Stripe code'), ask('b', 'Twilio code')]);
    expect(none).toEqual({ choose: [expect.objectContaining({ item: 'form:a:0' }), expect.objectContaining({ item: 'form:b:0' })] });
    const both = pickCodeAsk(sms, [ask('a', 'Google Ads code'), ask('b', 'Google Cloud code')]);
    expect('choose' in both! && both.choose.length).toBe(2);
    // A name only inside a longer word is no match ("googleapis" is not "google").
    expect('choose' in pickCodeAsk(sms, [ask('a', 'googleapis console'), ask('b', 'Stripe')])!).toBe(true);
  });
  it('a form that needs more than the code is offered, never answered', () => {
    const needsMore = ask('a', 'Google', { form: form([{ name: 'code', type: 'code', label: 'Code' }, { name: 'who', label: 'Account' }], 'Google') });
    expect(pickCodeAsk(sms, [needsMore])).toEqual({ choose: [expect.objectContaining({ item: 'form:a:0' })] });
  });
  it('no open code ask: nothing', () => {
    expect(pickCodeAsk(sms, [])).toBeUndefined();
  });
});

describe('codeAnswerText: the answer as the person\'s own form answer', () => {
  it('names the question, fills the code field, says where it came from', () => {
    const text = codeAnswerText(ask('m7', 'Google code'), '482913');
    expect(text).toBe('> Re: Question · form:m7:0\n\n- Code: 482913\n\nForwarded from my phone by tavya.');
  });
});
