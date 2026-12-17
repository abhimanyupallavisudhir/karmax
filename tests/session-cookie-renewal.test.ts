// Task #1551: people were signed out exactly 14 days after signing in, however
// active they were. Better Auth rolls a session forward once a day (updateAge)
// in the database and renews the browser's cookie on the same request, but the
// gateway called getSession without asking for its headers, so the renewed
// cookie was dropped: the row lived on and the cookie from sign-in died. And a
// session lookup that failed (the database away) answered "signed out".
import { afterEach, beforeEach, expect, it } from 'vitest';
import { IdentityService } from '../src/auth/identity.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { Store } from '../src/store/db.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { stubGateway } from './helpers/stub-gateway.js';

const DAY = 86_400_000;
const FOURTEEN_DAYS_S = 14 * 86_400;
let identity: IdentityService;
let h: Awaited<ReturnType<typeof stubGateway>>;
let cookie: string;

beforeEach(async () => {
  const port = await findFreePortFrom(48700);
  identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}`,
    secret: 'fixture-only-identity-secret-32-characters' });
  const store = await Store.create(':memory:');
  h = await stubGateway({ store, identity, authorization: await AuthorizationService.create(store) });
  await identity.createUser({ name: 'Alice', email: 'alice@example.com', password: 'fixture-password-123' });
  const login = await fetch(`${h.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: h.base },
    body: JSON.stringify({ email: 'alice@example.com', password: 'fixture-password-123' }) });
  expect(login.status).toBe(200);
  cookie = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  expect(cookie).toContain('session_token=');
});
afterEach(async () => { await h.close(); await identity.close(); });

/** The session as if signed in `days` ago and last rolled forward then. */
async function ageSession(days: number) {
  const signedIn = new Date(Date.now() - days * DAY);
  await (identity as any).db.prepare('UPDATE session SET "createdAt"=?, "updatedAt"=?, "expiresAt"=?').run(
    signedIn.toISOString(), signedIn.toISOString(), new Date(signedIn.getTime() + FOURTEEN_DAYS_S * 1000).toISOString());
}
const renewed = (response: Response) => response.headers.getSetCookie().find((value) => /session_token=/.test(value));

it('sends the renewed session cookie when /api/session rolls the session forward', async () => {
  await ageSession(2);
  const response = await fetch(`${h.base}/api/session`, { headers: { cookie } });
  expect(response.status).toBe(200);
  expect(((await response.json()) as any).authenticated).toBe(true);
  const sent = renewed(response);
  expect(sent, 'the cookie is renewed with the row').toBeDefined();
  expect(sent).toMatch(new RegExp(`Max-Age=${FOURTEEN_DAYS_S}`));
  expect(sent).toMatch(/HttpOnly/i);
  // The same session, not a new one: the value is the cookie the browser already holds.
  expect(sent!.split(';')[0]).toBe(cookie.split('; ').find((part) => part.includes('session_token='))!);
  // Rolled once: the next request, a moment later, renews nothing.
  expect(renewed(await fetch(`${h.base}/api/session`, { headers: { cookie } }))).toBeUndefined();
});

it('sends the renewed cookie on whichever authenticated request rolls the session', async () => {
  await ageSession(2);
  const response = await fetch(`${h.base}/api/user/preferences`, { headers: { cookie } });
  expect(response.status).toBe(200);
  expect(renewed(response)).toMatch(new RegExp(`Max-Age=${FOURTEEN_DAYS_S}`));
});

it('renews nothing while the session is younger than a day', async () => {
  const response = await fetch(`${h.base}/api/session`, { headers: { cookie } });
  expect(((await response.json()) as any).authenticated).toBe(true);
  expect(renewed(response)).toBeUndefined();
});

it('still answers signed out for a session that is gone', async () => {
  await (identity as any).db.prepare('DELETE FROM session').run();
  const session = await fetch(`${h.base}/api/session`, { headers: { cookie } });
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ authRequired: true, authenticated: false });
  expect((await fetch(`${h.base}/api/organizations`, { headers: { cookie } })).status).toBe(401);
});

it('answers 503, never "signed out", when the session cannot be checked', async () => {
  const getSession = identity.auth.api.getSession;
  (identity.auth.api as any).getSession = async () => { throw new Error('connection terminated unexpectedly'); };
  try {
    const session = await fetch(`${h.base}/api/session`, { headers: { cookie } });
    expect(session.status).toBe(503);
    const body = await session.json() as any;
    expect(body.authenticated).toBeUndefined();
    const api = await fetch(`${h.base}/api/organizations`, { headers: { cookie } });
    expect(api.status, 'an API read is not refused as unauthenticated').toBe(503);
  } finally { (identity.auth.api as any).getSession = getSession; }
});
