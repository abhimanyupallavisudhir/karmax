import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { grantCapabilities, scopeCeiling, ceilingScope } from '../src/auth/app-grants.js';
import { FILES_CAPABILITIES, filesOnlyRoute } from '../src/platform/files-only.js';
import { PASSWORD, peopleFilesFixture } from './helpers/people-files-fixture.js';
import { sh } from './helpers/project-files-fixture.js';

/**
 * Files-only tokens (src/platform/files-only.ts; wiki features/project-files
 * § WebDAV): a personal token made with `files: true` — an app password, a
 * desktop app's token — acts as its person in Files and WebDAV and is no
 * credential anywhere else; its capabilities are cut to Files'.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('the Files-only rule', () => {
  it('opens Files\' routes, the lists a client finds its places with, and WebDAV — nothing else', () => {
    for (const [method, path] of [['GET', '/api/projects/p1/files'], ['GET', '/api/projects/p1/files/raw'], ['POST', '/api/projects/p1/files/changes'],
      ['POST', '/api/projects/p1/files/uploads'], ['PATCH', '/api/projects/p1/files/uploads/u1'], ['GET', '/api/projects/p1/files/sync'],
      ['GET', '/api/organizations'], ['GET', '/api/projects'], ['GET', '/api/organizations/o1/storage-usage'], ['GET', '/api/files/shared-with-me'],
      ['GET', '/api/files/shared-with-me/s1'], ['PROPFIND', '/dav/acme/site/a.txt'], ['OPTIONS', '/dav'], ['GET', '/api/user/me']])
      expect([method, path, filesOnlyRoute(method!, path!)]).toEqual([method, path, true]);
    for (const [method, path] of [['GET', '/api/tasks'], ['POST', '/api/projects'], ['POST', '/api/organizations'], ['POST', '/api/user/tokens'],
      ['GET', '/api/user/app-grants'], ['GET', '/api/projects/p1/secrets'], ['GET', '/api/projects/p1/resources'], ['POST', '/api/files/shared-with-me/claim'],
      ['GET', '/api/projects/p1/file-shares'], ['GET', '/api/projects/p1/files/trash'], ['GET', '/davx'], ['GET', '/mcp']])
      expect([method, path, filesOnlyRoute(method!, path!)]).toEqual([method, path, false]);
  });

  it('cuts a grant\'s capabilities to Files\' and names it in its scope', () => {
    const person = ['*'];
    expect(grantCapabilities({ files: true }, person, { projectId: 'p1' }, undefined).sort()).toEqual([...FILES_CAPABILITIES].sort());
    expect(grantCapabilities({ files: true }, ['repository:read', 'task:read'], { projectId: 'p1' }, undefined)).toEqual(['repository:read']);
    expect(ceilingScope({ files: true, projectIds: ['p1'] })).toBe('project:p1 files');
    expect(scopeCeiling('files project:p1')).toEqual({ files: true, projectIds: ['p1'] });
  });
});

/** A repository "site" in the fixture's project (a bare "GitHub" remote through url.insteadOf): keep: secret applies inside one. */
async function withRepository(f: Awaited<ReturnType<typeof peopleFilesFixture>>): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-files-only-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = `acme-${crypto.randomBytes(4).toString('hex')}`, work = path.join(dir, 'work'), bare = path.join(dir, 'remotes', owner, 'site.git');
  fs.mkdirSync(work, { recursive: true });
  sh(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'README.md'), '# Site\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'initial');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  sh(path.dirname(bare), 'clone', '-q', '--bare', work, bare);
  const gitconfig = path.join(dir, 'gitconfig');
  fs.writeFileSync(gitconfig, `[url "${pathToFileURL(path.join(dir, 'remotes')).href}/"]\n\tinsteadOf = git@github.com:\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  cleanups.push(() => { if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous; });
  const repository = await f.store.upsertRepository({ organizationId: f.organization.id, provider: 'github', providerId: '1', owner, name: 'site',
    sshUrl: `git@github.com:${owner}/site.git`, defaultBranch: 'main', private: true });
  await f.store.attachProjectRepository({ projectId: f.shared.id, repositoryId: repository.id });
  return bare;
}

describe('a Files-only personal token, end to end', () => {
  it('is made by POST /api/user/tokens {files: true}, reads and writes Files, and is refused (401) everywhere else', { timeout: 60_000 }, async () => {
    const f = await peopleFilesFixture(cleanups);
    const made = await f.call('grace', 'POST', '/api/user/tokens', { name: 'Grace’s Mac', expiresInDays: 366, files: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.scope).toBe('files');
    const token = { bearer: made.body.token as string };
    const listed = await f.call('grace', 'GET', '/api/user/app-grants');
    expect(listed.body.grants.find((grant: any) => grant.id === made.body.id)).toEqual(expect.objectContaining({ ceiling: { files: true }, scope: 'files', name: 'Grace’s Mac' }));
    // Files: read, write, and the lists a client needs.
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'notes.txt', text: 'hello\n', expect: null }])).status).toBe(200);
    expect(await f.raw(token, f.shared.id, 'notes.txt')).toBe('hello\n');
    expect((await f.list(token, f.shared.id)).body.entries.map((entry: any) => entry.name)).toContain('notes.txt');
    expect((await f.call(token, 'GET', '/api/organizations')).body.map((org: any) => org.id)).toContain(f.organization.id);
    expect((await f.call(token, 'GET', '/api/projects')).body.map((project: any) => project.id)).toContain(f.shared.id);
    expect((await f.call(token, 'GET', `/api/organizations/${f.organization.id}/storage-usage`)).status).toBe(200);
    // Nothing else: not tasks, not settings, not another token, not its own grant list, not MCP.
    for (const [method, route, body] of [['GET', '/api/tasks'], ['GET', `/api/projects/${f.shared.id}/resources`], ['GET', '/api/user/app-grants'],
      ['POST', '/api/user/tokens', { name: 'wider', expiresInDays: 30 }], ['POST', '/api/projects', { name: 'Elsewhere' }],
      ['GET', `/api/projects/${f.shared.id}/file-shares`]] as Array<[string, string, unknown?]>)
      expect([method, route, (await f.call(token, method, route, body)).status]).toEqual([method, route, 401]);
    const mcp = await fetch(`${f.server.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token.bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
    expect(mcp.status).toBe(401);
    // Revoked from Profile: gone at once.
    expect((await f.call('grace', 'DELETE', `/api/user/app-grants/${made.body.id}`)).status).toBe(200);
    expect((await f.list(token, f.shared.id)).status).toBe(401);
  });

  it('keeps a viewer a viewer: the person\'s own authority still applies on top', { timeout: 60_000 }, async () => {
    const f = await peopleFilesFixture(cleanups);
    const viewer = await f.identity.createUser({ name: 'Vera Viewer', email: 'vera@example.test', password: 'long-fixture-password' });
    await f.store.setOrganizationMembership(f.organization.id, viewer.id, 'member');
    await f.authorization.grant('system:test', { principalId: `user:${viewer.id}`, scopeKey: `organization:${f.organization.id}`, profileId: 'viewer' });
    expect((await f.change('grace', f.shared.id, [{ op: 'write', path: 'a.txt', text: 'a\n', expect: null }])).status).toBe(200);
    const cookie = await f.signIn('vera@example.test');
    const made = await fetch(`${f.server.url}/api/user/tokens`, { method: 'POST', headers: { cookie, origin: f.server.url, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Vera', expiresInDays: 30, files: true }) });
    const token = { bearer: (await made.json() as any).token as string };
    expect(await f.raw(token, f.shared.id, 'a.txt')).toBe('a\n');
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'b.txt', text: 'b\n', expect: null }])).status).toBe(403);
  });

  it('the Finder token (the console\'s request for one project, web/app.js `// ── Files: tavya in Finder`) syncs that project\'s Files only', { timeout: 60_000 }, async () => {
    const f = await peopleFilesFixture(cleanups);
    const other = await f.store.createProject('Elsewhere', {}, f.organization.id, { creator: f.people.grace.id });
    expect((await f.change('grace', other.id, [{ op: 'write', path: 'secret.txt', text: 'other\n', expect: null }])).status).toBe(200);
    // Exactly what the console sends when a person adds a project to Finder.
    const made = await f.call('grace', 'POST', '/api/user/tokens', { name: `Finder · ${f.shared.name}`, expiresInDays: 366, files: true, projectIds: [f.shared.id] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.scope).toBe(`project:${f.shared.id} files`);
    const token = { bearer: made.body.token as string };
    // What the sync engine reads and writes: its project's Files and the log.
    expect((await f.call(token, 'GET', `/api/projects/${f.shared.id}/files/sync`)).status).toBe(200);
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'mac.txt', text: 'from the Mac\n', expect: null }])).status).toBe(200);
    expect(await f.raw(token, f.shared.id, 'mac.txt')).toBe('from the Mac\n');
    // Not another project's Files, though its person may read them.
    expect((await f.list(token, other.id)).status).not.toBe(200);
    expect((await f.call(token, 'GET', `/api/projects/${other.id}/files/sync`)).status).not.toBe(200);
    // Nothing outside Files: no task, no settings, no secrets, no other token.
    for (const [method, route, body] of [['POST', '/api/tasks', { title: 'From a stolen token', projectId: f.shared.id }], ['GET', '/api/tasks'],
      ['GET', `/api/projects/${f.shared.id}`], ['PATCH', `/api/projects/${f.shared.id}`, { name: 'Renamed' }], ['GET', `/api/projects/${f.shared.id}/secrets`],
      ['GET', `/api/projects/${f.shared.id}/resources`], ['GET', '/api/user/app-grants'], ['POST', '/api/user/tokens', { name: 'wider', expiresInDays: 30 }],
      ['GET', `/api/organizations/${f.organization.id}/members`]] as Array<[string, string, unknown?]>)
      expect([method, route, (await f.call(token, method, route, body)).status]).toEqual([method, route, 401]);
  });

  it('can\'t keep or replace a secret (keep: secret), and still writes Git and data', { timeout: 60_000 }, async () => {
    const f = await peopleFilesFixture(cleanups);
    // Grace's Files-only token (an app password) writes the project's top level (data) as usual.
    const made = await f.call('grace', 'POST', '/api/user/tokens', { name: 'Grace’s Mac', expiresInDays: 30, files: true });
    const token = { bearer: made.body.token as string };
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'top.txt', text: 'top\n', expect: null }])).status).toBe(200);
    const bare = await withRepository(f);
    const secrets = async () => (await f.store.listResourceAttachments(f.shared.id, true)).filter((resource) => resource.driver === 'secret@1');
    // Its person keeps one, from the console.
    const kept = await f.change('grace', f.shared.id, [{ op: 'write', path: 'site/.env', text: 'API_KEY=real\n', keep: 'secret' }]);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const before = await secrets();
    expect(before.map((secret) => secret.name)).toEqual(['site/.env:API_KEY']);
    // Their Files-only token: neither replaces it nor keeps a new one.
    for (const changes of [[{ op: 'write', path: 'site/.env', text: 'API_KEY=stolen\n', keep: 'secret' }],
      [{ op: 'write', path: 'site/certs/new.pem', text: '-----BEGIN KEY-----\n', keep: 'secret' }],
      [{ op: 'write', path: 'site/ok.txt', text: 'fine\n' }, { op: 'write', path: 'site/.env.production', text: 'TOKEN=x\n', keep: 'secret' }]]) {
      const refused = await f.change(token, f.shared.id, changes);
      expect([refused.status, refused.body.error]).toEqual([403, expect.stringMatching(/secret/i)]);
    }
    expect(await secrets()).toEqual(before);
    // Nothing of a refused batch landed.
    expect(sh(bare, 'ls-tree', '-r', '--name-only', 'main').trim().split('\n')).toEqual(['README.md']);
    // Files itself still works with it: Git, data at the top level, and new data in a repository's folder.
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'site/notes.md', text: 'notes\n' }])).status).toBe(200);
    expect(sh(bare, 'show', 'main:notes.md')).toBe('notes\n');
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'top.txt', text: 'top, again\n' }])).status).toBe(200);
    expect(await f.raw(token, f.shared.id, 'top.txt')).toBe('top, again\n');
    expect((await f.change(token, f.shared.id, [{ op: 'write', path: 'site/models/w.bin', text: 'weights', keep: 'data' }])).status).toBe(200);
    expect(await f.raw(token, f.shared.id, 'site/models/w.bin')).toBe('weights');
  });

  it('is never offered secret keeping by files/plan, nor is a share-holder; a member who may keep secrets still is', { timeout: 60_000 }, async () => {
    const f = await peopleFilesFixture(cleanups);
    await withRepository(f);
    const items = [{ path: 'site/.env', size: 20 }, { path: 'site/certs/server.pem', size: 30 }, { path: 'site/notes.md', size: 5 }];
    const plan = async (who: Parameters<typeof f.call>[0]) => {
      const answer = await f.call(who, 'POST', `/api/projects/${f.shared.id}/files/plan`, { items });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body as { items: Array<{ path: string; keep: string; secret?: true }>; canKeep: boolean; canKeepSecrets: boolean };
    };
    // Its person, in the console: a .env and a key are best kept as secrets.
    const member = await plan('grace');
    expect([member.canKeep, member.canKeepSecrets]).toEqual([true, true]);
    expect(member.items.map((item) => [item.path, item.keep])).toEqual([['site/.env', 'secret'], ['site/certs/server.pem', 'secret'], ['site/notes.md', 'git']]);
    // Their Files-only token: data yes, secrets never — each looks like credentials (left out until chosen), never a secret.
    const made = await f.call('grace', 'POST', '/api/user/tokens', { name: 'Grace’s Mac', expiresInDays: 30, files: true });
    const filesOnly = await plan({ bearer: made.body.token as string });
    expect([filesOnly.canKeep, filesOnly.canKeepSecrets]).toEqual([true, false]);
    expect(filesOnly.items.map((item) => [item.path, item.keep, item.secret ?? false]))
      .toEqual([['site/.env', 'git', true], ['site/certs/server.pem', 'git', true], ['site/notes.md', 'git', false]]);
    // Someone the folder is shared with to edit: the same.
    const priya = await f.identity.createUser({ name: 'Priya', email: 'priya@example.test', password: PASSWORD });
    await (f.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(priya.id);
    const own = await f.store.createOrganization({ name: 'Priya Co', ownerUserId: priya.id });
    await f.authorization.bootstrapOrganizationOwner('system:test', priya.id, own.id);
    const shared = await f.call('grace', 'POST', `/api/projects/${f.shared.id}/file-shares/people`, { path: 'site', people: ['priya@example.test'], access: 'write' });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const minted = await fetch(`${f.server.url}/api/user/tokens`, { method: 'POST', headers: { cookie: await f.signIn('priya@example.test'), origin: f.server.url,
      'content-type': 'application/json' }, body: JSON.stringify({ name: 'Priya', expiresInDays: 30 }) });
    expect(minted.status).toBe(201);
    const holder = await plan({ bearer: (await minted.json() as any).token as string });
    expect(holder.canKeepSecrets).toBe(false);
    expect(holder.items.filter((item) => item.keep === 'secret')).toEqual([]);
  });
});
