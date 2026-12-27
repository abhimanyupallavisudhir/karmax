import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { gitOrThrow } from '../src/world/git.js';
import { parseRef, resolveTarget } from '../src/cli/refs.js';
import type { Api } from '../src/cli/api.js';
import { githubSshAliases, latestGitProgress } from '../src/cli/commands/sync.js';
import { cliFixture, files } from './helpers/cli-fixture.js';
import { hostResticBinary } from '../src/world/restic.js';
import { VERSION } from '../src/cli/version.js';
import { MIN_CLI_VERSION } from '../src/world/workspace.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const fixture = () => cliFixture(cleanups);

it('clones a project as its world: repositories and wiki, data, secret files; status, run, setup', async () => {
  const f = await fixture();
  const cloned = await f.tavya(f.laptop, ['clone', f.project.id, 'ws']);
  expect(cloned.code, cloned.stderr).toBe(0);
  expect(cloned.stdout).toContain('cd ws/site');
  const ws = path.join(f.laptop, 'ws');
  expect(fs.readFileSync(path.join(ws, 'site', 'README.md'), 'utf8')).toBe('# site\n');
  expect(fs.existsSync(path.join(ws, 'site-wiki', '.git'))).toBe(true);
  // Blobless: only the checked-out commit's files cross the network (a full clone of karmax took a user 10 minutes).
  for (const repository of ['site', 'site-wiki'])
    expect(fs.readFileSync(path.join(ws, repository, '.git', 'config'), 'utf8')).toMatch(/partialclonefilter = blob:none/);
  for (const file of f.corpus) expect(fs.readFileSync(path.join(ws, 'site', 'data', file.path)).equals(file.data)).toBe(true);
  const secretFile = path.join(ws, 'site', 'config', 'sa.json');
  expect(fs.readFileSync(secretFile, 'utf8')).toBe('{"key":"x"}');
  expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
  const excluded = fs.readFileSync(path.join(ws, 'site', '.git', 'info', 'exclude'), 'utf8');
  expect(excluded).toContain('/data');
  expect(excluded).toContain('/config/sa.json');
  // Nothing tavya wrote shows up as a change in the repository.
  const status = await f.tavya(path.join(ws, 'site'), ['status', '--json']);
  expect(status.code, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({ repositories: { site: { branch: 'main', uncommitted: 0 } },
    resources: { raw_data: { localChanges: 0, newerOnServer: false } } });

  const run = await f.tavya(path.join(ws, 'site'), ['run', '--', process.execPath, '-e', 'process.stdout.write(process.env.API_KEY ?? "missing")']);
  expect(run.code, run.stderr).toBe(0);
  expect(run.stdout).toBe('s3cret');
  const env = await f.tavya(ws, ['env', '--format', 'shell']);
  expect(env.stdout.trim()).toBe("export API_KEY=s3cret");
  const exitCode = await f.tavya(ws, ['run', '--', process.execPath, '-e', 'process.exit(7)']);
  expect(exitCode.code).toBe(7);

  const setup = await f.tavya(ws, ['setup']);
  expect(setup.code, setup.stderr).toBe(0);
  expect(fs.readFileSync(path.join(ws, 'site', 'installed.txt'), 'utf8').trim()).toBe('installed');

  // A Viewer can clone the code and data, but not read secret values.
  const viewer = await f.tavya(f.laptop, ['clone', f.project.id, 'viewer-ws'], { token: f.viewer });
  expect(viewer.code, viewer.stderr).toBe(0);
  expect(viewer.stderr).toContain('secret files not written');
  expect(fs.existsSync(path.join(f.laptop, 'viewer-ws', 'site', 'config', 'sa.json'))).toBe(false);
  expect((await f.tavya(path.join(f.laptop, 'viewer-ws'), ['run', '--', 'true'], { token: f.viewer })).code).toBe(1);
});

it('clones and pulls an attached repository with no commits yet as an empty checkout on its branch', async () => {
  const f = await fixture();
  // A task just made it (legibench3 #27): GitHub's HEAD is main, unborn; the project reads it on master.
  await gitOrThrow(f.dir, ['init', '-q', '--bare', '-b', 'main', path.join(f.remotes, 'acme', 'code.git')]);
  const repository = await f.store.upsertRepository({ organizationId: f.project.organizationId!, provider: 'github',
    providerId: '3', owner: 'acme', name: 'code', sshUrl: 'git@github.com:acme/code.git', defaultBranch: 'main', private: true });
  await f.store.attachProjectRepository({ projectId: f.project.id, repositoryId: repository.id, baseBranch: 'master' });
  const cloned = await f.tavya(f.laptop, ['clone', f.project.id, 'ws']);
  expect(cloned.code, cloned.stderr).toBe(0);
  const code = path.join(f.laptop, 'ws', 'code');
  expect(fs.readdirSync(code)).toEqual(['.git']);
  expect((await gitOrThrow(code, ['symbolic-ref', 'HEAD'])).trim()).toBe('refs/heads/master');
  const pulled = await f.tavya(path.join(f.laptop, 'ws'), ['pull']);
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(pulled.stderr).not.toMatch(/code: fetch failed/);
  // Its first commit, pushed from the laptop, is the branch the project reads.
  fs.writeFileSync(path.join(code, 'README.md'), '# code\n');
  await gitOrThrow(code, ['add', '-A']);
  await gitOrThrow(code, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first']);
  const pushed = await f.tavya(path.join(f.laptop, 'ws'), ['push', '--json']);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(JSON.parse(pushed.stdout).repositories.code).toBe('pushed');
  expect((await gitOrThrow(path.join(f.remotes, 'acme', 'code.git'), ['show', 'master:README.md']))).toBe('# code');
});

it('pushes commits and data, pulls them into another workspace, and refuses a stale data push unless overwriting', async () => {
  const f = await fixture();
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'one'])).code).toBe(0);
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'two'])).code).toBe(0);
  const one = path.join(f.laptop, 'one'); const two = path.join(f.laptop, 'two');

  fs.writeFileSync(path.join(one, 'site', 'data', 'pages', 'new.txt'), 'from laptop one');
  fs.rmSync(path.join(one, 'site', 'data', 'pages', '0.txt'));
  fs.writeFileSync(path.join(one, 'site', 'CHANGELOG.md'), 'change\n');
  await gitOrThrow(path.join(one, 'site'), ['add', '-A']);
  await gitOrThrow(path.join(one, 'site'), ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'from one']);
  const diff = await f.tavya(one, ['diff']);
  expect(diff.stdout).toContain('+ pages/new.txt');
  expect(diff.stdout).toContain('- pages/0.txt');
  const pushed = await f.tavya(one, ['push', '--json']);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(JSON.parse(pushed.stdout)).toMatchObject({ repositories: { site: 'pushed' }, resources: { raw_data: 'pushed' } });
  const attachment = await f.store.getResourceAttachment(f.data.id);
  const revision = await f.store.getResourceRevision(attachment!.currentRevisionId!);
  expect(revision?.metadata).toMatchObject({ workspace: true });
  expect((await f.tavya(one, ['push', '--json'])).stdout).toContain('{');

  // Laptop two: status sees the newer version; pull brings code and data.
  expect(JSON.parse((await f.tavya(two, ['status', '--json'])).stdout).resources.raw_data.newerOnServer).toBe(true);
  // restic, watched: what each pull runs.
  const log = path.join(f.laptop, 'restic.log');
  const watched = path.join(f.laptop, 'restic-watched');
  fs.writeFileSync(watched, `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(hostResticBinary())} "$@"\n`, { mode: 0o755 });
  const pulled = await f.tavya(two, ['pull', '--json'], { env: { TAVYA_RESTIC: watched } });
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(JSON.parse(pulled.stdout)).toMatchObject({ repositories: { site: 'updated' }, resources: { raw_data: 'pulled' } });
  // Into the folder holding the older version: files whose size and mtime match are not read back
  // and hashed; restic's cache (index, directories) is kept from the clone instead of re-read.
  const restore = fs.readFileSync(log, 'utf8').trim().split('\n').find((line) => line.includes(' restore '))!;
  expect(restore).toContain('--overwrite if-changed');
  expect(restore).toContain(`--cache-dir ${path.join(f.dir, 'cache', 'restic-cache')}`);
  expect(restore).not.toContain('--no-cache');
  expect(fs.readdirSync(path.join(f.dir, 'cache', 'restic-cache')).length).toBeGreaterThan(0);
  // Nothing new: nothing is transferred, and the report says so.
  fs.rmSync(log);
  const again = await f.tavya(two, ['pull'], { env: { TAVYA_RESTIC: watched } });
  expect(again.code, again.stderr).toBe(0);
  expect(fs.existsSync(log)).toBe(false);
  expect(again.stdout.trim()).toBe('Everything is up to date.');
  // Piped, progress is plain lines: a summary per phase, no carriage returns.
  expect(again.stderr).not.toMatch(/\r|\x1b/);
  expect(again.stderr).toMatch(/^Project: .*: 2 repositories, 1 data resource \(.*\) \(\d/m);
  expect(again.stderr).toMatch(/^Repositories: 2 up to date \(\d/m);
  expect(again.stderr).toMatch(/^Data: 1 up to date \(\d/m);
  expect((await f.tavya(two, ['pull', '--quiet'])).stderr).toBe('');
  expect(fs.readFileSync(path.join(two, 'site', 'CHANGELOG.md'), 'utf8')).toBe('change\n');
  expect(files(path.join(two, 'site', 'data'))).toEqual(files(path.join(one, 'site', 'data')));
  expect(fs.existsSync(path.join(two, 'site', 'data', 'pages', '0.txt'))).toBe(false);

  // Two edits from the same version: the second push is refused, then overwrites on request.
  fs.writeFileSync(path.join(one, 'site', 'data', 'pages', 'one.txt'), 'one');
  fs.writeFileSync(path.join(two, 'site', 'data', 'pages', 'two.txt'), 'two');
  expect((await f.tavya(one, ['push'])).code).toBe(0);
  const refused = await f.tavya(two, ['push']);
  expect(refused.code).toBe(4);
  expect(refused.stderr).toContain('changed on the server since you pulled it');
  // Pull will not discard the local edit either.
  const blocked = await f.tavya(two, ['pull', '--json']);
  expect(JSON.parse(blocked.stdout).resources.raw_data).toBe('skipped');
  expect(fs.existsSync(path.join(two, 'site', 'data', 'pages', 'two.txt'))).toBe(true);
  const overwritten = await f.tavya(two, ['push', '--overwrite']);
  expect(overwritten.code, overwritten.stderr).toBe(0);
  expect((await f.tavya(one, ['pull', '--force'])).code).toBe(0);
  expect(fs.existsSync(path.join(one, 'site', 'data', 'pages', 'two.txt'))).toBe(true);
  expect(fs.existsSync(path.join(one, 'site', 'data', 'pages', 'one.txt'))).toBe(false);
});

// The owner, 2026-12-21: a commit made on another computer reached GitHub first, so `git push` was refused and
// tavya printed git's hints (`git pull`), and `tavya pull` only said "diverged; merge or rebase it yourself".
it('push says to pull when GitHub is ahead; pull rebases local commits onto it, or says exactly how when it cannot', async () => {
  const f = await fixture();
  for (const name of ['one', 'two']) expect((await f.tavya(f.laptop, ['clone', f.project.id, name, '--no-resources', '--no-secrets'])).code).toBe(0);
  const one = path.join(f.laptop, 'one', 'site'); const two = path.join(f.laptop, 'two', 'site');
  const commit = async (dir: string, file: string, text: string, message: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    await gitOrThrow(dir, ['add', '-A']);
    await f.commit(dir, ['commit', '-qm', message]);
  };
  const head = async (dir: string) => (await gitOrThrow(dir, ['rev-parse', 'HEAD'])).trim();
  const log = async (dir: string) => (await gitOrThrow(dir, ['log', '--format=%s'])).trim().split('\n');

  await commit(one, 'one.txt', 'one\n', 'from one');
  expect((await f.tavya(path.join(f.laptop, 'one'), ['push', '--no-resources'])).code).toBe(0);
  await commit(two, 'two.txt', 'two\n', 'from two');
  // Uncommitted work beside it: push says the exact command to commit it, from where the person is.
  fs.writeFileSync(path.join(two, 'draft.txt'), 'draft');
  const refused = await f.tavya(path.join(f.laptop, 'two'), ['push', '--no-resources']);
  expect(refused.code).toBe(4);
  expect(refused.stderr).toContain("warning: site: 1 uncommitted change not pushed; to commit them: `git -C site add -A && git -C site commit`");
  expect(refused.stderr).toContain("tavya: site: GitHub has commits you don't have; run `tavya pull`, then `tavya push`.");
  expect(refused.stderr).not.toMatch(/hint:|non-fast-forward|git pull/);

  // Diverged with uncommitted changes: nothing is touched, and the way on is said exactly.
  const before = await head(two);
  const dirtyPull = await f.tavya(path.join(f.laptop, 'two'), ['pull', '--json', '--no-resources', '--no-secrets']);
  expect(dirtyPull.code, dirtyPull.stderr).toBe(0);
  expect(JSON.parse(dirtyPull.stdout).repositories.site).toBe('diverged');
  expect(dirtyPull.stderr).toContain("site: GitHub has commits you don't have, and you have uncommitted changes; commit them, then pull: "
    + '`git -C site add -A && git -C site commit && tavya pull`');
  expect(await head(two)).toBe(before);

  // Clean: pull puts the local commit on top of GitHub's, and push goes through.
  fs.rmSync(path.join(two, 'draft.txt'));
  const pulled = await f.tavya(path.join(f.laptop, 'two'), ['pull', '--json', '--no-resources', '--no-secrets']);
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(JSON.parse(pulled.stdout).repositories.site).toBe('rebased (1 local commit on top)');
  expect((await log(two)).slice(0, 2)).toEqual(['from two', 'from one']);
  expect(fs.readFileSync(path.join(two, 'one.txt'), 'utf8')).toBe('one\n');
  const pushed = await f.tavya(path.join(f.laptop, 'two'), ['push', '--json', '--no-resources']);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(JSON.parse(pushed.stdout).repositories).toEqual({ site: 'pushed', 'site-wiki': 'up to date' });

  // A conflict: the rebase is undone, nothing is left half done, and the commands to resolve it by hand are given.
  await commit(one, 'README.md', '# site from one\n', 'readme one');
  const pulledOne = await f.tavya(path.join(f.laptop, 'one'), ['pull', '--json', '--no-resources', '--no-secrets']);
  expect(JSON.parse(pulledOne.stdout).repositories.site, pulledOne.stderr).toBe('rebased (1 local commit on top)');
  expect((await f.tavya(path.join(f.laptop, 'one'), ['push', '--no-resources'])).code).toBe(0);
  await commit(two, 'README.md', '# site from two\n', 'readme two');
  const mine = await head(two);
  const conflict = await f.tavya(two, ['pull', '--json', '--no-resources', '--no-secrets']);
  expect(conflict.code, conflict.stderr).toBe(0);
  expect(JSON.parse(conflict.stdout).repositories.site).toBe('conflict');
  expect(conflict.stderr).toContain("site: your 1 commit conflict with GitHub's; nothing was changed. To resolve by hand:\n"
    + '  git rebase origin/main\n  # fix the conflicted files, then: git add <files> && git rebase --continue\n  tavya push');
  expect(await head(two)).toBe(mine);
  expect(fs.readFileSync(path.join(two, 'README.md'), 'utf8')).toBe('# site from two\n');
  expect((await gitOrThrow(two, ['status', '--porcelain'])).trim()).toBe('');
  expect(fs.existsSync(path.join(two, '.git', 'rebase-merge'))).toBe(false);

  // Left mid-rebase by hand: pull says how to finish or undo it, and changes nothing.
  await f.commit(two, ['rebase', 'origin/main']).catch(() => undefined);
  expect(fs.existsSync(path.join(two, '.git', 'rebase-merge'))).toBe(true);
  const midway = await f.tavya(two, ['pull', '--json', '--no-resources', '--no-secrets']);
  expect(JSON.parse(midway.stdout).repositories.site).toBe('rebase in progress');
  expect(midway.stderr).toContain('site: a rebase is in progress; finish it (`git rebase --continue`) or undo it (`git rebase --abort`), then `tavya pull`');
}, 60_000);

// An on-demand resource's versions are one snapshot per top-level folder
// (wiki features/resource-storage). A laptop holds all of it: clone restores
// every part, pull makes the folder exactly the version, push is split into
// parts on the server.
it('clones, pulls and pushes an on-demand resource whole, part by part', async () => {
  const f = await fixture();
  await f.store.updateResourceAttachment(f.data.id, { onDemand: true });
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'one'])).code).toBe(0);
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'two'])).code).toBe(0);
  const one = path.join(f.laptop, 'one', 'site', 'data'); const two = path.join(f.laptop, 'two', 'site', 'data');
  for (const file of f.corpus) expect(fs.readFileSync(path.join(one, file.path)).equals(file.data)).toBe(true);
  expect(fs.existsSync(path.join(one, 'big.bin'))).toBe(true);

  fs.mkdirSync(path.join(one, 'ocr'));
  fs.writeFileSync(path.join(one, 'ocr', 'page.txt'), 'ocr');
  fs.rmSync(path.join(one, 'big.bin'));
  fs.rmSync(path.join(one, 'pages', '0.txt'));
  const pushed = await f.tavya(path.join(f.laptop, 'one'), ['push', '--json']);
  expect(pushed.code, pushed.stderr).toBe(0);
  const revision = (await f.store.getResourceRevision((await f.store.getResourceAttachment(f.data.id))!.currentRevisionId!))!;
  expect(Object.keys(JSON.parse(revision.sealedRef).parts).sort()).toEqual(['ocr', 'pages']);

  fs.writeFileSync(path.join(two, 'stray.txt'), 'not in any part');
  const pulled = await f.tavya(path.join(f.laptop, 'two'), ['pull', '--force', '--json']);
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(files(two)).toEqual(files(one));
  expect(fs.existsSync(path.join(two, 'big.bin'))).toBe(false);
  expect(fs.existsSync(path.join(two, 'pages', '0.txt'))).toBe(false);
});

// A project's top-level data (wiki features/project-files) is the workspace's
// root, beside the checkouts and `.tavya`: a push never takes them, and a pull
// (which makes the folder exactly the version) never removes them.
it('pushes and pulls a project’s top-level data without taking or removing the checkouts beside it', async () => {
  const f = await fixture();
  const top = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id, name: 'Files',
    driver: 'volume@1', target: { kind: 'path', path: '.' }, access: 'write', isolation: 'fork', source: { topLevel: true },
    credentialHandles: [], publish: 'review', onDemand: true });
  await f.resources.importFiles(top.id, [{ path: 'notes.md', data: Buffer.from('notes') }, { path: 'plans/q1.md', data: Buffer.from('q1') }]);
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'one'])).code).toBe(0);
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'two'])).code).toBe(0);
  const one = path.join(f.laptop, 'one'); const two = path.join(f.laptop, 'two');
  expect(fs.readFileSync(path.join(one, 'notes.md'), 'utf8')).toBe('notes');
  expect(fs.readFileSync(path.join(one, 'site', 'README.md'), 'utf8')).toBe('# site\n');

  fs.writeFileSync(path.join(one, 'top.md'), 'top');
  fs.writeFileSync(path.join(one, 'site', 'feature.txt'), 'in git');
  fs.writeFileSync(path.join(one, 'site', 'data', 'mine.txt'), 'other data');
  const pushed = await f.tavya(one, ['push', '--json']);
  expect(pushed.code, pushed.stderr).toBe(0);
  const revision = (await f.store.getResourceRevision((await f.store.getResourceAttachment(top.id))!.currentRevisionId!))!;
  expect(Object.keys(JSON.parse(revision.sealedRef).parts).sort()).toEqual(['.', 'plans']);
  const verified = await f.resources.verifyRevision(f.project.id, top.id, revision.id, 0, 1000);
  expect(verified.files.map((file) => file.path).sort()).toEqual(['notes.md', 'plans/q1.md', 'top.md']);

  fs.writeFileSync(path.join(two, 'stray.txt'), 'in no part');
  const pulled = await f.tavya(two, ['pull', '--force', '--json']);
  expect(pulled.code, pulled.stderr).toBe(0);
  expect(fs.readFileSync(path.join(two, 'top.md'), 'utf8')).toBe('top');
  expect(fs.existsSync(path.join(two, 'stray.txt'))).toBe(false);
  for (const kept of ['site/README.md', 'site/.git', 'site-wiki/.git', '.tavya/workspace.json']) expect(fs.existsSync(path.join(two, kept)), kept).toBe(true);
  for (const file of f.corpus) expect(fs.existsSync(path.join(two, 'site', 'data', file.path))).toBe(true);
});

// Size + mtime is the fast check (as rsync's and git's); --force is the content check (rsync --checksum).
it('pull --force compares contents with the version and repairs an edit that kept size and mtime; plain pull trusts them', async () => {
  const f = await fixture();
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'ws'])).code).toBe(0);
  const root = path.join(f.laptop, 'ws');
  const original = f.corpus.find((file) => file.data.length > 0)!;
  const target = path.join(root, 'site', 'data', original.path);
  const before = fs.statSync(target);
  const edited = Buffer.from(original.data.map((byte) => byte ^ 0xff));
  fs.writeFileSync(target, edited);
  // The same millisecond as before (a Date would round through float seconds, sometimes to the one below).
  fs.utimesSync(target, before.atime, (Math.floor(before.mtimeMs) + 0.5) / 1000);
  expect(fs.statSync(target).size).toBe(before.size);

  const plain = await f.tavya(root, ['pull', '--json']);
  expect(plain.code, plain.stderr).toBe(0);
  expect(JSON.parse(plain.stdout).resources.raw_data).toBe('current');
  expect(fs.readFileSync(target).equals(edited)).toBe(true);

  const log = path.join(f.laptop, 'restic.log');
  const watched = path.join(f.laptop, 'restic-watched');
  fs.writeFileSync(watched, `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(hostResticBinary())} "$@"\n`, { mode: 0o755 });
  const forced = await f.tavya(root, ['pull', '--force', '--json'], { env: { TAVYA_RESTIC: watched } });
  expect(forced.code, forced.stderr).toBe(0);
  expect(JSON.parse(forced.stdout).resources.raw_data).toBe('verified');
  expect(fs.readFileSync(target).equals(original.data)).toBe(true);
  expect(fs.statSync(path.join(root, 'site', 'data', 'big.bin')).size).toBe(2 * 1024 * 1024);
  expect(fs.readFileSync(log, 'utf8')).toContain('--overwrite always');
  // Repaired, the folder is current again: the next plain pull has nothing to do.
  expect(JSON.parse((await f.tavya(root, ['pull', '--json'])).stdout).resources.raw_data).toBe('current');
});

it('counts what every resource pulled at once already had in place', async () => {
  const f = await fixture();
  const notes = await f.store.createResourceAttachment({ organizationId: f.project.organizationId!, projectId: f.project.id,
    name: 'notes', driver: 'volume@1', target: { kind: 'path', path: 'notes' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' });
  await f.resources.importFiles(notes.id, [{ path: 'scan.bin', data: Buffer.alloc(1_000_000, 7) }]);
  expect((await f.tavya(f.laptop, ['clone', f.project.id, 'one'])).code).toBe(0);
  const root = path.join(f.laptop, 'one');
  // The server has newer versions of both, holding the same files: each restore finds everything in place.
  const state = path.join(root, '.tavya', 'workspace.json');
  const workspace = JSON.parse(fs.readFileSync(state, 'utf8'));
  for (const resource of Object.values(workspace.resources) as Array<{ revisionId?: string }>) resource.revisionId = 'revision_older';
  fs.writeFileSync(state, JSON.stringify(workspace));
  const pulled = await f.tavya(root, ['pull']);
  expect(pulled.code, pulled.stderr).toBe(0);
  // raw_data is 2.1 MB and notes 1.0 MB: both restores ran side by side and both count.
  expect(pulled.stderr).toMatch(/^Data: 3\.1 MB, 14 files \(3\.1 MB of it already here\); 2 pulled \(/m);
});

it('resolves a renamed organization\'s old slug in references and console URLs', async () => {
  const responses: Record<string, unknown> = {
    '/api/organizations': [{ id: 'org_a', name: 'Acme Labs', slug: 'acme-labs', previousSlugs: ['acme'] }],
    '/api/projects': [{ id: 'proj_s', name: 'Site', organizationId: 'org_a' }],
  };
  const api = { get: async (path: string) => responses[path] } as unknown as Api;
  for (const ref of ['acme/site', 'acme-labs/site', 'https://tavya.io/acme/site'])
    expect((await resolveTarget(api, ref)).organization?.id, ref).toBe('org_a');
  await expect(resolveTarget(api, 'acmes/site')).rejects.toThrow(/no organization "acmes"/);
});

it('parses console URLs and short references', () => {
  expect(parseRef('https://tavya.io/acme/site-builder/tasks/12')).toEqual({ server: 'https://tavya.io', organization: 'acme', project: 'site-builder', task: '12' });
  expect(parseRef('https://tavya.io/acme/site-builder')).toEqual({ server: 'https://tavya.io', organization: 'acme', project: 'site-builder' });
  expect(parseRef('acme/site#3')).toEqual({ organization: 'acme', project: 'site', task: '3' });
  expect(parseRef('site#3')).toEqual({ project: 'site', task: '3' });
  expect(parseRef('#3')).toEqual({ task: '3' });
  expect(parseRef('task_abc')).toEqual({ task: 'task_abc' });
  expect(parseRef('proj_x')).toEqual({ project: 'proj_x' });
});

it('suggests the SSH host alias of the account that can read the repository when GitHub refuses the default key', async () => {
  const f = await fixture();
  // A laptop whose github.com key belongs to another account; acme's key sits behind an alias.
  const home = path.join(f.dir, 'home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Host github.com\n  IdentityFile ~/.ssh/id_manyu\n\nHost acme.github.com\n  HostName github.com\n  IdentityFile ~/.ssh/id_acme\n');
  // GitHub over SSH: only the alias's key can read acme's repositories.
  const ssh = path.join(f.dir, 'github-ssh.sh');
  fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\ncase "$*" in *git@acme.github.com*) cd '${f.remotes}' && exec sh -c "$last";; esac\n`
    + 'echo "ERROR: Repository not found." >&2\nexit 1\n', { mode: 0o755 });
  const gitconfig = path.join(f.dir, 'gitconfig-ssh');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Laptop\n\temail = laptop@example.com\n');
  const env = { HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_SSH_COMMAND: ssh };
  const refused = await f.tavya(f.laptop, ['clone', f.project.id, 'ws'], { env });
  expect(refused.code).not.toBe(0);
  const suggestion = 'git config --global url."git@acme.github.com:acme/".insteadOf "git@github.com:acme/"';
  expect(refused.stderr).toContain(suggestion);

  // Running the suggestion is all it takes.
  await gitOrThrow(f.laptop, ['config', '--file', gitconfig, 'url.git@acme.github.com:acme/.insteadOf', 'git@github.com:acme/']);
  const cloned = await f.tavya(f.laptop, ['clone', f.project.id, 'ws2'], { env });
  expect(cloned.code, cloned.stderr).toBe(0);
  expect(fs.readFileSync(path.join(f.laptop, 'ws2', 'site', 'README.md'), 'utf8')).toBe('# site\n');
});

it('reads github.com host aliases from an OpenSSH config', () => {
  expect(githubSshAliases([
    '# personal', 'Host github.com', '  IdentityFile ~/.ssh/id_a',
    'Host srajma.github.com gh-srajma', '  HostName github.com', '  User git',
    'Host *.internal', '  HostName github.com',
    'Host Work', '  hostname = "GitHub.com"',
    'Host gitlab', '  HostName gitlab.com',
    'Match host other', '  HostName github.com',
  ].join('\n'))).toEqual(['srajma.github.com', 'gh-srajma', 'Work']);
  expect(githubSshAliases('')).toEqual([]);
});

it("shows git's newest progress record", () => {
  expect(latestGitProgress(["Cloning into 'karmax'...", 'remote: Enumerating objects: 34594, done.',
    'remote: Compressing objects:  12% (900/7500)', 'Receiving objects:  45% (15567/34594), 12.30 MiB | 1.20 MiB/s']))
    .toBe('Receiving objects:  45% (15567/34594), 12.30 MiB | 1.20 MiB/s');
  expect(latestGitProgress(['remote: Counting objects:  50% (3/6)', "warning: redirecting to https://github.com/x/"]))
    .toBe('Counting objects:  50% (3/6)');
  expect(latestGitProgress(["Cloning into 'karmax'...", 'fatal: early EOF', ''])).toBeUndefined();
});

it('refuses a CLI older than the server speaks to; other clients and current CLIs pass', async () => {
  const f = await fixture();
  const meta = (agent: string) => fetch(`${f.server.url}/api/meta`, { headers: { 'user-agent': agent } });
  const old = await meta('tavya-cli/0.9.9');
  expect(old.status).toBe(426);
  expect(((await old.json()) as { error: string }).error).toBe(`tavya 0.9.9 is too old for this server, which needs ${MIN_CLI_VERSION} or newer`);
  for (const agent of [`tavya-cli/${VERSION}`, `tavya-cli/${MIN_CLI_VERSION}`, 'node', 'Mozilla/5.0'])
    expect((await meta(agent)).status, agent).toBe(200);
  // The CLI sends its version on every call (here it is current, so it is served).
  const served = await f.tavya(f.laptop, ['api', 'GET', '/api/meta']);
  expect(served.code, served.stderr).toBe(0);
  expect(JSON.parse(served.stdout).cli).toEqual({ minVersion: MIN_CLI_VERSION });
});
