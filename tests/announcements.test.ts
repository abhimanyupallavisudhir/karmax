import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { AnnouncementService, AnnouncementError, PRODUCT_NEWS_PURPOSE, type AnnouncementUser } from '../src/platform/announcements.js';
import { EmailSendError, type EmailMessage } from '../src/autonomy/email.js';
import crypto from 'node:crypto';

/**
 * Announcements (wiki features/announcements): one message to every person on
 * the installation, by email (one per person, never a shared To/CC) with a
 * one-click unsubscribe, honouring Profile → Notifications → Product news.
 */
const key = crypto.randomBytes(32);
const seal = async (purpose: string, message: string) => crypto.createHmac('sha256', key).update(`${purpose}\0${message}`).digest('base64url');
const ORIGIN = 'https://tavya.example';

const people: AnnouncementUser[] = [
  { id: 'u-ana', email: 'ana@example.com', name: 'Ana', emailVerified: true },
  { id: 'u-bo', email: 'bo@example.com', name: 'Bo', emailVerified: true },
  { id: 'u-cy', email: 'cy@example.com', name: 'Cy', emailVerified: false },
  { id: 'u-di', email: 'di@example.com', name: 'Di', emailVerified: true },
  { id: 'u-ed', email: '', name: 'Ed', emailVerified: true },
];

async function setup(opts: { send?: (msg: EmailMessage) => Promise<void>; users?: AnnouncementUser[]; ratePerSecond?: number } = {}) {
  const store = await Store.create(':memory:');
  const sent: EmailMessage[] = [];
  const sleeps: number[] = [];
  const send = vi.fn(opts.send ?? (async (msg: EmailMessage) => { sent.push(msg); }));
  // Di's account is closed: never mailed.
  await store.kvSet('account-closed:u-di', '1');
  const service = new AnnouncementService({
    store, listUsers: async () => opts.users ?? people, seal, siteName: async () => 'tavya',
    email: { configured: async () => true, send, provider: async () => 'resend' },
    accountClosed: async (id) => Boolean(await store.kvGet(`account-closed:${id}`)),
    sleep: async (ms) => { sleeps.push(ms); }, ratePerSecond: opts.ratePerSecond,
  });
  return { store, service, sent, send, sleeps };
}

const input = { subject: 'Help test tavya on Android', markdown: 'Join the **closed test**: https://example.com/join', audience: 'all' as const };
const sender = { userId: 'u-root', name: 'Root' };

describe('recipients', () => {
  it('are people with a confirmed email and an open account who did not opt out of product news', async () => {
    const { service } = await setup();
    expect((await service.recipients('all')).map((user) => user.id)).toEqual(['u-ana', 'u-bo']);
    await service.setProductNews('u-bo', false);
    expect(await service.productNews('u-bo')).toBe(false);
    expect((await service.recipients('all')).map((user) => user.id)).toEqual(['u-ana']);
    await service.setProductNews('u-bo', true);
    expect((await service.recipients('all')).map((user) => user.id)).toEqual(['u-ana', 'u-bo']);
  });

  it('take only the audiences that exist (all, for now)', async () => {
    const { service } = await setup();
    expect(() => service.parse({ ...input, audience: 'android' })).toThrow(AnnouncementError);
    expect(() => service.parse({ ...input, audience: undefined })).toThrow(/audience/);
    expect(service.parse({ ...input, audience: { kind: 'all' } }).audience).toEqual({ kind: 'all' });
  });

  it('refuse a subject that could inject a header, and an unsafe link', async () => {
    const { service } = await setup();
    expect(() => service.parse({ ...input, subject: 'Hi\r\nBcc: everyone@example.com' })).toThrow(/subject/);
    expect(() => service.parse({ ...input, subject: '' })).toThrow(/subject/);
    expect(() => service.parse({ ...input, markdown: ' ' })).toThrow(/markdown/);
    expect(() => service.parse({ ...input, link: 'javascript:alert(1)' })).toThrow(/link/);
    expect(service.parse({ ...input, link: 'https://example.com/a' }).link).toBe('https://example.com/a');
  });
});

describe('the unsubscribe token', () => {
  it('names one person, needs no sign-in and cannot be forged or moved to someone else', async () => {
    const { service } = await setup();
    const token = await service.unsubscribeToken('u-ana');
    expect(await service.verifyUnsubscribe(token)).toBe('u-ana');
    const other = await service.unsubscribeToken('u-bo');
    const [anaId] = token.split('.');
    const [, boSignature] = other.split('.');
    expect(await service.verifyUnsubscribe(`${anaId}.${boSignature}`)).toBeUndefined();
    expect(await service.verifyUnsubscribe(`${token}x`)).toBeUndefined();
    expect(await service.verifyUnsubscribe('')).toBeUndefined();
    expect(await service.verifyUnsubscribe('a.b.c')).toBeUndefined();
    // Domain-separated from every other use of the key.
    expect(token.split('.')[1]).toBe(await seal(PRODUCT_NEWS_PURPOSE, 'u-ana'));
  });

  it('flips the same setting as Profile → Notifications', async () => {
    const { service } = await setup();
    expect(await service.unsubscribe(await service.unsubscribeToken('u-ana'))).toBe('u-ana');
    expect(await service.productNews('u-ana')).toBe(false);
    expect(await service.unsubscribe('forged.token')).toBeUndefined();
  });
});

describe('the email', () => {
  it('carries RFC 8058 one-click headers and a visible unsubscribe link, in HTML and text', async () => {
    const { service } = await setup();
    const email = await service.render(service.parse({ ...input, link: 'https://example.com/join' }), { id: 'u-ana' }, ORIGIN);
    const token = await service.unsubscribeToken('u-ana');
    const url = `${ORIGIN}/api/announcements/unsubscribe?t=${encodeURIComponent(token)}`;
    expect(email.subject).toBe('Help test tavya on Android');
    expect(email.headers['List-Unsubscribe']).toBe(`<${url}>`);
    expect(email.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(email.html).toContain(`href="${url.replace(/&/g, '&amp;')}"`);
    expect(email.html).toContain('<strong>closed test</strong>');
    expect(email.html).toContain('https://example.com/join');
    expect(email.text).toContain('Join the **closed test**');
    expect(email.text).toContain(url);
    // Markdown in the body cannot smuggle script into the HTML.
    const hostile = await service.render(service.parse({ ...input, markdown: '<script>alert(1)</script>' }), { id: 'u-ana' }, ORIGIN);
    expect(hostile.html).not.toContain('<script>');
  });

  it('goes to one person at a time, never a shared To or CC', async () => {
    const { service, sent } = await setup();
    const { announcement } = await service.send(service.parse(input), sender, ORIGIN);
    await service.settled(announcement.id);
    expect(sent.map((msg) => msg.to)).toEqual(['ana@example.com', 'bo@example.com']);
    for (const msg of sent) {
      expect(msg.to).not.toMatch(/[,;]/);
      expect(msg.headers?.['List-Unsubscribe']).toContain(encodeURIComponent(await service.unsubscribeToken(people.find((p) => p.email === msg.to)!.id)));
    }
  });
});

describe('sending', () => {
  it('a dry run counts and renders without sending or recording', async () => {
    const { service, send } = await setup();
    const preview = await service.preview(service.parse(input), { id: 'u-root' }, ORIGIN);
    expect(preview.recipients).toBe(2);
    expect(preview.email.html).toContain('Unsubscribe');
    expect(preview.email.text).toContain('Unsubscribe');
    expect(send).not.toHaveBeenCalled();
    expect(await service.list()).toEqual([]);
  });

  it('records one row: who sent it, when, the count and the subject', async () => {
    const { service } = await setup();
    const { announcement } = await service.send(service.parse(input), sender, ORIGIN);
    const done = await service.settled(announcement.id);
    expect(done).toMatchObject({ id: announcement.id, subject: input.subject, sentBy: sender, recipients: 2, sent: 2, failed: 0, status: 'sent' });
    expect(typeof done!.startedAt).toBe('string');
    expect(await service.list()).toEqual([done]);
  });

  it('is idempotent per announcement id: a retry never mails twice', async () => {
    const { service, send } = await setup();
    const first = await service.send(service.parse({ ...input, id: 'android-1' }), sender, ORIGIN);
    await service.settled(first.announcement.id);
    expect(send).toHaveBeenCalledTimes(2);
    const again = await service.send(service.parse({ ...input, id: 'android-1' }), sender, ORIGIN);
    await service.settled('android-1');
    expect(again.duplicate).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    // The same id for other words is refused, not sent.
    await expect(service.send(service.parse({ ...input, id: 'android-1', subject: 'Other' }), sender, ORIGIN)).rejects.toThrow(/already/);
    // Without an id, the words are the id: the same words again send nothing.
    const derived = await service.send(service.parse(input), sender, ORIGIN);
    await service.settled(derived.announcement.id);
    const derivedAgain = await service.send(service.parse(input), sender, ORIGIN);
    await service.settled(derived.announcement.id);
    expect(derivedAgain.announcement.id).toBe(derived.announcement.id);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('two sends at once still mail each person once', async () => {
    const { service, send } = await setup();
    const [a, b] = await Promise.all([service.send(service.parse({ ...input, id: 'race' }), sender, ORIGIN),
      service.send(service.parse({ ...input, id: 'race' }), sender, ORIGIN)]);
    await service.settled(a.announcement.id);
    await service.settled(b.announcement.id);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops at the provider’s quota and resumes with only the people not yet mailed', async () => {
    let calls = 0;
    const delivered: string[] = [];
    const { service, send } = await setup({ send: async (msg) => {
      calls++;
      if (calls === 2) throw new EmailSendError('Resend rejected the message (429): daily_quota_exceeded', 429, { code: 'daily_quota_exceeded' });
      delivered.push(msg.to);
    } });
    const { announcement } = await service.send(service.parse({ ...input, id: 'quota' }), sender, ORIGIN);
    const stopped = await service.settled(announcement.id);
    expect(stopped).toMatchObject({ status: 'stopped', sent: 1 });
    expect(stopped!.error).toMatch(/quota/);
    const resumed = await service.send(service.parse({ ...input, id: 'quota' }), sender, ORIGIN);
    expect(resumed.duplicate).toBeFalsy();
    expect(await service.settled('quota')).toMatchObject({ status: 'sent', sent: 2 });
    expect(delivered).toEqual(['ana@example.com', 'bo@example.com']);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('honours an opt-out made while the send runs', async () => {
    let service!: AnnouncementService;
    const delivered: string[] = [];
    ({ service } = await setup({ ratePerSecond: 1, send: async (msg) => {
      delivered.push(msg.to);
      await service.setProductNews('u-bo', false);
    } }));
    const { announcement } = await service.send(service.parse(input), sender, ORIGIN);
    expect(await service.settled(announcement.id)).toMatchObject({ status: 'sent', sent: 1, skipped: 1 });
    expect(delivered).toEqual(['ana@example.com']);
  });

  it('sends in batches the provider’s rate allows, and waits out a rate limit', async () => {
    const users = Array.from({ length: 5 }, (_, i) => ({ id: `u${i}`, email: `p${i}@example.com`, name: `P${i}`, emailVerified: true }));
    let limited = false;
    const { service, sleeps, send } = await setup({ users, ratePerSecond: 2, send: async () => {
      if (!limited) { limited = true; throw new EmailSendError('Resend rejected the message (429): rate_limit_exceeded', 429, { retryAfterMs: 1500 }); }
    } });
    const { announcement } = await service.send(service.parse(input), sender, ORIGIN);
    expect(await service.settled(announcement.id)).toMatchObject({ status: 'sent', sent: 5 });
    expect(send).toHaveBeenCalledTimes(6);
    expect(sleeps).toContain(1500);
    // 5 people at 2 a second: at least two pauses between three batches.
    expect(sleeps.filter((ms) => ms !== 1500).length).toBeGreaterThanOrEqual(2);
  });

  it('counts a refused address as failed and carries on', async () => {
    const { service } = await setup({ send: async (msg) => {
      if (msg.to === 'ana@example.com') throw new EmailSendError('Resend rejected the message (422): invalid to', 422);
    } });
    const { announcement } = await service.send(service.parse(input), sender, ORIGIN);
    expect(await service.settled(announcement.id)).toMatchObject({ status: 'sent', sent: 1, failed: 1 });
  });
});

describe('the console banner', () => {
  it('shows the latest announcement to people who did not opt out, for 30 days', async () => {
    const { service } = await setup();
    expect(await service.current('u-ana')).toBeUndefined();
    const { announcement } = await service.send(service.parse({ ...input, link: 'https://example.com/join' }), sender, ORIGIN);
    await service.settled(announcement.id);
    expect(await service.current('u-ana')).toMatchObject({ id: announcement.id, subject: input.subject, link: 'https://example.com/join' });
    await service.setProductNews('u-ana', false);
    expect(await service.current('u-ana')).toBeUndefined();
    expect(await service.current('u-bo', Date.now() + 31 * 86_400_000)).toBeUndefined();
  });
});
