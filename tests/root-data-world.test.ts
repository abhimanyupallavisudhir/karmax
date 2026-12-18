import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { otherPlaces } from '../src/world/resource-on-demand.js';
import { nestsCheckouts } from '../src/world/data-disk.js';
import { storedRef } from '../src/world/restic-engine.js';
import { ensureIdentity, git, gitOrThrow } from '../src/world/git.js';
import type { World, WorldSpec } from '../src/world/types.js';
import type { ResourceRevision } from '../src/domain/types.js';

// A project's top-level data (wiki features/project-files) is a resource at
// the root of its worlds, where the repository checkouts, other data and
// tavya's own `.karmax-injection` also live. Its saves, merges and
// `tavya-data` must never take those: before this, the first upload at a
// project's top level made every later task save its working trees (and
// node_modules) into data. And a project whose top level holds files nests
// even a lone checkout, so no repository file is ever saved into that data.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function repository(dir: string, name: string, files: Record<string, string>): Promise<string> {
  const repo = path.join(dir, name); fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); }
  await git(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

/** A project with `repositories`, Files' top-level data holding `top`, and other data at `raw` and `plans/archive`. */
async function fixture(repositories: number, top: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-root-world-'));
  const repos: string[] = [];
  for (let i = 0; i < repositories; i++) repos.push(await repository(dir, ['site', 'docs'][i]!, { 'README.md': `repo ${i}\n` }));
  const store = await Store.create(':memory:');
  const project = await store.createProject('Drive', { repos });
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(new LocalObjectStore(path.join(dir, 'objects')), broker), broker);
  const attach = (name: string, target: string, options: { topLevel?: boolean; onDemand?: boolean }) => store.createResourceAttachment({
    organizationId: project.organizationId!, projectId: project.id, name, driver: 'volume@1', target: { kind: 'path', path: target },
    access: 'write', isolation: 'fork', source: options.topLevel ? { topLevel: true } : {}, credentialHandles: [], publish: 'review',
    ...(options.onDemand ? { onDemand: true } : {}) });
  const data = await attach('Files', '.', { topLevel: true, onDemand: true });
  const first = await resources.importFiles(data.id, Object.entries(top).map(([file, text]) => ({ path: file, data: Buffer.from(text) })));
  const raw = await attach('raw', 'raw', {});
  await resources.importFiles(raw.id, [{ path: 'x.csv', data: Buffer.from('1,2\n') }]);
  const archive = await attach('archive', 'plans/archive', {});
  await resources.importFiles(archive.id, [{ path: 'old.md', data: Buffer.from('old plan') }]);
  const opened: World[] = [];
  cleanups.push(async () => {
    for (const world of opened) {
      await resources.release(world.handle).catch(() => undefined);
      spawnSync('chmod', ['-R', 'u+w', world.handle.root]);
      await world.destroy().catch(() => undefined);
    }
    await store.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  const task = async (title: string, layout?: WorldSpec['layout']) => {
    const record = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title } });
    const world = await worlds.create('worktree', { taskId: record.id, base: 'main', ...(repos.length === 1 ? { repo: repos[0] } : repos.length ? { repos } : {}),
      ...(layout ? { layout } : {}) });
    opened.push(world);
    world.handle = await resources.materialize(project.id, record.id, world, 1);
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    return { task: record, world };
  };
  const write = (world: World, file: string, text: string) => {
    const at = path.join(world.handle.root, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
  };
  // Not spawnSync: its restic reaches the repository server in this very process.
  const tool = (world: World, ...args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(path.join(world.handle.root, '.karmax-injection/bin/tavya-data'), args, { cwd: world.handle.root });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  /** Every file of a version of the top-level data. */
  const files = async (revision: ResourceRevision) => {
    const verified = await resources.verifyRevision(project.id, data.id, revision.id, 0, 1000);
    expect(verified.status).toBe('complete');
    return verified.files.map((file) => file.path).sort();
  };
  const parts = (revision: ResourceRevision) => Object.keys(storedRef(revision).parts ?? {}).sort();
  const saved = async (world: World) => {
    const parked = (await resources.checkpoint(world.handle)).find((entry) => entry.attachmentId === data.id);
    return (await store.getResourceRevision(parked!.revisionId))!;
  };
  const current = async () => (await store.getResourceRevision((await store.getResourceAttachment(data.id))!.currentRevisionId!))!;
  const publish = async (taskId: string, review: string) => {
    await resources.beginReview(taskId, review);
    await resources.settleReview(taskId, { keepOwn: false });
  };
  return { store, project, resources, data, first, task, write, tool, files, parts, saved, current, publish };
}

describe('a project’s top-level data in its worlds', () => {
  it('knows which places in its folder are not its own', () => {
    const places = ['.karmax-injection', 'site', 'docs', 'raw', 'plans/archive', 'docs/deep/data', '.env'];
    expect(otherPlaces('.', places)).toEqual({ names: ['.env', '.karmax-injection', 'docs', 'raw', 'site'], inside: ['plans/archive'] });
    expect(otherPlaces('plans', places)).toEqual({ names: ['archive'], inside: [] });
    expect(otherPlaces('raw', places)).toEqual({ names: [], inside: [] });
    // A resource inside a checkout (a one-repository world's root) is not "holding" that checkout.
    expect(otherPlaces('.', ['', 'data'])).toEqual({ names: ['data'], inside: [] });
  });

  it('with two repositories: a save holds only its own files, never a checkout, tavya’s folder or other data', async () => {
    const f = await fixture(2, { 'notes.md': 'notes', 'plans/q1.md': 'q1' });
    const { task, world } = await f.task('Writer');
    const root = world.handle.root;
    expect(fs.readdirSync(root).sort()).toEqual(expect.arrayContaining(['.karmax-injection', 'docs', 'plans', 'raw', 'site']));
    // The agent changes a repository and the top level, without fetching anything first.
    f.write(world, 'site/feature.txt', 'in git');
    f.write(world, 'site/node_modules/dep/index.js', 'ignored by git, still the repository’s');
    f.write(world, 'notes-2.md', 'top-level file');
    f.write(world, 'plans/q2.md', 'q2');
    f.write(world, 'raw/y.csv', 'other data');
    // `tavya-data` sees the top-level data's own parts, and never a checkout as one of them.
    const listed = await f.tool(world, 'ls');
    expect(listed.code).toBe(0);
    expect(listed.stdout).not.toMatch(/site\/|docs\/|karmax-injection/);
    expect((await f.tool(world, 'get', 'site')).stderr).toMatch(/is not in on-demand data/);

    const version = await f.saved(world);
    expect(f.parts(version)).toEqual(['.', 'plans']);
    expect(await f.files(version)).toEqual(['notes-2.md', 'notes.md', 'plans/q1.md', 'plans/q2.md']);
    // The repository's change is Git's, as before.
    expect(spawnSync('git', ['status', '--porcelain'], { cwd: path.join(root, 'site'), encoding: 'utf8' }).stdout).toMatch(/feature\.txt/);
    // Dropping a part leaves the data inside it that is not its own.
    expect((await f.tool(world, 'drop', 'plans')).code).toBe(0);
    expect(fs.readFileSync(path.join(root, 'plans/archive/old.md'), 'utf8')).toBe('old plan');
    expect(fs.existsSync(path.join(root, 'plans/q2.md'))).toBe(false);

    await f.publish(task.id, 'writer');
    expect(await f.files(await f.current())).toEqual(['notes-2.md', 'notes.md', 'plans/q1.md', 'plans/q2.md']);
  }, 240_000);

  it('merges a newer version into a world without taking a checkout', async () => {
    const f = await fixture(2, { 'notes.md': 'notes' });
    const one = await f.task('One');
    const two = await f.task('Two');
    f.write(one.world, 'one.md', 'one');
    f.write(two.world, 'two.md', 'two');
    f.write(two.world, 'docs/guide.md', 'repository file');
    await f.publish(one.task.id, 'one');
    await f.publish(two.task.id, 'two');
    expect(await f.files(await f.current())).toEqual(['notes.md', 'one.md', 'two.md']);
  }, 240_000);

  it('with no repository: a save holds only the data’s own files', async () => {
    const f = await fixture(0, { 'notes.md': 'notes' });
    const { world } = await f.task('Writer');
    f.write(world, 'report.md', 'report');
    const version = await f.saved(world);
    expect(f.parts(version)).toEqual(['.']);
    expect(await f.files(version)).toEqual(['notes.md', 'report.md']);
  }, 240_000);

  it('gaining a first repository nests it: no repository file is ever saved into the top-level data', async () => {
    const f = await fixture(1, { 'notes.md': 'notes' });
    // Files' top-level data makes the project's worlds nest their one checkout; data made in Settings does not.
    expect(await nestsCheckouts(f.store, f.project.id)).toBe(true);
    const other = await f.store.createProject('Elsewhere', {});
    await f.store.createResourceAttachment({ organizationId: other.organizationId!, projectId: other.id, name: 'root', driver: 'volume@1',
      target: { kind: 'path', path: '.' }, access: 'write', isolation: 'fork', source: {}, credentialHandles: [], publish: 'review', onDemand: true });
    expect(await nestsCheckouts(f.store, other.id)).toBe(false);

    const nested = await f.task('Nested', 'nested');
    expect(nested.world.handle.repos?.[0]?.root).toBe(path.join(nested.world.handle.root, 'site'));
    f.write(nested.world, 'site/feature.txt', 'in git');
    f.write(nested.world, 'top.md', 'top');
    const version = await f.saved(nested.world);
    expect(await f.files(version)).toEqual(['notes.md', 'top.md']);

    // A world whose root is the checkout (made before the data existed) never gets that data.
    const flat = await f.task('Flat');
    expect(flat.world.handle.repos?.[0]?.root ?? flat.world.handle.root).toBe(flat.world.handle.root);
    expect(fs.existsSync(path.join(flat.world.handle.root, '.karmax-injection/data', f.data.id))).toBe(false);
    expect((await f.store.listResourceLeases(flat.world.handle.id, 1)).some((lease) => lease.attachmentId === f.data.id)).toBe(false);
    const warnings = await f.store.eventsOfType(flat.task.id, 'world.warning');
    expect(warnings.some((event) => /top-level files/.test(String((event.payload as { warning?: string }).warning)))).toBe(true);
    expect(await f.resources.checkpoint(flat.world.handle)).not.toContainEqual(expect.objectContaining({ attachmentId: f.data.id }));
  }, 240_000);
});
