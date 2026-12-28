// Task titles are manual or automatic (wiki features/task-titles): a title
// someone gives stays; without one the task is named by derivedTitle — the
// same function the console's title field runs — and an unstarted task's
// automatic title follows its prompt. Renaming works at any stage, touches
// neither the prompt nor the agents, and an empty title gives the automatic one back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { sessionCapabilities } from '../src/auth/app-grants.js';
import { derivedTaskTitle, givenTaskTitle, isDerivedTaskTitle } from '../src/domain/task-title.js';
import { coordinatorRolePrompt } from '../src/domain/coordinator.js';

// The console's own copy: the one function both run.
const { derivedTitle } = (globalThis as any).TavyaTaskTitle;

describe('derivedTitle (one function for the console and the server)', () => {
  it('names a task by the first line of its prompt, cut at a word', () => {
    expect(derivedTitle({ prompt: '\n  Fix   the login\nwith details' })).toBe('Fix the login');
    expect(derivedTitle({ prompt: '' , command: 'npm test' })).toBe('npm test');
    expect(derivedTitle({ prompt: '   ' })).toBe('Task');
    const long = derivedTitle({ prompt: 'word '.repeat(40) });
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith('word…')).toBe(true);
  });

  it('names a dictated prompt by what was said, not its mark for agents', () => {
    expect(derivedTitle({ prompt: '[narrated:] Fix the log in page\nand its footer' })).toBe('Fix the log in page');
    expect(derivedTitle({ prompt: '[narrated:] \nFix it' })).toBe('Fix it');
    expect(derivedTaskTitle({ prompt: '[narrated:] Fix the log in page' })).toBe('Fix the log in page');
  });

  it('names a fork with nothing asked yet after the task it forks, readably, however deep', () => {
    expect(derivedTitle({ prompt: '' }, { forkOf: { num: 3, title: 'Dark mode' } })).toBe('Fork of #3: Dark mode');
    // What a person asks names it, a fork (a Continue) too.
    expect(derivedTitle({ prompt: 'Now add tests' }, { forkOf: { num: 3, title: 'Dark mode' } })).toBe('Now add tests');
    expect(derivedTitle({}, { forkOf: { num: 5, title: 'Fork of #3: Dark mode' } })).toBe('Fork of #5: Dark mode');
    // The former "Fork of #3 do" names no work: the number is all there is.
    expect(derivedTitle({}, { forkOf: { num: 5, title: 'Fork of #3 do' } })).toBe('Fork of #5');
    expect(derivedTitle({}, { forkOf: { num: null, title: 'Draft idea' } })).toBe('Fork of Draft idea');
    expect(derivedTitle({}, { forkOf: { num: 9, title: 'x'.repeat(200) } }).length).toBeLessThanOrEqual(80);
  });

  it('the server wraps it: a co-ordinator by its role, a given title on one line', () => {
    expect(derivedTaskTitle({ prompt: coordinatorRolePrompt('project'), coordinator: { hours: 4 } })).toBe('CEO');
    expect(derivedTaskTitle({ prompt: 'Own words', coordinator: { hours: 4 } })).toBe('Own words');
    expect(givenTaskTitle('  Ship\n the   thing ')).toBe('Ship the thing');
    expect(givenTaskTitle('   ')).toBeUndefined();
    expect(givenTaskTitle(42)).toBeUndefined();
    expect(isDerivedTaskTitle('Fork of #3 do', { prompt: '', 'agent:do': { resumeFrom: { taskId: 't', role: 'do' } } })).toBe(true);
    expect(isDerivedTaskTitle('Fork of #3 do', { prompt: '' })).toBe(false);
  });
});

async function fixture(file = ':memory:') {
  const store = (await Store.create(file));
  (await store.claimPersonalOrganization('owner'));
  const project = (await store.createProject('Work'));
  const authorization = (await AuthorizationService.create(store));
  (await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' }));
  (await authorization.grant('system:test', { principalId: 'user:viewer', scopeKey: projectScope(project.id), profileId: 'viewer' }));
  const tokens = new TokenAuthority(store);
  const mint = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`, (await sessionCapabilities(authorization, userId, undefined,
    { projectId: project.id, organizationId: 'org_personal' })), project.id, undefined, 'org_personal')).token;
  const token = await mint('owner');
  const signals: unknown[] = [];
  const client = { workflow: {
    getHandle: () => ({ query: async () => undefined, signal: async (...args: unknown[]) => { signals.push(args); } }),
    start: async () => ({}), signalWithStart: async (...args: unknown[]) => { signals.push(args); },
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const draft = (params: Record<string, unknown>, title?: string) => api.createTask(token, { projectId: project.id, workflow: 'software-dev',
    ...(title !== undefined ? { title } : {}), draft: true, params } as any);
  const edit = (id: string, prompt: string) => api.updateArmedParams(token, id, { prompt }, { replace: true, keepArmed: false });
  return { store, api, token, project, signals, draft, edit, viewer: () => mint('viewer'), authorization };
}

describe('manual and automatic titles', () => {
  it('without a title a task is automatic and follows its prompt; given one, it is manual and stays', async () => {
    const f = await fixture();
    const auto = await f.draft({ prompt: 'Fix the login' });
    expect(auto).toMatchObject({ title: 'Fix the login', titleManual: false });
    expect((await f.edit(auto.id, 'Add a dark mode\nand more')).title).toBe('Add a dark mode');

    const named = await f.draft({ prompt: 'Fix the login' }, 'Login, finally');
    expect(named).toMatchObject({ title: 'Login, finally', titleManual: true });
    // A prompt edit never renames it, even to what its prompt would say.
    expect((await f.edit(named.id, 'Something else')).title).toBe('Login, finally');
    // Even a title that happens to equal the derivation stays manual.
    const same = await f.draft({ prompt: 'Same words' }, 'Same words');
    expect(same.titleManual).toBe(true);
    expect((await f.edit(same.id, 'Other words')).title).toBe('Same words');
    await f.store.close();
  });

  it('renaming makes a title manual; an empty one gives back the automatic title, which follows again', async () => {
    const f = await fixture();
    const task = await f.draft({ prompt: 'Fix the login' });
    const renamed = await f.api.renameTask(f.token, task.id, '  Login,\n finally ');
    expect(renamed).toMatchObject({ title: 'Login, finally', titleManual: true });
    expect((await f.edit(task.id, 'Prompt edited')).title).toBe('Login, finally');
    expect(await f.api.renameTask(f.token, task.id, '')).toMatchObject({ title: 'Prompt edited', titleManual: false });
    expect((await f.edit(task.id, 'Edited again')).title).toBe('Edited again');
    // The prompt itself was never touched by a rename.
    expect((await f.store.getTask(task.id))!.params.prompt).toBe('Edited again');
    await f.store.close();
  });

  it('renames a started task in place: its page shows it, its agents are not told, its prompt is unchanged', async () => {
    const f = await fixture();
    const record = await f.store.createTask({ projectId: f.project.id, title: 'Fix the login', titleManual: false, workflow: 'software-dev',
      workflowVersion: '1.27.0', createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'Fix the login' } });
    // Its workflow's view keeps the title it started with.
    await f.store.saveView(record.id, { taskId: record.id, title: 'Fix the login', workflow: 'software-dev', stage: 'review', status: 'waiting',
      messages: [], state: {}, actions: [] } as any);
    for (const stage of ['review', 'merge', 'done']) {
      await f.store.saveView(record.id, { taskId: record.id, title: 'Fix the login', workflow: 'software-dev', stage, status: stage === 'done' ? 'done' : 'waiting',
        messages: [], state: {}, actions: [] } as any);
      const title = `Login (${stage})`;
      expect((await f.api.renameTask(f.token, record.id, title)).title).toBe(title);
      expect((await f.api.getTaskView(f.token, record.id))?.title).toBe(title);
      expect((await f.api.getTaskView(f.token, record.id))?.mayEdit).toBe(true);
    }
    expect(f.signals).toEqual([]);
    expect((await f.store.getTask(record.id))!.params.prompt).toBe('Fix the login');
    // A started task's automatic title is its prompt's.
    expect((await f.api.renameTask(f.token, record.id, null))).toMatchObject({ title: 'Fix the login', titleManual: false });
    await f.store.close();
  });

  it('renames every attempt of a task; a reader who may not edit it cannot rename it', async () => {
    const f = await fixture();
    const task = await f.draft({ prompt: 'Fix the login' });
    const other = await f.api.addAttempt(f.token, task.id);
    expect(other.titleManual).toBe(false);
    await f.api.renameTask(f.token, task.id, 'Login');
    expect((await f.store.getTask(other.id))).toMatchObject({ title: 'Login', titleManual: true });
    const viewer = await f.viewer();
    await expect(f.api.renameTask(viewer, task.id, 'Mine now')).rejects.toThrow(/task:edit/);
    expect((await f.api.getTaskView(viewer, task.id))?.mayEdit).toBeUndefined();
    expect((await f.store.getTask(task.id))!.title).toBe('Login');
    await f.store.close();
  });

  it('a fork is named "Fork of #N: its title" until it asks something or someone names it, and a manual name survives re-derivation', async () => {
    const f = await fixture();
    const source = await f.store.createTask({ projectId: f.project.id, title: 'Dark mode', workflow: 'software-dev', workflowVersion: '1.27.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'Add a dark mode' } });
    await f.store.saveView(source.id, { taskId: source.id, title: 'Dark mode', workflow: 'software-dev', stage: 'do', status: 'waiting',
      messages: [{ id: 'm0', role: 'user', text: 'Add a dark mode', ts: 1 }, { id: 'a1', role: 'agent', text: 'Done', ts: 2 }], state: {}, actions: [] } as any);
    await f.store.kvSet(`session:${source.id}:do`, 'native-session');
    const num = (await f.store.getTask(source.id))!.num;
    expect(num).toBeTypeOf('number');
    const fork = await f.api.forkTaskAgent(f.token, { taskId: source.id, draft: true });
    expect(fork).toMatchObject({ title: `Fork of #${num}: Dark mode`, titleManual: false });
    // Its first message names it; with none again, it is the fork's (the form sends its agent with every edit).
    const forked = { 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } };
    const said = (prompt: string) => f.api.updateArmedParams(f.token, fork.id, { prompt, ...forked }, { replace: true, keepArmed: false });
    expect((await said('Now add tests')).title).toBe('Now add tests');
    expect((await said('')).title).toBe(fork.title);
    await f.api.renameTask(f.token, fork.id, 'Dark mode tests');
    expect((await f.api.updateArmedParams(f.token, fork.id, { prompt: 'Now add more tests',
      'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } }, { replace: true, keepArmed: false })).title).toBe('Dark mode tests');
    // Named when forked, a fork is manual.
    expect(await f.api.forkTaskAgent(f.token, { taskId: source.id, draft: true, title: 'Try another way' }))
      .toMatchObject({ title: 'Try another way', titleManual: true });
    await f.store.close();
  });
});

describe('titles stored before they were manual or automatic', () => {
  it('every title is kept as manual, except an unstarted task whose title is what its params name it now', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titles-'));
    const file = path.join(dir, 'karmax.db');
    const f = await fixture(file);
    const make = (title: string, params: { prompt: string } & Record<string, unknown>) => f.store.createTask({ projectId: f.project.id, title, workflow: 'software-dev',
      workflowVersion: '1.27.0', params });
    const source = await make('Dark mode', { prompt: 'Add a dark mode' });
    const derivedDraft = await make('Fix the login', { prompt: 'Fix the login', draft: true });
    const legacyDraft = await make('Fix the login\twith a long first line', { prompt: 'Fix the login\twith a long first line\nmore', draft: true });
    const namedDraft = await make('Login, finally', { prompt: 'Fix the login', draft: true });
    const armed = await make('Nightly build', { prompt: 'Nightly build', triggerState: 'armed' });
    const series = await make('#{{issue.number}} {{issue.title}}', { prompt: 'Triage it', repeatable: true });
    const oldFork = await make('Fork of #1 do', { prompt: '', draft: true, 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } });
    const started = await make('Fix the login', { prompt: 'Fix the login' });
    await f.store.close();
    // As an installation from before titleManual existed.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec('ALTER TABLE tasks DROP COLUMN titleManual');
    db.close();

    const store = await Store.create(file);
    const manual = async (id: string) => (await store.getTask(id))!.titleManual;
    expect(await manual(derivedDraft.id)).toBe(false);
    expect(await manual(legacyDraft.id)).toBe(false);
    expect(await manual(namedDraft.id)).toBe(true);
    expect(await manual(armed.id)).toBe(false);
    expect(await manual(series.id)).toBe(true);
    expect(await manual(oldFork.id)).toBe(false);
    expect(await manual(started.id)).toBe(true);
    expect(await manual(source.id)).toBe(true);
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
