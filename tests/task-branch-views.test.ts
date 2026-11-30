// A task's own version of the wiki and Files (src/platform/task-branch-views.ts):
// every attempt listed, labelled, principal first; released worlds left out;
// a link resolves against its writer's attempt until that task lands.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { filesViewOpens, linkedTaskView, listTaskBranchViews, wikiViewOpens } from '../src/platform/task-branch-views.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('test');
  const project = await store.createProject('Acme');
  const other = await store.createProject('Elsewhere');
  const make = (title: string, intentId?: string) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: title }, ...(intentId ? { intentId } : {}) });
  const world = async (task: { id: string }, state: string, projectId = project.id) => {
    const handle: any = { kind: 'fake-remote', id: task.id, root: `/remote/${task.id}`, branch: `tavya/${task.id}`, base: 'main',
      repos: [{ name: 'project-wiki', role: 'project-wiki', repo: 'git@github.com:acme/wiki.git', root: `/remote/${task.id}/project-wiki`,
        branch: `tavya/${task.id}`, base: 'main', target: 'main' }] };
    await store.registerWorld(handle, projectId);
    if (state !== 'ready') await store.setWorldState(handle, state as any);
    return handle;
  };
  const status = (task: { id: string; title: string }, value: 'active' | 'done') => store.saveView(task.id, { taskId: task.id, title: task.title,
    workflow: 'software-dev', stage: value === 'done' ? 'done' : 'do', status: value, messages: [], actions: [], state: {}, updatedAt: 1 } as any);
  // #1 has three attempts: the first parked, the second running, the third's world released.
  const a1 = await make('Several attempts');
  const a2 = await make('Several attempts', a1.intentId);
  const a3 = await make('Several attempts', a1.intentId);
  await world(a1, 'parked'); await world(a2, 'ready'); await world(a3, 'released');
  // #2 has one attempt, running; #3 landed but its world is not cleaned up yet; #4 never started.
  const single = await make('One attempt'); await world(single, 'ready');
  const landed = await make('Landed'); await world(landed, 'parked'); await status(landed, 'done');
  await make('Queued');
  const foreign = await store.createTask({ projectId: other.id, title: 'Other project', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
  await world(foreign, 'ready', other.id);
  return { store, project, a1, a2, a3, single, landed, foreign, status };
}

describe('task branch views', () => {
  it('lists every attempt whose world still opens, labelled, newest task first and its principal attempt first', async () => {
    const f = await fixture();
    const views = await listTaskBranchViews(f.store, f.project.id, filesViewOpens);
    expect(views.map((view) => [view.label, view.id, view.key, view.principal])).toEqual([
      ['#3', f.landed.id, '3', true],
      ['#2', f.single.id, '2', true],
      ['#1 · attempt 1', f.a1.id, '1', true],
      ['#1 · attempt 2', f.a2.id, f.a2.id, false],
    ]);
    expect(views.find((view) => view.id === f.a2.id)).toMatchObject({ attempt: 2, branch: `tavya/${f.a2.id}`, state: 'ready', merged: false });
    expect(views.find((view) => view.id === f.landed.id)?.merged).toBe(true);
    // The released attempt is not offered: it would not open.
    expect(views.some((view) => view.id === f.a3.id)).toBe(false);
    expect(await listTaskBranchViews(f.store, f.project.id, filesViewOpens, { limit: 3 })).toHaveLength(3);

    // Another attempt made principal comes first, and takes the task's number.
    await f.store.setPrincipalAttempt(f.a2.id);
    const again = await listTaskBranchViews(f.store, f.project.id, filesViewOpens);
    expect(again.filter((view) => view.num === 1).map((view) => [view.label, view.key])).toEqual([
      ['#1 · attempt 2', '1'], ['#1 · attempt 1', f.a1.id]]);
  });

  it('a wiki view also opens on a released world whose branch the wiki still has', async () => {
    const f = await fixture();
    const without = await listTaskBranchViews(f.store, f.project.id, wikiViewOpens([]));
    expect(without.some((view) => view.id === f.a3.id)).toBe(false);
    const withBranch = await listTaskBranchViews(f.store, f.project.id, wikiViewOpens([`tavya/${f.a3.id}`]));
    expect(withBranch.find((view) => view.id === f.a3.id)?.label).toBe('#1 · attempt 3');
  });

  it("a link resolves against its writer's attempt until the task lands, then the default branch", async () => {
    const f = await fixture();
    const linked = (key: string) => linkedTaskView(f.store, f.project.id, key, filesViewOpens).then((view) => view?.id ?? null);
    expect(await linked('2')).toBe(f.single.id);
    expect(await linked('1')).toBe(f.a1.id);
    // An attempt other than the principal is its own branch.
    expect(await linked(f.a2.id)).toBe(f.a2.id);
    // Deleted (released world), landed, never started, or not this project's: the default branch.
    expect(await linked(f.a3.id)).toBeNull();
    expect(await linked('3')).toBeNull();
    expect(await linked('4')).toBeNull();
    expect(await linked('99')).toBeNull();
    expect(await linked(f.foreign.id)).toBeNull();
    // Once #2 lands, its old links open on the default branch.
    await f.status(f.single, 'done');
    expect(await linked('2')).toBeNull();
  });

  it('the wiki API lists each attempt and answers where a link opens', async () => {
    const f = await fixture();
    const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-task-views-'));
    dirs.push(contentDir);
    const tokens = new TokenAuthority();
    const token = (await tokens.mintPrincipal('user:test', ['*'], f.project.id)).token;
    const api = new KarmaxApi({ store: f.store, client: {} as any, taskQueue: 'tq', tokens, contentDir } as any);
    const refs = await api.wikiViews(token, f.project.id);
    expect(refs.tasks.map((view) => view.label)).toEqual(['#3', '#2', '#1 · attempt 1', '#1 · attempt 2']);
    expect((await api.wikiLinkView(token, f.project.id, f.a2.id))?.label).toBe('#1 · attempt 2');
    expect(await api.wikiLinkView(token, f.project.id, '3')).toBeUndefined();
  });
});
