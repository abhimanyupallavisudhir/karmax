import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { stubGateway } from './helpers/stub-gateway.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { routeCapability } from '../src/gateway/server.js';
import type { EmailMessage } from '../src/autonomy/email.js';
import { roleCeiling } from '../src/contrib/manifests.js';

/**
 * Announcements through the gateway (wiki features/announcements):
 * POST /api/settings/announcements is the operator's, a dry run sends nothing,
 * a send mails each person once, and the unsubscribe link works signed out.
 */
let h: Awaited<ReturnType<typeof stubGateway>>;
let operator: string;
let ana: string;
const sent: EmailMessage[] = [];
const send = vi.fn(async (msg: EmailMessage) => { sent.push(msg); });
const users = [
  { id: 'u-ana', email: 'ana@example.com', name: 'Ana', emailVerified: true, role: 'user', createdAt: new Date() },
  { id: 'u-bo', email: 'bo@example.com', name: 'Bo', emailVerified: true, role: 'user', createdAt: new Date() },
];

async function tokenFor(userId: string, caps: string[]) {
  const { token, record } = await h.tokens.mintPrincipal(`user:${userId}`, caps);
  await h.store.putScopedToken(crypto.createHash('sha256').update(token).digest('hex'), record.id,
    { ...record, humanSubject: { kind: 'user', userId, presence: 'delegated' } } as any, record.expiresAt);
  return token;
}

beforeAll(async () => {
  h = await stubGateway({
    identity: { listUsers: async () => users, userById: async (id: string) => users.find((user) => user.id === id),
      connectOrganizationNames: () => {}, session: async () => null } as any,
    email: { configured: async () => true, send, provider: async () => 'resend' } as any,
  });
  operator = await tokenFor('root', ['*']);
  // Ana acts through a task under her delegation, as an agent would (the routes are hers alone).
  const org = await h.store.createOrganization({ name: 'Team', ownerUserId: 'u-ana' });
  const human = await h.tokens.mintPrincipal('user:u-ana', ['*'], undefined, undefined, org.id);
  const delegation = (await h.tokens.delegateHuman(human.token, { taskId: 't-ana', organizationId: org.id }))!;
  ana = (await h.tokens.mint({ taskId: 't-ana', principal: 'task:t-ana', profileId: 'member', organizationId: org.id,
    delegationId: delegation.id, ceiling: roleCeiling('do'), grantorCaps: ['*'] })).token;
});
afterAll(async () => { await h.close(); });

const call = (path: string, method = 'GET', body?: unknown, token = operator) => fetch(`${h.base}${path}`, { method,
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const announcement = { subject: 'Help test tavya on Android', markdown: 'Join the closed test.', audience: 'all' };

async function settled(id: string) {
  for (let i = 0; i < 100; i++) {
    const { announcements } = await (await call('/api/settings/announcements')).json() as any;
    const found = announcements.find((entry: any) => entry.id === id);
    if (found && found.status !== 'sending') return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the send did not settle');
}

describe('announcements through the gateway', () => {
  it('are the installation operator’s, with an API route in the catalog', async () => {
    expect(routeCapability('POST', '/api/settings/announcements')).toBe('settings:write');
    expect(routeCapability('GET', '/api/settings/announcements')).toBe('settings:read');
    expect(routeCapability('POST', '/api/announcements/unsubscribe')).toBe('none');
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('/api/settings/announcements');
    expect(JSON.stringify(PLATFORM_API_CATALOG)).toContain('/api/user/product-news');
    const member = (await h.tokens.mintPrincipal('user:u-bo', ['organization:read', 'task:read'])).token;
    expect((await call('/api/settings/announcements', 'POST', { ...announcement, dryRun: true }, member)).status).toBe(403);
    expect((await call('/api/settings/announcements', 'GET', undefined, member)).status).toBe(403);
  });

  it('a dry run returns the count and the rendered email, and sends nothing', async () => {
    const res = await call('/api/settings/announcements', 'POST', { ...announcement, dryRun: true });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.recipients).toBe(2);
    expect(body.email.subject).toBe(announcement.subject);
    expect(body.email.html).toContain('Join the closed test.');
    expect(body.email.text).toContain('Unsubscribe');
    expect(body.email.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(send).not.toHaveBeenCalled();
    expect((await (await call('/api/settings/announcements')).json() as any).announcements).toEqual([]);
    expect((await call('/api/settings/announcements', 'POST', { ...announcement, audience: 'everyone', dryRun: true })).status).toBe(400);
  });

  it('a send mails each person once and records who sent it; a retry sends nothing more', async () => {
    const res = await call('/api/settings/announcements', 'POST', { ...announcement, id: 'android-test' });
    expect(res.status).toBe(202);
    const done = await settled('android-test');
    expect(done).toMatchObject({ subject: announcement.subject, recipients: 2, sent: 2, status: 'sent', sentBy: { userId: 'root' } });
    expect(sent.map((msg) => msg.to).sort()).toEqual(['ana@example.com', 'bo@example.com']);
    const again = await call('/api/settings/announcements', 'POST', { ...announcement, id: 'android-test' });
    expect(again.status).toBe(200);
    expect((await again.json() as any).duplicate).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await call('/api/settings/announcements', 'POST', { ...announcement, subject: 'Else', id: 'android-test' })).status).toBe(409);
  });

  it('the email’s one-click unsubscribe needs no sign-in and turns Product news off', async () => {
    const msg = sent.find((entry) => entry.to === 'ana@example.com')!;
    const url = msg.headers!['List-Unsubscribe']!.slice(1, -1);
    expect(url.startsWith(h.base) || url.includes('/api/announcements/unsubscribe?t=')).toBe(true);
    const path = new URL(url).pathname + new URL(url).search;
    // The visible link opens a page that asks before it acts (mail scanners follow links).
    const page = await fetch(`${h.base}${path}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    expect(await page.text()).toContain('<form method="post"');
    expect((await (await call('/api/user/product-news', 'GET', undefined, ana)).json() as any).subscribed).toBe(true);
    // RFC 8058: the mail client posts List-Unsubscribe=One-Click, signed out.
    const posted = await fetch(`${h.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click' });
    expect(posted.status).toBe(200);
    expect((await (await call('/api/user/product-news', 'GET', undefined, ana)).json() as any).subscribed).toBe(false);
    const forged = await fetch(`${h.base}/api/announcements/unsubscribe?t=dS1ibw.forged`, { method: 'POST', body: 'List-Unsubscribe=One-Click' });
    expect(forged.status).toBe(400);
    const preview = await (await call('/api/settings/announcements', 'POST', { ...announcement, dryRun: true })).json() as any;
    expect(preview.recipients).toBe(1);
  });

  it('Profile → Notifications’ Product news switch is the same setting', async () => {
    const on = await call('/api/user/product-news', 'PUT', { subscribed: true }, ana);
    expect(on.status).toBe(200);
    expect((await on.json() as any).subscribed).toBe(true);
    expect((await call('/api/user/product-news', 'PUT', { subscribed: 'yes' }, ana)).status).toBe(400);
    const banner = await (await call('/api/user/announcement', 'GET', undefined, ana)).json() as any;
    expect(banner.announcement).toMatchObject({ id: 'android-test', subject: announcement.subject });
  });
});
