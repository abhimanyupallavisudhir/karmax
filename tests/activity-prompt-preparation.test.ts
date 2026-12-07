import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@temporalio/activity';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { wikiRoot, writeWikiPage } from '../src/wiki/wiki.js';

let store: Store;
let home: string;
let world: any;
let delivered: any;
afterEach(async () => { vi.restoreAllMocks(); await world?.destroy(); await store?.close(); if (home) fs.rmSync(home, { recursive: true, force: true }); });
async function fixture(options: { goal?: boolean; remoteWiki?: boolean } = {}) {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-review-'));
  store = await Store.create(':memory:');
  const project = await store.createProject('Prompt');
  const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  const worlds = new WorldRegistry();
  world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  vi.spyOn(worlds, 'open').mockResolvedValue(world);
  if (options.remoteWiki) world.handle.repos = [{ name: 'wiki', role: 'project-wiki', repo: 'wiki',
    root: `${world.handle.root}/not-on-host`, base: 'main', branch: 'task' }];
  let prompt = '';
  const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'),
    adapters: new Map([['mock', { provider: 'mock', runTurn: async (input: any) => {
      prompt = input.systemPrompt;
      delivered = input;
      return { output: 'done', termination: { kind: 'success', status: 'fixture' } };
    } }]]) as any });
  const run = async (messages: any[] = []) => { await core.runAgentTurn({ taskId: task.id, role: 'do', agentSlotGranted: true,
    worldHandle: world.handle, messages, task: { taskId: task.id, projectId: project.id, title: 'Work', prompt: 'work',
      project: {}, goalMode: options.goal, agents: { do: { provider: 'mock' } } } } as any); return prompt; };
  return { project, task, run };
}

it('RT-18 retains the organization built-in override in goal mode', async () => {
  const { project, run } = await fixture({ goal: true });
  writeWikiPage(wikiRoot(home, 'organization', project.organizationId!), '@builtin/how-to-work', 'CUSTOM WORKING INSTRUCTIONS');
  const prompt = await run();
  expect(prompt).toContain('CUSTOM WORKING INSTRUCTIONS');
  expect(prompt).toContain('Goal mode is active');
});

it.each(['SKILL.md', 'MEMORY.md'])('RT-13 enumerates only the wiki checkout for %s', async page => {
  const { run } = await fixture({ remoteWiki: true });
  const list = vi.spyOn(world, 'listFiles').mockRejectedValue(new Error('whole world traversal forbidden'));
  fs.mkdirSync(path.join(home, 'guide'));
  fs.writeFileSync(path.join(home, 'guide', page), 'fixture');
  const exec = vi.spyOn(world, 'exec').mockImplementation(async (command: any, args: any) => ({
    ...await promisify(execFile)(command, args, { cwd: home }), code: 0,
  }));
  vi.spyOn(world, 'readFileBuffer').mockResolvedValue(Buffer.from('---\nlabels: default\n---\nLIVE WIKI INSTRUCTION'));
  expect(await run()).toContain('LIVE WIKI INSTRUCTION');
  expect(list).not.toHaveBeenCalled();
  expect(exec).toHaveBeenCalledWith('bash', expect.any(Array), expect.objectContaining({ cwd: world.handle.repos[0].root }));
});

it('RT-13 retains organization context if the remote wiki snapshot fails', async () => {
  const { project, run } = await fixture({ remoteWiki: true });
  writeWikiPage(wikiRoot(home, 'organization', project.organizationId!), 'policy', '---\nlabels: default\n---\nORGANIZATION CONTEXT');
  vi.spyOn(world, 'listFiles').mockRejectedValue(new Error('offline'));
  vi.spyOn(world, 'exec').mockRejectedValue(new Error('offline'));
  expect(await run()).toContain('ORGANIZATION CONTEXT');
});

it("copies a fork's context files into its world each turn and names them, attached to no message", async () => {
  const { task, run } = await fixture();
  const previousHome = process.env.KARMAX_HOME;
  process.env.KARMAX_HOME = home;
  try {
    const { AttachmentStore } = await import('../src/store/attachments.js');
    const { worldAttachmentRelative } = await import('../src/agent/files.js');
    const pdf = new AttachmentStore({ home }).putFile(Buffer.from('%PDF earlier'), 'bori_mahabharata.pdf', 'application/pdf');
    await store.patchTaskParams(task.id, { _contextFiles: [pdf] });
    const prompt = await run([{ id: 'm0', role: 'user', text: 'Continue.', ts: 1 }]);
    expect(await world.readFileBuffer(worldAttachmentRelative(pdf))).toEqual(Buffer.from('%PDF earlier'));
    expect(prompt).toContain(`bori_mahabharata.pdf: ${path.posix.join(world.handle.root, worldAttachmentRelative(pdf))}`);
    expect(JSON.stringify(delivered.messages)).toContain('Continue.');
    expect(JSON.stringify(delivered.messages)).not.toContain('bori_mahabharata.pdf');
  } finally {
    if (previousHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = previousHome;
  }
});

it('RT-14 shares a task read across prompt and authorization preparation', async () => {
  const { task, run } = await fixture();
  const get = vi.spyOn(store, 'getTask');
  const attempts = vi.spyOn(store, 'attemptsOf');
  await run();
  expect(get.mock.calls.filter(([id]) => id === task.id)).toHaveLength(1);
  expect(attempts).not.toHaveBeenCalled();
});

it('RT-14 queues a remote turn for its world lease without another task read', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-review-'));
  store = await Store.create(':memory:');
  const project = await store.createProject('Remote');
  const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  const handle = await store.registerWorld({ id: task.id, kind: 'e2b', root: '/workspace', branch: 'task', base: 'main' }, project.id) as any;
  await store.createRunnerPool({ id: 'pool', organizationId: project.organizationId!, name: 'Pool', provider: 'e2b',
    mode: 'customer', capacity: { activeWorlds: 1, cpu: 2, memoryMb: 2048, gpu: 0 }, enabled: true });
  const worlds = new WorldRegistry();
  world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  world.handle = handle;
  worlds.register({ kind: 'e2b', capabilities: { remote: true }, open: async () => world, status: async () => 'ready' } as any);
  const runners = { acquire: vi.fn(async () => ({ leaseId: (await store.requestWorldLease({ runnerPoolId: 'pool',
    organizationId: project.organizationId!, projectId: project.id, taskId: task.id, worldId: task.id })).id, runnerPoolId: 'pool' })) };
  const core = makeCoreActivities({ store, worlds, runners: runners as any, contentDir: home, profiles: new ProfileResolver(store, 'mock'),
    adapters: new Map([['mock', { provider: 'mock', runTurn: async () => ({ output: 'done', termination: { kind: 'success', status: 'fixture' } }) }]]) as any });
  vi.spyOn(Context, 'current').mockReturnValue({ heartbeat() {}, cancellationSignal: new AbortController().signal,
    info: { attempt: 1, workflowExecution: { runId: 'run', workflowId: task.id }, activityId: 'turn', currentAttemptScheduledTimestampMs: Date.now() } } as any);
  const get = vi.spyOn(store, 'getTask');
  await core.runAgentTurn({ taskId: task.id, role: 'do', agentTurnId: `${task.id}#1`, agentSlotGranted: true, worldHandle: handle, messages: [],
    task: { taskId: task.id, projectId: project.id, title: 'Work', prompt: 'work', project: {}, agents: { do: { provider: 'mock' } } } } as any);
  expect(runners.acquire).toHaveBeenCalledOnce();
  expect(get.mock.calls.filter(([id]) => id === task.id)).toHaveLength(1);
});


// pramana#3: the workflow's copy of the handle predated the machine the API
// recorded, so the World section named none, and nothing said 50 GB was pending.
it('names the recorded machine and the size the task now asks for, with one task read', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-review-'));
  store = await Store.create(':memory:');
  const project = await store.createProject('Remote', { worldProvider: 'e2b', resources: { cpu: 2, memoryMb: 2048 } });
  const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0',
    params: { prompt: 'fixture', computer: { diskGb: 50 } } });
  const stale = await store.registerWorld({ id: task.id, kind: 'e2b', root: '/workspace', branch: 'task', base: 'main' }, project.id) as any;
  await store.updateWorldMeta(stale, { computer: { cpu: 2, memoryMb: 2048 } });
  const worlds = new WorldRegistry();
  world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  world.handle = stale;
  worlds.register({ kind: 'e2b', open: async () => world, status: async () => 'ready' } as any);
  let prompt = '';
  const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'),
    adapters: new Map([['mock', { provider: 'mock', runTurn: async (input: any) => {
      prompt = input.systemPrompt;
      return { output: 'done', termination: { kind: 'success', status: 'fixture' } };
    } }]]) as any });
  const get = vi.spyOn(store, 'getTask');
  await core.runAgentTurn({ taskId: task.id, role: 'do', agentSlotGranted: true, worldHandle: stale, messages: [],
    task: { taskId: task.id, projectId: project.id, title: 'Work', prompt: 'work', project: {}, agents: { do: { provider: 'mock' } } } } as any);
  expect(prompt).toContain("Computer: 2 CPU · 2 GB. This task's computer is now 2 CPU · 2 GB · 50 GB disk");
  expect(get.mock.calls.filter(([id]) => id === task.id)).toHaveLength(1);
});

it('RT-14 polls execution state without parsing stored conversation', async () => {
  const { task } = await fixture();
  await store.db.prepare('UPDATE tasks SET lastView=?, conversation=? WHERE id=?').run(
    JSON.stringify({ status: 'waiting', agentTurn: { state: 'running' } }), 'intentionally invalid conversation', task.id);
  expect(await store.taskExecutionState(task.id)).toEqual({ status: 'waiting', agentTurn: true });
});

it('lists a project\'s saved resolutions in its own Resolve prompts only', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-review-'));
  store = await Store.create(':memory:');
  const organization = await store.createOrganization({ name: 'Acme' });
  const web = await store.createProject('Web', {}, organization.id);
  const docs = await store.createProject('Docs', {}, organization.id);
  fs.mkdirSync(path.join(home, 'skills', 'projects', web.id, 'resolve'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'projects', web.id, 'resolve', 'flaky-clone.md'), 'Retry the clone.\n');
  const worlds = new WorldRegistry();
  let prompt = '';
  const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'),
    adapters: new Map([['mock', { provider: 'mock', runTurn: async (input: any) => {
      prompt = `${input.systemPrompt}\n${JSON.stringify(input.messages)}`;
      return { output: 'done', termination: { kind: 'success', status: 'fixture' } };
    } }]]) as any });
  const resolvePrompt = async (projectId: string) => {
    const task = await store.createTask({ projectId, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
    world = await worlds.create('memory', { taskId: task.id, base: 'main' });
    vi.spyOn(worlds, 'open').mockResolvedValue(world);
    await core.runAgentTurn({ taskId: task.id, role: 'resolve', agentSlotGranted: true, worldHandle: world.handle, messages: [],
      task: { taskId: task.id, projectId, title: 'Work', prompt: 'work', project: {}, agents: { resolve: { provider: 'mock' } } } } as any);
    await world.destroy();
    vi.restoreAllMocks();
    return prompt;
  };
  expect(await resolvePrompt(web.id)).toContain('resolve/flaky-clone — Retry the clone.');
  expect(await resolvePrompt(docs.id)).not.toContain('resolve/flaky-clone');
  world = undefined;
});

it('tells the next Do turn, once, which files its last checkpoint could not save', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-review-'));
  store = await Store.create(':memory:');
  const project = await store.createProject('Notice');
  const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'fixture' } });
  const worlds = new WorldRegistry();
  world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  vi.spyOn(worlds, 'open').mockResolvedValue(world);
  let notice: string | undefined = 'Your uncommitted work could not be checkpointed: organization storage is full.';
  const checkpoints = { takeNotice: vi.fn(async () => { const value = notice; notice = undefined; return value; }) };
  const delivered: string[][] = [];
  const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'), checkpoints: checkpoints as any,
    adapters: new Map([['mock', { provider: 'mock', runTurn: async (input: any) => {
      delivered.push(input.messages.map((message: any) => message.text));
      return { output: 'done', termination: { kind: 'success', status: 'fixture' } };
    } }]]) as any });
  const turn = (messages: Array<{ id: string; text: string }>, deliveredMessages: number) => core.runAgentTurn({ taskId: task.id, role: 'do',
    agentSlotGranted: true, worldHandle: world.handle, deliveredMessages,
    messages: messages.map((message, ts) => ({ ...message, role: 'user', ts })),
    task: { taskId: task.id, projectId: project.id, title: 'Work', prompt: 'work', project: {}, agents: { do: { provider: 'mock' } } } } as any);
  const history = [{ id: 'one', text: 'first' }, { id: 'two', text: 'please continue' }];
  await turn(history, 1);
  expect(delivered[0]![1]).toBe('please continue\n\n(Your uncommitted work could not be checkpointed: organization storage is full.)');
  expect(delivered[0]![0]).toBe('first');
  await turn([...history, { id: 'three', text: 'and again' }], 2);
  expect(delivered[1]![2]).toBe('and again');
  expect(checkpoints.takeNotice).toHaveBeenCalledTimes(2);
});

// A forked agent's history is its source task's conversation; on its first
// turn it once took the new task for the old one and opened yet another task
// for work it should have done itself (tavya #777, 2026-10-29).
it('tells a forked agent, on its first turn, which task it now is and to work there', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-review-'));
  store = await Store.create(':memory:');
  const project = await store.createProject('Fork');
  const source = await store.createTask({ projectId: project.id, title: 'Original', workflow: 'software-dev', workflowVersion: '1.26.0', params: { prompt: 'original' } });
  await store.saveView(source.id, { taskId: source.id, status: 'done', messages: [{ role: 'user', text: 'earlier work' }], state: {} } as any);
  const fork = await store.createTask({ projectId: project.id, title: 'Fork of #1 do', workflow: 'software-dev', workflowVersion: '1.26.0',
    params: { prompt: 'follow up', 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } } });
  const worlds = new WorldRegistry();
  world = await worlds.create('memory', { taskId: fork.id, base: 'main' });
  vi.spyOn(worlds, 'open').mockResolvedValue(world);
  const delivered: string[] = [];
  const core = makeCoreActivities({ store, worlds, contentDir: home, profiles: new ProfileResolver(store, 'mock'),
    adapters: new Map([['mock', { provider: 'mock', runTurn: async (input: any) => {
      delivered.push(input.messages.at(-1)?.text);
      return { output: 'done', termination: { kind: 'success', status: 'fixture' } };
    } }]]) as any });
  const turn = (session?: string) => core.runAgentTurn({ taskId: fork.id, role: 'do', agentSlotGranted: true, worldHandle: world.handle,
    deliveredMessages: 0, ...(session ? { session } : {}), messages: [{ id: 'm1', role: 'user', text: 'Also fix the docs', ts: 0 }],
    task: { taskId: fork.id, projectId: project.id, title: fork.title, prompt: 'follow up', project: {},
      agents: { do: { provider: 'mock', resumeFrom: { taskId: source.id, role: 'do' } } } } } as any);
  await turn();
  expect(delivered[0]).toBe(`Also fix the docs\n\n(You are now task #${fork.num}, a fork of task #${source.num}'s Agent: the conversation before this message happened there. `
    + `Work here, in this task's own world and branch ${world.handle.branch}, and do what is asked yourself rather than creating a new task for it.)`);
  // Once it has its own session, it is no longer told.
  await turn('own-session');
  expect(delivered[1]).toBe('Also fix the docs');
});

it('tells the agent the console addresses of its task, project and organization, so it links what it mentions', async () => {
  vi.stubEnv('KARMAX_PUBLIC_URL', 'https://tavya.example/');
  try {
    const { project, task, run } = await fixture();
    const organization = (await store.getOrganization(project.organizationId!))!;
    const org = `https://tavya.example/${organization.slug}`;
    const prompt = await run();
    expect(prompt).toContain(`This task: ${org}/prompt/tasks/${task.num ?? task.id}.`);
    expect(prompt).toContain(`This project: ${org}/prompt — /tasks/<n>`);
    expect(prompt).toContain(`Its organization: ${org} — /wiki#<page path>`);
    expect(prompt).toContain(`e.g. [#12](${org}/prompt/tasks/12)`);
    // The built-in working instructions ask for it too.
    expect(prompt).toMatch(/When you refer to a task, project, wiki page, setting or anything else in \S+, link to it/);
  } finally { vi.unstubAllEnvs(); }
});
