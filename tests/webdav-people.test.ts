import { afterEach, expect, it } from 'vitest';
import { PASSWORD, peopleFilesFixture } from './helpers/people-files-fixture.js';
import { davClient } from './helpers/dav-client.js';
import { projectFolder } from '../src/domain/dav.js';

/**
 * WebDAV as people use it (wiki features/project-files § WebDAV): real
 * sign-ins make app passwords (Files-only personal tokens) that mount Files
 * over HTTP Basic; a person reaches exactly what Files lets them reach —
 * members by their role, someone holding shares through Shared with me, an
 * app grant's limits on top — and nothing else is named (404).
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const f = await peopleFilesFixture(cleanups);
  const dav = davClient(f.server.url);
  const appPassword = async (cookie: string, extra: Record<string, unknown> = {}) => {
    const made = await fetch(`${f.server.url}/api/user/tokens`, { method: 'POST', headers: { cookie, origin: f.server.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Drive', expiresInDays: 366, files: true, ...extra }) });
    expect(made.status).toBe(201);
    return (await made.json() as any).token as string;
  };
  const person = async (name: string, email: string) => {
    const user = await f.identity.createUser({ name, email, password: PASSWORD });
    await (f.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(user.id);
    const organization = await f.store.createOrganization({ name: `${name} Co`, ownerUserId: user.id });
    await f.authorization.bootstrapOrganizationOwner('system:test', user.id, organization.id);
    const project = await f.store.createProject(`${name} notes`, {}, organization.id, { creator: user.id });
    return { user, organization, project, cookie: await f.signIn(email) };
  };
  const acme = `/dav/${f.organization.slug}`;
  const drive = `${acme}/${projectFolder(f.shared.name)}`;
  return { ...f, dav, appPassword, person, acme, drive };
}

it('mounts with an app password: the owner reads and writes the project\'s top level, logged as theirs via sync', { timeout: 120_000 }, async () => {
  const f = await fixture();
  const grace = await f.appPassword(f.cookies.grace);
  const top = await f.dav.propfind(grace, '/dav/', '1');
  expect(top.status).toBe(207);
  expect(f.dav.hrefs(top.text)).toContain(`${f.acme}/`);
  expect(f.dav.hrefs((await f.dav.propfind(grace, `${f.acme}/`, '1')).text)).toContain(`${f.drive}/`);
  // The project's top level takes files (its top-level data is made by the first one, as in Files).
  expect((await f.dav.request(grace, 'MKCOL', `${f.drive}/Reports`)).status).toBe(201);
  expect((await f.dav.request(grace, 'PUT', `${f.drive}/Reports/q3.md`, { body: '# Q3\n' })).status).toBe(201);
  expect(await f.raw('grace', f.shared.id, 'Reports/q3.md')).toBe('# Q3\n');
  const activity = await f.call('grace', 'GET', `/api/projects/${f.shared.id}/files/activity?path=Reports/q3.md`);
  expect(activity.body.activity?.[0], JSON.stringify(activity.body)).toMatchObject({ via: 'sync', actor: `user:${f.people.grace.id}` });
  // Quota properties from the usage meter.
  const quota = await f.dav.propfind(grace, `${f.drive}/`, '0',
    '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:quota-used-bytes/><D:quota-available-bytes/></D:prop></D:propfind>');
  expect(quota.text).toMatch(/<D:quota-used-bytes>\d+<\/D:quota-used-bytes>/);
  // The app password is nothing outside Files.
  expect((await f.call({ bearer: grace }, 'GET', '/api/tasks')).status).toBe(401);
  // Two projects whose names make the same folder name (names are unique by it now; older rows may not be): the older keeps
  // it, the newer is told apart by its id; each is itself.
  const twin = await f.store.createProject('Twin', {}, f.organization.id, { creator: f.people.grace.id });
  await f.store.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run('Shared Drive!', twin.id);
  const fresh = await f.appPassword(f.cookies.grace); // lists are reused for 30 s per token (stated)
  const listed = f.dav.hrefs((await f.dav.propfind(fresh, `${f.acme}/`, '1')).text);
  expect(listed).toContain(`${f.drive}/`);
  expect(listed).toContain(`${f.drive}-${twin.id}/`);
  expect((await f.dav.request(fresh, 'PUT', `${f.drive}-${twin.id}/twin.txt`, { body: 'twin\n' })).status).toBe(201);
  expect(await f.raw('grace', twin.id, 'twin.txt')).toBe('twin\n');
  expect((await f.dav.request(fresh, 'GET', `${f.drive}/twin.txt`)).status).toBe(404);
  // Revoked in Profile: the mount is signed out at once.
  const grants = (await f.call('grace', 'GET', '/api/user/app-grants')).body.grants;
  for (const grant of grants) expect((await f.call('grace', 'DELETE', `/api/user/app-grants/${grant.id}`)).status).toBe(200);
  expect((await f.dav.propfind(grace, `${f.drive}/`, '0')).status).toBe(401);
});

it('gives members what their role gives: a developer reads, and changes data only with project settings access', { timeout: 120_000 }, async () => {
  const f = await fixture();
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'plan.txt', text: 'plan\n', expect: null }])).status).toBe(200);
  const bob = await f.appPassword(f.cookies.bob);
  expect((await f.dav.request(bob, 'GET', `${f.drive}/plan.txt`)).text).toBe('plan\n');
  const filesSays = (await f.list('bob', f.shared.id)).body.writable;
  const put = await f.dav.request(bob, 'PUT', `${f.drive}/bob.txt`, { body: 'b' });
  expect(put.status).toBe(filesSays ? 201 : 403);
});

it('opens what is shared with a person under Shared with me, and nothing above or beside it', { timeout: 120_000 }, async () => {
  const f = await fixture();
  expect((await f.change('grace', f.shared.id, [{ op: 'mkdir', path: 'Reports' }, { op: 'mkdir', path: 'Private' }])).status).toBe(200);
  expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'Reports/q3.md', text: '# Q3\n', expect: null },
    { op: 'write', path: 'Private/salaries.csv', text: 'x\n', expect: null }])).status).toBe(200);
  const priya = await f.person('Priya', 'priya@example.test');
  expect((await f.call('grace', 'POST', `/api/projects/${f.shared.id}/file-shares/people`, { path: 'Reports', people: ['priya@example.test'], access: 'write' })).status).toBe(200);
  const token = await f.appPassword(priya.cookie);
  const home = '/dav';
  // Shared with me sits once at the top, beside her organizations (shares come from any organization, as in Files);
  // no organization's folder repeats it. Acme is not hers to list (404), nor its project.
  expect(f.dav.hrefs((await f.dav.propfind(token, '/dav/', '1')).text)).toEqual(['/dav/', `/dav/${priya.organization.slug}/`, '/dav/Shared with me/']);
  expect(f.dav.hrefs((await f.dav.propfind(token, `/dav/${priya.organization.slug}/`, '1')).text)).not.toContain(`/dav/${priya.organization.slug}/Shared with me/`);
  expect((await f.dav.propfind(token, `/dav/${priya.organization.slug}/Shared with me/`, '0')).status).toBe(404);
  expect((await f.dav.propfind(token, `${f.acme}/`, '0')).status).toBe(404);
  expect((await f.dav.propfind(token, `${f.drive}/Reports/`, '0')).status).toBe(404);
  const shared = await f.dav.propfind(token, `${home}/Shared with me/`, '1');
  expect(f.dav.hrefs(shared.text)).toEqual([`${home}/Shared with me/`, `${home}/Shared with me/Reports/`]);
  expect(f.dav.hrefs((await f.dav.propfind(token, `${home}/Shared with me/Reports/`, '1')).text)).toContain(`${home}/Shared with me/Reports/q3.md`);
  expect((await f.dav.request(token, 'GET', `${home}/Shared with me/Reports/q3.md`)).text).toBe('# Q3\n');
  // Can edit: inside, yes; the shared folder itself, no.
  expect((await f.dav.request(token, 'PUT', `${home}/Shared with me/Reports/q4.md`, { body: '# Q4\n' })).status).toBe(201);
  expect(await f.raw('grace', f.shared.id, 'Reports/q4.md')).toBe('# Q4\n');
  expect((await f.dav.request(token, 'DELETE', `${home}/Shared with me/Reports`)).status).toBe(403);
  // Nothing beside it can be named.
  expect((await f.dav.request(token, 'GET', `${home}/Shared with me/Private/salaries.csv`)).status).toBe(404);
  expect((await f.dav.request(token, 'MOVE', `${home}/Shared with me/Reports/q4.md`, { headers: { destination: `${f.server.url}${f.drive}/Private/q4.md` } })).status).not.toBe(201);
  // An app password limited to her own project reaches no share.
  const narrow = await f.appPassword(priya.cookie, { projectIds: [priya.project.id] });
  expect((await f.dav.propfind(narrow, `${home}/Shared with me/Reports/`, '0')).status).toBe(404);
  // Someone with neither membership nor a share: 404 everywhere in Acme.
  const eve = await f.person('Eve', 'eve@example.test');
  const evil = await f.appPassword(eve.cookie);
  for (const route of [`${f.acme}/`, `${f.drive}/`, `${f.drive}/Reports/q3.md`])
    expect([route, (await f.dav.propfind(evil, route, '0')).status]).toEqual([route, 404]);
  expect((await f.dav.request(evil, 'PUT', `${f.drive}/x.txt`, { body: 'x' })).status).toBe(404);
  expect(f.dav.hrefs((await f.dav.propfind(evil, '/dav/', '1')).text)).not.toContain('/dav/Shared with me/');
  // A member's lock seen through the share: its root as far as she can see it (the share), its owner not hers to read.
  const lockBody = '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>grace-owner</D:href></D:owner></D:lockinfo>';
  const graceToken = await f.appPassword(f.cookies.grace);
  expect((await f.dav.request(graceToken, 'LOCK', `${f.drive}/`, { body: lockBody })).status).toBe(200);
  const seen = await f.dav.propfind(token, `${home}/Shared with me/Reports/q3.md`, '0');
  expect(seen.text).toContain('<D:lockroot><D:href>/dav/Shared%20with%20me/Reports</D:href></D:lockroot>');
  expect(seen.text).not.toContain('grace-owner');
  expect((await f.dav.propfind(graceToken, `${f.drive}/Reports/q3.md`, '0')).text).toContain('grace-owner');
  // And it binds her WebDAV writes there like anyone's.
  const priyaLock = await f.dav.request(token, 'LOCK', `${home}/Shared with me/Reports/q3.md`, { body: lockBody.replace('grace-owner', 'priya-owner') });
  expect(priyaLock.status).toBe(423);
});
