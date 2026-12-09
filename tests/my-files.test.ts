import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storeBackends } from './helpers/store-backends.js';
import { myFilesFixture } from './helpers/my-files-fixture.js';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { PERSONAL_FILES_POLICY } from '../src/platform/authz/rules/personal-files.js';
import { isMyFilesSlug, personalProjectName } from '../src/domain/my-files.js';
import { planUpload } from '../src/world/project-file-changes.js';
import { placeOf } from '../src/world/project-files.js';

// My files (wiki features/my-files, planned/files-drive § D6): a private
// project per person per organization, made on first use, whose Files root is
// one data resource, writable. Nobody else sees it; an organization
// administrator may open it by its address while PERSONAL_FILES_POLICY lets
// them (Q2), audited.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  PERSONAL_FILES_POLICY.adminsMayOpen = true;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.each(storeBackends)('My files in the store ($name)', ({ open }) => {
  it('is made once per person per organization, even when first opens race', async () => {
    const store = await open();
    cleanups.push(() => store.close());
    const org = await store.createOrganization({ name: 'Race', ownerUserId: 'user_ada' });
    await store.setOrganizationMembership(org.id, 'user_bob', 'member');
    const opens = await Promise.all(Array.from({ length: 8 }, (_, n) => store.ensurePersonalProject(org.id, n % 2 ? 'user_ada' : 'user_bob')));
    const ada = opens.filter((_, n) => n % 2).map((answer) => answer.project.id);
    const bob = opens.filter((_, n) => !(n % 2)).map((answer) => answer.project.id);
    expect(new Set(ada).size).toBe(1);
    expect(new Set(bob).size).toBe(1);
    expect(ada[0]).not.toBe(bob[0]);
    expect(opens.filter((answer) => answer.created)).toHaveLength(2);
    const projects = (await store.listOrganizationProjects(org.id)).filter((project) => project.personalOwner);
    expect(projects.map((project) => project.personalOwner).sort()).toEqual(['user_ada', 'user_bob']);
    // Each holds one empty, on-demand data resource at its root, and its owner is its one member.
    const mine = projects.find((project) => project.personalOwner === 'user_ada')!;
    expect(mine.name).toBe(personalProjectName('user_ada'));
    expect(isMyFilesSlug(mine.name)).toBe(true);
    const resources = await store.listResourceAttachments(mine.id, true);
    expect(resources).toMatchObject([{ name: 'files', target: { kind: 'path', path: '.' }, onDemand: true, access: 'write' }]);
    expect(resources[0]!.currentRevisionId).toBeUndefined();
    expect((await store.listProjectMemberships(mine.id)).map((member) => [member.principal, member.role]))
      .toEqual([[{ kind: 'user', userId: 'user_ada' }, 'owner']]);
    // The database itself refuses a second one, whatever path tries.
    await expect(store.createProject(personalProjectName('user_ada').replace(/.$/, 'x'), {}, org.id, { personalOwner: 'user_ada' })).rejects.toThrow();
    // Its name is its own: no project may take a My files name; it keeps its name and is not deleted.
    await expect(store.createProject('My files', {}, org.id)).rejects.toThrow(/reserved for My files/);
    await expect(store.createProject('my-files-0123456789ab', {}, org.id)).rejects.toThrow(/reserved for My files/);
    // Only the names My files uses are reserved: "My files 2025" is an ordinary project, renamed and moved freely.
    const yearly = await store.createProject('My files 2025', {}, org.id);
    expect(yearly.name).toBe('My files 2025');
    expect(isMyFilesSlug('my-files-2025')).toBe(false);
    expect(await store.renameProject(yearly.id, 'Archive/My files 2025')).toMatchObject({ name: 'My files 2025', folder: 'Archive' });
    await expect(store.renameProject(yearly.id, 'my-files-0123456789ab')).rejects.toThrow(/reserved for My files/);
    // A project that took such a name before it was reserved keeps it, and still moves between folders.
    await store.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run('my-files-0123456789ab', yearly.id);
    expect(await store.renameProject(yearly.id, 'Old/my-files-0123456789ab')).toMatchObject({ name: 'my-files-0123456789ab', folder: 'Old' });
    await expect(store.renameProject(mine.id, 'Archive')).rejects.toThrow(/keeps its name/);
    await expect(store.deleteProject(mine.id)).rejects.toThrow(/can't be deleted/);
    // Only for members.
    await expect(store.ensurePersonalProject(org.id, 'user_stranger')).rejects.toThrow(/not a member/);
  });
});

describe('My files over the API', () => {
  it('is made when first opened, never by a read, and lists only for its owner', async () => {
    const f = await myFilesFixture(cleanups);
    const route = `/api/organizations/${f.organization.id}/my-files`;
    expect(await f.call('ada', 'GET', route)).toEqual({ status: 200, body: { project: null } });
    expect((await f.store.listOrganizationProjects(f.organization.id)).some((project) => project.personalOwner)).toBe(false);
    const made = await f.call('ada', 'POST', route);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ created: true, project: { personalOwner: f.people.ada.id, organizationId: f.organization.id } });
    const again = await f.call('ada', 'POST', route);
    expect(again).toMatchObject({ status: 200, body: { created: false, project: { id: made.body.project.id } } });
    expect((await f.call('ada', 'GET', route)).body.project.id).toBe(made.body.project.id);
    // A member of another organization has none there.
    expect((await f.call('olga', 'POST', route)).status).toBe(403);
    // Listed for its owner, never for anyone else (the administrator included).
    const listed = async (who: 'ada' | 'bob' | 'grace') => ((await f.call(who, 'GET', '/api/projects')).body as any[]).map((project) => project.id);
    expect(await listed('ada')).toContain(made.body.project.id);
    expect(await listed('bob')).not.toContain(made.body.project.id);
    expect(await listed('grace')).not.toContain(made.body.project.id);
    expect(await listed('grace')).toContain(f.shared.id);
    const organizationList = async (who: 'bob' | 'grace') => ((await f.call(who, 'GET', `/api/organizations/${f.organization.id}/projects`)).body as any[]).map((project) => project.id);
    expect(await organizationList('grace')).not.toContain(made.body.project.id);
    expect(await organizationList('bob')).not.toContain(made.body.project.id);
    // Files only: no wiki, no CEO, no starter tasks.
    expect(await f.store.projectWiki(made.body.project.id)).toBeUndefined();
    expect(await f.store.listTaskSummaries(made.body.project.id)).toEqual([]);
  });

  it('writes at the root and in every folder: new file, new folder, upload, rename, delete', async () => {
    const f = await myFilesFixture(cleanups);
    const { project } = (await f.call('ada', 'POST', `/api/organizations/${f.organization.id}/my-files`)).body;
    const root = await f.list('ada', project.id);
    expect(root).toMatchObject({ status: 200, body: { path: '', kind: 'directory', entries: [], writable: true, source: { kind: 'data', name: 'files' } } });
    // A new file and a new folder at the root, then an upload into the folder.
    expect((await f.change('ada', project.id, [{ op: 'write', path: 'notes.md', text: '# Notes\n', expect: null }, { op: 'mkdir', path: 'Photos' }])).status).toBe(200);
    const photo = await f.upload('ada', project.id, Buffer.from('not really a jpeg'));
    expect((await f.change('ada', project.id, [{ op: 'write', path: 'Photos/beach.jpg', upload: photo }])).status).toBe(200);
    const upload = await f.upload('ada', project.id, 'quarterly numbers\n');
    expect((await f.change('ada', project.id, [{ op: 'write', path: 'q4.csv', upload }])).status).toBe(200);
    expect((await f.list('ada', project.id)).body.entries.map((entry: any) => entry.name)).toEqual(['Photos', 'notes.md', 'q4.csv']);
    expect((await f.list('ada', project.id, 'Photos')).body).toMatchObject({ writable: true, entries: [{ name: 'beach.jpg', kind: 'file' }] });
    expect(await f.raw('ada', project.id, 'q4.csv')).toBe('quarterly numbers\n');
    // Rename (a move) and delete, at the root and in a folder; a paste picks its own name in the client, here a copy.
    expect((await f.change('ada', project.id, [{ op: 'move', from: 'q4.csv', to: 'Q4 forecast.csv' }])).status).toBe(200);
    expect((await f.change('ada', project.id, [{ op: 'copy', from: 'notes.md', to: 'Photos/notes.md' }])).status).toBe(200);
    expect((await f.change('ada', project.id, [{ op: 'delete', path: 'notes.md' }, { op: 'delete', path: 'Photos/beach.jpg' }])).status).toBe(200);
    expect((await f.list('ada', project.id)).body.entries.map((entry: any) => entry.name)).toEqual(['Photos', 'Q4 forecast.csv']);
    expect((await f.list('ada', project.id, 'Photos')).body.entries.map((entry: any) => entry.name)).toEqual(['notes.md']);
    // An edit that read an older version is refused, as anywhere.
    const opened = (await f.list('ada', project.id, 'Q4 forecast.csv')).body;
    expect((await f.change('ada', project.id, [{ op: 'write', path: 'Q4 forecast.csv', text: 'a\n', expect: opened.version }])).status).toBe(200);
    expect((await f.change('ada', project.id, [{ op: 'write', path: 'Q4 forecast.csv', text: 'b\n', expect: opened.version }])).status).toBe(409);
    // Everything is data: no Git/Data/Secret choice, but a file that looks like credentials is asked about.
    const planned = (await f.call('ada', 'POST', `/api/projects/${project.id}/files/plan`, { items: [{ path: 'Photos/a.jpg', size: 9e7 }, { path: '.env', size: 20 }] })).body;
    expect(planned.items).toEqual([
      { path: 'Photos/a.jpg', keep: 'data', why: 'Inside data', fixed: true },
      { path: '.env', keep: 'data', why: 'Holds environment variables', fixed: true, secret: true },
    ]);
  });

  it('answers anyone else exactly as a missing project; an administrator opens it by its address, audited, while the policy allows', async () => {
    const f = await myFilesFixture(cleanups);
    const { project } = (await f.call('ada', 'POST', `/api/organizations/${f.organization.id}/my-files`)).body;
    await f.change('ada', project.id, [{ op: 'write', path: 'diary.txt', text: 'private\n', expect: null }]);
    const missing = 'proj_doesnotexist0000';
    const routes = (id: string) => [`/api/projects/${id}/files?path=`, `/api/projects/${id}/files/raw?path=diary.txt`, `/api/projects/${id}/tasks`,
      `/api/projects/${id}/resources`, `/api/projects/${id}/settings`];
    const same = async (who: Parameters<typeof f.call>[0]) => {
      for (const [mine, absent] of routes(project.id).map((route, n) => [route, routes(missing)[n]!] as const)) {
        const [a, b] = [await f.call(who, 'GET', mine), await f.call(who, 'GET', absent)];
        expect({ route: mine, ...a }).toEqual({ route: mine, ...b });
        expect(a.status).toBe(404);
      }
      const write = await f.change(who, project.id, [{ op: 'delete', path: 'diary.txt' }]);
      expect(write).toEqual(await f.change(who, missing, [{ op: 'delete', path: 'diary.txt' }]));
    };
    // A developer of the whole organization, by their session and by an organization-wide token.
    await same('bob');
    const bobToken = (await f.tokens.mintPrincipal(`user:${f.people.bob.id}`, capsOf('developer') as any, undefined, 60_000, f.organization.id)).token;
    await same({ bearer: bobToken });
    // Someone of another organization.
    await same('olga');
    expect(await f.raw('ada', project.id, 'diary.txt')).toBe('private\n');
    // Organization search never shows it to anyone else.
    const searched = await f.call('grace', 'GET', `/api/organizations/${f.organization.id}/search?q=`);
    expect(JSON.stringify(searched.body)).not.toContain(project.id);

    // The administrator (Q2, PERSONAL_FILES_POLICY.adminsMayOpen): opens it by its address; every request audited.
    const audited = async () => (await f.store.auditRecentByActionPrefix('files.personal.access', 500));
    expect(await audited()).toEqual([]);
    expect((await f.list('grace', project.id)).body.entries.map((entry: any) => entry.name)).toEqual(['diary.txt']);
    expect(await f.raw('grace', project.id, 'diary.txt')).toBe('private\n');
    const rows = await audited();
    expect(rows.length).toBe(2);
    expect(rows[0]).toMatchObject({ principalId: `user:${f.people.grace.id}`, scopeKey: `project:${project.id}`, detail: { owner: f.people.ada.id, method: 'GET' } });
    // Its owner's own reads are not audited as such.
    await f.list('ada', project.id);
    expect((await audited()).length).toBe(2);

    // The other answer to Q2: private even from administrators.
    PERSONAL_FILES_POLICY.adminsMayOpen = false;
    await same('grace');
    expect((await audited()).length).toBe(2);
    // Its owner still has it.
    expect((await f.list('ada', project.id)).status).toBe(200);
  });

  it('stays when its owner leaves: only administrators reach it then, and its owner has it back on returning', async () => {
    const f = await myFilesFixture(cleanups);
    const { project } = (await f.call('ada', 'POST', `/api/organizations/${f.organization.id}/my-files`)).body;
    await f.change('ada', project.id, [{ op: 'write', path: 'kept.txt', text: 'kept\n', expect: null }]);
    expect((await f.call('grace', 'DELETE', `/api/organizations/${f.organization.id}/members/${f.people.ada.id}`)).status).toBe(200);
    // Nothing deleted; its owner keeps nothing there.
    expect(await f.store.getProject(project.id)).toMatchObject({ personalOwner: f.people.ada.id });
    expect((await f.list('ada', project.id)).status).toBe(404);
    expect((await f.call('ada', 'POST', `/api/organizations/${f.organization.id}/my-files`)).status).toBe(403);
    expect(await f.raw('grace', project.id, 'kept.txt')).toBe('kept\n');
    PERSONAL_FILES_POLICY.adminsMayOpen = false;
    expect((await f.list('grace', project.id)).status).toBe(404);
    PERSONAL_FILES_POLICY.adminsMayOpen = true;
    // Back in the organization: the same My files, theirs again.
    await f.store.setOrganizationMembership(f.organization.id, f.people.ada.id, 'member');
    await f.authorization.grant('system:test', { principalId: `user:${f.people.ada.id}`, scopeKey: `organization:${f.organization.id}`, profileId: 'developer' });
    const back = await f.call('ada', 'POST', `/api/organizations/${f.organization.id}/my-files`);
    expect(back.body).toMatchObject({ created: false, project: { id: project.id } });
    expect(await f.raw('ada', project.id, 'kept.txt')).toBe('kept\n');
  });
});

describe('data at the project root', () => {
  it('holds everything except what lies in a repository or deeper data', () => {
    const root = { segments: [] as string[], id: 'root' }, raw = { segments: ['site', 'data', 'raw'], id: 'raw' };
    const site = { segments: ['site'] }, wiki = { segments: ['site-wiki'] };
    expect(placeOf([], [root, raw], [site, wiki])).toEqual({ mount: root });
    expect(placeOf(['notes.md'], [root, raw], [site, wiki])).toEqual({ mount: root });
    expect(placeOf(['site', 'README.md'], [root, raw], [site, wiki])).toEqual({ checkout: site });
    expect(placeOf(['site'], [root, raw], [site, wiki])).toEqual({ checkout: site });
    expect(placeOf(['site', 'data', 'raw', 'a.txt'], [root, raw], [site, wiki])).toEqual({ mount: raw });
    expect(placeOf(['site-wiki', 'SPEC.md'], [root], [site, wiki])).toEqual({ checkout: wiki });
    expect(placeOf(['x'], [], [site])).toEqual({});
    expect(planUpload('notes.md', 10, { inData: true, ignored: false })).toEqual({ path: 'notes.md', keep: 'data', why: 'Inside data', fixed: true });
    expect(planUpload('.env.example', 10, { inData: true, ignored: false })).toMatchObject({ fixed: true });
    expect(planUpload('.env.example', 10, { inData: true, ignored: false }).secret).toBeUndefined();
  });

  it('in a project with repositories: writes reach the right place, and never a repository through the root', async () => {
    const f = await projectFilesFixture(cleanups);
    // Two repositories, so the project root is above them both (with one, a world's root is that repository).
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-my-files-docs-'));
    cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
    sh(work, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(work, 'index.md'), '# Docs\n');
    sh(work, 'add', '-A');
    sh(work, 'commit', '-qm', 'docs');
    sh(path.join(f.remotes, f.owner), 'clone', '-q', '--bare', work, 'docs.git');
    const docs = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github', providerId: '3', owner: f.owner,
      name: 'docs', sshUrl: `git@github.com:${f.owner}/docs.git`, defaultBranch: 'main', private: true });
    await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: docs.id });
    await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id, name: 'drive', driver: 'volume@1',
      target: { kind: 'path', path: '.' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review', onDemand: true });
    const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
    const bare = `${f.remotes}/${f.owner}/site.git`;
    const change = async (changes: unknown[]) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
        headers: { authorization: `Bearer ${maintainer}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }) });
      return { status: response.status, body: await response.json() as any };
    };
    // The root lists the repositories beside the root data's own files.
    expect(await change([{ op: 'write', path: 'top.txt', text: 'at the root\n', expect: null }])).toEqual({ status: 200, body: { commits: [], data: [{ name: 'drive' }] } });
    const listing = await (await f.get('', maintainer)).json();
    expect(listing.entries.map((entry: any) => [entry.name, entry.mount ?? null]))
      .toEqual([['docs', 'repository'], ['site', 'repository'], ['site-wiki', 'wiki'], ['top.txt', null]]);
    expect(listing.writable).toBe(true);
    // A file in the repository is still a commit; one at the root is data; the repository's data stays its own.
    const before = sh(bare, 'rev-parse', 'main').trim();
    expect((await change([{ op: 'write', path: 'site/added.md', text: 'in git\n', expect: null }])).status).toBe(200);
    expect(sh(bare, 'show', 'main:added.md')).toBe('in git\n');
    expect(sh(bare, 'rev-parse', 'main~1').trim()).toBe(before);
    expect(await (await f.get('top.txt', maintainer, true)).text()).toBe('at the root\n');
    expect(await (await f.get('site/data/raw/pages/a.txt', maintainer, true)).text()).toBe('alpha\n');
    expect(await (await f.get('docs/index.md', maintainer, true)).text()).toBe('# Docs\n');
    expect(await (await f.get('site/README.md', maintainer, true)).text()).toMatch(/^# Site/);
    // A repository's own folder is never data at the root's: not deleted, moved or overwritten through it.
    expect(await change([{ op: 'delete', path: 'site' }])).toMatchObject({ status: 403, body: { error: 'A repository’s own folder can’t be changed here.' } });
    expect((await change([{ op: 'move', from: 'site-wiki', to: 'old-wiki' }])).status).toBe(403);
    expect(sh(bare, 'show', 'main:README.md')).toMatch(/^# Site/);
  });
});
