import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { recordGitLandings } from '../src/world/git-file-activity.js';
import { projectRepositoryCredential } from '../src/world/project-files.js';
import { git } from '../src/world/git.js';
import { addFileBookmark } from '../src/store/file-activity.js';

/**
 * The file activity log, Recent and file bookmarks through the API (wiki
 * planned/files-drive D2, D7, D8; features/project-files § Activity, Recent,
 * Bookmarks): real bare "GitHub" remotes, real restic data, a real gateway.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const f = await projectFilesFixture(cleanups);
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const bare = path.join(f.remotes, f.owner, 'site.git');
  const call = async (method: string, route: string, token: string, body?: unknown) => {
    const response = await fetch(`${f.server.url}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json };
  };
  const projectRoute = (rest: string) => `/api/projects/${f.project.id}${rest}`;
  const change = (token: string, changes: unknown[]) => call('POST', projectRoute('/files/changes'), token, { changes });
  const upload = async (token: string, bytes: string) => (await (await fetch(`${f.server.url}${projectRoute('/files/uploads')}`,
    { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: bytes })).json() as any).upload as string;
  const activity = async (token: string, filesPath?: string, query = '') =>
    call('GET', projectRoute(`/files/activity?${filesPath !== undefined ? `path=${encodeURIComponent(filesPath)}&` : ''}${query}`), token);
  const recent = (token: string, query = '') => call('GET', projectRoute(`/files/recent?${query}`), token);
  const opened = (token: string, filesPath: string) => call('POST', projectRoute('/files/opens'), token, { path: filesPath });
  return { ...f, developer, maintainer, bare, call, projectRoute, change, upload, activity, recent, opened };
}

describe('the file activity log through Files', () => {
  it('records each Files commit from its own diff: adds, an edit, a rename and a folder deleted, by the person, with the commit', async () => {
    const f = await fixture();
    const one = await f.upload(f.developer, 'first upload\n');
    const added = await f.change(f.developer, [
      { op: 'write', path: 'site/uploads/one.txt', upload: one },
      { op: 'write', path: 'site/notes.md', text: '# Notes\n', expect: null },
    ]);
    expect(added.status).toBe(200);
    const first = added.body.commits[0].commit;
    const history = await f.activity(f.developer, 'site/uploads/one.txt');
    expect(history.status).toBe(200);
    expect(history.body.activity).toEqual([expect.objectContaining({ op: 'add', kind: 'file', place: 'site', path: 'uploads/one.txt', filesPath: 'site/uploads/one.txt',
      version: first, previousVersion: sh(f.bare, 'rev-parse', `${first}^`).trim(), size: 13, contentId: sh(f.bare, 'rev-parse', `${first}:uploads/one.txt`).trim(),
      actor: 'user:alice', via: 'files' })]);
    // A rename and a folder deleted.
    const moved = await f.change(f.developer, [{ op: 'move', from: 'site/notes.md', to: 'site/docs/notes.md' }, { op: 'delete', path: 'site/src' }]);
    expect(moved.status).toBe(200);
    const second = moved.body.commits[0].commit;
    const project = await f.activity(f.developer);
    expect(project.body.activity.filter((row: any) => row.version === second).map((row: any) => [row.op, row.filesPath, row.fromFilesPath ?? '', row.kind])).toEqual([
      ['move', 'docs/notes.md', 'notes.md', 'file'], ['delete', 'src', '', 'folder']].map(([op, to, from, kind]) => [op, `site/${to}`, from ? `site/${from}` : '', kind]));
    // A folder's history: what happened inside it.
    const docs = await f.activity(f.developer, 'site/docs');
    expect(docs.body.activity.map((row: any) => row.filesPath)).toEqual(['site/docs/notes.md']);
    // Nothing outside a place, and nothing the caller can't read: as if it were not there.
    expect((await f.activity(f.developer, 'nowhere/x')).status).toBe(404);
  }, 120_000);

  it('records a data write with its version in one transaction: content identity, rename, folder deleted; an offline edit says offline', async () => {
    const f = await fixture();
    const before = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId!;
    const written = await f.change(f.maintainer, [{ op: 'write', path: 'site/data/raw/pages/new.txt', text: 'hello data\n', expect: null }]);
    expect(written.status).toBe(200);
    const version = (await f.store.getResourceAttachment(f.data.id))!.currentRevisionId!;
    const stat = await (await f.get('site/data/raw/pages/new.txt', f.maintainer)).json();
    const rows = (await f.activity(f.maintainer, 'site/data/raw/pages/new.txt')).body.activity;
    expect(rows).toEqual([expect.objectContaining({ op: 'add', kind: 'file', place: f.data.id, path: 'pages/new.txt', version, previousVersion: before,
      contentId: stat.version, size: 11, actor: 'user:alice', via: 'files' })]);
    expect(rows[0].at).toBe((await f.store.getResourceRevision(version))!.createdAt);
    // A rename and a folder deleted, in one version.
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'site/data/raw/pages/a.txt', to: 'site/data/raw/a-renamed.txt' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'site/data/raw/pages' }])).status).toBe(200);
    const all = (await f.activity(f.maintainer, 'site/data/raw')).body.activity.map((row: any) => [row.op, row.filesPath, row.fromFilesPath ?? '', row.kind]);
    expect(all).toEqual([
      ['delete', 'site/data/raw/pages', '', 'folder'],
      ['move', 'site/data/raw/a-renamed.txt', 'site/data/raw/pages/a.txt', 'file'],
      ['add', 'site/data/raw/pages/new.txt', '', 'file'],
    ]);
    // An edit made offline in the apps.
    const now = await (await f.get('site/data/raw/a-renamed.txt', f.maintainer)).json();
    const offline = await f.call('POST', f.projectRoute('/files/changes'), f.maintainer,
      { changes: [{ op: 'write', path: 'site/data/raw/a-renamed.txt', text: 'alpha\nmore\n', expect: now.version, merge: { device: 'Phone' } }] });
    expect(offline.status).toBe(200);
    expect((await f.activity(f.maintainer, 'site/data/raw/a-renamed.txt')).body.activity[0]).toEqual(expect.objectContaining({ op: 'change', via: 'offline' }));
    // Someone who may read the repository but not the project's data sees none of it.
    const repositoryOnly = await f.tokenFor(['repository:read']);
    expect((await f.activity(repositoryOnly, 'site/data/raw')).status).toBe(404);
    expect((await f.activity(repositoryOnly)).body.activity.filter((row: any) => row.place === f.data.id)).toEqual([]);
    expect((await f.activity(f.viewer, 'site/data/raw')).status).toBe(200);
  }, 120_000);

  it('records a landing from the merge commit, or every commit of a fast-forward', async () => {
    const f = await fixture();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-landing-'));
    cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
    sh(work, 'clone', '-q', f.bare, 'site');
    const clone = path.join(work, 'site');
    const base = sh(clone, 'rev-parse', 'HEAD').trim();
    sh(clone, 'checkout', '-q', '-b', 'task');
    fs.writeFileSync(path.join(clone, 'one.txt'), '1');
    sh(clone, 'add', '-A'); sh(clone, 'commit', '-qm', 'one');
    fs.rmSync(path.join(clone, 'docs'), { recursive: true });
    sh(clone, 'add', '-A'); sh(clone, 'commit', '-qm', 'two');
    sh(clone, 'checkout', '-q', 'main');
    sh(clone, 'merge', '-q', '--no-ff', '-m', 'Land task', 'task');
    const merge = sh(clone, 'rev-parse', 'HEAD').trim();
    sh(clone, 'push', '-q', 'origin', 'main');
    const deps = { store: f.store, gitCredential: projectRepositoryCredential(f.store, {}) };
    const task = await f.store.createTask({ projectId: f.project.id, title: 'Land', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x' } as any });
    expect(await recordGitLandings(deps, { projectId: f.project.id, actor: `task:${task.id}`, via: 'task', landings: [{ repository: 'site', branch: 'main', commit: merge }] })).toBe(2);
    // Landing again (a retried activity) adds nothing.
    expect(await recordGitLandings(deps, { projectId: f.project.id, actor: `task:${task.id}`, via: 'task', landings: [{ repository: 'site', branch: 'main', commit: merge }] })).toBe(0);
    const rows = (await f.activity(f.developer)).body.activity;
    expect(rows.map((row: any) => [row.op, row.filesPath, row.kind, row.actor, row.via, row.previousVersion])).toEqual([
      ['delete', 'site/docs', 'folder', `task:${task.id}`, 'task', base], ['add', 'site/one.txt', 'file', `task:${task.id}`, 'task', base]]);
    expect(rows[0].actorLabel).toMatch(/^#\d+$|^A task$/);
    // A fast-forward of two commits: both counted, from where the branch was.
    sh(clone, 'checkout', '-q', '-b', 'ff');
    fs.writeFileSync(path.join(clone, 'a.txt'), 'a'); sh(clone, 'add', '-A'); sh(clone, 'commit', '-qm', 'a');
    fs.writeFileSync(path.join(clone, 'b.txt'), 'b'); sh(clone, 'add', '-A'); sh(clone, 'commit', '-qm', 'b');
    const head = sh(clone, 'rev-parse', 'HEAD').trim();
    sh(clone, 'push', '-q', 'origin', 'ff:main');
    await recordGitLandings(deps, { projectId: f.project.id, actor: `task:${task.id}`, via: 'task', landings: [{ repository: 'site', branch: 'main', commit: head, from: merge }] });
    expect((await f.activity(f.developer)).body.activity.filter((row: any) => row.version === head).map((row: any) => row.path)).toEqual(['a.txt', 'b.txt']);
    // A self-hosted local repository is read in place.
    expect((await git(clone, ['rev-parse', 'HEAD'])).code).toBe(0);
  }, 120_000);
});

describe('Recent through the API', () => {
  it('lists what the caller opened and changed, newest first, once each, with who last changed it, paged', async () => {
    const f = await fixture();
    expect((await f.change(f.developer, [{ op: 'write', path: 'site/mine.md', text: 'mine\n', expect: null }])).status).toBe(200);
    expect((await f.opened(f.developer, 'site/README.md')).status).toBe(200);
    expect((await f.opened(f.developer, 'site/docs/guide.md')).status).toBe(200);
    // Opened, then someone else changed it: one row, with their change.
    const bob = await f.tokens.mintPrincipal('user:bob', capsOf('developer') as string[], f.project.id);
    expect((await f.change(bob.token, [{ op: 'write', path: 'site/docs/guide.md', text: '## Guide v2\n' }])).status).toBe(200);
    const page = await f.recent(f.developer);
    expect(page.status).toBe(200);
    expect(page.body.recent.map((row: any) => [row.path, row.did])).toEqual([['site/docs/guide.md', 'opened'], ['site/README.md', 'opened'], ['site/mine.md', 'changed']]);
    expect(page.body.recent[0]).toEqual(expect.objectContaining({ by: 'user:bob', size: 12, name: 'guide.md' }));
    // Paged with an opaque cursor.
    const first = await f.recent(f.developer, 'limit=2');
    expect(first.body.recent.length).toBe(2);
    const rest = await f.recent(f.developer, `limit=2&after=${encodeURIComponent(first.body.next)}`);
    expect(rest.body.recent.map((row: any) => row.path)).toEqual(['site/mine.md']);
    // Across the organization: the same, from the organization's route.
    const org = await f.call('GET', `/api/organizations/${f.project.organizationId}/files/recent`, f.developer);
    expect(org.body.recent.map((row: any) => row.path)).toEqual(['site/docs/guide.md', 'site/README.md', 'site/mine.md']);
    // Bob's Recent is Bob's.
    expect((await f.recent(bob.token)).body.recent.map((row: any) => [row.path, row.did])).toEqual([['site/docs/guide.md', 'changed']]);
    // Opening data needs its read right; opening nothing is "nothing there".
    expect((await f.opened(await f.tokenFor(['repository:read']), 'site/data/raw/pages/a.txt')).status).toBe(404);
    expect((await f.opened(f.developer, 'nowhere.txt')).status).toBe(404);
  }, 120_000);

  it("an organization's Recent is that organization's projects only, whoever asks", async () => {
    const f = await fixture();
    // Another organization's project reading the same repository; Alice opens a file in each.
    const other = await f.store.createOrganization({ name: 'Elsewhere' });
    const there = await f.store.createProject('Elsewhere site', {}, other.id);
    const repository = await f.store.upsertRepository({ organizationId: other.id, provider: 'github', providerId: '9', owner: f.owner, name: 'site',
      sshUrl: `git@github.com:${f.owner}/site.git`, defaultBranch: 'main', private: true });
    await f.store.attachProjectRepository({ projectId: there.id, repositoryId: repository.id });
    expect((await f.opened(f.developer, 'site/README.md')).status).toBe(200);
    const elsewhere = await f.tokens.mintPrincipal('user:alice', capsOf('developer') as string[], there.id);
    expect((await f.call('POST', `/api/projects/${there.id}/files/opens`, elsewhere.token, { path: 'site/src/app.ts' })).status).toBe(200);
    // A token for every project and organization: each organization's Recent still holds only its own.
    const everywhere = (await f.tokens.mintPrincipal('user:alice', [...capsOf('maintainer') as string[], 'organization:read'])).token;
    const recentOf = async (organizationId: string) => (await f.call('GET', `/api/organizations/${organizationId}/files/recent`, everywhere)).body.recent
      .map((row: any) => [row.projectId, row.path]);
    expect(await recentOf(f.project.organizationId!)).toEqual([[f.project.id, 'site/README.md']]);
    expect(await recentOf(other.id)).toEqual([[there.id, 'site/src/app.ts']]);
  }, 120_000);

  it('leaves out data the caller may no longer read, and files deleted since', async () => {
    const f = await fixture();
    expect((await f.opened(f.maintainer, 'site/data/raw/pages/a.txt')).status).toBe(200);
    expect((await f.opened(f.maintainer, 'site/src/app.ts')).status).toBe(200);
    expect((await f.recent(f.maintainer)).body.recent.map((row: any) => row.path)).toEqual(['site/src/app.ts', 'site/data/raw/pages/a.txt']);
    // The same person, with a token that may not read data: the data row is not there.
    const narrower = await f.tokens.mintPrincipal('user:alice', ['repository:read'], f.project.id);
    expect((await f.recent(narrower.token)).body.recent.map((row: any) => row.path)).toEqual(['site/src/app.ts']);
    expect((await f.change(f.developer, [{ op: 'delete', path: 'site/src/app.ts' }])).status).toBe(200);
    expect((await f.recent(f.maintainer)).body.recent.map((row: any) => row.path)).toEqual(['site/data/raw/pages/a.txt']);
  }, 120_000);
});

describe('bookmarks for files through the API', () => {
  it('bookmarks a file or folder for the whole project; marks it in Files and Artifacts; says when it is gone; removes it', async () => {
    const f = await fixture();
    const marks = f.projectRoute('/bookmarks');
    const vic = (await f.tokens.mintPrincipal('user:vic', capsOf('viewer') as string[], f.project.id)).token;
    const added = await f.call('POST', marks, f.developer, { kind: 'file', path: 'site/docs/guide.md' });
    expect(added.status).toBe(201);
    expect(added.body.bookmark).toEqual(expect.objectContaining({ kind: 'file', path: 'site/docs/guide.md', name: 'guide.md', folder: false, createdBy: 'user:alice', mine: true }));
    expect((await f.call('POST', marks, f.developer, { path: 'site/docs/guide.md' })).status).toBe(200);
    expect((await f.call('POST', marks, f.developer, { path: 'site/src' })).status).toBe(201);
    // Shared: a viewer sees them, and the listing and file marks, but may not change them.
    const listed = await f.call('GET', marks, vic);
    expect(listed.body.bookmarks.map((row: any) => [row.path, row.folder, row.mine ?? false])).toEqual([['site/src', true, false], ['site/docs/guide.md', false, false]]);
    expect((await f.call('POST', marks, vic, { path: 'site/README.md' })).status).toBe(403);
    expect((await f.call('DELETE', marks, vic, { path: 'site/src' })).status).toBe(403);
    const folder = await (await f.get('site/docs', vic)).json();
    expect(folder.bookmarkedEntries).toEqual(['guide.md']);
    expect(folder.mayBookmark).toBe(false);
    const file = await (await f.get('site/docs/guide.md', f.developer)).json();
    expect([file.bookmarked, file.mayBookmark]).toEqual([true, true]);
    // In Artifacts beside bookmarked messages: live, read as Files reads it.
    const artifacts = await f.call('GET', f.projectRoute('/artifacts'), vic);
    expect(artifacts.body.artifacts.filter((item: any) => item.kind === 'file').map((item: any) => [item.path, item.folder, item.source])).toEqual([
      ['site/src', true, 'repository'], ['site/docs/guide.md', false, 'repository']]);
    // Gone: the bookmark stays and says so, until someone removes it.
    expect((await f.change(f.developer, [{ op: 'delete', path: 'site/docs/guide.md' }])).status).toBe(200);
    const after = await f.call('GET', marks, f.developer);
    expect(after.body.bookmarks.find((row: any) => row.path === 'site/docs/guide.md').gone).toBe(true);
    expect((await f.call('DELETE', `${marks}?path=${encodeURIComponent('site/docs/guide.md')}`, f.developer)).body).toEqual({ removed: true });
    expect((await f.call('GET', marks, f.developer)).body.bookmarks.map((row: any) => row.path)).toEqual(['site/src']);
    // A message's bookmark is not made here; a repository's own folder is a folder like any other; the project's root is not one.
    expect((await f.call('POST', marks, f.developer, { kind: 'message', path: 'x' })).status).toBe(400);
    expect((await f.call('POST', marks, f.developer, { path: 'site' })).body.bookmark).toEqual(expect.objectContaining({ path: 'site', folder: true }));
    expect((await f.call('POST', marks, f.developer, { path: '' })).status).toBe(400);
    expect((await f.call('POST', marks, f.developer, { path: '/' })).status).toBe(404);
    expect((await f.call('POST', marks, f.developer, { path: 'site/nothing-here.txt' })).status).toBe(404);
  }, 120_000);

  it("Artifacts reads live only the bookmarks its first page shows", async () => {
    const f = await fixture();
    // 30 bookmarks of paths that hold nothing (as if deleted since), the oldest first.
    for (let i = 0; i < 30; i++)
      await addFileBookmark(f.store.db, { projectId: f.project.id, place: 'site', path: `gone/${i}.txt`, kind: 'file', createdBy: 'user:alice', createdAt: 1_000 + i });
    const tiles = (await f.call('GET', f.projectRoute('/artifacts'), f.developer)).body.artifacts.filter((item: any) => item.kind === 'file');
    expect(tiles.length).toBe(30);
    // The first page's 24 say gone; the 6 past "Show all" were not read.
    expect(tiles.map((item: any) => Boolean(item.gone))).toEqual([...Array(24).fill(true), ...Array(6).fill(false)]);
    // The bookmark list itself still checks what it lists.
    expect((await f.call('GET', f.projectRoute('/bookmarks'), f.developer)).body.bookmarks.every((row: any) => row.gone)).toBe(true);
  }, 120_000);

  it('never shows a bookmark of data to someone who may not read data, nor lets them learn it exists', async () => {
    const f = await fixture();
    const marks = f.projectRoute('/bookmarks');
    // Data: changing it is project:settings:write, so a developer may not bookmark it; a maintainer may.
    expect((await f.call('POST', marks, f.developer, { path: 'site/data/raw/pages/a.txt' })).status).toBe(403);
    expect((await f.call('POST', marks, f.maintainer, { path: 'site/data/raw/pages/a.txt' })).status).toBe(201);
    const narrow = await f.tokens.mintPrincipal('user:carol', ['repository:read', 'task:read'], f.project.id);
    expect((await f.call('GET', marks, narrow.token)).body.bookmarks).toEqual([]);
    expect((await f.call('GET', f.projectRoute('/artifacts'), narrow.token)).body.artifacts.filter((item: any) => item.kind === 'file')).toEqual([]);
    // Asking about it answers as for nothing at all.
    expect((await f.call('DELETE', marks, narrow.token, { path: 'site/data/raw/pages/a.txt' })).status).toBe(404);
    expect((await f.call('DELETE', marks, narrow.token, { path: 'site/data/raw/pages/zzz.txt' })).status).toBe(404);
    // Another project's caller gets nothing of this one.
    const other = await f.store.createProject('Elsewhere');
    const stranger = await f.tokens.mintPrincipal('user:mallory', capsOf('maintainer') as string[], other.id);
    expect((await f.call('GET', marks, stranger.token)).status).toBe(403);
    expect((await f.recent(stranger.token)).status).toBe(403);
  }, 120_000);
});
