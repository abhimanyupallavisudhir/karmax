import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';
import { routeCapability } from '../src/gateway/server.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { FRESH_SIGN_IN_MS } from '../src/domain/account-links.js';

/**
 * Linked accounts (#1596): a person with two tavya accounts hears the other's
 * high and critical asks. Linking takes a fresh sign-in to both accounts
 * through tavya's own sign-in (no new kind of token), says nothing about
 * whether an email has an account, and either side unlinks at any time.
 */
describe('linked accounts through the gateway', () => {
  let g: HostedGateway;
  const PASSWORD = 'correct horse battery staple 97';
  const cookies: Record<string, string> = {};
  const call = async (who: string, method: string, route: string, body?: unknown) => {
    const response = await fetch(`${g.url}${route}`, { method, headers: { cookie: cookies[who]!, origin: g.url, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const signIn = async (who: string, email: string) => {
    const response = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: g.url, 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${Object.keys(cookies).length + 30}` },
      body: JSON.stringify({ email, password: PASSWORD }) });
    expect(response.status).toBe(200);
    cookies[who] = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
  };
  let abhi: string, nisada: string;

  beforeAll(async () => {
    g = await hostedGateway();
    abhi = (await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' })).user.id;
    nisada = (await g.owner({ name: 'Nisada', email: 'nisada@example.test', password: PASSWORD, organization: 'Pramana' })).user.id;
  }, 30_000);
  afterAll(async () => { vi.useRealTimers(); await g?.close(); });

  it('is self-service for a signed-in person, and listed', () => {
    for (const [method, route] of [['GET', '/api/user/account-links'], ['POST', '/api/user/account-links'], ['POST', '/api/user/account-links/u1/accept'],
      ['DELETE', '/api/user/account-links/u1'], ['GET', '/api/inbox/linked'], ['POST', '/api/inbox/receipts'], ['POST', '/api/user/alert-test'], ['GET', '/api/user/alert-receipts']])
      expect(routeCapability(method!, route!), `${method} ${route}`).toBe('none');
    expect(PLATFORM_API_CATALOG.identityRequirements.humanSubject).toEqual(expect.arrayContaining(['GET|POST /api/user/account-links', 'GET /api/inbox/linked']));
  });

  it('asks for a fresh sign-in to link or accept, never to unlink', async () => {
    await signIn('abhi', 'abhi@example.test');
    await signIn('nisada', 'nisada@example.test');
    expect((await call('abhi', 'GET', '/api/user/account-links')).body).toMatchObject({ fresh: true, links: [], incoming: [], outgoing: [] });
    // A sign-in older than FRESH_SIGN_IN_MS is not enough to link.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + FRESH_SIGN_IN_MS + 60_000 });
    expect((await call('abhi', 'GET', '/api/user/account-links')).body).toMatchObject({ fresh: false });
    expect(await call('abhi', 'POST', '/api/user/account-links', { email: 'nisada@example.test' })).toMatchObject({ status: 403, body: { code: 'fresh_sign_in' } });
    vi.useRealTimers();

    // The same answer whether the email has an account or not.
    const known = await call('abhi', 'POST', '/api/user/account-links', { email: 'Nisada@Example.test' });
    const unknown = await call('abhi', 'POST', '/api/user/account-links', { email: 'nobody@example.test' });
    expect(known).toEqual({ status: 200, body: { requested: 'nisada@example.test' } });
    expect(unknown).toEqual({ status: 200, body: { requested: 'nobody@example.test' } });
    expect((await call('abhi', 'POST', '/api/user/account-links', { email: 'abhi@example.test' })).status).toBe(400);

    expect((await call('nisada', 'GET', '/api/user/account-links')).body.incoming).toEqual([expect.objectContaining({ userId: abhi, name: 'Abhi' })]);
    // Only the account asked accepts.
    expect((await call('abhi', 'POST', `/api/user/account-links/${nisada}/accept`)).status).toBe(404);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + FRESH_SIGN_IN_MS + 60_000 });
    expect((await call('nisada', 'POST', `/api/user/account-links/${abhi}/accept`)).body).toMatchObject({ code: 'fresh_sign_in' });
    vi.useRealTimers();
    expect(await call('nisada', 'POST', `/api/user/account-links/${abhi}/accept`)).toEqual({ status: 200, body: { linked: abhi } });
    expect((await call('abhi', 'GET', '/api/user/account-links')).body.links).toEqual([expect.objectContaining({ userId: nisada, name: 'Nisada' })]);
    expect((await call('abhi', 'GET', '/api/session')).body.linkedAccounts).toBe(1);

    // Either side unlinks, however old its sign-in.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + FRESH_SIGN_IN_MS + 60_000 });
    expect((await call('nisada', 'DELETE', `/api/user/account-links/${abhi}`)).status).toBe(200);
    vi.useRealTimers();
    expect((await call('abhi', 'GET', '/api/user/account-links')).body.links).toEqual([]);
    // A request sent is withdrawn by its email.
    expect((await call('abhi', 'DELETE', `/api/user/account-links/${encodeURIComponent('nobody@example.test')}`)).status).toBe(200);
    expect((await call('abhi', 'GET', '/api/user/account-links')).body.outgoing).toEqual([]);
  });

  it('makes a test ask only in one of the person\'s own organizations', async () => {
    const pramana = (await g.store.listOrganizations(nisada))[0]!;
    expect((await call('abhi', 'POST', `/api/user/alert-test?organizationId=${pramana.id}`, { urgency: 'critical' })).status).toBe(404);
    const made = await call('abhi', 'POST', '/api/user/alert-test', { urgency: 'critical' });
    expect(made).toMatchObject({ status: 200, body: { ask: { kind: 'test', urgency: 'critical' } } });
    expect((await call('abhi', 'GET', `/api/user/alert-receipts?ask=${made.body.ask.id}`)).body).toEqual({ receipts: [], sends: [] });
    expect((await call('nisada', 'GET', `/api/user/alert-receipts?ask=${made.body.ask.id}`)).body).toEqual({ receipts: [], sends: [] });
  });
});
