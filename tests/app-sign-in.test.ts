import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { appGrantFixture, pkce, type AppGrantFixture } from './helpers/app-grants.js';
import type { GatewayDeps } from '../src/gateway/server.js';

/**
 * The phone apps sign in through the system browser (wiki features/phone-apps):
 * the first-party client `tavya-app` runs the authorization code grant with
 * PKCE to `io.tavya.app://signed-in`, then trades the code inside its WebView
 * for an ordinary console session cookie. The session is an app grant in
 * Profile → Apps and tokens: revoking it there signs the phone out, and
 * signing out in the app removes it.
 */
const APP = 'tavya-app', REDIRECT = 'io.tavya.app://signed-in';
let f: AppGrantFixture;
// Push to the phone app is set up (its sending is not under test here: registering is).
beforeAll(async () => { f = await appGrantFixture({ nativePush: { available: async () => true } as unknown as GatewayDeps['nativePush'] }); });
afterAll(async () => { await f.g.close(); });
afterEach(() => { vi.restoreAllMocks(); });

/** The browser part: authorize, consent as the signed-in owner, and the redirect back to the app. */
async function signInInBrowser(limit: Record<string, unknown> = {}) {
  const { verifier, challenge } = pkce();
  const authorize = await fetch(`${f.g.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: APP,
    redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st8' })}`, { redirect: 'manual' });
  expect(authorize.status).toBe(302);
  const id = new URL(authorize.headers.get('location')!, f.g.url).searchParams.get('request')!;
  const view = await f.call('GET', `/api/oauth/authorizations/${id}`);
  const approved = await f.call('POST', `/api/oauth/authorizations/${id}/approve`, { cookie: f.cookie }, limit);
  return { verifier, view: view.body, approved, redirect: approved.status === 200 ? new URL(approved.body.redirectUri) : undefined };
}

/** The WebView part: POST the code and verifier from the console's own origin. */
async function exchange(fields: Record<string, string>, headers: Record<string, string> = {}) {
  const response = await fetch(`${f.g.url}/oauth/app-session`, { method: 'POST', redirect: 'manual',
    headers: { origin: f.g.url, 'content-type': 'application/json', ...headers }, body: JSON.stringify(fields) });
  const cookie = response.headers.get('set-cookie')?.match(/better-auth\.session_token=[^;]+/)?.[0];
  return { status: response.status, body: await response.json().catch(() => null) as any, cookie };
}

async function signedInApp(name = 'tavya on Android') {
  const { verifier, redirect } = await signInInBrowser();
  const result = await exchange({ code: redirect!.searchParams.get('code')!, code_verifier: verifier, redirect_uri: REDIRECT, name });
  expect(result.status).toBe(200);
  return result.cookie!;
}

const me = (cookie: string) => f.call('GET', '/api/user/me', { cookie });
const grants = async (cookie = f.cookie) => (await f.call('GET', '/api/user/app-grants', { cookie })).body.grants as any[];

describe('signing the phone app in', () => {
  it('goes through consent to io.tavya.app and gives the WebView a console session listed as the phone', async () => {
    const { verifier, view, redirect } = await signInInBrowser();
    expect(view.client).toMatchObject({ id: APP, kind: 'first-party', verified: true });
    expect(`${redirect!.protocol}//${redirect!.host}`).toBe(REDIRECT);
    expect(redirect!.searchParams.get('state')).toBe('st8');
    expect(redirect!.searchParams.get('iss')).toBe(f.g.url);

    const signedIn = await exchange({ code: redirect!.searchParams.get('code')!, code_verifier: verifier, redirect_uri: REDIRECT, name: 'tavya on Pixel' });
    expect(signedIn.status).toBe(200);
    expect(signedIn.cookie).toBeTruthy();
    // The console runs unchanged: its ordinary session routes see the person.
    const session = await (await fetch(`${f.g.url}/api/session`, { headers: { cookie: signedIn.cookie! } })).json() as any;
    expect(session).toMatchObject({ authenticated: true });
    expect((await me(signedIn.cookie!)).body).toMatchObject({ id: f.user.id, via: { kind: 'browser' } });

    const listed = (await grants(signedIn.cookie!)).find((grant) => grant.kind === 'app');
    expect(listed).toMatchObject({ name: 'tavya on Pixel', clientId: APP, scope: 'all', current: true });
    expect(listed.expiresAt).toBeGreaterThan(Date.now() + 13 * 24 * 3600_000);
    // From the laptop it is listed, but is not "this one".
    expect((await grants()).find((grant) => grant.id === listed.id).current).toBeUndefined();
  });

  it('refuses a wrong verifier, another redirect, a code for another client, and an expired code', async () => {
    const { verifier, redirect } = await signInInBrowser();
    const code = redirect!.searchParams.get('code')!;
    for (const fields of [{ code, code_verifier: pkce().verifier, redirect_uri: REDIRECT },
      { code, code_verifier: verifier, redirect_uri: 'io.tavya.app://elsewhere' },
      { code: 'not-a-code', code_verifier: verifier, redirect_uri: REDIRECT }]) {
      const refused = await exchange(fields);
      expect(refused, JSON.stringify(fields)).toMatchObject({ status: 400, body: { error: 'invalid_grant' }, cookie: undefined });
    }
    // The code is single-use and lives a minute.
    const later = Date.now() + 61_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(await exchange({ code, code_verifier: verifier, redirect_uri: REDIRECT })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('revokes what a replayed code bought', async () => {
    const { verifier, redirect } = await signInInBrowser();
    const fields = { code: redirect!.searchParams.get('code')!, code_verifier: verifier, redirect_uri: REDIRECT };
    const first = await exchange(fields);
    expect((await me(first.cookie!)).status).toBe(200);
    const replay = await exchange(fields);
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' }, cookie: undefined });
    expect((await me(first.cookie!)).status).toBe(401);
  });

  it('keeps the app\'s code to the app: the token endpoint refuses it, and the app session refuses an MCP client\'s', async () => {
    const { verifier, redirect } = await signInInBrowser();
    const token = await f.form('/oauth/token', { grant_type: 'authorization_code', client_id: APP, code: redirect!.searchParams.get('code')!,
      redirect_uri: REDIRECT, code_verifier: verifier });
    expect(token.body.error).toBe('unauthorized_client');
    const client = (await (await fetch(`${f.g.url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1/callback'] }) })).json() as any).client_id;
    const mcp = pkce();
    const authorize = await fetch(`${f.g.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client,
      redirect_uri: 'http://127.0.0.1/callback', code_challenge: mcp.challenge, code_challenge_method: 'S256' })}`, { redirect: 'manual' });
    const id = new URL(authorize.headers.get('location')!, f.g.url).searchParams.get('request')!;
    const approved = await f.call('POST', `/api/oauth/authorizations/${id}/approve`, { cookie: f.cookie }, {});
    const code = new URL(approved.body.redirectUri).searchParams.get('code')!;
    expect(await exchange({ code, code_verifier: mcp.verifier, redirect_uri: 'http://127.0.0.1/callback' }))
      .toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('is the whole person or nothing: a limit is refused', async () => {
    const { approved } = await signInInBrowser({ level: 'viewer' });
    expect(approved.status).toBe(400);
    expect(approved.body.error).toMatch(/phone app/i);
  });

  it('takes the code only from the console\'s own page, as JSON', async () => {
    const { verifier, redirect } = await signInInBrowser();
    const fields = { code: redirect!.searchParams.get('code')!, code_verifier: verifier, redirect_uri: REDIRECT };
    expect((await exchange(fields, { origin: 'https://evil.example' })).status).toBe(403);
    const form = await fetch(`${f.g.url}/oauth/app-session`, { method: 'POST',
      headers: { origin: f.g.url, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    expect(form.status).toBe(415);
    // Neither attempt spent the code.
    expect((await exchange(fields)).status).toBe(200);
  });
});

describe('the phone\'s session in Profile → Apps and tokens', () => {
  it('is signed out at once when revoked there', async () => {
    const phone = await signedInApp('Phone to revoke');
    const grant = (await grants()).find((entry) => entry.name === 'Phone to revoke');
    expect((await f.call('DELETE', `/api/user/app-grants/${grant.id}`, { cookie: f.cookie })).status).toBe(200);
    expect((await me(phone)).status).toBe(401);
    expect((await grants()).some((entry) => entry.id === grant.id)).toBe(false);
  });

  it('disappears when the app signs out', async () => {
    const phone = await signedInApp('Phone signing out');
    expect((await grants()).some((entry) => entry.name === 'Phone signing out')).toBe(true);
    const out = await fetch(`${f.g.url}/api/auth/sign-out`, { method: 'POST', headers: { origin: f.g.url, cookie: phone, 'content-type': 'application/json' }, body: '{}' });
    expect(out.status).toBe(200);
    expect((await me(phone)).status).toBe(401);
    expect((await grants()).some((entry) => entry.name === 'Phone signing out')).toBe(false);
    // The laptop is still signed in.
    expect((await me(f.cookie)).status).toBe(200);
  });
});

/**
 * The desktop apps (wiki features/desktop-apps) sign in the same way through
 * the first-party client `tavya-desktop`, returning to a one-shot loopback
 * listener (RFC 8252 §7.3): any port on 127.0.0.1 or [::1], path `/signed-in`.
 */
const DESKTOP = 'tavya-desktop';
async function signInDesktop(redirect = 'http://127.0.0.1:53682/signed-in', limit: Record<string, unknown> = {}) {
  const { verifier, challenge } = pkce();
  const authorize = await fetch(`${f.g.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: DESKTOP,
    redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'dk' })}`, { redirect: 'manual' });
  if (authorize.status !== 302) return { status: authorize.status, verifier };
  const id = new URL(authorize.headers.get('location')!, f.g.url).searchParams.get('request')!;
  const view = await f.call('GET', `/api/oauth/authorizations/${id}`);
  const approved = await f.call('POST', `/api/oauth/authorizations/${id}/approve`, { cookie: f.cookie }, limit);
  return { status: 302, verifier, view: view.body, approved, back: approved.status === 200 ? new URL(approved.body.redirectUri) : undefined };
}

describe('signing the desktop app in', () => {
  it('returns to any loopback port at /signed-in and lists the session as the desktop', async () => {
    for (const redirect of ['http://127.0.0.1:53682/signed-in', 'http://[::1]:40001/signed-in']) {
      const { verifier, view, back } = await signInDesktop(redirect);
      expect(view.client).toMatchObject({ id: DESKTOP, kind: 'first-party', verified: true });
      expect(`${back!.origin}${back!.pathname}`).toBe(redirect);
      expect(back!.searchParams.get('state')).toBe('dk');
      const signedIn = await exchange({ client_id: DESKTOP, code: back!.searchParams.get('code')!, code_verifier: verifier,
        redirect_uri: redirect, name: 'tavya on Mac' });
      expect(signedIn.status).toBe(200);
      expect((await me(signedIn.cookie!)).status).toBe(200);
      const listed = (await grants(signedIn.cookie!)).find((grant) => grant.current);
      expect(listed).toMatchObject({ kind: 'app', clientId: DESKTOP, name: 'tavya on Mac' });
    }
  });

  it('refuses another path, a non-loopback host, and a code redeemed at another port', async () => {
    for (const redirect of ['http://127.0.0.1:53682/callback', 'http://example.com:53682/signed-in', 'http://localhost:53682/signed-in', 'io.tavya.app://signed-in'])
      expect((await signInDesktop(redirect)).status, redirect).toBe(400);
    const { verifier, back } = await signInDesktop('http://127.0.0.1:53682/signed-in');
    expect(await exchange({ client_id: DESKTOP, code: back!.searchParams.get('code')!, code_verifier: verifier,
      redirect_uri: 'http://127.0.0.1:53683/signed-in' })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('keeps each app\'s code to its own client, and refuses a limit', async () => {
    const { verifier, back } = await signInDesktop();
    expect(await exchange({ client_id: APP, code: back!.searchParams.get('code')!, code_verifier: verifier,
      redirect_uri: 'http://127.0.0.1:53682/signed-in' })).toMatchObject({ status: 400 });
    const token = await f.form('/oauth/token', { grant_type: 'authorization_code', client_id: DESKTOP, code: back!.searchParams.get('code')!,
      redirect_uri: 'http://127.0.0.1:53682/signed-in', code_verifier: verifier });
    expect(token.body.error).toBe('unauthorized_client');
    const limited = await signInDesktop(undefined, { level: 'viewer' });
    expect(limited.approved!.status).toBe(400);
  });
});

/**
 * The device token (wiki planned/native-apps-round-2 § contracts): native code
 * of the apps (Siri, a share extension, a widget, the tray) acts without the
 * WebView through a refresh token of the same `app` grant. It lives exactly as
 * long as the console session it came with, and using it never extends that.
 */
describe('the apps\' device token', () => {
  async function signedInWithToken() {
    const { verifier, redirect } = await signInInBrowser();
    const result = await exchange({ code: redirect!.searchParams.get('code')!, code_verifier: verifier, redirect_uri: REDIRECT,
      name: 'Phone with token', device_token: true } as any);
    expect(result.status).toBe(200);
    return { cookie: result.cookie!, token: result.body.deviceToken as string, grantId: result.body.grantId as string };
  }
  const refresh = (token: string, client = APP) => f.form('/oauth/token', { grant_type: 'refresh_token', client_id: client, refresh_token: token });

  it('is given only when asked for, and trades for access tokens acting as the person', async () => {
    const { verifier, redirect } = await signInInBrowser();
    const plain = await exchange({ code: redirect!.searchParams.get('code')!, code_verifier: verifier, redirect_uri: REDIRECT });
    expect(plain.status).toBe(200);
    expect(plain.body.deviceToken).toBeUndefined();

    const { token, grantId } = await signedInWithToken();
    expect(token).toMatch(new RegExp(`^tvr_${grantId}\\.`));
    const first = await refresh(token);
    expect(first.status).toBe(200);
    expect(first.body.access_token).toMatch(/^tva_/);
    expect(first.body.refresh_token).toMatch(/^tvr_/);
    expect(first.body.scope).toBe('all');
    const who = await f.call('GET', '/api/user/me', { bearer: first.body.access_token });
    expect(who.body).toMatchObject({ id: f.user.id, via: { kind: 'app', grantId } });
    // The person's authority: their projects are readable.
    expect((await f.call('GET', `/api/projects/${f.site.id}`, { bearer: first.body.access_token })).status).toBe(200);
    // Another client cannot use it.
    expect((await refresh(first.body.refresh_token, DESKTOP)).body.error).toBe('invalid_grant');
  });

  it('rotates, and a rotated token presented again signs the app out', async () => {
    const { cookie, token } = await signedInWithToken();
    const next = await refresh(token);
    expect(next.status).toBe(200);
    expect((await refresh(token)).body.error).toBe('invalid_grant');
    expect((await me(cookie)).status).toBe(401);
    expect((await f.call('GET', '/api/user/me', { bearer: next.body.access_token })).status).toBe(401);
    expect((await refresh(next.body.refresh_token)).body.error).toBe('invalid_grant');
  });

  it('dies when the app signs out or the grant is revoked', async () => {
    const out = await signedInWithToken();
    const access = (await refresh(out.token)).body;
    await fetch(`${f.g.url}/api/auth/sign-out`, { method: 'POST', headers: { origin: f.g.url, cookie: out.cookie, 'content-type': 'application/json' }, body: '{}' });
    expect((await f.call('GET', '/api/user/me', { bearer: access.access_token })).status).toBe(401);
    expect((await refresh(access.refresh_token)).body.error).toBe('invalid_grant');

    const revoked = await signedInWithToken();
    expect((await f.call('DELETE', `/api/user/app-grants/${revoked.grantId}`, { cookie: f.cookie })).status).toBe(200);
    expect((await refresh(revoked.token)).body.error).toBe('invalid_grant');
  });

  it('moves an account\'s push row to the phone\'s new token from the app itself, as the same sign-in its page registered', async () => {
    // The page (its cookie) registers this account's row for the phone's token, beside its other accounts.
    const { cookie, token } = await signedInWithToken();
    const phone = { kind: 'fcm', platform: 'ios', label: 'iPhone', alongside: true };
    const row = await f.call('POST', '/api/user/push-subscriptions', { cookie }, { ...phone, token: 'a'.repeat(40) });
    expect(row.status).toBe(200);
    // FCM rotates the token while another account is on screen: the app sends it with this account's device token.
    const access = (await refresh(token)).body.access_token;
    const rotate = (bearer: string, value: string) => f.call('POST', '/api/user/push-subscriptions', { bearer },
      { kind: 'fcm', platform: 'ios', token: value, rotated: true });
    const moved = await rotate(access, 'b'.repeat(40));
    expect(moved).toMatchObject({ status: 200, body: { id: row.body.id, label: 'iPhone' } });
    const rows = (await f.g.store.listPushSubscriptions(f.user.id)).filter((device) => device.kind === 'fcm' && device.signIn);
    expect(rows.map((device) => device.kind === 'fcm' && [device.id, device.token])).toEqual([[row.body.id, 'b'.repeat(40)]]);
    // The page registering the new token itself (at its next start) keeps that one row.
    expect((await f.call('POST', '/api/user/push-subscriptions', { cookie }, { ...phone, token: 'b'.repeat(40), replaces: row.body.id })).body.id).toBe(row.body.id);
    // Turning push off from the page takes it away; a later rotation then adds nothing.
    expect((await f.call('DELETE', `/api/user/push-subscriptions/${row.body.id}`, { cookie })).status).toBe(200);
    expect((await rotate(access, 'c'.repeat(40))).status).toBe(404);
    // An account that never turned push on on this phone gets no row from a rotation either.
    const other = await signedInWithToken();
    expect((await rotate((await refresh(other.token)).body.access_token, 'c'.repeat(40))).status).toBe(404);
    expect((await f.g.store.listPushSubscriptions(f.user.id)).filter((device) => device.kind === 'fcm' && device.signIn)).toEqual([]);
  });

  it('dies with the session\'s expiry, and using it does not extend the session', async () => {
    const { cookie, token, grantId } = await signedInWithToken();
    const before = (await grants()).find((grant) => grant.id === grantId);
    // Thirteen days on, the token still works and the session's expiry has not moved.
    const start = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(start + 13 * 24 * 3600_000);
    const used = await refresh(token);
    expect(used.status).toBe(200);
    expect((await f.call('GET', '/api/user/me', { bearer: used.body.access_token })).status).toBe(200);
    expect(used.body.expires_in).toBeLessThanOrEqual(3600);
    const after = (await f.call('GET', '/api/user/app-grants', { bearer: used.body.access_token })).body.grants.find((grant: any) => grant.id === grantId);
    expect(after.expiresAt).toBe(before.expiresAt);
    // Past the session's expiry, nothing works.
    vi.spyOn(Date, 'now').mockReturnValue(before.expiresAt + 1000);
    expect((await refresh(used.body.refresh_token)).body.error).toBe('invalid_grant');
    expect((await f.call('GET', '/api/user/me', { bearer: used.body.access_token })).status).toBe(401);
    // (The cookie itself is Better Auth's to expire, by its own clock.)
    void cookie;
    expect((await grants()).some((grant) => grant.id === grantId)).toBe(false);
  });
});

/**
 * Several accounts in one app (wiki features/apps-multi-account): the app signs an account in again by naming it
 * (`login_hint`), and asks each of its accounts, reading only, whether that one can see a link before opening it.
 */
describe('an app holding several accounts', () => {
  async function authorize(hint?: string) {
    const { challenge } = pkce();
    return fetch(`${f.g.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: APP, redirect_uri: REDIRECT,
      code_challenge: challenge, code_challenge_method: 'S256', ...(hint !== undefined ? { login_hint: hint } : {}) })}`, { redirect: 'manual' });
  }
  const requestOf = (response: Response) => new URL(response.headers.get('location')!, f.g.url).searchParams.get('request');

  it('signs an account in again only as that account (login_hint)', async () => {
    const own = requestOf(await authorize(f.user.id))!;
    const view = (await f.call('GET', `/api/oauth/authorizations/${own}`)).body;
    expect(view.forAnotherAccount).toBeUndefined();
    expect(view.loginHint).toBeUndefined();
    expect((await f.call('POST', `/api/oauth/authorizations/${own}/approve`, { cookie: f.cookie }, {})).status).toBe(200);

    // Started for someone else while Ada is signed in: the page says who would allow it, and allowing is refused.
    const other = requestOf(await authorize('user_someone_else'))!;
    const otherView = (await f.call('GET', `/api/oauth/authorizations/${other}`)).body;
    expect(otherView).toMatchObject({ forAnotherAccount: true, approver: { name: 'Ada', email: 'ada@example.test' } });
    expect(JSON.stringify(otherView)).not.toContain('user_someone_else');
    const refused = await f.call('POST', `/api/oauth/authorizations/${other}/approve`, { cookie: f.cookie }, {});
    expect(refused.status).toBe(403);
    expect(refused.body.error_description ?? refused.body.error).toMatch(/another account/);
    // Denying it is still allowed: nobody is signed in by it.
    expect((await f.call('POST', `/api/oauth/authorizations/${other}/deny`, { cookie: f.cookie }, {})).status).toBe(200);

    // A hint that is not a user id never starts a sign-in.
    expect(requestOf(await authorize('ada@example.test'))).toBeNull();
  });

  it('ignores login_hint from every other client, as before: an OIDC-style email hint still signs in', async () => {
    const client = (await (await fetch(`${f.g.url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1/callback'] }) })).json() as any).client_id;
    const { verifier, challenge } = pkce();
    const authorize = await fetch(`${f.g.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client,
      redirect_uri: 'http://127.0.0.1/callback', code_challenge: challenge, code_challenge_method: 'S256', login_hint: 'alice@x.com' })}`,
    { redirect: 'manual' });
    const id = requestOf(authorize)!;
    expect(id).toBeTruthy();
    const view = (await f.call('GET', `/api/oauth/authorizations/${id}`)).body;
    expect(view.forAnotherAccount).toBeUndefined();
    const approved = await f.call('POST', `/api/oauth/authorizations/${id}/approve`, { cookie: f.cookie }, {});
    expect(approved.status).toBe(200);
    const code = new URL(approved.body.redirectUri).searchParams.get('code')!;
    const token = await f.form('/oauth/token', { grant_type: 'authorization_code', client_id: client, code,
      redirect_uri: 'http://127.0.0.1/callback', code_verifier: verifier });
    expect(token.body.access_token).toBeTruthy();
    // A user id as hint is no different for it: someone else's never blocks the person signed in.
    const other = pkce();
    const second = requestOf(await fetch(`${f.g.url}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client,
      redirect_uri: 'http://127.0.0.1/callback', code_challenge: other.challenge, code_challenge_method: 'S256', login_hint: 'user_someone_else' })}`,
    { redirect: 'manual' }))!;
    expect((await f.call('POST', `/api/oauth/authorizations/${second}/approve`, { cookie: f.cookie }, {})).status).toBe(200);
  });

  it('answers whether this account can see a link, and nothing about one it cannot', async () => {
    const task = await f.g.store.createTask({ projectId: f.site.id, title: 'Linked', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: f.user.id } });
    await f.g.store.numberTask(task.id);
    const number = (await f.g.store.getTask(task.id))!.num!;
    const access = (path: string, auth: { cookie?: string; bearer?: string } = { cookie: f.cookie }) =>
      f.call('GET', `/api/user/link-access?path=${encodeURIComponent(path)}`, auth);
    expect(await access('/acme')).toMatchObject({ status: 200, body: { kind: 'organization' } });
    expect(await access('/acme/settings')).toMatchObject({ status: 200, body: { kind: 'organization' } });
    expect(await access('/acme/site')).toMatchObject({ status: 200, body: { kind: 'project' } });
    expect(await access('/acme/site/tasks?q=open')).toMatchObject({ status: 200, body: { kind: 'project' } });
    expect(await access(`/acme/site/tasks/${number}/status`)).toMatchObject({ status: 200, body: { kind: 'task', actsFor: f.user.id } });
    expect(await access('/inbox')).toMatchObject({ status: 200, body: { kind: 'page' } });
    expect(await access('/')).toMatchObject({ status: 200, body: { kind: 'page' } });
    for (const missing of ['/acme/nope', '/acme/site/tasks/999999', '/nowhere', '/nowhere/site', 'https://evil.test/acme', '//evil.test/acme', '/%E0%A4%A'])
      expect((await access(missing)).status, missing).toBe(404);

    // Another person: Acme's things are not found, exactly as things that do not exist.
    const { user: grace } = await f.g.owner({ name: 'Grace', email: 'grace@example.test', password: f.password, organization: 'Beta' });
    const signIn = await fetch(`${f.g.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: f.g.url, 'content-type': 'application/json',
      'x-forwarded-for': '198.51.100.7' }, body: JSON.stringify({ email: grace.email, password: f.password }) });
    const graceCookie = signIn.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
    for (const path of ['/acme', '/acme/site', `/acme/site/tasks/${number}`])
      expect(await access(path, { cookie: graceCookie }), path).toMatchObject({ status: 404, body: (await access('/nowhere', { cookie: graceCookie })).body });
    expect(await access('/beta', { cookie: graceCookie })).toMatchObject({ status: 200, body: { kind: 'organization' } });
    // Self-service for a person; a signed-out caller is refused.
    expect((await fetch(`${f.g.url}/api/user/link-access?path=%2Facme`)).status).toBe(401);
  });
});
