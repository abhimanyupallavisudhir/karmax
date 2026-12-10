import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProviderCapacityFull } from '../src/agent/limits.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';
import { assertComputerFits, computerLimits, type ComputerLimits } from '../src/domain/computer-limits.js';

/** The Computer in Task defaults is the execution policy (wiki features/computers):
 * `/api/defaults` projects it into every layer, and saving Task defaults writes
 * it back there — never into a settings row. */
describe('Computer defaults', () => {
  let dir: string, store: Store, gateway: Gateway, base: string, priorHome: string | undefined, api: KarmaxApi;
  const updates: unknown[] = [];
  const signals: unknown[][] = [];
  let tokens: TokenAuthority;
  let worlds: WorldRegistry;
  let close: () => Promise<void>;
  let token: string;
  const connected = new Set(['e2b']);
  // What each provider account allows here (the real service learns it from the provider).
  const ceilings: Record<string, ComputerLimits> = { e2b: { cpu: 64, memoryMb: 262_144, diskGb: 2048 } };
  const json = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };

  beforeAll(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-settings-'));
    process.env.KARMAX_HOME = dir;
    store = await Store.create(':memory:');
    await seedProfiles(store, 'mock');
    tokens = new TokenAuthority();
    worlds = new WorldRegistry();
    const client = { workflow: { getHandle: () => ({ query: async () => [], signal: async (...args: unknown[]) => { signals.push(args); },
      executeUpdate: async (_name: string, options: { args: unknown[] }) => { updates.push(options.args[0]); return { applied: [] }; } }),
      start: async () => ({}) } } as any;
    const providerConnections = { available: async (_organizationId: string, provider: string) => connected.has(provider),
      list: async () => [],
      limits: async (_organizationId: string, provider: string) => computerLimits(provider, ceilings[provider]),
      assertFits: async (_organizationId: string, provider: string | undefined, spec: any) => {
        if (provider) assertComputerFits(spec, computerLimits(provider, ceilings[provider]), provider);
      } } as any;
    api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, providerConnections });
    gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(), providerConnections,
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'computer settings test' } });
    const running = await gateway.listen(await findFreePortFrom(48920));
    base = running.url;
    close = running.close;
    token = (await (await fetch(`${base}/api/session`)).json() as any).token;
  });
  afterAll(async () => {
    await close?.();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shows and saves the organization and project computer through Task defaults', async () => {
    const project = await store.createProject('Machines');
    const organizationId = project.organizationId!;
    const defaults = async () => (await json('GET', `/api/defaults/${project.id}/software-dev`)).body;
    let shown = await defaults();
    // No CPU or memory by default: Auto sizes each task (wiki features/auto-computers).
    expect(shown.global.inherited.computer).toEqual({ provider: 'worktree', flavor: 'headless',
      hibernateAfterDays: 7, network: { unrestricted: true } });
    expect(shown.project.own.computer).toEqual({});
    expect(shown.task.inherited.computer).toMatchObject({ provider: 'worktree' });
    expect(shown.task.inherited.computer).not.toHaveProperty('memoryMb');
    // The old Agent-environment field is gone from every layer.
    expect(shown.task.inherited).not.toHaveProperty('worldProvider');

    // Organization: a bigger machine with more disk, on E2B. The row keeps the
    // other Task defaults and never a copy of the Computer.
    expect((await json('PATCH', `/api/organizations/${organizationId}/settings/__common__`, { values: {
      target: 'main', computer: { provider: 'e2b', cpu: 4, memoryMb: 8192, diskGb: 40 } } })).status).toBe(200);
    expect(await store.getOrganizationExecutionPolicy(organizationId)).toMatchObject({ worldProvider: 'e2b',
      resources: { cpu: 4, memoryMb: 8192, diskGb: 40 } });
    expect(await store.getSettings(`organization:${organizationId}`, '__common__')).toEqual({ target: 'main' });

    // Project: only more disk and a shorter hibernation; the rest is inherited.
    expect((await json('PATCH', `/api/settings/project/${project.id}/__common__`, { values: {
      computer: { diskGb: 50, hibernateAfterDays: 1 } } })).status).toBe(200);
    shown = await defaults();
    expect(shown.project.own.computer).toEqual({ diskGb: 50, hibernateAfterDays: 1 });
    expect(shown.task.inherited.computer).toEqual({ provider: 'e2b', cpu: 4, memoryMb: 8192, diskGb: 50, flavor: 'headless',
      hibernateAfterDays: 1, network: { unrestricted: true } });

    // The organization drops its disk: the project's own disk still applies.
    await json('PATCH', `/api/organizations/${organizationId}/settings/__common__`, { values: { computer: { provider: 'e2b', cpu: 4, memoryMb: 8192 } } });
    expect((await store.getOrganizationExecutionPolicy(organizationId)).resources).not.toHaveProperty('diskGb');
    expect((await store.effectiveProjectConfig((await store.getProject(project.id))!)).resources).toMatchObject({ cpu: 4, diskGb: 50 });

    // A form that does not own the Computer leaves it alone; null resets the project.
    await json('PATCH', `/api/settings/project/${project.id}/__common__`, { values: { target: 'main' } });
    expect((await store.getProject(project.id))!.config.resources).toEqual({ diskGb: 50 });
    await json('PATCH', `/api/settings/project/${project.id}/__common__`, { values: { computer: null } });
    expect((await store.getProject(project.id))!.config).not.toHaveProperty('resources');
    expect((await store.getProject(project.id))!.config).not.toHaveProperty('hibernateAfterMs');
  });

  it('refuses a computer that is out of range or not connected', async () => {
    const project = await store.createProject('Refusals');
    const refused = await json('PATCH', `/api/settings/project/${project.id}/__common__`, { values: { computer: { provider: 'daytona' } } });
    expect(refused).toMatchObject({ status: 400, body: { error: expect.stringMatching(/daytona is not connected/) } });
    expect((await json('PATCH', `/api/settings/project/${project.id}/__common__`, { values: { computer: { cpu: 0 } } })).status).toBe(400);
    // Nothing was half-saved.
    expect(await store.getSettings(project.id, '__common__')).toBeUndefined();
  });

  // compute-disk item 1: ask only for what the account can give; never cap quietly.
  it('refuses a computer bigger than the organization\'s account allows, wherever it is set', async () => {
    const before = ceilings.e2b;
    ceilings.e2b = { cpu: 8, memoryMb: 8192, diskGb: 29 };
    try {
      const project = await store.createProject('Ceilings', { worldProvider: 'e2b' });
      const create = (computer: unknown) => json('POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', draft: true,
        params: { prompt: 'big data', computer } });
      expect(await create({ diskGb: 50 })).toMatchObject({ status: 400, body: { error: 'Disk can be at most 29 GB on this E2B account' } });
      expect(await create({ memoryMb: 16_384 })).toMatchObject({ status: 400, body: { error: 'Memory can be at most 8 GB on this E2B account' } });
      expect((await create({ diskGb: 29, cpu: 8 })).status).toBe(200);
      // Task defaults: the project's and the organization's Computer.
      expect(await json('PATCH', `/api/settings/project/${project.id}/__common__`, { values: { computer: { diskGb: 40 } } }))
        .toMatchObject({ status: 400, body: { error: 'Disk can be at most 29 GB on this E2B account' } });
      expect(await json('PATCH', `/api/organizations/${project.organizationId}/settings/__common__`, { values: {
        computer: { provider: 'e2b', cpu: 16 } } })).toMatchObject({ status: 400, body: { error: 'CPU can be at most 8 on this E2B account' } });
      // The execution policy API judges the same sizes.
      expect((await json('PUT', `/api/projects/${project.id}/execution-policy`, { override: { resources: { diskGb: 64 } } })).status).toBe(400);
      // A running task's Parameters.
      const task = await store.createTask({ projectId: project.id, title: 'Rebuild', workflow: 'software-dev',
        workflowVersion: '1.27.0', params: { prompt: 'x' } });
      const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
      await expect(api.updateParams(editor, task.id, { computer: { diskGb: 30 } })).rejects.toThrow('Disk can be at most 29 GB on this E2B account');
      expect((await api.updateParams(editor, task.id, { computer: { diskGb: 29 } })).applied).toContain('computer');
    } finally { ceilings.e2b = before!; }
  });

  it('keeps a task\'s own computer sparse and validated', async () => {
    const project = await store.createProject('Task computers');
    const draft = await json('POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', draft: true,
      params: { prompt: 'big job', computer: { diskGb: '60', cpu: '' } } });
    expect(draft.status).toBe(200);
    expect((await store.getTask(draft.body.id))!.params.computer).toEqual({ diskGb: 60 });
    const legacy = await json('POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', draft: true,
      params: { prompt: 'old client', worldProvider: 'e2b' } });
    expect((await store.getTask(legacy.body.id))!.params.computer).toEqual({ provider: 'e2b' });
    expect((await json('POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', draft: true,
      params: { prompt: 'too big', computer: { diskGb: 100_000 } } })).status).toBe(400);
  });

  it('resizes a running task\'s computer, moving it only to a connected cloud provider', async () => {
    const project = await store.createProject('Running', { worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 2048 } });
    const task = await store.createTask({ projectId: project.id, title: 'Disk full', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x' } });
    await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1, root: '/w',
      workspaceRoot: '/w', branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id } }, project.id);
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    // Another provider must be connected (daytona is not here); this machine never.
    await expect(api.updateParams(editor, task.id, { computer: { provider: 'daytona', diskGb: 50 } }))
      .rejects.toThrow(/not connected/);
    await expect(api.updateParams(editor, task.id, { computer: { provider: 'worktree' } }))
      .rejects.toThrow(/between cloud providers/);
    await expect(api.updateParams(editor, task.id, { computer: { flavor: 'desktop' } })).rejects.toThrow(/experience/);
    expect(updates).toEqual([]);
    const result = await api.updateParams(editor, task.id, { computer: { provider: 'e2b', cpu: '4', diskGb: 50 } });
    expect(result.applied).toContain('computer');
    // The Computer is the platform's: no workflow reads it, so none judges it.
    expect(updates).toEqual([]);
    expect((await store.getTask(task.id))!.params.computer).toEqual({ provider: 'e2b', cpu: 4, diskGb: 50 });
    // A world made before machines were recorded learns the size it was made at.
    expect((await store.currentWorld(task.id))!.meta?.computer).toEqual({ cpu: 2, memoryMb: 2048 });
    expect((await store.effectiveTaskConfig(project.id, task.id)).resources).toMatchObject({ cpu: 4, memoryMb: 2048, diskGb: 50 });
  });

  // Task #1001 (2026-11-19): a desktop task's parent moved it to Daytona with
  // `{provider, cpu, memoryMb, diskGb}`. The edit replaced the task's Computer
  // whole, so `flavor: desktop` was dropped, and the restore after the failed
  // move made a headless machine: the person asked to click in its desktop
  // view had none. What a running task can't change, an edit can't drop.
  it('keeps a running task\'s experience and network when an edit leaves them out', async () => {
    const project = await store.createProject('Desktop move', { worldProvider: 'e2b' });
    const network = { unrestricted: false, allowDomains: ['pypi.org'], allowCidrs: [] };
    const task = await store.createTask({ projectId: project.id, title: 'Listings', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', computer: { provider: 'e2b', flavor: 'desktop', cpu: 2, memoryMb: 4096, network } } });
    await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1, root: '/w',
      workspaceRoot: '/w', branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id, environmentFlavor: 'desktop' } }, project.id);
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    await api.updateParams(editor, task.id, { computer: { provider: 'e2b', cpu: 2, memoryMb: 4096, diskGb: 10 } });
    expect((await store.getTask(task.id))!.params.computer).toEqual({ provider: 'e2b', flavor: 'desktop', cpu: 2, memoryMb: 4096, diskGb: 10, network });
    expect((await store.effectiveTaskConfig(project.id, task.id)).environment).toMatchObject({ flavor: 'desktop' });
    // Back to the defaults, still a desktop.
    await api.updateParams(editor, task.id, { computer: null });
    expect((await store.getTask(task.id))!.params.computer).toEqual({ flavor: 'desktop', network });
  });

  // pramana#3: a task started before the Computer existed has no edit window for
  // it in its workflow input, so the workflow refused every resize and the form
  // stayed greyed out — exactly when it ran out of disk.
  it('resizes a task started before the Computer existed, until it ends', async () => {
    const project = await store.createProject('Older', { worldProvider: 'e2b' });
    const task = await store.createTask({ projectId: project.id, title: 'Out of disk', workflow: 'software-dev',
      workflowVersion: '1.20.0', params: { prompt: 'x' } });
    await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1, root: '/w',
      workspaceRoot: '/w', branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id } }, project.id);
    const view = { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'waiting', actions: [], editableParams: ['target'] } as any;
    await store.saveView(task.id, view);
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    // Long-running mode is the platform's, switchable on any task until it ends (wiki features/long-running).
    expect((await api.getTaskView(editor, task.id))?.editableParams).toEqual(['target', 'computer', 'longRunning']);
    updates.length = 0;
    // The old workflow would refuse a patch naming `computer`; it never sees one.
    expect((await api.updateParams(editor, task.id, { computer: { diskGb: 25 } })).applied).toEqual(['computer']);
    expect(updates).toEqual([]);
    expect((await store.getTask(task.id))!.params.computer).toEqual({ diskGb: 25 });
    // Other fields still go to the workflow, which judges their windows.
    await api.updateParams(editor, task.id, { computer: { diskGb: 30 }, target: 'next' });
    expect(updates).toEqual([{ target: 'next' }]);
    for (const ended of [{ status: 'done' }, { status: 'waiting', pointOfNoReturnPassed: true }]) {
      await store.saveView(task.id, { ...view, ...ended });
      expect((await api.getTaskView(editor, task.id))?.editableParams ?? []).not.toContain('computer');
      await expect(api.updateParams(editor, task.id, { computer: { diskGb: 40 } })).rejects.toThrow(/can't be resized/);
    }
  });

  // pramana#3 (2026-10-09): its owner set the disk to 30, then 50 GB while the
  // agent waited on a rebuild job. A world waiting on a job never parks, so it
  // never moved; nobody was told, and the agent, asked, found 22 GB and waited
  // "for word that the disk size has changed".
  it('tells a live task\'s agent how to reach its new size, and shows the size as pending', async () => {
    const project = await store.createProject('Pending', { worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 2048 } });
    const task = await store.createTask({ projectId: project.id, title: 'Rebuild', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x' } });
    const handle = { version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1, root: '/w', workspaceRoot: '/w',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id, computer: { cpu: 2, memoryMb: 2048 } } } as any;
    await store.registerWorld(handle, project.id);
    await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'job' }, actions: [], editableParams: [] } as any);
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    expect((await api.getTaskView(editor, task.id))?.computerChange).toBeUndefined();
    signals.length = 0;

    await api.updateParams(editor, task.id, { computer: { diskGb: 50 } });
    expect((await api.getTaskView(editor, task.id))?.computerChange)
      .toEqual({ from: { cpu: 2, memoryMb: 2048 }, to: { cpu: 2, memoryMb: 2048, diskGb: 50 } });
    expect(signals).toHaveLength(1);
    const [name, message, role] = signals[0] as [string, { text: string }, string];
    expect([name, role]).toEqual(['followUp', 'do']);
    expect(message.text).toMatch(/computer change\]/);
    expect(message.text).toContain('2 CPU · 2 GB · 50 GB disk');
    expect(message.text).toMatch(/pause\(3\) without jobs/);
    expect(message.text).toMatch(/stop_job/);

    // The agent resizing itself already knows; a parked world simply moves.
    const agent = (await tokens.mint({ taskId: task.id, profileId: 'mock', role: 'do', principal: 'user:editor', projectId: project.id,
      ceiling: ['task:edit', 'task:read'], grantorCaps: ['task:edit', 'task:read'] })).token;
    await api.updateParams(agent, task.id, { computer: { diskGb: 40 } });
    await store.setWorldState(handle, 'parked');
    await api.updateParams(editor, task.id, { computer: { diskGb: 30 } });
    expect(signals).toHaveLength(1);
    // Back to the size it has: nothing pending.
    await api.updateParams(editor, task.id, { computer: { diskGb: null } });
    expect((await api.getTaskView(editor, task.id))?.computerChange).toBeUndefined();
  });

  // A VM world (Fly.io, Hetzner) keeps its disk: the disk grows now, under the
  // running agent, which is told; nothing waits for a park.
  it('grows a running VM world\'s disk at once and tells its agent', async () => {
    const resized: unknown[] = [];
    worlds.register({ kind: 'fly', parkable: true, async create() { throw new Error('unused'); }, async open() { throw new Error('unused'); },
      async resize(_handle: unknown, to: { diskGb?: number }) { resized.push(to); return { disk: 'grown', restart: false, machine: { cpu: 2, memoryMb: 2048, diskGb: to.diskGb! } }; } } as any);
    const project = await store.createProject('VM', { worldProvider: 'fly', resources: { cpu: 2, memoryMb: 2048, diskGb: 100 } });
    const task = await store.createTask({ projectId: project.id, title: 'Bigger data', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x' } });
    const handle = { version: 2, kind: 'fly', provider: 'fly', id: task.id, generation: 1, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id, computer: { cpu: 2, memoryMb: 2048, diskGb: 100 } } } as any;
    await store.registerWorld(handle, project.id);
    await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'active', actions: [], editableParams: [] } as any);
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    signals.length = 0;

    await api.updateParams(editor, task.id, { computer: { diskGb: 150 } });
    expect(resized).toEqual([{ cpu: 2, memoryMb: 2048, diskGb: 150 }]);
    expect((await store.currentWorld(task.id))!.meta).toMatchObject({ computer: { diskGb: 150 }, machine: { diskGb: 150 } });
    // Nothing is pending: the world already has its new disk.
    expect((await api.getTaskView(editor, task.id))?.computerChange).toBeUndefined();
    expect(signals).toHaveLength(1);
    expect((signals[0] as [string, { text: string }])[1].text).toMatch(/disk is now 150 GB\. It grew in place/);

    // More CPU waits for the next start, and the agent hears that nothing on disk is lost.
    signals.length = 0;
    await api.updateParams(editor, task.id, { computer: { diskGb: 150, cpu: 4 } });
    expect((signals[0] as [string, { text: string }])[1].text).toMatch(/Git-ignored files included/);

    // Out of disk, Bigger disk grows it where it is, in one message.
    await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'blocked', outOfDisk: true,
      waitingFor: { kind: 'human', reason: 'error' }, actions: [], editableParams: [] } as any);
    signals.length = 0;
    expect(await api.biggerDisk(editor, task.id, 300)).toMatchObject({ diskGb: 300, maxDiskGb: 500 });
    expect(resized.at(-1)).toMatchObject({ diskGb: 300 });
    expect(signals.map((signal) => (signal as [string, { text: string }])[1].text))
      .toEqual([expect.stringMatching(/^\[tavya bigger disk\] The disk was full\. It now has 300 GB, grown in place/)]);
  });

  // pramana#231: Bigger disk on a parked VM world told the agent "It now has
  // 1024 GB, grown in place" and woke it before anything had grown, so it
  // filled again, twice; the 1024 GB (the account's ceiling) was refused anyway.
  it('grows a parked VM world\'s disk before saying so, to what it needs, and says why when the account refuses', async () => {
    const resized: unknown[] = [];
    let refuse = false;
    worlds.register({ kind: 'hetzner', parkable: true, async create() { throw new Error('unused'); }, async open() { throw new Error('unused'); },
      async resize(_handle: unknown, to: { diskGb?: number }) {
        if (refuse) throw new ProviderCapacityFull('Hetzner refused growing a disk to 400 GB: the volume limit is full');
        resized.push(to); return { disk: 'grown', restart: false, machine: { cpu: 2, memoryMb: 2048, diskGb: to.diskGb! } };
      } } as any);
    const project = await store.createProject('Parked VM', { worldProvider: 'hetzner', resources: { cpu: 2, memoryMb: 2048, diskGb: 100 } });
    const task = await store.createTask({ projectId: project.id, title: 'Full', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x' } });
    ceilings.hetzner = { cpu: 16, memoryMb: 65_536, diskGb: 500 };
    const handle = { version: 2, kind: 'hetzner', provider: 'hetzner', id: task.id, generation: 1, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id, computer: { cpu: 2, memoryMb: 2048, diskGb: 100 } } } as any;
    await store.registerWorld(handle, project.id);
    await store.setWorldState(handle, 'parked');
    await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'blocked', outOfDisk: true,
      waitingFor: { kind: 'human', reason: 'error' }, actions: [], editableParams: [] } as any);
    await store.kvSet(`world-usage:${task.id}`, JSON.stringify({ at: 5, disk: { usedMb: 100 * 1024, totalMb: 100 * 1024 } }));
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    signals.length = 0;
    // Twice the 100 GB that filled, not the account's 500 GB ceiling; grown before the message.
    expect(await api.biggerDisk(editor, task.id)).toMatchObject({ diskGb: 200, maxDiskGb: 500 });
    expect(resized).toEqual([{ cpu: 2, memoryMb: 2048, diskGb: 200 }]);
    expect((await store.currentWorld(task.id))!.meta).toMatchObject({ computer: { diskGb: 200 }, machine: { diskGb: 200 } });
    expect(signals.map((signal) => (signal as [string, { text: string }])[1].text))
      .toEqual([expect.stringMatching(/^\[tavya bigger disk\] The disk was full\. It now has 200 GB, grown in place/)]);

    // An account with no room says so to the person, and nothing changes or wakes.
    refuse = true;
    signals.length = 0;
    await expect(api.biggerDisk(editor, task.id, 400)).rejects.toThrow('Hetzner refused growing a disk to 400 GB: the volume limit is full');
    expect((await store.getTask(task.id))!.params.computer).toEqual({ diskGb: 200 });
    expect(signals).toHaveLength(0);
  });

  // pramana#231: Parameters → Disk → Save on a parked VM world left the growth
  // to the sweep, so a Retry pressed right after woke the full disk. The disk
  // grows at Save now; and a task stopped Out of disk hears when tavya fixed
  // its disk, which resumes it — no other task is woken for it.
  it('grows a parked VM world\'s disk at Save, and resumes only a task stopped Out of disk when tavya fixes its disk', async () => {
    const resized: unknown[] = [];
    worlds.register({ kind: 'hetzner', parkable: true, async create() { throw new Error('unused'); }, async open() { throw new Error('unused'); },
      async resize(_handle: unknown, to: { diskGb?: number }) {
        resized.push(to); return { disk: 'grown', restart: false, machine: { cpu: 2, memoryMb: 2048, diskGb: to.diskGb! } };
      } } as any);
    ceilings.hetzner = { cpu: 16, memoryMb: 65_536, diskGb: 1024 };
    const project = await store.createProject('Parked VM save', { worldProvider: 'hetzner', resources: { cpu: 2, memoryMb: 2048 } });
    const task = await store.createTask({ projectId: project.id, title: 'Full', workflow: 'software-dev',
      workflowVersion: '1.27.0', params: { prompt: 'x', computer: { diskGb: 1024 } } as any });
    const handle = { version: 2, kind: 'hetzner', provider: 'hetzner', id: task.id, generation: 1, root: '/home/user/karmax', workspaceRoot: '/home/user/karmax',
      branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id, computer: { cpu: 2, memoryMb: 2048, diskGb: 217 } } } as any;
    await store.registerWorld(handle, project.id);
    await store.setWorldState(handle, 'parked');
    await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'blocked', outOfDisk: true,
      error: "Out of disk: this task's computer filled its 213 GB disk, so its agent stopped.",
      waitingFor: { kind: 'human', reason: 'error' }, actions: [], editableParams: [] } as any);
    const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
    await api.updateParams(editor, task.id, { computer: { diskGb: 250 } });
    expect(resized).toEqual([{ cpu: 2, memoryMb: 2048, diskGb: 250 }]);
    expect((await store.currentWorld(task.id))!.meta).toMatchObject({ computer: { diskGb: 250 }, machine: { diskGb: 250 } });

    signals.length = 0;
    expect(await api.resumeOutOfDisk(task.id, '[tavya bigger disk] The disk is now 250 GB, grown in place')).toBe(true);
    expect(signals.map((signal) => (signal as [string, { text: string }])[1].text)).toEqual(['[tavya bigger disk] The disk is now 250 GB, grown in place']);
    signals.length = 0;
    await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'review', status: 'waiting',
      waitingFor: { kind: 'confirm' }, actions: [], editableParams: [] } as any);
    expect(await api.resumeOutOfDisk(task.id, 'x')).toBe(false);
    expect(signals).toHaveLength(0);
  });

  // compute-disk items 3 and 5: the task shows its disk, and a full one is a
  // state with a one-click fix up to the account's ceiling.
  it('shows the computer\'s usage, and Bigger disk grows a full one to the account\'s ceiling', async () => {
    const before = ceilings.e2b;
    ceilings.e2b = { cpu: 8, memoryMb: 8192, diskGb: 29 };
    try {
      const project = await store.createProject('Full disk', { worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 2048 } });
      const task = await store.createTask({ projectId: project.id, title: 'Rebuild', workflow: 'software-dev',
        workflowVersion: '1.27.0', params: { prompt: 'x', computer: { cpu: 4 } } });
      await store.registerWorld({ version: 2, kind: 'e2b', provider: 'e2b', id: task.id, generation: 1, root: '/w', workspaceRoot: '/w',
        branch: `tavya/${task.id}`, base: 'main', meta: { projectId: project.id, computer: { cpu: 4, memoryMb: 2048 } } } as any, project.id);
      await store.saveView(task.id, { taskId: task.id, workflow: 'software-dev', stage: 'do', status: 'blocked', outOfDisk: true,
        error: 'Out of disk: …', waitingFor: { kind: 'human', reason: 'error' }, actions: [], editableParams: [] } as any);
      await store.kvSet(`world-usage:${task.id}`, JSON.stringify({ at: 5, disk: { usedMb: 22_528, totalMb: 22_528 }, memory: { usedMb: 900, totalMb: 2048 } }));
      const editor = (await tokens.mintPrincipal('user:editor', ['task:edit', 'task:read'], project.id)).token;
      expect((await api.getTaskView(editor, task.id))).toMatchObject({ outOfDisk: true,
        usage: { at: 5, disk: { usedMb: 22_528, totalMb: 22_528 }, memory: { usedMb: 900, totalMb: 2048 }, maxDiskGb: 29 } });

      signals.length = 0;
      await expect(api.biggerDisk(editor, task.id, 40)).rejects.toThrow('Disk can be at most 29 GB on this E2B account');
      const grown = await api.biggerDisk(editor, task.id);
      expect(grown).toMatchObject({ diskGb: 29, maxDiskGb: 29 });
      // Only the disk changes; the task's other sizes stay as they were.
      expect((await store.getTask(task.id))!.params.computer).toEqual({ cpu: 4, diskGb: 29 });
      // One message wakes the stopped task and tells its agent how to reach the new disk.
      expect(signals).toHaveLength(1);
      const [name, message] = signals[0] as [string, { text: string }];
      expect(name).toBe('followUp');
      expect(message.text).toMatch(/^\[tavya bigger disk\] The disk was full\. This task's computer now has a 29 GB disk/);
      expect(message.text).toMatch(/pause\(3\) without jobs/);

      // At the ceiling there is nothing bigger to give.
      await store.kvSet(`world-usage:${task.id}`, JSON.stringify({ at: 6, disk: { usedMb: 29_000, totalMb: 29_696 } }));
      await expect(api.biggerDisk(editor, task.id)).rejects.toThrow('This computer already has the largest disk this E2B account allows (29 GB)');
      // Over the gateway too (UI/API parity).
      const viaHttp = await json('POST', `/api/tasks/${task.id}/bigger-disk`, {});
      expect(viaHttp).toMatchObject({ status: 400, body: { error: expect.stringMatching(/largest disk this E2B account allows/) } });
    } finally { ceilings.e2b = before!; }
  });
});
