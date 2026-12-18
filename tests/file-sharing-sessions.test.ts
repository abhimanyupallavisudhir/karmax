import { afterEach, expect, it } from 'vitest';
import { AppGrants, type AppGrantCeiling } from '../src/auth/app-grants.js';
import { fileShareRoots } from '../src/platform/authz/rules/file-shares.js';
import { putFileGrant } from '../src/store/file-shares.js';
import type { Principal } from '../src/platform/authz/principal.js';
import { PASSWORD, peopleFilesFixture } from './helpers/people-files-fixture.js';

/**
 * Files shared with people, through the sessions people really have (wiki
 * features/project-files § Sharing; features/permission-engine § File
 * shares): real sign-ins, app grants (personal tokens) with limits, and
 * invites claimed by their link. A share reaches through a token only as far
 * as that token's own authority would; an address is someone's only once they
 * verified it, else the invite's link claims it.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const f = await peopleFilesFixture(cleanups);
  expect((await f.change('grace', f.shared.id, [{ op: 'mkdir', path: 'Reports' }])).status).toBe(200);
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Reports/q3.md', text: '# Q3\n', expect: null }])).status).toBe(200);
  /** Someone with an account (and their own organization, as everyone who signs up has), verified or not. */
  const person = async (name: string, email: string, verified: boolean) => {
    const user = await f.identity.createUser({ name, email, password: PASSWORD });
    if (verified) await (f.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(user.id);
    const organization = await f.store.createOrganization({ name: `${name} Co`, ownerUserId: user.id });
    await f.authorization.bootstrapOrganizationOwner('system:test', user.id, organization.id);
    const project = await f.store.createProject(`${name}'s notes`, {}, organization.id, { creator: user.id });
    return { user, organization, project, cookie: async () => ({ cookie: await f.signIn(email) }) };
  };
  const grants = new AppGrants(f.store);
  const personalToken = async (userId: string, ceiling?: AppGrantCeiling) => ({ bearer: await grants.personalToken(await grants.create({ userId, kind: 'token',
    clientId: 'personal', name: 'test', expiresAt: Date.now() + 3_600_000, ...(ceiling ? { ceiling } : {}) })) });
  const asCookie = (cookie: string) => ({ cookie, origin: f.server.url });
  const request = async (who: { bearer: string } | { cookie: string }, method: string, route: string, body?: unknown) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { ...('bearer' in who ? { authorization: `Bearer ${who.bearer}` } : asCookie(who.cookie)),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json };
  };
  const files = (who: { bearer: string } | { cookie: string }, at: string) => request(who, 'GET', `/api/projects/${f.shared.id}/files?path=${encodeURIComponent(at)}`);
  const write = (who: { bearer: string } | { cookie: string }, at: string) => request(who, 'POST', `/api/projects/${f.shared.id}/files/changes`,
    { changes: [{ op: 'write', path: at, text: 'x\n', expect: null }] });
  const share = (people: string[], access: 'read' | 'write' = 'write') => f.call('grace', 'POST', `/api/projects/${f.shared.id}/file-shares/people`, { path: 'Reports', people, access });
  return { ...f, person, personalToken, request, files, write, share };
}

it('reaches a share through a token only as far as the token\'s own limits: projects, organization and level', { timeout: 120_000 }, async () => {
  const f = await fixture();
  const priya = await f.person('Priya', 'priya@example.test', true);
  expect((await f.share(['priya@example.test'])).body.people[0].grantee).toBe(`user:${priya.user.id}`);
  // Her own sign-in, and a personal token without limits: view and edit.
  const signedIn = await priya.cookie();
  expect((await f.files(signedIn, 'Reports')).status).toBe(200);
  expect((await f.write(signedIn, 'Reports/a.md')).status).toBe(200);
  const unlimited = await f.personalToken(priya.user.id);
  expect((await f.files(unlimited, 'Reports')).status).toBe(200);
  expect((await f.write(unlimited, 'Reports/b.md')).status).toBe(200);
  // Limited to her own project, or to her own organization: the share is outside it — not read, not written, not listed.
  for (const ceiling of [{ projectIds: [priya.project.id] }, { organizationId: priya.organization.id }] as AppGrantCeiling[]) {
    const narrow = await f.personalToken(priya.user.id, ceiling);
    // Outside the organization: the answer a missing one gets (wiki features/public-projects § Zero leakage).
    expect([ceiling, (await f.files(narrow, 'Reports')).status]).toEqual([ceiling, 404]);
    expect([ceiling, (await f.write(narrow, 'Reports/c.md')).status]).toEqual([ceiling, 404]);
    const listed = await f.request(narrow, 'GET', '/api/files/shared-with-me');
    expect([ceiling, listed.body.shared ?? []]).toEqual([ceiling, []]);
  }
  // At viewer level: it reads what is shared, and never writes through Can edit.
  const viewer = await f.personalToken(priya.user.id, { level: 'viewer' });
  const seen = await f.files(viewer, 'Reports');
  expect([seen.status, seen.body.writable]).toEqual([200, false]);
  expect((await f.write(viewer, 'Reports/d.md')).status).toBe(403);
  expect(await f.raw('grace', f.shared.id, 'Reports/d.md')).not.toBe('x\n');
  // A project-limited token that does name this project reaches it.
  const here = await f.personalToken(priya.user.id, { projectIds: [f.shared.id] });
  expect((await f.files(here, 'Reports')).status).toBe(200);
});

it('lets a task\'s agent reach its person\'s shares only in a project its token names', { timeout: 60_000 }, async () => {
  const f = await fixture();
  await putFileGrant(f.store.db, { projectId: f.shared.id, organizationId: f.organization.id, path: 'Reports', kind: 'folder', grantee: 'user:priya',
    access: 'read', data: true, createdBy: `user:${f.people.grace.id}`, at: Date.now() });
  const engine = (f.gateway as any).authz;
  const agent = (token: Record<string, unknown>): Principal => ({ id: 'task-agent:t', kind: 'task-agent', person: 'priya', interactive: false, taskId: 'task_unknown',
    token: { id: 't', taskId: 'task_unknown', profileId: 'p', principal: 'user:priya', caps: ['*'], issuedAt: 0, expiresAt: Date.now() + 60_000,
      audience: 'karmax-platform', kind: 'agent', actor: { kind: 'task-agent', taskId: 'task_unknown', profileId: 'p' }, ...token } as any });
  // Neither a project nor projects: not every project its person has shares in.
  expect(await fileShareRoots(engine, agent({}), f.shared.id)).toEqual([]);
  expect(await fileShareRoots(engine, agent({ projectIds: ['project_other'] }), f.shared.id)).toEqual([]);
  expect((await fileShareRoots(engine, agent({ projectIds: [f.shared.id] }), f.shared.id)).map((root) => root.segments)).toEqual([['Reports']]);
  // And only as far as its own capabilities.
  expect(await fileShareRoots(engine, agent({ projectIds: [f.shared.id], caps: ['task:read'] }), f.shared.id)).toEqual([]);
});

it('gives what was shared with an address to whoever opens its invite\'s link signed in, never to an account that only claims the address', { timeout: 120_000 }, async () => {
  const f = await fixture();
  const sent: Array<{ to: string; text: string }> = [];
  (f.gateway as any).deps.email = { configured: async () => true, send: async (message: { to: string; text: string }) => { sent.push(message); } };
  // Nobody has the address yet: an invite with a secret link.
  expect((await f.share(['boss@corp.test'])).body.people[0]).toEqual(expect.objectContaining({ grantee: 'email:boss@corp.test', pending: true }));
  const secret = /\/invite\?share=([A-Za-z0-9_-]{43})/.exec(sent[0]?.text ?? '')?.[1];
  expect(secret).toBeTruthy();
  // Mallory signs up with that address, never verifying it: nothing becomes hers, now or when shared again.
  const mallory = await f.person('Mallory', 'boss@corp.test', false);
  const hers = await mallory.cookie();
  expect((await f.request(hers, 'GET', '/api/files/shared-with-me')).body.shared).toEqual([]);
  expect((await f.files(hers, 'Reports')).status).toBe(404); // Outside the organization: the answer a missing one gets (wiki features/public-projects § Zero leakage).
  expect((await f.share(['boss@corp.test'], 'read')).body.people[0].grantee).toBe('email:boss@corp.test');
  expect((await f.request(hers, 'POST', '/api/files/shared-with-me/claim', { token: 'x'.repeat(43) })).status).toBe(404);
  // The boss reads the mail and opens the link signed in with another address of theirs: it is theirs.
  const boss = await f.person('Boss', 'boss.home@corp.test', true);
  const theirs = await boss.cookie();
  const claimed = await f.request(theirs, 'POST', '/api/files/shared-with-me/claim', { token: secret });
  expect(claimed.status).toBe(200);
  expect(claimed.body.shared).toEqual(expect.objectContaining({ path: 'Reports', name: 'Reports', projectId: f.shared.id }));
  expect((await f.files(theirs, 'Reports')).status).toBe(200);
  expect((await f.request(theirs, 'GET', '/api/files/shared-with-me')).body.shared.map((row: any) => row.name)).toEqual(['Reports']);
  // Once.
  expect((await f.request(hers, 'POST', '/api/files/shared-with-me/claim', { token: secret })).status).toBe(404);
  expect((await f.files(hers, 'Reports')).status).toBe(404);
  // A token with limits (or an agent's) claims none: only the person themself (their sign-in, or a token of theirs without limits).
  expect((await f.request(await f.personalToken(boss.user.id, { level: 'viewer' }), 'POST', '/api/files/shared-with-me/claim', { token: secret })).status).toBe(403);
  // Someone who verified the address gets what was shared with it when they sign in.
  expect((await f.share(['vera@example.test'])).body.people[0].pending).toBe(true);
  const vera = await f.person('Vera', 'vera@example.test', true);
  const veras = await vera.cookie();
  expect((await f.request(veras, 'GET', '/api/files/shared-with-me')).body.shared.map((row: any) => row.name)).toEqual(['Reports']);
  expect((await f.files(veras, 'Reports')).status).toBe(200);
});
