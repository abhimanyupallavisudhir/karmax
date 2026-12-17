import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { planUpload } from '../src/world/project-file-changes.js';
import { placeOf, topLevelOpen } from '../src/world/project-files.js';

// A project's top level holds files directly, like a shared drive (wiki
// features/project-files): data at the project root holds everything except
// what lies in a repository or deeper data. The first file or folder made at
// the top level of a project with none makes that data ("Files"), for whoever
// may add data in Settings; a project with one repository keeps its top level
// that repository's.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('data at the project root', () => {
  it('holds everything except what lies in a repository or deeper data, and never a repository checked out at the root', () => {
    const root = { segments: [] as string[], id: 'root' }, raw = { segments: ['site', 'data', 'raw'], id: 'raw' };
    const site = { segments: ['site'] }, wiki = { segments: ['site-wiki'] };
    expect(placeOf([], [root, raw], [site, wiki])).toEqual({ mount: root });
    expect(placeOf(['notes.md'], [root, raw], [site, wiki])).toEqual({ mount: root });
    expect(placeOf(['site', 'README.md'], [root, raw], [site, wiki])).toEqual({ checkout: site });
    expect(placeOf(['site'], [root, raw], [site, wiki])).toEqual({ checkout: site });
    expect(placeOf(['site', 'data', 'raw', 'a.txt'], [root, raw], [site, wiki])).toEqual({ mount: raw });
    expect(placeOf(['site-wiki', 'SPEC.md'], [root], [site, wiki])).toEqual({ checkout: wiki });
    expect(placeOf(['x'], [], [site])).toEqual({});
    // A one-repository world: its repository is the root, and stays it.
    const only = { segments: [] as string[] };
    expect(placeOf(['README.md'], [root], [only])).toEqual({ checkout: only });
    expect(placeOf([], [root], [only])).toEqual({ checkout: only });
    // Inside data a file that looks like credentials is asked about; an example is not.
    expect(planUpload('notes.md', 10, { inData: true, ignored: false })).toEqual({ path: 'notes.md', keep: 'data', why: 'Inside data', fixed: true });
    expect(planUpload('.env', 10, { inData: true, ignored: false })).toMatchObject({ keep: 'data', fixed: true, secret: true });
    expect(planUpload('.env.example', 10, { inData: true, ignored: false }).secret).toBeUndefined();
  });

  it('may be made only where no repository is the top level', () => {
    const development = (name: string) => ({ name, segments: [name], role: 'development' as const, sshUrl: `git@x:${name}.git`, branch: 'main' });
    const wiki = { ...development('site-wiki'), role: 'project-wiki' as const };
    const top = { segments: [], id: 'r', name: 'Files', shape: 'directory' as const };
    expect(topLevelOpen({ kind: 'branch', checkouts: [], mounts: [] })).toBe(true);
    expect(topLevelOpen({ kind: 'branch', checkouts: [development('site'), wiki], mounts: [] })).toBe(false);
    expect(topLevelOpen({ kind: 'branch', checkouts: [development('site'), development('docs'), wiki], mounts: [] })).toBe(true);
    expect(topLevelOpen({ kind: 'branch', checkouts: [], mounts: [top] })).toBe(false);
  });
});

describe('the top level over the API', () => {
  /** The fixture's project (one repository, `site`, its wiki and data in it), with `docs` too when `twoRepositories`. */
  const fixture = async (twoRepositories: boolean) => {
    const f = await projectFilesFixture(cleanups);
    if (twoRepositories) {
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-root-data-docs-'));
      cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
      sh(work, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(work, 'index.md'), '# Docs\n');
      sh(work, 'add', '-A');
      sh(work, 'commit', '-qm', 'docs');
      sh(path.join(f.remotes, f.owner), 'clone', '-q', '--bare', work, 'docs.git');
      const docs = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github', providerId: '3', owner: f.owner,
        name: 'docs', sshUrl: `git@github.com:${f.owner}/docs.git`, defaultBranch: 'main', private: true });
      await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: docs.id });
    }
    const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
    const developer = await f.tokenFor(capsOf('developer') as string[]);
    const send = async (token: string, route: string, body: unknown) => {
      const response = await fetch(`${f.server.url}/api/projects/${f.project.id}${route}`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const change = (token: string, changes: unknown[]) => send(token, '/files/changes', { changes });
    const upload = async (token: string, bytes: string) => (await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files/uploads`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: bytes })).json() as any).upload as string;
    const topLevel = async () => (await f.store.listResourceAttachments(f.project.id, true)).filter((resource) => resource.target.kind === 'path'
      && !resource.target.path.replace(/^\.\/?/, ''));
    const names = async (token: string, at = '') => ((await (await f.get(at, token)).json()) as any).entries.map((entry: any) => entry.name);
    return { ...f, maintainer, developer, send, change, upload, topLevel, names };
  };

  it('the first file made at the top level makes its data, for whoever may add data in Settings; then everything works there', async () => {
    const f = await fixture(true);
    // Whoever may not add data sees the top level read-only, and is answered as always.
    expect((await (await f.get('', f.developer)).json() as any).writable).toBe(false);
    expect(await f.change(f.developer, [{ op: 'write', path: 'notes.txt', text: 'no\n', expect: null }]))
      .toMatchObject({ status: 403, body: { error: 'Only files inside a repository can be changed here.' } });
    expect(await f.topLevel()).toEqual([]);
    // Whoever may: the top level offers New file, New folder and Upload; the upload is simply kept there.
    expect((await (await f.get('', f.maintainer)).json() as any).writable).toBe(true);
    expect((await f.send(f.maintainer, '/files/plan', { items: [{ path: 'report.pdf', size: 5 }, { path: '.env', size: 5 }] })).body.items)
      .toMatchObject([{ path: 'report.pdf', keep: 'data', fixed: true }, { path: '.env', keep: 'data', secret: true }]);
    // Two first changes at once still make one. (Two writes to the same data at once may still conflict: the data-edit path
    // restores and saves the whole resource; per-file writes replace it.)
    const first = [async () => f.change(f.maintainer, [{ op: 'write', path: 'report.pdf', upload: await f.upload(f.maintainer, 'pdf bytes'), expect: null }]),
      () => f.change(f.maintainer, [{ op: 'mkdir', path: 'Photos' }])];
    const race = await Promise.all(first.map((go) => go()));
    expect(race.some((answer) => answer.status === 200)).toBe(true);
    for (const [n, answer] of race.entries()) if (answer.status !== 200) expect((await first[n]!()).status).toBe(200);
    const made = await f.topLevel();
    expect(made).toMatchObject([{ name: 'Files', target: { kind: 'path', path: '.' }, access: 'write', onDemand: true }]);
    // New file, new folder, upload, rename, delete: at the top level and in a folder.
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'Photos/beach.txt', text: 'sand\n', expect: null }])).status).toBe(200);
    // A data write answers what each written file is now (its content identity: the version a sync client keeps; F3)
    // and the revision each written place is at, and where it sits in the log (so a sync client knows its own rows there).
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'todo.md', text: '- one\n', expect: null }])).body)
      .toEqual({ commits: [], data: [{ name: 'Files' }], versions: { 'todo.md': expect.stringMatching(/^[0-9a-f]{40,64}$/) }, revisions: { [(await f.topLevel())[0]!.id]: expect.any(String) }, seqs: { [(await f.topLevel())[0]!.id]: expect.any(Number) } });
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'todo.md', to: 'done.md' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'Photos/beach.txt', to: 'Photos/sea.txt' }])).status).toBe(200);
    expect((await f.change(f.maintainer, [{ op: 'delete', path: 'report.pdf' }])).status).toBe(200);
    expect(await f.names(f.maintainer)).toEqual(['docs', 'Photos', 'site', 'site-wiki', 'done.md']);
    expect(await f.names(f.maintainer, 'Photos')).toEqual(['sea.txt']);
    expect(await (await f.get('done.md', f.maintainer, true)).text()).toBe('- one\n');
    expect(await f.topLevel()).toHaveLength(1);
    // Whoever may not view the project's data still sees its repositories at the top level, and nothing of the files there.
    const blind = await f.tokenFor((capsOf('developer') as string[]).filter((capability) => capability !== 'project:settings:read'));
    expect(await f.names(blind)).toEqual(['docs', 'site', 'site-wiki']);
    expect((await f.get('done.md', blind, true)).status).toBe(404);
    // The repositories are untouched: a file in one is still a commit, and their own folders can't be changed through the top level.
    const bare = `${f.remotes}/${f.owner}/site.git`;
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/added.md', text: 'in git\n', expect: null }])).status).toBe(200);
    expect(sh(bare, 'show', 'main:added.md')).toBe('in git\n');
    expect(await (await f.get('site/data/raw/pages/a.txt', f.maintainer, true)).text()).toBe('alpha\n');
    expect(await f.change(f.maintainer, [{ op: 'delete', path: 'site' }])).toMatchObject({ status: 403, body: { error: 'A repository’s own folder can’t be changed here.' } });
    expect((await f.change(f.maintainer, [{ op: 'move', from: 'site-wiki', to: 'old-wiki' }])).status).toBe(403);
    expect(sh(bare, 'show', 'main:README.md')).toMatch(/^# Site/);
  });

  it('never shadows the one repository of a one-repository project: its top level stays as it was', async () => {
    const f = await fixture(false);
    expect((await (await f.get('', f.maintainer)).json() as any).writable).toBe(false);
    expect((await f.send(f.maintainer, '/files/plan', { items: [{ path: 'notes.txt', size: 5 }] })).body.items[0]).not.toMatchObject({ fixed: true });
    expect(await f.change(f.maintainer, [{ op: 'write', path: 'notes.txt', text: 'no\n', expect: null }]))
      .toMatchObject({ status: 403, body: { error: 'Only files inside a repository can be changed here.' } });
    expect(await f.topLevel()).toEqual([]);
    // Writes in the repository go to Git as before.
    expect((await f.change(f.maintainer, [{ op: 'write', path: 'site/added.md', text: 'in git\n', expect: null }])).body.commits).toHaveLength(1);
  });
});
