import { afterEach, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { splitPath, worldFilesPath, worldFilesPaths } from '../src/world/project-files.js';
import { projectFilesFixture, sh } from './helpers/project-files-fixture.js';

// The project Files page's API (wiki features/project-files): the project laid
// out as a task's world, read on the host from real Git remotes (through the
// broker's mirror cache) and real restic resource repositories.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const fixture = () => projectFilesFixture(cleanups);

it('lays the project out as a world: repositories, the wiki, and data where it is mounted', async () => {
  const f = await fixture();
  const root = await (await f.get('', f.viewer)).json();
  expect(root).toMatchObject({ path: '', kind: 'directory', source: { kind: 'project' },
    entries: [{ name: 'site', kind: 'directory', mount: 'repository' }, { name: 'site-wiki', kind: 'directory', mount: 'wiki' }] });

  const site = await (await f.get('site', f.viewer)).json();
  expect(site.source).toMatchObject({ kind: 'repository', name: 'site', branch: 'main', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  // Folders first; a data mount's folder appears though Git has no data/.
  expect(site.entries.map((entry: any) => [entry.name, entry.kind])).toEqual([
    ['data', 'directory'], ['docs', 'directory'], ['src', 'directory'],
    ['link-to-app', 'symlink'], ['logo.bin', 'file'], ['README.md', 'file']]);
  expect(site.entries.find((entry: any) => entry.name === 'README.md').size).toBe(40);

  const data = await (await f.get('site/data', f.viewer)).json();
  expect(data.entries).toEqual([{ name: 'raw', kind: 'directory', mount: 'data', size: expect.any(Number), modified: expect.any(Number) }]);
  const raw = await (await f.get('site/data/raw', f.viewer)).json();
  expect(raw).toMatchObject({ kind: 'directory', source: { kind: 'data', id: f.data.id, name: 'raw_data', access: 'write' } });
  expect(raw.entries.map((entry: any) => [entry.name, entry.kind, entry.size])).toEqual([['pages', 'directory', undefined], ['big.bin', 'file', 300_000]]);
  expect(raw.entries.every((entry: any) => typeof entry.modified === 'number')).toBe(true);
  const pages = await (await f.get('site/data/raw/pages', f.viewer)).json();
  expect(pages.entries.map((entry: any) => entry.name)).toEqual(['a.txt', 'b.csv']);

  const wiki = await (await f.get('site-wiki', f.viewer)).json();
  expect(wiki.source).toMatchObject({ kind: 'repository', role: 'project-wiki' });
  expect(wiki.entries.map((entry: any) => entry.name)).toEqual(['SPEC.md']);
});

it('reads files from Git and from data, as text, binary, ranges and 304s', async () => {
  const f = await fixture();
  const stat = await (await f.get('site/src/weird name #1.txt', f.viewer)).json();
  expect(stat).toMatchObject({ kind: 'file', size: 18, version: expect.stringMatching(/^[0-9a-f]{40}$/) });
  const text = await f.get('site/src/weird name #1.txt', f.viewer, true);
  expect(text.status).toBe(200);
  expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(text.headers.get('content-security-policy')).toContain('sandbox');
  expect(await text.text()).toBe('spaces and a hash\n');

  const binary = await f.get('site/logo.bin', f.viewer, true);
  expect(binary.headers.get('content-type')).toBe('application/octet-stream');
  expect(Buffer.from(await binary.arrayBuffer()).equals(f.binary)).toBe(true);

  // Byte ranges (media seeking) and the version as ETag.
  const ranged = await f.get('site/logo.bin', f.viewer, true, { range: 'bytes=100-199' });
  expect(ranged.status).toBe(206);
  expect(ranged.headers.get('content-range')).toBe(`bytes 100-199/${f.binary.length}`);
  expect(Buffer.from(await ranged.arrayBuffer()).equals(f.binary.subarray(100, 200))).toBe(true);
  // A player's first request, `bytes=0-`, is a 206 like the artifact routes' (it was a 200:
  // Safari and Chrome's media stack read that as a server that cannot seek).
  const first = await f.get('site/logo.bin', f.viewer, true, { range: 'bytes=0-' });
  expect(first.status).toBe(206);
  expect(first.headers.get('content-range')).toBe(`bytes 0-${f.binary.length - 1}/${f.binary.length}`);
  expect(first.headers.get('content-length')).toBe(String(f.binary.length));
  expect(first.headers.get('accept-ranges')).toBe('bytes');
  expect(Buffer.from(await first.arrayBuffer()).equals(f.binary)).toBe(true);
  const unsatisfiable = await f.get('site/logo.bin', f.viewer, true, { range: `bytes=${f.binary.length}-` });
  expect(unsatisfiable.status).toBe(416);
  expect(unsatisfiable.headers.get('content-range')).toBe(`bytes */${f.binary.length}`);
  // Several ranges, or an end before the start, are ignored (RFC 9110): the whole file.
  expect((await f.get('site/logo.bin', f.viewer, true, { range: 'bytes=0-1,5-6' })).status).toBe(200);
  expect((await f.get('site/logo.bin', f.viewer, true, { range: 'bytes=9-3' })).status).toBe(200);
  const unchanged = await f.get('site/README.md', f.viewer, true, { 'if-none-match': `"${(await (await f.get('site/README.md', f.viewer)).json()).version}"` });
  expect(unchanged.status).toBe(304);

  const download = await f.get('site/README.md', f.viewer, true, {});
  expect(download.headers.get('content-disposition')).toMatch(/^inline/);
  const saved = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/raw?path=site/README.md&download=1`, { headers: { authorization: `Bearer ${f.viewer}` } });
  expect(saved.headers.get('content-disposition')).toMatch(/^attachment; filename="README.md"/);

  // A symlink names its target; a folder is not a file.
  expect(await (await f.get('site/link-to-app', f.viewer)).json()).toMatchObject({ kind: 'symlink', target: 'src/app.ts' });
  expect((await f.get('site/src', f.viewer, true)).status).toBe(403);

  // Data: listed and read with restic, byte for byte.
  const csv = await f.get('site/data/raw/pages/b.csv', f.viewer, true);
  expect(await csv.text()).toBe('x,y\n1,2\n');
  const big = await f.get('site/data/raw/big.bin', f.viewer, true);
  expect(big.headers.get('content-length')).toBe('300000');
  const bytes = Buffer.from(await big.arrayBuffer());
  expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(crypto.createHash('sha256').update(f.corpus[2]!.data).digest('hex'));
  const tail = await f.get('site/data/raw/big.bin', f.viewer, true, { range: 'bytes=-10' });
  expect(Buffer.from(await tail.arrayBuffer()).equals(f.corpus[2]!.data.subarray(-10))).toBe(true);
});

it('refuses what is not there or not yours to read', async () => {
  const f = await fixture();
  expect((await f.get('site/nope.txt', f.viewer)).status).toBe(404);
  expect((await f.get('elsewhere', f.viewer)).status).toBe(404);
  expect((await f.get('site/../site-wiki', f.viewer)).status).toBe(404);
  expect((await f.get('site/data/raw/pages/zzz.txt', f.viewer)).status).toBe(404);
  // Without repository:read nothing; without project:settings:read the data's
  // mount shows but its contents do not.
  expect((await f.get('', await f.tokenFor(['project:read']))).status).toBe(403);
  const noData = await f.tokenFor(['project:read', 'repository:read']);
  expect((await (await f.get('site/data', noData)).json()).entries).toEqual([{ name: 'raw', kind: 'directory', mount: 'data' }]);
  const refused = await f.get('site/data/raw', noData);
  expect(refused.status).toBe(403);
  expect((await refused.json()).error).toMatch(/project’s settings/);
  expect((await f.get('site/data/raw/pages/a.txt', noData, true)).status).toBe(403);
});

it('sees a new commit on origin once its tip is no longer trusted', async () => {
  const f = await fixture();
  expect((await (await f.get('site', f.viewer)).json()).entries.some((entry: any) => entry.name === 'NEW.md')).toBe(false);
  fs.writeFileSync(path.join(f.site.work, 'NEW.md'), 'new\n');
  sh(f.site.work, 'add', '-A');
  sh(f.site.work, 'commit', '-qm', 'new');
  sh(f.site.work, 'push', '-q', f.site.bare, 'main');
  const { ProjectFiles } = await import('../src/world/project-files.js');
  // The gateway trusts a tip for 30 s; a fresh reader asks origin again.
  const reader = new ProjectFiles({ store: f.store, workspaces: { project: async () => ({ repositories: [{ name: 'site', role: 'development', sshUrl: `git@github.com:${f.owner}/site.git`, branch: 'main' }], resources: [] }) as any },
    gitCredential: async () => ({}) });
  const fresh = await reader.stat(f.project.id, 'site', { data: true });
  // Within the window the cached tip (shared by every reader of the mirror) is used...
  expect(fresh.entries!.some((entry) => entry.name === 'NEW.md')).toBe(false);
  const { readMirrored } = await import('../src/world/git-mirror.js');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-files-read-'));
  cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));
  // ...and a read that does not accept a cached tip fetches the new one.
  const listed = await readMirrored(`git@github.com:${f.owner}/site.git`, {}, { branch: 'main', scratch },
    async (mirror, commit) => (await import('node:child_process')).execFileSync('git', ['ls-tree', '--name-only', commit], { cwd: mirror, encoding: 'utf8' }));
  expect(listed.split('\n')).toContain('NEW.md');
  expect((await reader.stat(f.project.id, 'site', { data: true })).entries!.some((entry) => entry.name === 'NEW.md')).toBe(true);
});

it('splits paths without resolving them', () => {
  expect(splitPath('/a//b/./c/')).toEqual(['a', 'b', 'c']);
  expect(() => splitPath('a/../b')).toThrow(/leaves the project/);
});

it('shares a fixed snapshot of a folder or file by public link, when the organization allows it', async () => {
  const f = await fixture();
  const { capsOf } = await import('./helpers/project-files-fixture.js');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  type Reply = { status: number; headers: Headers; json(): Promise<any>; text(): Promise<string> };
  // Snapshot links (a POST without a kind makes a Latest one: tests/file-sharing.test.ts).
  const shares = (filePath: string, token: string, method = 'GET'): Promise<Reply> => fetch(`${f.server.url}/api/projects/${f.project.id}/file-shares?path=${encodeURIComponent(filePath)}${method === 'GET' ? '' : '&kind=snapshot'}`,
    { method, headers: { authorization: `Bearer ${token}` } });
  const snapshotOf = (state: any) => ({ ...state, url: state.links?.find((link: any) => link.kind === 'snapshot')?.url ?? null });
  const pub = (id: string, filePath = '', raw = false): Promise<Reply> => fetch(`${f.server.url}/api/shared-files/${id}${raw ? '/raw' : ''}?path=${encodeURIComponent(filePath)}`);

  // Off until the organization turns public links on (the conversations setting).
  expect(await (await shares('site/src', maintainer)).json()).toMatchObject({ enabled: false, canShare: true, url: null,
    settings: { scope: 'organization', canManage: false } });
  const off = await shares('site/src', maintainer, 'POST');
  expect(off.status).toBe(409);
  expect(await off.json()).toMatchObject({ code: 'feature_off' });
  await f.store.kvSet(`conversation-sharing:organization:${f.project.organizationId}`, 'enabled');
  // Sharing project files is its own capability: Project maintainers and up.
  expect((await shares('site/src', developer, 'POST')).status).toBe(403);
  expect((await (await shares('site/src', developer)).json()).canShare).toBe(false);
  const made = snapshotOf(await (await shares('site/src', maintainer, 'POST')).json());
  expect(made).toMatchObject({ enabled: true, url: expect.stringMatching(/^\/share\/files\/[A-Za-z0-9_-]{43}$/) });
  const id = made.url.split('/').pop();
  // Sharing again gives the same link.
  expect(snapshotOf(await (await shares('site/src', maintainer, 'POST')).json()).url).toBe(made.url);

  // Anyone can read it, without signing in, relative to what was shared.
  const folder = await (await pub(id)).json();
  expect(folder).toMatchObject({ path: '', kind: 'directory', source: { kind: 'repository', branch: 'main' }, shared: { kind: 'directory' } });
  expect(folder.entries.map((entry: any) => entry.name)).toEqual(['app.ts', 'weird name #1.txt']);
  expect(await (await pub(id, 'app.ts', true)).text()).toBe('export const answer = 42;\n');
  expect((await pub(id, '../README.md')).status).toBe(404);
  expect((await pub(id, 'nope')).status).toBe(404);
  const page = await fetch(`${f.server.url}${made.url}/app.ts`);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  expect(await page.text()).toContain(`data-share="${id}"`);

  // A snapshot: a later commit does not reach it, while Files shows it.
  fs.writeFileSync(path.join(f.site.work, 'src/app.ts'), 'export const answer = 43;\n');
  sh(f.site.work, 'commit', '-qam', 'change');
  sh(f.site.work, 'push', '-q', f.site.bare, 'main');
  const { readMirrored } = await import('../src/world/git-mirror.js');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-files-read-'));
  cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));
  await readMirrored(`git@github.com:${f.owner}/site.git`, {}, { branch: 'main', scratch }, async () => undefined);
  expect(await (await f.get('site/src/app.ts', f.viewer, true)).text()).toBe('export const answer = 43;\n');
  expect(await (await pub(id, 'app.ts', true)).text()).toBe('export const answer = 42;\n');

  // A file of data, pinned to its version, and a shared file takes no path.
  const csv = snapshotOf(await (await shares('site/data/raw/pages/b.csv', maintainer, 'POST')).json());
  const csvId = csv.url.split('/').pop();
  await f.resources.importFiles(f.data.id, [{ path: 'pages/b.csv', data: Buffer.from('x,y\n9,9\n') }]);
  expect(await (await f.get('site/data/raw/pages/b.csv', f.viewer, true)).text()).toBe('x,y\n9,9\n');
  expect(await (await pub(csvId)).json()).toMatchObject({ path: 'b.csv', kind: 'file', source: { kind: 'data', name: 'raw_data', id: '' } });
  expect(await (await pub(csvId, '', true)).text()).toBe('x,y\n1,2\n');
  expect((await pub(csvId, 'x')).status).toBe(404);

  // Everyone who reads Files sees the project's links; revoking ends one.
  expect(((await (await fetch(`${f.server.url}/api/projects/${f.project.id}/file-shares`, { headers: { authorization: `Bearer ${f.viewer}` } })).json()) as any)
    .shares.map((share: any) => share.path).sort()).toEqual(['site/data/raw/pages/b.csv', 'site/src']);
  expect((await shares('site/src', developer, 'DELETE')).status).toBe(403);
  expect((await shares('site/src', maintainer, 'DELETE')).status).toBe(200);
  expect((await pub(id)).status).toBe(404);
  expect((await fetch(`${f.server.url}${made.url}`)).status).toBe(404);
  // Turning links off hides the rest until they are on again.
  await f.store.kvSet(`conversation-sharing:project:${f.project.id}`, 'disabled');
  expect((await pub(csvId)).status).toBe(404);
  await f.store.kvDelete(`conversation-sharing:project:${f.project.id}`);
  expect((await pub(csvId)).status).toBe(200);
});

it('serves a shared page that could run script or draw a form only as a download, never at tavya.io (wiki features/share-review-info)', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.site.work, 'src/login.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  sh(f.site.work, 'add', '-A');
  sh(f.site.work, 'commit', '-qm', 'svg');
  sh(f.site.work, 'push', '-q', f.site.bare, 'main');
  const { capsOf } = await import('./helpers/project-files-fixture.js');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  await f.store.kvSet(`conversation-sharing:organization:${f.project.organizationId}`, 'enabled');
  const share = async (target: string) => (await (await fetch(`${f.server.url}/api/projects/${f.project.id}/file-shares?path=${encodeURIComponent(target)}`,
    { method: 'POST', headers: { authorization: `Bearer ${maintainer}` } })).json() as any).url.split('/').pop();
  const raw = (id: string, query = '') => fetch(`${f.server.url}/api/shared-files/${id}/raw?path=${query}`);
  const svg = await raw(await share('site/src/login.svg'));
  expect(svg.status).toBe(200);
  // Still an image (the page draws it with <img>), but opened it downloads, and runs nothing.
  expect(svg.headers.get('content-type')).toBe('image/svg+xml');
  expect(svg.headers.get('content-disposition')).toBe('attachment; filename="login.svg"');
  expect(svg.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
  // Text stays inline, as before; so does a file of a shared folder that is not a page.
  const text = await raw(await share('site/src/app.ts'));
  expect(text.headers.get('content-disposition')).toMatch(/^inline/);
  const folder = await share('site/src');
  expect((await raw(folder, 'login.svg')).headers.get('content-disposition')).toMatch(/^attachment/);
  expect((await raw(folder, 'app.ts')).headers.get('content-disposition')).toMatch(/^inline/);
});

it('shows another branch where a repository has it, a task by its branch, and where an agent’s cited file is', async () => {
  const f = await fixture();
  // A branch only `site` has.
  sh(f.site.work, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(f.site.work, 'README.md'), '# Site on feature\n');
  sh(f.site.work, 'commit', '-qam', 'feature');
  sh(f.site.work, 'push', '-q', f.site.bare, 'feature');
  const view = (query: string, file = '', raw = false) => fetch(`${f.server.url}/api/projects/${f.project.id}/files${raw ? '/raw' : ''}?path=${encodeURIComponent(file)}${query}`,
    { headers: { authorization: `Bearer ${f.viewer}` } });
  expect(await (await view('&branch=feature', 'site/README.md', true)).text()).toBe('# Site on feature\n');
  expect(((await (await view('&branch=feature', 'site')).json()) as any)).toMatchObject({ source: { branch: 'feature' }, view: { kind: 'branch', name: 'feature' } });
  // The wiki has no such branch: its default shows.
  expect(((await (await view('&branch=feature', 'site-wiki')).json()) as any).source).toMatchObject({ branch: 'main' });
  expect((await view('&branch=..%2Fx', 'site')).status).toBe(400);

  // A task whose world never saved: its branch on GitHub.
  sh(f.site.work, 'checkout', '-qb', 'tavya/task_one', 'main');
  fs.writeFileSync(path.join(f.site.work, 'src/app.ts'), 'export const answer = 7;\n');
  sh(f.site.work, 'commit', '-qam', 'task work');
  sh(f.site.work, 'push', '-q', f.site.bare, 'tavya/task_one');
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Change the answer', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
  const handle = { id: task.id, kind: 'e2b', root: '/home/user/w', workdir: '/home/user/w/site', branch: 'tavya/task_one', base: 'main',
    repos: [{ name: 'site', root: '/home/user/w/site', repo: `git@github.com:${f.owner}/site.git`, branch: 'tavya/task_one', base: 'main' }] } as any;
  await f.store.registerWorld(handle, f.project.id);
  await f.store.setWorldState(handle, 'parked');
  const tasks = ((await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/views`, { headers: { authorization: `Bearer ${f.viewer}` } })).json()) as any);
  expect(tasks.repositories).toEqual([{ name: 'site', role: 'development', default: 'main', branches: ['feature', 'main', 'tavya/task_one'] },
    { name: 'site-wiki', role: 'project-wiki', default: 'main', branches: ['main'] }]);
  expect(tasks.tasks).toEqual([expect.objectContaining({ id: task.id, num: task.num, title: 'Change the answer', live: false })]);
  const shown = (await (await view(`&task=${task.num}`, 'site')).json()) as any;
  expect(shown.view).toMatchObject({ kind: 'task', id: task.id, mode: 'published' });
  expect(await (await view(`&task=${task.num}`, 'site/src/app.ts', true)).text()).toBe('export const answer = 7;\n');
  // An agent's citation, absolute or relative to its working folder.
  const locate = async (cited: string) => fetch(`${f.server.url}/api/tasks/${task.id}/file-location?path=${encodeURIComponent(cited)}`,
    { headers: { authorization: `Bearer ${f.viewer}` } });
  expect(await (await locate('/home/user/w/site/src/app.ts')).json()).toEqual({ projectId: f.project.id, taskId: task.id, num: task.num, key: String(task.num), path: 'site/src/app.ts' });
  expect(((await (await locate('src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  expect((await locate('/etc/passwd')).status).toBe(400);
  // `..` resolves against the working folder; only leaving the world is refused.
  expect(((await (await locate('../site/src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  expect(((await (await locate('./src/../src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  expect(((await (await locate('/home/user/w/site/../site/src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  expect((await locate('../../etc/passwd')).status).toBe(400);
  expect((await locate('/home/user/w/../x')).status).toBe(400);
  // An image the agent cites by path in its message.
  expect(await (await view(`&task=${task.num}&cited=1`, 'src/app.ts', true)).text()).toBe('export const answer = 7;\n');

  // A world working at its root, its repository in a folder of the root's own
  // name (rw-data#3): `../site/src/app.ts` from the root names a file that is
  // not there, from the repository one that is; `src/app.ts` is in the
  // repository too. Whichever reading finds the file wins.
  const rooted = await f.store.createTask({ projectId: f.project.id, title: 'At the root', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
  const rootedHandle = { id: rooted.id, kind: 'e2b', root: '/home/user/site', workdir: '/home/user/site', branch: 'tavya/task_one', base: 'main',
    repos: [{ name: 'site', root: '/home/user/site/site', repo: `git@github.com:${f.owner}/site.git`, branch: 'tavya/task_one', base: 'main' }] } as any;
  await f.store.registerWorld(rootedHandle, f.project.id);
  await f.store.setWorldState(rootedHandle, 'parked');
  const locateIn = async (cited: string) => fetch(`${f.server.url}/api/tasks/${rooted.id}/file-location?path=${encodeURIComponent(cited)}`,
    { headers: { authorization: `Bearer ${f.viewer}` } });
  expect(((await (await locateIn('../site/src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  expect(((await (await locateIn('src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  expect(((await (await locateIn('site/src/app.ts')).json()) as any).path).toBe('site/src/app.ts');
  // Found nowhere: the plain reading (Files says what is missing).
  expect(((await (await locateIn('docs/missing.md')).json()) as any).path).toBe('docs/missing.md');
  expect(await (await view(`&task=${rooted.num}&cited=1`, '../site/src/app.ts', true)).text()).toBe('export const answer = 7;\n');
  // Reading a task needs task:read.
  const noTasks = await f.tokenFor(['project:read', 'repository:read']);
  expect((await fetch(`${f.server.url}/api/projects/${f.project.id}/files?path=site&task=${task.num}`, { headers: { authorization: `Bearer ${noTasks}` } })).status).toBe(403);
});

it('lists each attempt of a task as its own view and opens a task’s link on its branch until it lands', async () => {
  const f = await fixture();
  const get = async (route: string) => (await fetch(`${f.server.url}${route}`, { headers: { authorization: `Bearer ${f.viewer}` } })).json() as Promise<any>;
  const make = (intentId?: string) => f.store.createTask({ projectId: f.project.id, title: 'Two ways', workflow: 'software-dev', workflowVersion: '1.0.0',
    params: { prompt: 'x' }, ...(intentId ? { intentId } : {}) });
  const first = await make();
  const second = await make(first.intentId);
  const gone = await make(first.intentId);
  const world = async (task: { id: string }, state: string) => {
    const handle = { id: task.id, kind: 'e2b', root: '/home/user/w', workdir: '/home/user/w/site', branch: `tavya/${task.id}`, base: 'main',
      repos: [{ name: 'site', root: '/home/user/w/site', repo: `git@github.com:${f.owner}/site.git`, branch: `tavya/${task.id}`, base: 'main' }] } as any;
    await f.store.registerWorld(handle, f.project.id);
    await f.store.setWorldState(handle, state as any);
  };
  await world(first, 'parked'); await world(second, 'parked'); await world(gone, 'released');
  const views = (await get(`/api/projects/${f.project.id}/files/views`)).tasks.filter((task: any) => task.num === first.num);
  expect(views.map((task: any) => [task.label, task.key, task.principal, task.branch])).toEqual([
    [`#${first.num} · attempt 1`, String(first.num), true, `tavya/${first.id}`],
    [`#${first.num} · attempt 2`, second.id, false, `tavya/${second.id}`]]);
  // Each opens, as itself, and names itself so.
  expect((await get(`/api/projects/${f.project.id}/files?path=&task=${second.id}`)).view).toMatchObject({ id: second.id, key: second.id,
    label: `#${first.num} · attempt 2`, branch: `tavya/${second.id}` });
  // A link the second attempt wrote opens on its own branch, resolved on every read (a reload, a copy);
  // the released attempt's on the default.
  const from = (key: string) => get(`/api/projects/${f.project.id}/files?path=&from=${key}`).then((node) => node.view ?? null);
  expect(await from(second.id)).toMatchObject({ kind: 'task', id: second.id, key: second.id });
  expect(await from(gone.id)).toBeNull();
  expect(await from(String(first.num))).toMatchObject({ kind: 'task', id: first.id });
  // A cited file names the attempt that cited it.
  expect((await get(`/api/tasks/${second.id}/file-location?path=src/app.ts`)).key).toBe(second.id);
  // Landed: its links open on the default branch.
  await f.store.saveView(first.id, { taskId: first.id, title: 'Two ways', workflow: 'software-dev', stage: 'done', status: 'done', messages: [], actions: [],
    state: {}, updatedAt: 1 } as any);
  expect(await from(String(first.num))).toBeNull();
  // An explicit view wins over `from`.
  expect((await get(`/api/projects/${f.project.id}/files?path=&branch=main&from=${second.id}`)).view).toMatchObject({ kind: 'branch', name: 'main' });
  // Without task:read a link opens on the default branch.
  const noTasks = await f.tokenFor(['project:read', 'repository:read']);
  expect(((await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files?path=&from=${second.id}`, { headers: { authorization: `Bearer ${noTasks}` } })).json()) as any).view).toBeUndefined();
});

it('serves a wiki page’s own files, such as the image it shows', async () => {
  const f = await fixture();
  const { wikiRoot } = await import('../src/wiki/wiki.js');
  const { paths } = await import('../src/config/paths.js');
  const page = path.join(wikiRoot(paths().content, 'organization', f.project.organizationId!), 'guides', 'setup');
  fs.mkdirSync(page, { recursive: true });
  fs.writeFileSync(path.join(page, 'SKILL.md'), '---\nname: Setup\ndescription: How\n---\n![Diagram](diagram.svg)\n');
  fs.writeFileSync(path.join(page, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const token = f.viewer;
  const image = await fetch(`${f.server.url}/api/organizations/${f.project.organizationId}/wiki/file?path=guides/setup/diagram.svg`, { headers: { authorization: `Bearer ${token}` } });
  expect(image.status).toBe(200);
  expect(image.headers.get('content-type')).toBe('image/svg+xml');
  expect(image.headers.get('content-security-policy')).toContain('sandbox');
  expect((await fetch(`${f.server.url}/api/organizations/${f.project.organizationId}/wiki/file?path=../../etc/passwd`, { headers: { authorization: `Bearer ${token}` } })).status).not.toBe(200);
  expect((await fetch(`${f.server.url}/api/organizations/${f.project.organizationId}/wiki/file?path=guides`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
});

it('places a cited path that climbs with `..` but stays inside the world', () => {
  // The agent works at the world's root and cites `../<root's name>/…` (rw-data#3).
  const world = { id: 'w', kind: 'e2b', root: '/home/user/rw-data', workdir: '/home/user/rw-data' } as any;
  expect(worldFilesPath(world, '../rw-data/docs/cred-candidates-new.md')).toBe('docs/cred-candidates-new.md');
  expect(worldFilesPath(world, 'docs/./a/../b.md')).toBe('docs/b.md');
  expect(worldFilesPath(world, '.')).toBe('');
  expect(() => worldFilesPath(world, '../other/x.md')).toThrow(/outside the task’s world/);
  expect(() => worldFilesPath(world, '/home/user/rw-data-other/x.md')).toThrow(/outside the task’s world/);
  // A handle that names no folders: the path is already root-relative, and may not climb.
  expect(worldFilesPath({ id: 'w' } as any, 'a/b.md')).toBe('a/b.md');
  expect(() => worldFilesPath({ id: 'w' } as any, '../b.md')).toThrow();
});

it('reads a relative citation from the working folder, then from each checkout', () => {
  const world = { id: 'w', kind: 'e2b', root: '/home/user/rw-data', workdir: '/home/user/rw-data',
    repos: [{ name: 'rw-data', root: '/home/user/rw-data/rw-data' }, { name: 'wiki', root: '/home/user/rw-data/wiki', role: 'project-wiki' }] } as any;
  expect(worldFilesPaths(world, '../rw-data/docs/a.md')).toEqual(['docs/a.md', 'rw-data/docs/a.md']);
  expect(worldFilesPaths(world, 'docs/a.md')).toEqual(['docs/a.md', 'rw-data/docs/a.md', 'wiki/docs/a.md']);
  // An absolute path has one reading; climbing out of the world from the root
  // is still a reading from a checkout; out of every one is refused.
  expect(worldFilesPaths(world, '/home/user/rw-data/rw-data/docs/a.md')).toEqual(['rw-data/docs/a.md']);
  expect(worldFilesPaths(world, '../../rw-data/x.md')).toEqual(['x.md']);
  expect(() => worldFilesPaths(world, '../../../x.md')).toThrow(/outside the task’s world/);
  expect(worldFilesPaths({ id: 'w' } as any, 'a/b.md')).toEqual(['a/b.md']);
});

// ── Modified (wiki features/project-files § Columns, sort and views) ──

/** A commit on the fixture's "GitHub" remote at a chosen time. */
function commitAt(f: { site: { work: string; bare: string } }, when: string, files: Record<string, string>, message = 'change') {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x',
    GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(f.site.work, file)), { recursive: true });
    fs.writeFileSync(path.join(f.site.work, file), content);
  }
  execFileSync('git', ['add', '-A'], { cwd: f.site.work, env });
  execFileSync('git', ['commit', '-qm', message], { cwd: f.site.work, env });
  execFileSync('git', ['push', '-q', f.site.bare, 'main'], { cwd: f.site.work, env });
}
const at = (iso: string) => Date.parse(iso);
const modifiedOf = (node: { entries?: Array<{ name: string; modified?: number }> }) =>
  Object.fromEntries((node.entries ?? []).map((entry) => [entry.name, entry.modified]));

it('dates each Git entry by the last commit that touched it, from one walk per folder tree', async () => {
  const f = await fixture();
  const initial = Number(sh(f.site.work, 'log', '-1', '--format=%ct').trim()) * 1000;
  commitAt(f, '2026-01-02T10:00:00Z', { 'src/app.ts': 'export const answer = 43;\n' });
  commitAt(f, '2026-02-03T11:00:00Z', { 'docs/new.md': '# New\n' });
  const site = await (await f.get('site', f.viewer)).json();
  expect(site.modifiedPending).toBeUndefined();
  expect(modifiedOf(site)).toMatchObject({ src: at('2026-01-02T10:00:00Z'), docs: at('2026-02-03T11:00:00Z'),
    'README.md': initial, 'logo.bin': initial, 'link-to-app': initial });
  const src = await (await f.get('site/src', f.viewer)).json();
  expect(modifiedOf(src)).toEqual({ 'app.ts': at('2026-01-02T10:00:00Z'), 'weird name #1.txt': initial });
  // The wiki is a repository like any other.
  expect(typeof (await (await f.get('site-wiki', f.viewer)).json()).entries[0].modified).toBe('number');
});

it('walks a folder’s history once per tree, keeps it in a bounded cache, and leaves entries past the bound undated', async () => {
  const f = await fixture();
  commitAt(f, '2026-01-02T10:00:00Z', { 'src/app.ts': 'export const answer = 43;\n' });
  commitAt(f, '2026-02-03T11:00:00Z', { 'docs/new.md': '# New\n' });
  const { ProjectFiles } = await import('../src/world/project-files.js');
  const { GitTimes } = await import('../src/world/git-times.js');
  const { forgetMirroredTip } = await import('../src/world/git-mirror.js');
  const workspaces = { project: async () => ({ repositories: [{ name: 'site', role: 'development', sshUrl: `git@github.com:${f.owner}/site.git`, branch: 'main' }], resources: [] }) as any };
  const times = new GitTimes({ maxCommits: 1000, maxNames: 10_000 });
  const reader = new ProjectFiles({ store: f.store, workspaces, gitCredential: async () => ({}), gitTimes: times });
  await reader.stat(f.project.id, 'site', { data: true });
  await reader.stat(f.project.id, 'site/src', { data: true });
  expect(times.walks).toBe(2);
  // Trees are immutable: asking again walks nothing.
  await reader.stat(f.project.id, 'site', { data: true });
  await reader.stat(f.project.id, 'site/src', { data: true });
  expect(times.walks).toBe(2);
  // A new commit outside src/ leaves src/'s tree (and its dates) as they were.
  commitAt(f, '2026-03-04T12:00:00Z', { 'docs/newer.md': '# Newer\n' });
  forgetMirroredTip(`git@github.com:${f.owner}/site.git`, undefined, 'main');
  const site = await reader.stat(f.project.id, 'site', { data: true });
  expect(modifiedOf(site).docs).toBe(at('2026-03-04T12:00:00Z'));
  await reader.stat(f.project.id, 'site/src', { data: true });
  expect(times.walks).toBe(3);

  // The bound: three commits walked (of four), so what only the first commit touched stays undated.
  const bounded = new ProjectFiles({ store: f.store, workspaces, gitCredential: async () => ({}), gitTimes: new GitTimes({ maxCommits: 3 }) });
  const shallow = modifiedOf(await bounded.stat(f.project.id, 'site', { data: true }));
  expect(shallow.docs).toBe(at('2026-03-04T12:00:00Z'));
  expect(shallow.src).toBe(at('2026-01-02T10:00:00Z'));
  expect(shallow['README.md']).toBeUndefined();

  // A listing never waits long: without time to wait it answers at once, says
  // the dates are pending, and the walk it started finishes in the background.
  const lazy = new GitTimes({ waitMs: 0 });
  const quick = new ProjectFiles({ store: f.store, workspaces, gitCredential: async () => ({}), gitTimes: lazy });
  const first = await quick.stat(f.project.id, 'site', { data: true });
  expect(first.modifiedPending).toBe(true);
  expect(first.entries!.map((entry) => entry.name)).toContain('README.md');
  let later = first;
  for (let tries = 0; later.modifiedPending && tries < 100; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    later = await quick.stat(f.project.id, 'site', { data: true });
  }
  expect(later.modifiedPending).toBeUndefined();
  expect(modifiedOf(later).src).toBe(at('2026-01-02T10:00:00Z'));
  expect(lazy.walks).toBe(1);

  // The cache holds at most maxNames names (src/ has 2, site/ 5): the least recently used tree goes first.
  const small = new GitTimes({ maxNames: 6 });
  const tiny = new ProjectFiles({ store: f.store, workspaces, gitCredential: async () => ({}), gitTimes: small });
  await tiny.stat(f.project.id, 'site/src', { data: true });
  await tiny.stat(f.project.id, 'site', { data: true });
  await tiny.stat(f.project.id, 'site/src', { data: true });
  expect(small.walks).toBe(3);
  expect(small.size).toBeLessThanOrEqual(6);
});

it('stops a walk on a scratch mirror at waitMs, answers with what it found, and keeps nothing', async () => {
  const { GitTimes } = await import('../src/world/git-times.js');
  // A slow git: one commit's names, then nothing for a long time.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'files-slow-git-'));
  cleanups.push(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'git'), "#!/bin/sh\nprintf '\\001%s\\000\\n%s\\000' 1700000000 a.txt\nexec sleep 30\n", { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  cleanups.push(() => { process.env.PATH = savedPath; });
  const times = new GitTimes({ waitMs: 300, budgetMs: 1000 });
  const started = Date.now();
  const scratch = await times.of('repo', { mirror: bin }, 'HEAD', '', 'tree1', ['a.txt', 'b.txt']);
  const waited = Date.now() - started;
  expect(waited).toBeGreaterThanOrEqual(250);
  expect(waited).toBeLessThan(1500);
  // Final for this listing (the page does not ask again), partial, and not kept.
  expect(scratch).toEqual({ times: new Map([['a.txt', 1_700_000_000_000]]), complete: true });
  expect(times.size).toBe(0);
  // A later listing — here on a persistent mirror — walks again, and goes on in the background.
  let released = false;
  const persistent = await times.of('repo', { mirror: bin, hold: async () => () => { released = true; } }, 'HEAD', '', 'tree1', ['a.txt', 'b.txt']);
  expect(times.walks).toBe(2);
  expect(persistent.complete).toBe(false);
  expect(persistent.times.get('a.txt')).toBe(1_700_000_000_000);
  // It holds its mirror until its budget ends; settled() waits for that.
  expect(released).toBe(false);
  await times.settled();
  expect(released).toBe(true);
  expect((await times.of('repo', { mirror: bin }, 'HEAD', '', 'tree1', ['a.txt', 'b.txt'])).complete).toBe(true);
});

it('dates data entries from their restic tree nodes, and a data mount by its version', async () => {
  const f = await fixture();
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'files-modified-data-'));
  cleanups.push(() => fs.rmSync(source, { recursive: true, force: true }));
  fs.mkdirSync(path.join(source, 'pages'));
  fs.writeFileSync(path.join(source, 'pages/a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(source, 'big.bin'), 'big\n');
  fs.utimesSync(path.join(source, 'pages/a.txt'), new Date('2025-05-06T07:08:09Z'), new Date('2025-05-06T07:08:09Z'));
  fs.utimesSync(path.join(source, 'big.bin'), new Date('2024-01-01T00:00:00Z'), new Date('2024-01-01T00:00:00Z'));
  fs.utimesSync(path.join(source, 'pages'), new Date('2025-05-06T07:08:10Z'), new Date('2025-05-06T07:08:10Z'));
  const revision = await f.resources.importDirectory(f.data.id, source);
  const raw = await (await f.get('site/data/raw', f.viewer)).json();
  expect(modifiedOf(raw)).toEqual({ pages: at('2025-05-06T07:08:10Z'), 'big.bin': at('2024-01-01T00:00:00Z') });
  expect(modifiedOf(await (await f.get('site/data/raw/pages', f.viewer)).json())).toEqual({ 'a.txt': at('2025-05-06T07:08:09Z') });
  // The mount's row: when its current version was made, and how big it is.
  const data = await (await f.get('site/data', f.viewer)).json();
  expect(data.entries).toEqual([{ name: 'raw', kind: 'directory', mount: 'data', size: revision.bytes, modified: revision.createdAt }]);
  // Without the right to read data, the mount shows, but nothing about its contents.
  const noData = await f.tokenFor(['project:read', 'repository:read']);
  expect((await (await f.get('site/data', noData)).json()).entries).toEqual([{ name: 'raw', kind: 'directory', mount: 'data' }]);
});

it('a file read whose Git cannot start rejects its `done` without an unhandled rejection', async () => {
  // A thumbnail still being served when its repository's mirror is removed
  // (files-views.browser.test.ts in CI): `git` fails to spawn at once, before
  // the server awaits `done` after the stream ends.
  const { catBlob } = await import('../src/world/git.js');
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    const blob = catBlob(path.join(os.tmpdir(), `no-such-mirror-${crypto.randomBytes(4).toString('hex')}`), '0'.repeat(40));
    blob.stream.resume();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(blob.done).rejects.toThrow(/ENOENT/);
    expect(unhandled).toEqual([]);
  } finally { process.off('unhandledRejection', listener); }
});
