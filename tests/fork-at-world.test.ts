import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { WorldCheckpointService } from '../src/world/checkpoint.js';
import { gitOrThrow, ensureIdentity } from '../src/world/git.js';
import { forkWorldSource, type ForkFiles, type ForkWorldSource } from '../src/world/fork.js';
import { forkFilesFor, sourceConversation } from '../src/world/fork-files.js';
import { forkCut } from '../src/domain/forks.js';
import { saveTurnEnd, turnCommits } from '../src/agent/fork-at.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import type { World, WorldHandle } from '../src/world/types.js';

/** A fork at a message starts its world from the files of that point: real
 * Git, worktrees and checkpoints, from choosing the files to reading them. */
const T = Date.now() - 3_600_000;
let dir: string, store: Store, worlds: WorldRegistry, repo: string, source: World;
let core: ReturnType<typeof makeCoreActivities>, checkpoints: WorldCheckpointService;
let projectId: string, sourceId: string;
let created: WorldHandle[];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-fork-at-world-'));
  created = [];
  store = await Store.create(':memory:');
  worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
  await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'main');
  await gitOrThrow(repo, ['add', '.']);
  await gitOrThrow(repo, ['commit', '-qm', 'initial']);
  const project = await store.createProject('Fork', { repos: [repo], defaultBase: 'main' });
  projectId = project.id;
  const task = await store.createTask({ projectId, title: 'Source', workflow: 'software-dev', workflowVersion: '1.27.0', params: { prompt: 'x' } });
  sourceId = task.id;
  const reply = (id: string, at: number) => ({ id, role: 'agent', text: id, ts: T + at, sourceActivity: { turnId: `t-${id}`, id, attempt: 1 } });
  await store.saveView(sourceId, { taskId: sourceId, stage: 'review', status: 'waiting', state: {}, actions: [], messages: [
    { id: 'm0', role: 'user', text: 'm0', ts: T }, reply('a1', 1_000),
    { id: 'u2', role: 'user', text: 'u2', ts: T + 2_000 }, reply('a3', 3_000)] } as any);
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  checkpoints = new WorldCheckpointService(store, worlds, new LocalObjectStore(path.join(dir, 'objects')), broker);
  source = await worlds.create('worktree', { taskId: sourceId, repo, base: 'main', target: 'main' });
  source.handle.meta = { ...source.handle.meta, projectId };
  source.handle = await store.registerWorld(source.handle, projectId) as WorldHandle;
  core = makeCoreActivities({ store, worlds, adapters: new Map(), checkpoints,
    profiles: new ProfileResolver(store, 'mock'), contentDir: path.join(dir, 'content') });
});
afterEach(async () => {
  for (const handle of created) await (await worlds.open(handle)).destroy().catch(() => undefined);
  await source.destroy().catch(() => undefined);
  await store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const commit = async (text: string) => {
  await source.writeFile('file.txt', text);
  await source.exec('git', ['commit', '-qam', text]);
};
const turn = async (id: string, start: number, end: number) => {
  await store.appendEvent({ type: 'turn.prompt', taskId: sourceId, ts: T + start, payload: { role: 'do' } });
  const commits = await turnCommits(source);
  await saveTurnEnd(store, sourceId, 'do', `t-${id}`, { provider: 'mock', session: 's', endedAt: T + end, ...(commits ? { commits } : {}) });
  return commits;
};
const filesAt = async (at: string) => {
  const { messages, agent } = await sourceConversation(store, sourceId, 'do');
  return (await forkFilesFor(store, { taskId: sourceId, participant: 'do', landed: false }, forkCut(messages, at, agent)!))!;
};
async function fork(at: string, files: ForkFiles) {
  const plan: ForkWorldSource = { ...forkWorldSource((await store.getTask(sourceId))!, source.handle)!, point: { role: 'do', at }, files };
  const task = await store.createTask({ projectId, title: 'Fork', workflow: 'software-dev', workflowVersion: '1.27.0',
    params: { prompt: 'x', base: plan.base, _forkWorld: plan } as any });
  const handle = await core.createWorld({ taskId: task.id, projectId, repo, base: plan.base, target: 'main', kind: 'worktree' });
  created.push(handle);
  const root = handle.repos?.find((each) => each.role !== 'project-wiki')?.root ?? handle.root;
  const warnings = (await store.eventsOfType(task.id, 'world.warning')).map((event) => String((event.payload as any).warning));
  return { read: (name: string) => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : undefined, warnings };
}

describe('the world of a fork at a message', () => {
  it("has the turn's checkpoint: its commits and its uncommitted files, not later ones", async () => {
    await commit('first turn');
    await source.writeFile('draft.txt', 'uncommitted then');
    await turn('a1', 500, 900);
    const then = await checkpoints.checkpoint(source.handle, { scrubSecrets: false });
    await source.writeFile('draft.txt', 'changed later');
    await commit('second turn');
    await store.appendEvent({ type: 'turn.prompt', taskId: sourceId, ts: Date.now() + 1_000, payload: { role: 'do' } });
    await checkpoints.checkpoint(source.handle, { scrubSecrets: false });
    const files = await filesAt('a1');
    expect(files).toMatchObject({ kind: 'checkpoint', checkpointId: then.id, exact: true });
    const world = await fork('a1', files);
    expect(world.read('file.txt')).toBe('first turn');
    expect(world.read('draft.txt')).toBe('uncommitted then');
  });

  it("has the turn's commits when no checkpoint of it is kept", async () => {
    await commit('first turn');
    expect(await turn('a1', 500, 900)).toEqual([expect.objectContaining({ sha: expect.stringMatching(/^[0-9a-f]{40}$/) })]);
    await commit('second turn');
    await source.writeFile('later.txt', 'later');
    // It left something uncommitted: its commits are not all there was.
    expect(await turn('a3', 2_500, 2_900)).toBeUndefined();
    const files = await filesAt('a1');
    expect(files).toMatchObject({ kind: 'commits', exact: true });
    const world = await fork('a1', files);
    expect(world.read('file.txt')).toBe('first turn');
    expect(world.read('later.txt')).toBeUndefined();
    expect(world.warnings).toEqual([]);
  });

  it('says so when a commit can no longer be had', async () => {
    await commit('first turn');
    const world = await fork('a1', { kind: 'commits', at: T, exact: true,
      commits: [{ source: repo, name: 'repo', sha: 'f'.repeat(40) }] });
    expect(world.warnings.join()).toMatch(/not as it was at the message .* commit ffffffffffff is no longer available/);
  });

  it("looks again at the source's files when it starts: those it meant, or it says they are later", async () => {
    await commit('both turns');
    await source.writeFile('open.txt', 'uncommitted');
    await turn('a3', 2_500, 2_900);
    const now = await filesAt('a3');
    expect(now).toEqual({ kind: 'now', exact: true });

    // The source parks before it works on: that checkpoint is the point.
    await checkpoints.checkpoint(source.handle, { scrubSecrets: false });
    await store.appendEvent({ type: 'turn.prompt', taskId: sourceId, ts: Date.now() + 1_000, payload: { role: 'do' } });
    await source.writeFile('open.txt', 'worked on');
    const kept = await fork('a3', now);
    expect(kept.read('open.txt')).toBe('uncommitted');
    expect(kept.warnings).toEqual([]);

    // It works on first, and nothing of the point is kept.
    await store.db.prepare('DELETE FROM world_checkpoints').run();
    await store.updateWorldMeta(source.handle, { cleanCheckpoint: null });
    const late = await fork('a3', now);
    expect(late.read('open.txt')).toBe('worked on');
    expect(late.warnings.join()).toMatch(/files are from after the message/);
  });
});
