import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture, sh } from './helpers/project-files-fixture.js';
import { readMirrored, UnbornBranch } from '../src/world/git-mirror.js';

// A repository a task has just created is empty (legibench3 #27): attached to
// its project, it is an empty folder in Files, in search, offline and in a
// shared link, never "Remote branch master not found", and the first change
// written through Files is its first commit, on the attachment's branch.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The project fixture plus an empty bare "GitHub" repository `code`, its HEAD
 * unborn on `head`, attached (with `base` when given) and recorded with
 * `head` as its default branch, as GitHub reports an empty repository. */
async function withEmptyRepository(head: string, base?: string) {
  const f = await projectFilesFixture(cleanups);
  const bare = path.join(f.remotes, f.owner, 'code.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  sh(path.dirname(bare), 'init', '-q', '--bare', '-b', head, bare);
  const repository = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github',
    providerId: '3', owner: f.owner, name: 'code', sshUrl: `git@github.com:${f.owner}/code.git`, defaultBranch: head, private: true });
  await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: repository.id, ...(base ? { baseBranch: base } : {}) });
  const developer = await f.tokenFor(capsOf('developer') as string[]);
  return { ...f, bare, developer };
}

it.each(['main', 'master'])('reads an empty repository whose HEAD is %s as an empty folder everywhere', async (head) => {
  const f = await withEmptyRepository(head);
  const root = await (await f.get('', f.viewer)).json();
  expect(root.entries).toContainEqual({ name: 'code', kind: 'directory', mount: 'repository' });

  // Its folder: empty, on the repository's own (unborn) default branch.
  const folder = await f.get('code', f.viewer);
  expect(folder.status).toBe(200);
  expect(await folder.json()).toMatchObject({ path: 'code', kind: 'directory', entries: [], source: { kind: 'repository', name: 'code', branch: head } });
  expect((await f.get('code/README.md', f.viewer)).status).toBe(404);
  expect((await f.get('code/README.md', f.viewer, true)).status).toBe(404);

  // Everything else that lists the project's files: search, offline, the gallery's presence, public links.
  const files = (f.gateway as any).projectFiles();
  const found = await files.search(f.project.id, '', { data: true, pattern: { source: 'Site', flags: '' },
    limits: { matches: 50, files: 1000, fileBytes: 1 << 20, bytes: 1 << 24, lineChars: 200 } });
  expect(found.matches.map((match: any) => match.path)).toContain('site/README.md');
  const manifest = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/manifest?path=code`, { headers: { authorization: `Bearer ${f.viewer}` } });
  expect(manifest.status).toBe(200);
  expect(await manifest.json()).toMatchObject({ path: 'code', kind: 'directory', files: [], bytes: 0 });
  expect((await fetch(`${f.server.url}/api/projects/${f.project.id}/files/manifest?path=`, { headers: { authorization: `Bearer ${f.viewer}` } })).status).toBe(200);
  expect([...(await files.repositoryPresence(f.project.id, ['code/out.png'])).values()]).toEqual([{ state: 'untracked' }]);
  await f.store.kvSet(`conversation-sharing:organization:${f.project.organizationId}`, 'enabled');
  const maintainer = await f.tokenFor(capsOf('maintainer') as string[]);
  const shared = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/file-shares?path=code`, { method: 'POST', headers: { authorization: `Bearer ${maintainer}` } })).json() as any;
  const link = await fetch(`${f.server.url}/api/shared-files/${shared.url.split('/').pop()}?path=`);
  expect(link.status).toBe(200);
  expect(await link.json()).toMatchObject({ kind: 'directory', entries: [] });

  // The first file written through Files is its first commit, on that branch.
  const post = await fetch(`${f.server.url}/api/projects/${f.project.id}/files/changes`, { method: 'POST',
    headers: { authorization: `Bearer ${f.developer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ op: 'write', path: 'code/README.md', text: '# Code\n', expect: null }] }) });
  expect(post.status).toBe(200);
  expect((await post.json() as any).commits).toEqual([{ repository: 'code', branch: head, commit: expect.stringMatching(/^[0-9a-f]{40}$/) }]);
  expect(sh(f.bare, 'show', `${head}:README.md`)).toBe('# Code\n');
  expect(sh(f.bare, 'rev-list', '--count', head).trim()).toBe('1');
  expect(await (await f.get('code/README.md', f.viewer, true)).text()).toBe('# Code\n');
});

it('reads an empty repository attached on a branch other than its unborn HEAD (legibench3 #27: base master, HEAD main)', async () => {
  const f = await withEmptyRepository('main', 'master');
  expect(await (await f.get('code', f.viewer)).json()).toMatchObject({ kind: 'directory', entries: [], source: { branch: 'master' } });
  // A branch view, and a branch no repository has, both read it as empty too.
  const view = await fetch(`${f.server.url}/api/projects/${f.project.id}/files?path=code&branch=feature`, { headers: { authorization: `Bearer ${f.viewer}` } });
  expect(view.status).toBe(200);
  expect((await view.json() as any).entries).toEqual([]);
});

it('tells an unborn branch from a missing one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-unborn-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bare = path.join(dir, 'repo.git');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  const read = (branch?: string) => readMirrored(`file://${bare}`, {}, { scratch: dir, ...(branch ? { branch } : {}) }, async (_mirror, commit) => commit);
  await expect(read('main')).rejects.toBeInstanceOf(UnbornBranch);
  await expect(read('master')).rejects.toBeInstanceOf(UnbornBranch);
  await expect(read()).rejects.toBeInstanceOf(UnbornBranch);
  // Once it has a branch, another branch is missing, not unborn.
  const work = path.join(dir, 'work');
  sh(dir, 'init', '-q', '-b', 'main', work);
  sh(work, 'commit', '-q', '--allow-empty', '-m', 'first');
  sh(work, 'push', '-q', bare, 'main');
  expect(await read('main')).toMatch(/^[0-9a-f]{40}$/);
  await expect(read('master')).rejects.toThrow(/Remote branch master not found/);
});
