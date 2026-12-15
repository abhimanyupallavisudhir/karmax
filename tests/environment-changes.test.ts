import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { ProjectEnvironment } from '../src/store/project-environment.js';
import { environmentDiffMarkdown, mergedField, patchFor, settleReviewedEnvironmentChanges, taskEnvironmentChanges } from '../src/platform/environment-changes.js';
import { FORM_SAVE_TARGETS } from '../src/domain/message-forms.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Environment changes an agent proposes (wiki features/project-environment):
 * the owner asked (2026-12-15) that agents ask permission to edit Project
 * Settings → Environment rather than tell a person to (property-rights #3:
 * "set the install command for property-rights to `bash scripts/setup.sh`").
 * The workflow half (Review → Confirm, Exclude, cancel) is
 * tests/environment-change-workflow.test.ts.
 */

describe('applying a change edits only the fields it names', () => {
  it('keeps a field nobody touched since, and merges into one a person changed meanwhile', () => {
    expect(mergedField(['a'], ['a', 'b'], ['a'])).toEqual(['a', 'b']);
    // A person added "c" after the proposal: kept, with the proposal's "b" added and its removal of "a" applied.
    expect(mergedField(['a'], ['b'], ['a', 'c'])).toEqual(['c', 'b']);
    const { patch, merged } = patchFor({ change: { install: { app: ['npm ci', 'lake exe cache get'] } }, before: { install: { app: ['npm ci'] } } },
      { setup: ['apt-get install -y texlive'], install: { app: ['npm ci'], api: ['pip install -r requirements.txt'] }, boot: ['service postgresql start'] });
    expect(patch).toEqual({ install: { app: ['npm ci', 'lake exe cache get'] } });
    expect(merged).toBe(false);
  });

  it('shows the diff and each command it ran', () => {
    const diff = environmentDiffMarkdown({ change: { setup: ['apt-get install -y texlive', 'curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y'] },
      before: { setup: ['apt-get install -y texlive', 'apt-get install -y old'] },
      checks: [{ field: 'setup', command: 'curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y', exitCode: 0, durationMs: 41_000, ranAt: 1 }] });
    expect(diff).toContain('**Setup**');
    expect(diff).toContain('- apt-get install -y old\n  apt-get install -y texlive\n+ curl -sSf');
    expect(diff).toContain('✓ `curl -sSf https://elan.lean-lang.org/elan-init.sh | sh -s -- -y` · 41 s');
  });

  it('a form an agent writes can no longer save the recipe: the tool is the one way', () => {
    expect(FORM_SAVE_TARGETS.some((target) => target.route.includes('/environment'))).toBe(false);
  });
});

describe.each(storeBackends)('proposing an environment change ($name)', ({ open }) => {
  async function fixture(options: { authorizer?: string[]; workflowVersion?: string; longRunning?: boolean } = {}) {
    const store = await open();
    onTestFinished(() => store.close());
    await store.claimPersonalOrganization('owner');
    store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'dev', name: 'Dev' }, { id: 'maint', name: 'Mo' }]);
    const project = await store.createProject('Property rights');
    const authorization = await AuthorizationService.create(store);
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
    await authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    for (const [userId, role] of [['owner', 'owner'], ['maint', 'maintainer'], ['dev', 'member']] as const) {
      await store.setOrganizationMembership('org_personal', userId, role === 'owner' ? 'owner' : 'member');
      await store.setProjectMembership(project.id, { kind: 'user', userId }, role === 'member' ? 'member' : role === 'owner' ? 'owner' : 'maintainer');
    }
    const environments = new ProjectEnvironment(store);
    await environments.setSpec(project.id, { setup: ['echo base-setup'], install: { paper: ['echo base-install'] }, boot: ['echo boot'] });
    // The task's computer: a real checkout folder, commands run by real bash.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-change-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'paper'));
    const ran: Array<{ command: string; cwd?: string }> = [];
    const world = {
      exec: async (_cmd: string, args: string[], opts: { cwd?: string } = {}) => {
        ran.push({ command: args[1]!, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
        const result = spawnSync('bash', ['-c', args[1]!], { cwd: opts.cwd ?? root, encoding: 'utf8' });
        return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const tokens = new TokenAuthority(store);
    const api = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => undefined }) } } as any,
      taskQueue: 'test', tokens, authorization,
      worlds: { open: async (handle: any) => ({ ...world, handle }) } as any });
    const task = await store.createTask({ projectId: project.id, title: 'Typeset the paper', workflow: 'software-dev',
      workflowVersion: options.workflowVersion ?? '1.30.0', createdBy: { kind: 'user', userId: 'dev' },
      params: { prompt: 'build the PDF', ...(options.authorizer ? { authorizer: options.authorizer } : {}),
        ...(options.longRunning ? { longRunning: true } : {}) } as any });
    await store.registerWorld({ kind: 'worktree', id: task.id, root, branch: 'tavya/t', base: 'main', target: 'main',
      repos: [{ name: 'paper', repo: 'git@github.com:acme/paper.git', root: path.join(root, 'paper'), branch: 'tavya/t', base: 'main' }] } as any, project.id);
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', messages: [],
      actions: [], state: {}, updatedAt: Date.now() } as any);
    const person = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, project.id, 'org_personal'), project.id, undefined, 'org_personal')).token;
    // The task's own agent, holding even project:settings:write: it still only proposes.
    const agent = async () => {
      const held = [...await authorization.capabilities('user:owner', project.id, 'org_personal')];
      return (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}:do`,
        projectId: project.id, organizationId: 'org_personal', ceiling: held, grantorCaps: held })).token;
    };
    return { store, api, project, task, environments, ran, root, person, agent };
  }

  it('runs each new command in the task\'s computer, records its exit code and duration, and rides with the Review', async () => {
    const f = await fixture();
    const result = await f.api.proposeEnvironmentChange(await f.agent(), {
      setup: ['echo base-setup', 'echo texlive > ../setup-ran'], install: { paper: ['echo base-install', 'pwd > install-ran'] },
      why: 'The paper builds with lualatex and Lean.' });
    expect(result).toMatchObject({ via: 'review', checks: [{ command: 'echo texlive > ../setup-ran', exitCode: 0 }, { command: 'pwd > install-ran', exitCode: 0 }] });
    // Only the commands the edit adds ran; Install in its repository's checkout.
    expect(f.ran).toEqual([{ command: 'echo texlive > ../setup-ran' }, { command: 'pwd > install-ran', cwd: path.join(f.root, 'paper') }]);
    expect(fs.readFileSync(path.join(f.root, 'paper', 'install-ran'), 'utf8').trim()).toBe(path.join(f.root, 'paper'));
    const [change] = await f.api.listEnvironmentChanges(await f.person('dev'), f.task.id);
    expect(change).toMatchObject({ status: 'pending', via: 'review', before: { setup: ['echo base-setup'], install: { paper: ['echo base-install'] } } });
    expect(change!.checks.every((check) => typeof check.durationMs === 'number' && check.durationMs >= 0)).toBe(true);
    expect(change!.diff).toContain('+ pwd > install-ran');
    // Nothing changed until Confirm; no one was asked.
    expect(await f.environments.spec(f.project.id)).toEqual({ setup: ['echo base-setup'], install: { paper: ['echo base-install'] }, boot: ['echo boot'] });
    expect((await f.store.eventsSince(f.task.id, 0)).map((event) => event.type)).not.toContain('environment.approval-requested');
    // A person cannot apply a Review's change outside its Review.
    await expect(f.api.decideEnvironmentChange(await f.person('owner'), f.task.id, change!.id, 'apply')).rejects.toThrow(/rides with its task's Review/);
  });

  it('refuses a command that fails, an edit that changes nothing, and an unknown repository', async () => {
    const f = await fixture();
    await expect(f.api.proposeEnvironmentChange(await f.agent(), { setup: ['echo base-setup', 'echo oops >&2; exit 3'] }))
      .rejects.toThrow(/`echo oops >&2; exit 3` exited 3 after .*:\noops\nNothing was proposed/);
    await expect(f.api.proposeEnvironmentChange(await f.agent(), { boot: ['echo boot'] })).rejects.toThrow(/already has exactly these commands/);
    await expect(f.api.proposeEnvironmentChange(await f.agent(), { install: { site: ['npm ci'] } })).rejects.toThrow(/no repository "site" here; its repositories: paper/);
    expect(await taskEnvironmentChanges(f.store, f.task.id)).toEqual([]);
    // Removing a command runs nothing.
    await f.api.proposeEnvironmentChange(await f.agent(), { boot: [] });
    expect(f.ran.map((entry) => entry.command)).toEqual(['echo oops >&2; exit 3']);
  });

  it('on Confirm applies Install alone and leaves Setup and Boot as they are; Exclude leaves it out', async () => {
    const f = await fixture();
    await f.api.proposeEnvironmentChange(await f.agent(), { install: { paper: ['echo base-install', 'echo cache'] } });
    // A person edits Setup meanwhile: untouched by the Install change.
    await f.environments.patchSpec(f.project.id, { setup: ['echo base-setup', 'echo person'] });
    const [applied] = await settleReviewedEnvironmentChanges(f.store, f.task.id);
    expect(applied).toMatchObject({ status: 'applied', resolution: { action: 'apply', by: `task:${f.task.id}:review` } });
    expect(await f.environments.spec(f.project.id)).toEqual({ setup: ['echo base-setup', 'echo person'],
      install: { paper: ['echo base-install', 'echo cache'] }, boot: ['echo boot'] });
    // A retried activity applies nothing twice.
    expect(await settleReviewedEnvironmentChanges(f.store, f.task.id)).toEqual([]);

    const g = await fixture();
    await g.api.proposeEnvironmentChange(await g.agent(), { setup: ['echo base-setup', 'echo more'] });
    const [change] = await taskEnvironmentChanges(g.store, g.task.id);
    await g.store.saveView(g.task.id, { taskId: g.task.id, title: 't', workflow: 'software-dev', stage: 'review', status: 'waiting', messages: [],
      actions: [], state: {}, updatedAt: Date.now() } as any);
    // Whoever may act on the Review (task:review:execute) may leave it out of the Confirm.
    await expect(g.api.setEnvironmentChangeExcluded(await g.person('dev'), g.task.id, change!.id, true)).resolves.toMatchObject({ excluded: true });
    expect(await settleReviewedEnvironmentChanges(g.store, g.task.id)).toEqual([]);
    expect((await g.environments.spec(g.project.id))!.setup).toEqual(['echo base-setup']);
    await g.api.setEnvironmentChangeExcluded(await g.person('dev'), g.task.id, change!.id, false);
    expect(await settleReviewedEnvironmentChanges(g.store, g.task.id)).toHaveLength(1);
    expect((await g.environments.spec(g.project.id))!.setup).toEqual(['echo base-setup', 'echo more']);
    await expect(g.api.setEnvironmentChangeExcluded(await g.person('dev'), g.task.id, change!.id, true)).rejects.toThrow(/before its Review is confirmed/);
  });

  it('proposing again supersedes the pending one', async () => {
    const f = await fixture();
    const first = await f.api.proposeEnvironmentChange(await f.agent(), { setup: ['echo base-setup', 'echo one'] });
    const second = await f.api.proposeEnvironmentChange(await f.agent(), { setup: ['echo base-setup', 'echo two'] });
    expect((await taskEnvironmentChanges(f.store, f.task.id)).map((change) => [change.id, change.status]))
      .toEqual([[first.id, 'superseded'], [second.id, 'pending']]);
  });

  it('a task that will not reach Review asks its Authorizer: one click applies it, the person sees the diff', async () => {
    // The task's Authorizer names its creator (a Developer, who may not change settings) and Mo, a maintainer.
    const f = await fixture({ authorizer: ['@creator', 'user:maint'], longRunning: true });
    const proposed = await f.api.proposeEnvironmentChange(await f.agent(), { install: { paper: ['echo base-install', 'echo lake-cache'] },
      why: 'lake exe cache get needs the checkout.' });
    expect(proposed).toMatchObject({ via: 'approval', message: expect.stringContaining('Authorizer') });
    const [change] = await taskEnvironmentChanges(f.store, f.task.id);
    expect(change).toMatchObject({ via: 'approval', audience: ['user:maint'] });
    const requested = (await f.store.eventsSince(f.task.id, 0)).find((event) => event.type === 'environment.approval-requested')!;
    expect(requested.payload).toMatchObject({ requestId: change!.id, audience: ['user:maint'], ask: "Change Install in paper in the project's environment" });
    // For me: Mo is asked; Dev, who cannot apply it, is not.
    const inbox = async (userId: string) => (await f.store.listInbox(userId, 'org_personal')).filter((row) => row.taskId === f.task.id && row.kind === 'approval-requested');
    expect(await inbox('maint')).toHaveLength(1);
    expect(await inbox('dev')).toEqual([]);
    // The Status card's Needs-you item: the diff in its body, Apply and Decline for whoever may decide.
    const item = async (userId: string) => (await f.api.listTodos(await f.person(userId), f.task.id)).items.find((entry) => entry.kind === 'environment')!;
    const mine = await item('maint');
    expect(mine).toMatchObject({ title: "Change Install in paper in the project's environment", mayDecide: true, done: false,
      actions: [{ label: 'Apply', primary: true }, { label: 'Decline' }] });
    expect(mine.body).toContain('lake exe cache get needs the checkout.');
    expect(mine.body).toContain('+ echo lake-cache');
    expect(await item('dev')).toMatchObject({ mayDecide: false, waitingOn: 'Mo' });
    // Neither the proposing task itself, holding project:settings:write, nor a developer may apply it.
    await expect(f.api.decideEnvironmentChange(await f.agent(), f.task.id, change!.id, 'apply')).rejects.toThrow(/does not decide its own environment change/);
    await expect(f.api.decideEnvironmentChange(await f.person('dev'), f.task.id, change!.id, 'apply')).rejects.toThrow();
    // Mo's click: Install only; Setup and Boot untouched.
    const route = mine.actions!.find((action) => action.label === 'Apply')!.route;
    expect(route).toEqual({ method: 'POST', path: `/api/tasks/${f.task.id}/environment-changes/${change!.id}/apply`, body: {} });
    await expect(f.api.decideEnvironmentChange(await f.person('maint'), f.task.id, change!.id, 'apply')).resolves.toMatchObject({ status: 'applied' });
    expect(await f.environments.spec(f.project.id)).toEqual({ setup: ['echo base-setup'], install: { paper: ['echo base-install', 'echo lake-cache'] }, boot: ['echo boot'] });
    expect(await inbox('maint')).toEqual([]);
    expect(await item('maint')).toMatchObject({ done: true, doneBy: 'user:maint' });
    expect((await f.store.db.prepare("SELECT detail FROM audit_log WHERE action='environment:change-apply'").all() as any[]).length).toBe(1);
  });

  it('with nobody its Authorizer names able, asks the project\'s maintainers; Decline, Ignore and withdraw', async () => {
    const f = await fixture({ authorizer: ['@creator'] });
    const proposed = await f.api.proposeEnvironmentChange(await f.agent(), { setup: ['echo base-setup', 'echo x'], now: true });
    expect(proposed).toMatchObject({ via: 'approval', message: expect.stringContaining("project's maintainers") });
    const [change] = await taskEnvironmentChanges(f.store, f.task.id);
    expect(change).toMatchObject({ audience: ['@maintainers'], authorizerRoute: { field: ['@creator'], asked: [], fallback: true, unable: ['user:dev'] } });
    expect((await f.store.listInbox('maint', 'org_personal')).filter((row) => row.taskId === f.task.id)).toHaveLength(1);
    // Ignore: it asks nobody, still answerable.
    await f.api.decideEnvironmentChange(await f.person('maint'), f.task.id, change!.id, 'decline', { dismiss: true });
    expect((await f.store.listInbox('maint', 'org_personal')).filter((row) => row.taskId === f.task.id && row.kind === 'approval-requested')).toEqual([]);
    await expect(f.api.decideEnvironmentChange(await f.person('owner'), f.task.id, change!.id, 'decline')).resolves.toMatchObject({ status: 'declined' });
    expect((await f.environments.spec(f.project.id))!.setup).toEqual(['echo base-setup']);

    // Withdrawn by the asking task: closed everywhere.
    await f.api.proposeEnvironmentChange(await f.agent(), { setup: ['echo base-setup', 'echo y'], now: true });
    const pending = (await taskEnvironmentChanges(f.store, f.task.id)).at(-1)!;
    await f.api.withdrawAsk(await f.agent(), `environment:${pending.id}`, { reason: 'Not needed after all' });
    expect((await taskEnvironmentChanges(f.store, f.task.id)).at(-1)).toMatchObject({ status: 'withdrawn' });
  });

  it('a cancelled task\'s change is never applied', async () => {
    const f = await fixture({ authorizer: ['user:maint'] });
    await f.api.proposeEnvironmentChange(await f.agent(), { boot: ['echo boot', 'echo late'], now: true });
    const [change] = await taskEnvironmentChanges(f.store, f.task.id);
    await f.store.saveView(f.task.id, { taskId: f.task.id, title: 't', workflow: 'software-dev', stage: 'do', status: 'cancelled', messages: [],
      actions: [], state: {}, updatedAt: Date.now() } as any);
    await expect(f.api.decideEnvironmentChange(await f.person('maint'), f.task.id, change!.id, 'apply')).rejects.toThrow(/cancelled/);
    expect((await f.api.listTodos(await f.person('maint'), f.task.id)).items.find((entry) => entry.kind === 'environment')).toBeUndefined();
    expect((await f.environments.spec(f.project.id))!.boot).toEqual(['echo boot']);
  });

  it('a workflow whose Review applies no project data asks for approval instead', async () => {
    const f = await fixture({ workflowVersion: '1.10.0' });
    expect(await f.api.proposeEnvironmentChange(await f.agent(), { boot: ['echo boot', 'echo z'] })).toMatchObject({ via: 'approval' });
  });
});
