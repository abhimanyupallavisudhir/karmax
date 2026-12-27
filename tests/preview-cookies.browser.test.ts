import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { hashPreviewToken, newPreviewToken, previewAppCookie, previewAppSetCookie, previewLeaseUrl } from '../src/gateway/previews.js';
import { stubGateway } from './helpers/stub-gateway.js';
import type { WorldHttpRequest } from '../src/world/types.js';

// tavya-error c8c5f5dc052d5e08 (2026-12-22): on a Live preview, a portal's
// correct POST /signin answered 303 → /verify, but the browser never got its
// pending-login cookie, so /verify sent it back to /. The preview proxy passed
// the application no Cookie header and the browser no Set-Cookie: any site
// with a session (a sign-in, a cart, a CSRF token) could not work on its preview.

let h: Awaited<ReturnType<typeof stubGateway>>;
let browser: Browser;
let origin = '';
let token = '';
let lease: { id: string; hostname?: string };
const received: Array<{ path: string; cookie?: string }> = [];
const saved = process.env.KARMAX_PREVIEW_ORIGIN;

/** A sign-in that needs its own cookies, as the Northwind Rail portal does. */
function portal(path: string, request: WorldHttpRequest) {
  received.push({ path, cookie: request.headers?.cookie });
  const cookies = Object.fromEntries((request.headers?.cookie ?? '').split(';').map((part) => part.trim().split('=')));
  const html = (body: string) => ({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(body) });
  if (path === '/signin' && request.method === 'POST')
    return { status: 303, headers: { location: '/verify' }, body: Buffer.alloc(0), setCookies: [
      'pending=login-42; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 2099 00:00:00 GMT',
      'theme=dark; Path=/',
      // Never on every preview under the base, nor over tavya's own cookies.
      'tracker=all-previews; Path=/; Domain=usercontent.test',
      `${Object.keys(cookies).find((name) => name.startsWith('kmx_preview_')) ?? 'kmx_preview_x'}=stolen; Path=/`,
      'better-auth.session_token=forged; Path=/',
    ] };
  if (path === '/verify') return cookies.pending === 'login-42' ? html('<h1>Enter the code we emailed you</h1>')
    : { status: 303, headers: { location: '/' }, body: Buffer.alloc(0) };
  if (path === '/') return html('<form method="post" action="/signin"><input name="email" value="ada@example.com"><button>Sign in</button></form>');
  return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('missing') };
}

beforeAll(async () => {
  h = await stubGateway({ hostLocal: false } as any);
  origin = `http://usercontent.test:${new URL(h.base).port}`;
  process.env.KARMAX_PREVIEW_ORIGIN = origin;
  const handle = { id: 'w', kind: 'e2b', root: '/app', branch: 'task', base: 'main', generation: 1 };
  vi.spyOn(h.store, 'currentWorld').mockResolvedValue(handle as any);
  vi.spyOn(h.store, 'getTask').mockResolvedValue({ projectId: 'p', lastView: { world: handle } } as any);
  vi.spyOn(h.store, 'effectiveProjectConfig').mockResolvedValue({} as any);
  (h.gateway as any).deps.worlds.open = async () => ({ fetchPort: async (_port: number, path: string, request: WorldHttpRequest) => portal(path, request) });
  token = newPreviewToken();
  lease = await h.store.createPreviewLease({ id: 'preview_portal', organizationId: 'org_personal', projectId: 'p', taskId: 't',
    worldId: 'w', generation: 1, port: 3000, public: false, tokenHash: hashPreviewToken(token), provider: 'e2b',
    createdBy: 'system:review-action', createdAt: Date.now(), expiresAt: Date.now() + 60 * 60_000 });
  browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.usercontent.test 127.0.0.1'] });
});

afterAll(async () => {
  await browser?.close();
  await h?.close();
  if (saved === undefined) delete process.env.KARMAX_PREVIEW_ORIGIN; else process.env.KARMAX_PREVIEW_ORIGIN = saved;
});

it('signs in on a preview: the application\'s cookies go both ways, tavya\'s never reach it', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(previewLeaseUrl(lease, '/', token));
    received.length = 0;
    await page.click('button');
    await page.waitForLoadState('load');
    expect(new URL(page.url()).pathname).toBe('/verify');
    expect(await page.textContent('h1')).toBe('Enter the code we emailed you');

    // The application saw its own cookie, and never the lease's capability.
    expect(received.find((request) => request.path === '/verify')?.cookie).toBe('pending=login-42; theme=dark; tracker=all-previews');
    expect(received.every((request) => !/kmx_preview_|better-auth/.test(request.cookie ?? ''))).toBe(true);

    const jar = await context.cookies();
    const named = (name: string) => jar.filter((cookie) => cookie.name === name);
    expect(named('pending')).toMatchObject([{ value: 'login-42', domain: lease.hostname, httpOnly: true }]);
    // Host-only: no other preview under the base gets it.
    expect(named('tracker')).toMatchObject([{ value: 'all-previews', domain: lease.hostname }]);
    // The lease's cookie is still tavya's token; the application's forgeries were dropped.
    expect(jar.filter((cookie) => cookie.name.startsWith('kmx_preview_')).map((cookie) => cookie.value)).toEqual([encodeURIComponent(token)]);
    expect(named('better-auth.session_token')).toEqual([]);
  } finally { await context.close(); }
});

it('keeps tavya\'s cookies, and every cookie Domain, out of an application\'s hands', () => {
  expect(previewAppCookie('kmx_preview_abc=t; sid=1; __Secure-better-auth.session_token=s; krmax_session=k; a=b=c'))
    .toBe('sid=1; a=b=c');
  expect(previewAppCookie('kmx_preview_abc=t')).toBeUndefined();
  expect(previewAppSetCookie('sid=1; Domain=.usercontent.test; Path=/; Secure')).toBe('sid=1; Path=/; Secure');
  expect(previewAppSetCookie('__Host-krmax_session=x; Path=/')).toBeUndefined();
  expect(previewAppSetCookie('novalue')).toBeUndefined();
});
