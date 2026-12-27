// Installation → Service limits checks the apps people sign in with (#1752):
// tavya.io's Google sign-in client was deleted with its Google Cloud project
// and nobody heard of it until a customer could not sign in. Each check asks
// Google or GitHub what a real sign-in asks, and a refusal is an alert to the
// operators (For me, push, email) and a `tavya.service-limit` event.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { ERROR_REPORTS_KEY } from '../src/platform/error-reports.js';
import { Store } from '../src/store/db.js';
import { githubSignInCheck, googleAuthError, googleSignInCheck, ProbeRefused, ProbeUnavailable } from '../src/ops/service-limit-probes.js';
import { SERVICE_LIMIT_EVENT_TYPE, serviceLimitAlertText, serviceLimitNotifier } from '../src/ops/service-limit-notices.js';
import { SERVICE_LIMIT_STATE_KEY, ServiceLimitsService, type ServiceLimitAlert, type SignInClients } from '../src/ops/service-limits.js';

const NOW = Date.parse('2026-12-25T19:00:00Z');
// What Google answered for tavya.io's sign-in client on 2026-12-25, and for a client it never had.
const DELETED = 'https://accounts.google.com/signin/oauth/error?authError=Cg5kZWxldGVkX2NsaWVudBIdVGhlIE9BdXRoIGNsaWVudCB3YXMgZGVsZXRlZC4gkQM&flowName=GeneralOAuthFlow&client_id=587029538601-x.apps.googleusercontent.com';
const NOT_FOUND = 'https://accounts.google.com/signin/oauth/error?authError=Cg5pbnZhbGlkX2NsaWVudBIfVGhlIE9BdXRoIGNsaWVudCB3YXMgbm90IGZvdW5kLiCRAw&flowName=GeneralOAuthFlow';
const SIGN_IN_PAGE = 'https://accounts.google.com/v3/signin/identifier?opparams=%253F&dsh=S-1%3A1&client_id=244253934769-x.apps.googleusercontent.com';
/** An `authError` as Google writes it: code, message and status, as a protocol buffer. */
function authError(code: string, message: string, status: number): string {
  const text = (field: number, value: string) => { const bytes = Buffer.from(value); return Buffer.concat([Buffer.from([field << 3 | 2, bytes.length]), bytes]); };
  const varint = [status & 0x7f | 0x80, status >> 7];
  return `https://accounts.google.com/signin/oauth/error?authError=${Buffer.concat([text(1, code), text(2, message), Buffer.from([4 << 3, ...varint])]).toString('base64url')}`;
}

type Call = { url: URL; init?: RequestInit };
function stubFetch(route: (url: URL, init?: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    calls.push({ url, init });
    return route(url, init);
  }) as typeof fetch;
  return { fetch: fetcher, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const form = (call: Call) => new URLSearchParams(String(call.init?.body));

/** Google as it answers a client: alive (sign-in page, bad code), deleted, or with another secret. */
function google(state: { client: 'alive' | 'deleted' | 'unknown'; secret?: string }) {
  return (url: URL, init?: RequestInit) => {
    if (url.hostname === 'accounts.google.com')
      return redirect(state.client === 'deleted' ? DELETED : state.client === 'unknown' ? NOT_FOUND : SIGN_IN_PAGE);
    if (url.hostname === 'oauth2.googleapis.com') {
      if (state.client === 'deleted') return json({ error: 'deleted_client', error_description: 'The OAuth client was deleted.' }, 401);
      if (form({ url, init }).get('client_secret') !== (state.secret ?? 'google-secret'))
        return json({ error: 'invalid_client', error_description: 'The provided client secret is invalid.' }, 401);
      return json({ error: 'invalid_grant', error_description: 'Malformed auth code.' }, 400);
    }
    return json({}, 404);
  };
}
const GOOGLE: SignInClients['google'] = { clientId: '587029538601-x.apps.googleusercontent.com', clientSecret: 'google-secret',
  redirectUri: 'https://tavya.test/api/auth/callback/google' };

describe('reading Google\'s sign-in error', () => {
  it('names the code, message and status Google shows ("Error 401: deleted_client")', () => {
    expect(googleAuthError(DELETED)).toEqual({ code: 'deleted_client', message: 'The OAuth client was deleted.', status: 401 });
    expect(googleAuthError(NOT_FOUND)).toEqual({ code: 'invalid_client', message: 'The OAuth client was not found.', status: 401 });
    expect(googleAuthError(authError('redirect_uri_mismatch', 'You can\'t sign in to this app because it doesn\'t comply\nwith policy', 400)))
      .toEqual({ code: 'redirect_uri_mismatch', message: 'You can\'t sign in to this app because it doesn\'t comply', status: 400 });
    expect(googleAuthError(authError('disabled_client', 'The OAuth client was disabled.', 401))).toMatchObject({ code: 'disabled_client' });
  });
  it('is nothing when Google goes on to its sign-in page', () => {
    expect(googleAuthError(SIGN_IN_PAGE)).toBeUndefined();
    expect(googleAuthError('/signin/oauth/consent?authuser=0')).toBeUndefined();
  });
});

describe('checking a Google client', () => {
  it('asks what a sign-in asks, without following Google to its pages: a client it accepts passes', async () => {
    const stub = stubFetch(google({ client: 'alive' }));
    expect(await googleSignInCheck({ fetch: stub.fetch, client: GOOGLE, fix: 'fix it' })).toEqual({ readings: {} });
    const [authorize, token] = stub.calls;
    expect(authorize!.url.origin + authorize!.url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(authorize!.url.searchParams)).toMatchObject({ client_id: GOOGLE!.clientId,
      redirect_uri: 'https://tavya.test/api/auth/callback/google', response_type: 'code' });
    expect(authorize!.init?.redirect).toBe('manual');
    expect(token!.url.toString()).toBe('https://oauth2.googleapis.com/token');
    expect(Object.fromEntries(form(token!))).toMatchObject({ grant_type: 'authorization_code', client_id: GOOGLE!.clientId,
      client_secret: 'google-secret', code: 'tavya-sign-in-check' });
  });

  it('a deleted client is refused with Google\'s own words, and says what to do', async () => {
    const stub = stubFetch(google({ client: 'deleted' }));
    const failure = await googleSignInCheck({ fetch: stub.fetch, client: GOOGLE, fix: 'Make a new client.' }).catch((error) => error);
    expect(failure).toBeInstanceOf(ProbeRefused);
    expect(failure.message).toBe('Google refuses it: Error 401: deleted_client (The OAuth client was deleted.)');
    expect(failure.fix).toBe('Make a new client.');
  });

  it('a secret Google no longer accepts is refused; a client without a redirect is checked by its secret alone', async () => {
    const rotated = stubFetch(google({ client: 'alive', secret: 'new-secret' }));
    await expect(googleSignInCheck({ fetch: rotated.fetch, client: GOOGLE, fix: '' }))
      .rejects.toThrow('Google refuses its client ID or secret: invalid_client (The provided client secret is invalid.)');
    const tokenOnly = stubFetch(google({ client: 'deleted' }));
    await expect(googleSignInCheck({ fetch: tokenOnly.fetch, client: { clientId: 'x', clientSecret: 's' }, fix: '' }))
      .rejects.toThrow('deleted_client');
    expect(tokenOnly.calls.map((call) => call.url.hostname)).toEqual(['oauth2.googleapis.com']);
  });

  it('Google being down is not a refusal', async () => {
    const stub = stubFetch(() => json({}, 503));
    await expect(googleSignInCheck({ fetch: stub.fetch, client: GOOGLE, fix: '' })).rejects.toBeInstanceOf(ProbeUnavailable);
  });
});

describe('checking the GitHub sign-in app', () => {
  const route = (secret: string) => (url: URL, init?: RequestInit) => {
    const body = form({ url, init });
    if (body.get('client_id') !== 'Iv23li') return json({ error: 'Not Found' }, 404);
    return body.get('client_secret') === secret ? json({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' })
      : json({ error: 'incorrect_client_credentials', error_description: 'The client_id and/or client_secret passed are incorrect.' });
  };
  it('passes when GitHub only finds the code wrong, and is refused for a wrong secret or an app it does not know', async () => {
    const stub = stubFetch(route('gh-secret'));
    expect(await githubSignInCheck({ fetch: stub.fetch, client: { clientId: 'Iv23li', clientSecret: 'gh-secret' }, fix: '' })).toEqual({ readings: {} });
    expect(stub.calls[0]!.url.toString()).toBe('https://github.com/login/oauth/access_token');
    expect(new Headers(stub.calls[0]!.init?.headers).get('accept')).toBe('application/json');
    await expect(githubSignInCheck({ fetch: stub.fetch, client: { clientId: 'Iv23li', clientSecret: 'old' }, fix: '' }))
      .rejects.toThrow('GitHub refuses it: incorrect_client_credentials');
    await expect(githubSignInCheck({ fetch: stub.fetch, client: { clientId: 'Iv1.gone', clientSecret: 'x' }, fix: '' }))
      .rejects.toThrow('GitHub knows no app with its client ID');
  });
});

describe('sign-in apps in Service limits', () => {
  const dirs: string[] = [];
  const stores: Store[] = [];
  afterEach(async () => {
    for (const store of stores.splice(0)) await store.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function fixture(clients: SignInClients, route: (url: URL, init?: RequestInit) => Response) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sign-in-checks-')); dirs.push(dir);
    const store = await Store.create(':memory:'); stores.push(store);
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const authorization = await AuthorizationService.create(store);
    const operator = await store.createOrganization({ name: 'Operator', kind: 'personal', ownerUserId: 'op' });
    await authorization.grant('system:test', { principalId: 'user:op', scopeKey: 'global', profileId: 'god' });
    const reports = await store.createProject('tavya', {}, operator.id);
    await store.kvSet(ERROR_REPORTS_KEY, JSON.stringify({ projectId: reports.id }));
    const sent: Array<{ subject: string; text: string }> = [];
    const notices: ServiceLimitAlert[][] = [];
    const notify = serviceLimitNotifier({ store, capabilities: (p) => authorization.capabilities(p),
      email: { configured: async () => true, send: async (message) => { sent.push(message); } },
      userEmail: async (userId) => `${userId}@tavya.test`, siteName: async () => 'tavya' });
    let now = NOW;
    const stub = stubFetch(route);
    const service = new ServiceLimitsService({ store, broker, dataDir: dir, env: {}, now: () => now, fetch: stub.fetch,
      signInClients: async () => clients, notify: async (alerts) => { notices.push(alerts); await notify(alerts); } });
    const events = async () => (await store.listProjectEvents(reports.id)).filter((event) => event.type === SERVICE_LIMIT_EVENT_TYPE)
      .sort((a, b) => a.occurredAt - b.occurredAt);
    const inbox = async () => store.listInbox('op', operator.id);
    const at = (minutes: number) => { now = NOW + minutes * 60_000; return service.run(); };
    return { store, service, sent, notices, events, inbox, at, calls: stub.calls };
  }

  it('a deleted Google client: Broken on the page, one critical alert, an email that says what to do, one event; and back again', async () => {
    let state: 'alive' | 'deleted' = 'deleted';
    const { store, sent, notices, events, inbox, at } = await fixture({ google: GOOGLE }, (url, init) => google({ client: state })(url, init));
    const first = await at(0);
    expect(first.services.find((s) => s.id === 'google-sign-in')).toMatchObject({ check: true, status: 'failed', failure: 'refused',
      error: 'Google refuses it: Error 401: deleted_client (The OAuth client was deleted.)', meters: [] });
    expect(first.services.find((s) => s.id === 'github-sign-in')).toMatchObject({ status: 'not-connected' });
    expect(sent).toEqual([]); // one run is not yet an alert, as for every probe

    await at(15);
    expect(sent.map((message) => message.subject)).toEqual(['tavya: Sign in with Google is broken']);
    expect(sent[0]!.text).toContain('Sign in with Google is broken: Google refuses it: Error 401: deleted_client (The OAuth client was deleted.). Nobody can use it until it is fixed (since 19:00 UTC).');
    expect(sent[0]!.text).toContain('make a new OAuth client (Web application, redirect URI https://tavya.test/api/auth/callback/google) and set KARMAX_GOOGLE_CLIENT_ID and KARMAX_GOOGLE_CLIENT_SECRET to it.');
    expect((await inbox()).map((item) => [item.urgency, item.subject])).toEqual([['critical', expect.objectContaining({
      kind: 'service-limit', service: 'google-sign-in', level: 'failed', check: true, failure: 'refused' })]]);
    expect((await events()).map((event) => [event.subject, event.payload.title, event.payload.level])).toEqual([
      ['service-limit:google-sign-in', 'Sign in with Google is broken', 'failed']]);

    // Still broken a day later: the same incident, told once.
    await at(30); await at(24 * 60);
    expect(sent).toHaveLength(1);
    expect(await events()).toHaveLength(1);

    state = 'alive';
    const fixed = await at(24 * 60 + 15);
    expect(fixed.services.find((s) => s.id === 'google-sign-in')).toMatchObject({ status: 'ok' });
    expect(sent.at(-1)!.subject).toBe('tavya: Sign in with Google works again');
    expect(sent.at(-1)!.text).toContain('Sign in with Google works again, after 24 h (from 19:00 UTC). Nothing to do.');
    expect(await inbox()).toEqual([]);
    expect((await events()).map((event) => event.payload.title)).toEqual(['Sign in with Google is broken', 'Sign in with Google works again']);
    // The secret is never kept, shown or announced.
    const everything = JSON.stringify(notices) + JSON.stringify(await events()) + (await store.kvGet(SERVICE_LIMIT_STATE_KEY));
    expect(everything).not.toContain('google-secret');
  });

  it('checks the Google app agents sign in through at its own return address, and GitHub\'s app, each on its own', async () => {
    const { at, calls } = await fixture({
      googleAgents: { clientId: '244253934769-x.apps.googleusercontent.com', redirectUri: 'https://tavya.test/mcp-callback' },
      github: { clientId: 'Iv23li', clientSecret: 'gh-secret' },
    }, (url, init) => url.hostname === 'github.com'
      ? json({ error: 'incorrect_client_credentials' }) : google({ client: 'alive' })(url, init));
    const view = await at(0);
    expect(view.services.find((s) => s.id === 'google-agent-app')).toMatchObject({ status: 'ok', check: true });
    expect(view.services.find((s) => s.id === 'github-sign-in')).toMatchObject({ status: 'failed', failure: 'refused',
      error: 'GitHub refuses it: incorrect_client_credentials' });
    expect(view.services.find((s) => s.id === 'google-sign-in')).toMatchObject({ status: 'not-connected' });
    // A public client (no secret) is asked only the authorization question, at /mcp-callback.
    const asked = calls.filter((call) => call.url.hostname.endsWith('google.com') || call.url.hostname.endsWith('googleapis.com'));
    expect(asked.map((call) => call.url.searchParams.get('redirect_uri'))).toEqual(['https://tavya.test/mcp-callback']);
  });

  it('a provider that does not answer is "can\'t check", not broken, and not critical', () => {
    const alert = { key: 'google-sign-in:probe', serviceId: 'google-sign-in', serviceName: 'Sign in with Google', check: true,
      level: 'failed', period: '', fresh: true, error: 'accounts.google.com didn\'t answer within 12 s, twice', failure: 'unavailable',
      statusPage: 'https://www.google.com/appsstatus/dashboard/' } as ServiceLimitAlert;
    expect(serviceLimitAlertText(alert).title).toBe('Can\'t check Sign in with Google');
    expect(serviceLimitAlertText(alert).line).toContain('nothing to do');
  });
});
