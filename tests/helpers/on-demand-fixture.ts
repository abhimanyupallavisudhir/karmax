import { expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/store/db.js';
import { LocalObjectStore } from '../../src/store/objects.js';
import { Vault } from '../../src/autonomy/vault.js';
import { CredentialBroker } from '../../src/autonomy/broker.js';
import { WorldRegistry } from '../../src/world/registry.js';
import { WorktreeProvider } from '../../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../../src/world/resources.js';
import { storedRef } from '../../src/world/restic-engine.js';
import { ensureIdentity, git, gitOrThrow } from '../../src/world/git.js';
import type { World } from '../../src/world/types.js';
import type { ResourceRevision } from '../../src/domain/types.js';

// A project with one data resource (`resources/raw_data`) saved as restic
// snapshots, worktree worlds materialized from it, and `tavya-data` run as an
// agent runs it: the fixture of the on-demand and task-data tests.

const cleanups: Array<() => Promise<void>> = [];
/** Run after each test (`afterEach(cleanup)`): releases worlds, closes the store, removes the files. */
export async function cleanup(): Promise<void> { while (cleanups.length) await cleanups.pop()!(); }

export const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
export const RESOURCE = 'resources/raw_data';

export async function fixture(initial: Record<string, string>, options: { onDemand?: boolean; access?: 'read' | 'write' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-on-demand-'));
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']); await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'resources/\n');
  await git(repo, ['add', '-A']); await gitOrThrow(repo, ['commit', '-q', '-m', 'init']);
  const store = await Store.create(':memory:');
  const project = await store.createProject('Corpus', { repos: [repo] });
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  const resources = new ProjectResourceService(store, worlds,
    new ObjectSnapshotEngine(new LocalObjectStore(path.join(dir, 'objects')), broker), broker);
  const data = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
    name: 'raw_data', driver: 'volume@1', target: { kind: 'path', path: RESOURCE }, access: options.access ?? 'write',
    isolation: 'fork', source: {}, credentialHandles: [], publish: options.access === 'read' ? 'discard' : 'review',
    onDemand: options.onDemand ?? true });
  const first = await resources.importFiles(data.id, Object.entries(initial).map(([file, text]) => ({ path: file, data: Buffer.from(text) })));
  const opened: World[] = [];
  cleanups.push(async () => {
    for (const world of opened) {
      await resources.release(world.handle).catch(() => undefined);
      spawnSync('chmod', ['-R', 'u+w', world.handle.root]);
      await world.destroy().catch(() => undefined);
    }
    await store.close(); fs.rmSync(dir, { recursive: true, force: true });
  });

  const worldFor = async (taskId: string, revisions: Record<string, string> = {}, generation = 1,
    options?: Parameters<ProjectResourceService['materialize']>[5]) => {
    const world = await worlds.create('worktree', { taskId, repo, base: 'main' });
    world.handle = await resources.materialize(project.id, taskId, world, generation, revisions, options);
    world.handle = (await store.registerWorld(world.handle, project.id)) as typeof world.handle;
    opened.push(world);
    return world;
  };
  const task = async (title: string, revisions: Record<string, string> = {}, parentTaskId?: string, params: Record<string, unknown> = {}) => {
    const record = await store.createTask({ projectId: project.id, title, workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: title, ...params }, ...(parentTaskId ? { parentTaskId } : {}) });
    return { task: record, world: await worldFor(record.id, revisions) };
  };
  const subTask = async (title: string, parent: { task: { id: string }; world: World }, params: Record<string, unknown> = {}) =>
    task(title, await resources.snapshotForks(parent.world.handle), parent.task.id, params);
  const at = (world: World, file = '') => path.join(world.handle.root, RESOURCE, file);
  const write = (world: World, file: string, text: string) => {
    fs.mkdirSync(path.dirname(at(world, file)), { recursive: true });
    fs.writeFileSync(at(world, file), text);
  };
  const remove = (world: World, file: string) => fs.rmSync(at(world, file), { recursive: true });
  const inWorld = (world: World) => {
    const out: Record<string, string> = {};
    const walk = (current: string) => {
      if (!fs.existsSync(current)) return;
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full); else out[path.relative(at(world), full)] = fs.readFileSync(full, 'utf8');
      }
    };
    walk(at(world));
    return out;
  };
  /** `tavya-data` as the agent runs it, from the working directory. */
  // Not spawnSync: its restic reaches the repository server in this very process.
  const tool = (world: World, ...args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(path.join(world.handle.root, '.karmax-injection/bin/tavya-data'), args, { cwd: world.handle.root });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const current = async () => (await store.getResourceRevision((await store.getResourceAttachment(data.id))!.currentRevisionId!))!;
  /** Every file of a version and its SHA-256, read back from storage. */
  const version = async (revision: ResourceRevision) => {
    const verified = await resources.verifyRevision(project.id, data.id, revision.id, 0, 1000);
    expect(verified.status).toBe('complete');
    return Object.fromEntries(verified.files.map((file) => [file.path, file.sha256]));
  };
  const hashed = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([file, text]) => [file, sha(text)]));
  const publish = async (taskId: string, review: string, keepOwn = false) => {
    await resources.beginReview(taskId, review);
    await resources.settleReview(taskId, { keepOwn });
  };
  const lease = async (world: World) => (await store.listResourceLeases(world.handle.id, world.handle.generation ?? 1))
    .find((candidate) => candidate.attachmentId === data.id && candidate.state === 'active')!;
  const parts = (revision: ResourceRevision) => storedRef(revision).parts!;
  return { store, resources, worlds, project, data, first, task, subTask, worldFor, write, remove, inWorld, tool, current, version,
    hashed, publish, lease, parts, at };
}

