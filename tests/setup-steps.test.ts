// A task's setup in its conversation (wiki features/setup-steps): each time
// tavya makes a task's computer, or restores one, its phases are recorded as
// they happen, as steps of a turn of their own (src/world/setup-log.ts).
// pramana#231 (2026-12-05): setup copied 207 GB in, a setup command failed
// with "No space left on device", and the conversation showed only errors.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../src/world/resources.js';
import { LocalObjectStore } from '../src/store/objects.js';
import { ProjectEnvironment } from '../src/store/project-environment.js';
import { WorldCheckpointService } from '../src/world/checkpoint.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { handleRef, recordSecretRefs } from '../src/autonomy/task-secrets.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';
import { indexTaskHistory, searchTaskHistory } from '../src/store/task-history.js';
import { SecretScrubber } from '../src/agent/activity.js';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { legacyRevision } from './helpers/legacy-resources.js';
import { storeBackends } from './helpers/store-backends.js';
import {
  SETUP_OUTPUT_LINES, SETUP_ROLE, SetupLog, failureLine, finishSetupLog, machineWaitLine, openSetupLog, outputTail, setupCommand, setupPhase,
  setupWait, withSetupLog,
} from '../src/world/setup-log.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const tmp = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `karmax-setup-${name}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** What a setup recorded, step by step: each step's events folded as the console folds them. */
function stepsOf(events: Array<{ type: string; payload: any }>) {
  const setup = events.filter((event) => event.type === 'agent.activity' && event.payload.role === SETUP_ROLE).map((event) => event.payload);
  const runs = [...new Set(setup.map((step) => step.turnId))];
  return runs.map((turnId) => {
    const steps = new Map<string, any>();
    for (const step of setup.filter((entry) => entry.turnId === turnId)) steps.set(step.id, { ...steps.get(step.id), ...step });
    const all = [...steps.values()];
    return { turnId, head: all.find((step) => step.kind === 'setup'), phases: all.filter((step) => step.kind !== 'setup') };
  });
}

const PIP_OUTPUT = [
  'Collecting torch==2.5.1',
  ...Array.from({ length: 30 }, (_, i) => `  Downloading part-${i}.whl (120 MB)`),
  'ERROR: Could not install packages due to an OSError: [Errno 28] No space left on device',
].join('\n');

describe('the setup log', () => {
  it('records a run as one turn: its start, each phase in order, and how it ended', async () => {
    const written: any[] = [];
    let now = 1_000;
    const log = new SetupLog({ record: async (payload) => { written.push(payload); }, now: () => now });
    await log.begin();
    await log.phase('pick', 'Picking a computer', 'Hetzner · 8 CPU · 32 GB · 217 GB disk · $0.12/h');
    now += 5_000;
    await log.phase('start', 'Starting the computer');
    await log.phase('data', 'Restoring project data', '207 GB');
    now += 20_000;
    await log.progress('120 GB of 207 GB');
    now += 1_000;
    await log.progress('121 GB of 207 GB'); // within the throttle: not written
    await log.end();
    expect(new Set(written.map((step) => step.turnId)).size).toBe(1);
    expect(written.every((step) => step.role === SETUP_ROLE && step.attempt === 1)).toBe(true);
    expect(written.map((step) => `${step.id}:${step.phase}`)).toEqual([
      'setup:started', '1-pick:started', '1-pick:completed', '2-start:started', '2-start:completed',
      '3-data:started', '3-data:updated', '3-data:completed', 'setup:completed']);
    expect(written.find((step) => step.id === '3-data' && step.phase === 'updated').detail).toBe('120 GB of 207 GB');
    // The last detail it had stays with it.
    expect(written.find((step) => step.id === '3-data' && step.phase === 'completed').detail).toBe('121 GB of 207 GB');
    expect(written.at(-1)).toMatchObject({ kind: 'setup', title: 'Setting up computer' });
    expect(written.at(-1).detail).toBeUndefined();
  });

  it('fails a command with its cause and its last lines, and names it when the run ends', async () => {
    const written: any[] = [];
    const log = new SetupLog({ record: async (payload) => { written.push(payload); } });
    await withSetupLog(log, async () => {
      await log.begin();
      await setupCommand('pip install -r requirements.txt', async () => ({ code: 1, stdout: PIP_OUTPUT, stderr: '' }));
    });
    await log.end(new Error('the agent could not start: write /home/user/.cache: No space left on device'));
    const [run] = stepsOf(written.map((payload) => ({ type: 'agent.activity', payload })));
    const command = run!.phases[0];
    expect(command).toMatchObject({ kind: 'command', phase: 'failed', title: 'pip install -r requirements.txt' });
    const [cause, , ...output] = command.detail.split('\n');
    expect(cause).toBe('no space left on device');
    expect(output).toHaveLength(SETUP_OUTPUT_LINES);
    expect(output.at(-1)).toContain('[Errno 28] No space left on device');
    expect(run!.head).toMatchObject({ phase: 'failed', detail: 'pip install -r requirements.txt — no space left on device' });
  });

  it('says what an unknown failure printed last, an error its first line, and cleans up a progress bar', () => {
    expect(failureLine('step 1\nstep 2\nnpm ERR! missing script: build\n', 1)).toBe('npm ERR! missing script: build');
    expect(failureLine('fatal: could not read from remote\nmore')).toBe('could not read from remote');
    expect(failureLine('', 137)).toBe('exit code 137');
    expect(outputTail('\u001b[32m 10%\r 50%\r100%\u001b[0m\ndone\n\n')).toBe('100%\ndone');
  });

  it('never fails setup when a write fails', async () => {
    const log = new SetupLog({ record: async () => { throw new Error('database is gone'); } });
    await log.begin();
    await log.phase('pick', 'Picking a computer');
    await expect(log.end()).resolves.toBeUndefined();
  });

  it('gives each attempt its own group, and carries on one that stopped to wait for a machine', async () => {
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const written: any[] = [];
    const deps = { record: async (payload: Record<string, unknown>) => { written.push(payload); } };
    const first = await openSetupLog(store, 't1', 'setup', deps);
    await first.begin();
    await first.phase('start', 'Starting the computer');
    await finishSetupLog(store, 't1', first, { error: new Error('sandbox died') });
    const second = await openSetupLog(store, 't1', 'setup', deps);
    expect(second.turnId).not.toBe(first.turnId);
    await second.begin();
    await second.phase('pick', 'Picking a computer', 'Waiting for a machine: 3 ahead');
    await finishSetupLog(store, 't1', second, { error: new ProviderCapacityFull('every machine is in use'), waits: true });
    // The next attempt is the same run, still picking.
    const third = await openSetupLog(store, 't1', 'setup', deps);
    expect(third.turnId).toBe(second.turnId);
    await third.begin();
    await third.phase('pick', 'Picking a computer');
    await third.phase('start', 'Starting the computer');
    await finishSetupLog(store, 't1', third);
    const runs = stepsOf(written.map((payload) => ({ type: 'agent.activity', payload })));
    expect(runs.map((run) => run.head?.phase)).toEqual(['failed', 'completed']);
    expect(runs[1]!.phases.map((phase) => `${phase.title}:${phase.phase}`)).toEqual(['Picking a computer:completed', 'Starting the computer:completed']);
    expect(written.filter((step) => step.id === 'setup' && step.phase === 'started')).toHaveLength(2);
    // A restore is never taken for the setup that waited (nor the other way round).
    await finishSetupLog(store, 't1', await (async () => { const log = await openSetupLog(store, 't1', 'setup', deps); await log.begin(); return log; })(),
      { error: new ProviderCapacityFull('full'), waits: true });
    const restore = await openSetupLog(store, 't1', 'restore', deps);
    expect(runs.map((run) => run.turnId)).not.toContain(restore.turnId);
  });
});

describe('a setup that waits for room', () => {
  // pramana #231 (2026-12-13): "Any" found nothing within its max price with
  // room, and the conversation said "Picking a computer", spinning, for as
  // long as it waited; why was only in a tooltip.
  const ROUTED = "Every computer this task can use at up to $0.357/h is full (Hetzner (tavya's): 872 of its 1024 GB of disk taken). "
    + "Waiting for one to free up, or run on Google Cloud (tavya's) at $0.547/h.";

  async function log() {
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const written: any[] = [];
    const deps = { record: async (payload: Record<string, unknown>) => { written.push(payload); } };
    const open = () => openSetupLog(store, 't1', 'setup', deps);
    const latest = (id: string) => written.filter((step) => step.id === id).at(-1);
    return { store, written, open, latest };
  }

  it('says why in the words of a wait for a runner, the first sentence of the refusal', () => {
    expect(machineWaitLine(ROUTED)).toBe("Waiting for a machine: Every computer this task can use at up to $0.357/h is full "
      + "(Hetzner (tavya's): 872 of its 1024 GB of disk taken).");
    expect(machineWaitLine('Every computer this task can use is full (E2B: all 20 in use).'))
      .toBe('Waiting for a machine: Every computer this task can use is full (E2B: all 20 in use).');
    expect(machineWaitLine('')).toBe('Waiting for a machine');
  });

  it('marks its phase waiting, not under way, until the next attempt picks again', async () => {
    const t = await log();
    const first = await t.open();
    await first.begin();
    await first.phase('pick', 'Picking a computer');
    await finishSetupLog(t.store, 't1', first, { error: new ProviderCapacityFull(ROUTED), waits: true, room: ROUTED });
    expect(t.latest('1-pick')).toMatchObject({ phase: 'updated', title: 'Picking a computer', waiting: true,
      detail: machineWaitLine(ROUTED) });
    // Waiting again for the same reason writes nothing more.
    const again = await t.open();
    await again.begin();
    const count = t.written.length;
    await finishSetupLog(t.store, 't1', again, { error: new ProviderCapacityFull(ROUTED), waits: true, room: ROUTED });
    expect(t.written).toHaveLength(count);
    // Picked: under way again, at once, and no longer waiting.
    const picked = await t.open();
    await picked.begin();
    await picked.phase('pick', 'Picking a computer', 'Google Cloud · 8 CPU · 8 GB · 250 GB disk · $0.55/h');
    expect(t.latest('1-pick')).toMatchObject({ phase: 'updated', waiting: false, detail: 'Google Cloud · 8 CPU · 8 GB · 250 GB disk · $0.55/h' });
    await picked.phase('start', 'Starting the computer');
    expect(t.latest('1-pick')).toMatchObject({ phase: 'completed' });
  });

  it('keeps the line of a wait for a runner, and picks again when the refusal came at a machine\'s start', async () => {
    const t = await log();
    const queued = await t.open();
    await queued.begin();
    await withSetupLog(queued, () => setupWait('pick', 'Picking a computer', 'Waiting for a machine: All 20 machines of Hetzner are in use. · 2 ahead'));
    await finishSetupLog(t.store, 't1', queued, { error: new ProviderCapacityFull('All 20 machines of Hetzner are in use.'), waits: true });
    expect(t.latest('1-pick')).toMatchObject({ waiting: true, detail: 'Waiting for a machine: All 20 machines of Hetzner are in use. · 2 ahead' });
    // A provider refused the machine as it started: that phase failed (uncounted), and it waits to pick one again.
    const started = await t.open();
    await started.begin();
    await started.phase('start', 'Starting the computer');
    await started.failPhase({ cause: 'Hetzner: the CPU limit is full' }, { counted: false });
    await finishSetupLog(t.store, 't1', started, { error: new ProviderCapacityFull('Hetzner: the CPU limit is full'), waits: true });
    expect(t.latest('3-pick')).toMatchObject({ title: 'Picking a computer', waiting: true, detail: 'Waiting for a machine: Hetzner: the CPU limit is full' });
  });
});

/** A cloud world that runs nothing: each command answers as `answer` says. */
function fakeCloud(kind: string, state: { answer?: (command: string) => { code: number; stdout: string; stderr: string }; fail?: Error; made: number }) {
  return {
    kind, parkable: false, capabilities: { remote: true },
    async create(spec: any) {
      await setupPhase('checkout', 'Checking out repositories', 'app');
      if (state.fail) throw state.fail;
      state.made++;
      return { handle: { kind, id: spec.taskId, root: '/home/user/karmax', branch: `tavya/${spec.taskId}`, base: spec.base ?? 'main', meta: {} },
        async exec(_command: string, args: string[] = []) {
          return state.answer?.(String(args[1] ?? '')) ?? { code: 0, stdout: '', stderr: '' };
        },
        async destroy() {} } as any;
    },
    async open() { throw new Error('unused'); },
    async destroy() {},
  } as any;
}

async function cloudFixture(open: () => Promise<Store> = () => Store.create(':memory:')) {
    const dir = tmp('world');
    const store = await open();
    cleanups.push(() => store.close());
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const project = await store.createProject('Pramana', {});
    await new ProjectEnvironment(store).patchSpec(project.id, { setup: ['apt-get install -y jq', 'pip install -r requirements.txt'] });
    const cloud = { made: 0 } as Parameters<typeof fakeCloud>[1];
    const worlds = new WorldRegistry();
    worlds.register(fakeCloud('hetzner', cloud));
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), broker, profiles: new ProfileResolver(store, 'mock'),
      contentDir: path.join(dir, 'content') } as any);
    const task = async () => (await store.createTask({ projectId: project.id, title: 'Run', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'run' } })).id;
    const runs = async (taskId: string) => stepsOf(await store.eventsSince(taskId, 0) as any);
    return { dir, store, broker, project, cloud, core, task, runs };
}

// The steps are ordinary steps on either database (hosted runs PostgreSQL).
describe.each(storeBackends)('setup in the conversation ($name)', ({ open }) => {
  it('records a setup that went well as one finished group of phases', async () => {
    const f = await cloudFixture(open);
    const taskId = await f.task();
    await f.core.createWorld({ taskId, projectId: f.project.id, base: 'main', kind: 'hetzner' });
    const [run, ...more] = await f.runs(taskId);
    expect(more).toEqual([]);
    expect(run!.head).toMatchObject({ phase: 'completed', title: 'Setting up computer' });
    expect(run!.head.detail).toBeUndefined();
    expect(run!.phases.map((phase) => `${phase.title}:${phase.phase}`)).toEqual([
      'Picking a computer:completed', 'Starting the computer:completed', 'Checking out repositories:completed',
      'apt-get install -y jq:completed', 'pip install -r requirements.txt:completed']);
    expect(run!.phases[0].detail).toBe('Hetzner · 2 CPU · 2 GB');
    // Ordinary steps: in the step tables, and found by history search.
    const turns = await f.store.agentTurns(taskId, 10);
    expect(turns).toEqual([expect.objectContaining({ turn: `${run!.turnId}/1`, role: SETUP_ROLE, steps: 6 })]);
    await indexTaskHistory(f.store, taskId, new SecretScrubber());
    const found = await searchTaskHistory(f.store, [{ taskId }], 'install');
    expect(found.hits.map((hit) => hit.kind)).toContain('step');
    // And one summary of the run for the metrics (wiki features/metrics § Setup time), timed phase by phase.
    const summaries = (await f.store.eventsSince(taskId, 0) as any[]).filter((event) => event.type === 'setup.ended');
    expect(summaries).toHaveLength(1);
    expect(summaries[0].payload).toMatchObject({ run: 'setup', turnId: run!.turnId, outcome: 'completed' });
    expect(Object.keys(summaries[0].payload.phases)).toEqual(expect.arrayContaining(['pick', 'start', 'checkout', 'command']));
    expect(summaries[0].payload.machineMs).toBe(summaries[0].payload.ms - (summaries[0].payload.phases.pick ?? 0));
  });
});

describe('setup in the conversation', () => {
  const fixture = () => cloudFixture();

  it('fails the install command with its cause and output, scrubbed of the task\'s secrets, and names it on the group', async () => {
    const f = await fixture();
    const taskId = await f.task();
    // A secret the task received (a project secret in its environment), which pip echoes.
    const handle = 'project-secret:PIP_INDEX_TOKEN';
    await f.broker.registerHandle(handle, 'pypi-AgEIcHlwaS5vcmcCJGQ2', INSTALLATION_SCOPE);
    await recordSecretRefs(f.store, taskId, [handleRef(handle)]);
    f.cloud.answer = (command) => command.startsWith('pip install')
      ? { code: 1, stdout: `Looking in indexes: https://__token__:pypi-AgEIcHlwaS5vcmcCJGQ2@pypi.example.com/simple\n${PIP_OUTPUT}`, stderr: '' }
      : { code: 0, stdout: '', stderr: '' };
    await f.core.createWorld({ taskId, projectId: f.project.id, base: 'main', kind: 'hetzner' });
    const [run] = await f.runs(taskId);
    const pip = run!.phases.find((phase) => phase.title === 'pip install -r requirements.txt');
    expect(pip).toMatchObject({ kind: 'command', phase: 'failed' });
    expect(pip.detail.split('\n')[0]).toBe('no space left on device');
    expect(pip.detail).toContain('[Errno 28] No space left on device');
    // Redacted as agent steps are, wherever the secret appears.
    const events = JSON.stringify(await f.store.eventsSince(taskId, 0));
    expect(events).not.toContain('pypi-AgEIcHlwaS5vcmcCJGQ2');
    // Setup goes on past a failed setup command, as before; the group names what failed.
    expect(run!.head).toMatchObject({ phase: 'completed', detail: 'pip install -r requirements.txt — no space left on device' });
  });

  it('fails the group in the phase that stopped setup, and a retry is a group of its own', async () => {
    const f = await fixture();
    const taskId = await f.task();
    f.cloud.fail = new Error('Hetzner refused the server: server_error\nrequest id 1f2e');
    await expect(f.core.createWorld({ taskId, projectId: f.project.id, base: 'main', kind: 'hetzner' })).rejects.toThrow('server_error');
    f.cloud.fail = undefined;
    await f.core.createWorld({ taskId, projectId: f.project.id, base: 'main', kind: 'hetzner' });
    const [failed, retried] = await f.runs(taskId);
    expect(failed!.head).toMatchObject({ phase: 'failed', detail: 'Checking out repositories — Hetzner refused the server: server_error' });
    expect(failed!.phases.at(-1)).toMatchObject({ title: 'Checking out repositories', phase: 'failed' });
    expect(retried!.turnId).not.toBe(failed!.turnId);
    expect(retried!.head).toMatchObject({ phase: 'completed' });
  });

  it('keeps one group open while the task waits for room, and carries it on in the next attempt', async () => {
    const f = await fixture();
    const taskId = await f.task();
    f.cloud.fail = new ProviderCapacityFull('Hetzner: the CPU limit is full');
    await expect(f.core.createWorld({ taskId, projectId: f.project.id, base: 'main', kind: 'hetzner' })).rejects.toThrow('CPU limit');
    const [waiting] = await f.runs(taskId);
    expect(waiting!.head.phase).toBe('started'); // not ended: the task waits for a machine
    f.cloud.fail = undefined;
    await f.core.createWorld({ taskId, projectId: f.project.id, base: 'main', kind: 'hetzner' });
    const runs = await f.runs(taskId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.head).toMatchObject({ phase: 'completed' });
    // Refused for room is no failure of setup.
    expect(runs[0]!.head.detail).toBeUndefined();
    expect(runs[0]!.phases.filter((phase) => phase.phase === 'failed').map((phase) => phase.detail)).toEqual(['Hetzner: the CPU limit is full']);
  });

  it('fails the group while restoring the project\'s data when the disk fills', async () => {
    const dir = tmp('data');
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
    await ensureIdentity(repo);
    fs.writeFileSync(path.join(repo, 'file.txt'), 'main');
    await gitOrThrow(repo, ['add', '.']);
    await gitOrThrow(repo, ['commit', '-qm', 'initial']);
    const project = await store.createProject('Data', { repos: [repo], defaultBase: 'main' });
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const worlds = new WorldRegistry();
    // A worktree whose disk is full: writing the data fails as a full disk does.
    const worktrees = new WorktreeProvider(path.join(dir, 'worlds'));
    const create = worktrees.create.bind(worktrees);
    worktrees.create = async (spec) => {
      const world = await create(spec);
      const full = async (target: string) => {
        if (String(target).includes('data/corpus')) throw new Error(`ENOSPC: no space left on device, write '${target}'`);
      };
      const writeFile = world.writeFile.bind(world);
      world.writeFile = async (target, content) => { await full(target); return writeFile(target, content); };
      if (world.writeFileBuffer) {
        const writeBuffer = world.writeFileBuffer.bind(world);
        world.writeFileBuffer = async (target, content) => { await full(target); return writeBuffer(target, content); };
      }
      const exec = world.exec.bind(world);
      world.exec = async (command, args, options) => (args ?? []).join(' ').includes('data/corpus')
        ? { code: 1, stdout: '', stderr: 'cat: write error: No space left on device' } : exec(command, args, options);
      return world;
    };
    worlds.register(worktrees);
    const objects = new LocalObjectStore(path.join(dir, 'objects'));
    const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker);
    const volume = await store.createResourceAttachment({ organizationId: project.organizationId!, projectId: project.id,
      name: 'Data', driver: 'volume@1', target: { kind: 'path', path: 'data' }, access: 'write',
      isolation: 'fork', source: {}, credentialHandles: [], publish: 'review' });
    // Copied into the world through its file calls, which the full disk refuses.
    const revision = await legacyRevision(store, broker, objects, volume, [{ path: 'corpus.bin', data: Buffer.alloc(300_000, 7) }]);
    await store.promoteResourceRevision(volume.id, revision.id);
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), resources, broker,
      profiles: new ProfileResolver(store, 'mock'), contentDir: path.join(dir, 'content') } as any);
    const task = await store.createTask({ projectId: project.id, title: 'Restore', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'restore' } });
    await expect(core.createWorld({ taskId: task.id, projectId: project.id, repo, base: 'main', target: 'main', kind: 'worktree' }))
      .rejects.toThrow(/no space left on device/i);
    const [run] = stepsOf(await store.eventsSince(task.id, 0) as any);
    const data = run!.phases.find((phase) => phase.title === 'Restoring project data');
    expect(data).toMatchObject({ phase: 'failed' });
    expect(data.detail.split('\n')[0]).toBe('no space left on device');
    expect(run!.head).toMatchObject({ phase: 'failed', detail: 'Restoring project data — no space left on device' });
  });
});

describe('a restore in the conversation', () => {
  async function fixture() {
    const dir = tmp('restore');
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const project = await store.createProject('Move');
    const task = await store.createTask({ projectId: project.id, title: 'Big data', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x', computer: { provider: 'hetzner', diskGb: 100 } } });
    const service = new WorldCheckpointService(store, new WorldRegistry(), new LocalObjectStore(path.join(dir, 'objects')),
      new CredentialBroker(new Vault(dir)));
    (service as any).addNotice = async () => undefined;
    const handle = { version: 2, kind: 'e2b', provider: 'e2b', id: task.id, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id } } as any;
    return { store, task, service, handle };
  }

  it('is a group of its own, "Restoring computer", with the phases of the restore', async () => {
    const f = await fixture();
    (f.service as any).restore = async (_id: string, kind: string) => {
      await setupPhase('start', 'Starting the computer');
      await setupPhase('data', 'Restoring project data', '207 GB');
      return { ...f.handle, kind, provider: kind };
    };
    await f.service.restoreWhereTaskRuns('checkpoint-1', f.handle);
    const [run] = stepsOf(await f.store.eventsSince(f.task.id, 0) as any);
    expect(run!.head).toMatchObject({ title: 'Restoring computer', phase: 'completed' });
    expect(run!.phases.map((phase) => `${phase.title}:${phase.phase}`))
      .toEqual(['Picking a computer:completed', 'Starting the computer:completed', 'Restoring project data:completed']);
    const summaries = (await f.store.eventsSince(f.task.id, 0) as any[]).filter((event) => event.type === 'setup.ended');
    expect(summaries.map((event) => [event.payload.run, event.payload.outcome, event.payload.turnId])).toEqual([['restore', 'completed', run!.turnId]]);
  });

  it('fails the phase a move failed in, then comes back where it was in the same group', async () => {
    const f = await fixture();
    (f.service as any).restore = async (_id: string, kind: string) => {
      await setupPhase('start', 'Starting the computer', kind);
      if (kind === 'hetzner') throw new Error('Hetzner refused the volume: no space left on device');
      return { ...f.handle, kind, provider: kind };
    };
    expect((await f.service.restoreWhereTaskRuns('checkpoint-1', f.handle)).kind).toBe('e2b');
    const runs = stepsOf(await f.store.eventsSince(f.task.id, 0) as any);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.phases.map((phase) => `${phase.detail?.split('\n')[0] ?? phase.title}:${phase.phase}`))
      .toEqual(['Picking a computer:completed', 'no space left on device:failed', 'e2b:completed']);
    // It came back: what failed on the way is no failure of the restore.
    expect(runs[0]!.head).toMatchObject({ phase: 'completed' });
    expect(runs[0]!.head.detail).toBeUndefined();
  });

  it('fails its group when it cannot come back at all', async () => {
    const f = await fixture();
    await f.store.patchTaskParams(f.task.id, { computer: {} });
    (f.service as any).restore = async () => {
      await setupPhase('start', 'Starting the computer');
      throw new Error('E2B: sandbox could not be created');
    };
    await expect(f.service.restoreWhereTaskRuns('checkpoint-1', f.handle)).rejects.toThrow('sandbox could not be created');
    const [run] = stepsOf(await f.store.eventsSince(f.task.id, 0) as any);
    expect(run!.head).toMatchObject({ phase: 'failed', detail: 'Starting the computer — E2B: sandbox could not be created' });
  });
});
