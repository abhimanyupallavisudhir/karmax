import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { ProjectEnvironment } from '../src/store/project-environment.js';
import { environmentDiffMarkdown, mergedField, openEnvironmentChanges, patchFor, settleReviewedEnvironmentChanges, taskEnvironmentChanges,
  updateEnvironmentChange } from '../src/platform/environment-changes.js';
import { CHECK_LEASE_MS } from '../src/platform/environment-change-checks.js';
import { beginEnvironmentBuild, finishEnvironmentBuild } from '../src/store/project-environment.js';
import { FORM_SAVE_TARGETS } from '../src/domain/message-forms.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Environment changes an agent proposes (wiki features/project-environment):
 * the owner asked (2026-12-15) that agents ask permission to edit Project
 * Settings → Environment rather than tell a person to (property-rights #3:
 * "set the install command for property-rights to `bash scripts/setup.sh`").
 * The workflow half (Review → Confirm, Exclude, cancel) is
 * tests/environment-change-workflow.test.ts.
 *
 * Checks (the CEO's review of e7c7b9d6): proposing answers at once; tavya
 * re-runs the new Install and Boot commands in the background, durably across
 * a restart; only a checked change is applied; Setup's check is the build.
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

  it('shows the diff and each command\'s check', () => {
    const diff = environmentDiffMarkdown({ change: { setup: ['apt-get install -y texlive', 'apt-get install -y lua'], install: { app: ['lake exe cache get', 'make deps'] } },
      before: { setup: ['apt-get install -y texlive', 'apt-get install -y old'], install: { app: [] } }, checkState: 'failed',
      checks: [{ field: 'install', repository: 'app', command: 'lake exe cache get', exitCode: 0, durationMs: 41_000, ranAt: 1 },
        { field: 'install', repository: 'app', command: 'make deps', exitCode: 2, durationMs: 300, ranAt: 2 }] });
    expect(diff).toContain('**Setup**');
    expect(diff).toContain('- apt-get install -y old\n  apt-get install -y texlive\n+ apt-get install -y lua');
    expect(diff).toContain('✓ `lake exe cache get` · 41 s');
    expect(diff).toContain('✗ `make deps` · exit 2 · 300 ms');
  });

  it('a form an agent writes can no longer save the recipe: the tool is the one way', () => {
    expect(FORM_SAVE_TARGETS.some((target) => target.route.includes('/environment'))).toBe(false);
  });
});

describe.each(storeBackends)('proposing an environment change ($name)', ({ open }) => {
  async function fixture(options: { authorizer?: string[]; workflowVersion?: string; longRunning?: boolean; worldProvider?: string } = {}) {
    const store = await open();
    onTestFinished(() => store.close());
    await store.claimPersonalOrganization('owner');
    store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }, { id: 'dev', name: 'Dev' }, { id: 'maint', name: 'Mo' }]);
    const project = await store.createProject('Property rights', options.worldProvider ? { worldProvider: options.worldProvider } : {});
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
    // A command naming a gate waits until the test opens it: a check still running, or cut short by a restart.
    const gates = new Map<string, { open: () => void; opened: Promise<void> }>();
    const gate = (name: string) => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      gates.set(name, { open, opened });
      return open;
    };
    const world = {
      exec: async (_cmd: string, args: string[], opts: { cwd?: string } = {}) => {
        ran.push({ command: args[1]!, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
        const waits = [...gates].find(([name]) => args[1]!.includes(name));
        if (waits) await waits[1].opened;
        const result = spawnSync('bash', ['-c', args[1]!], { cwd: opts.cwd ?? root, encoding: 'utf8' });
        return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const tokens = new TokenAuthority(store);
    // A tavya process: a restart is a new one on the same database.
    const boot = () => new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => undefined }) } } as any,
      taskQueue: 'test', tokens, authorization,
      worlds: { open: async (handle: any) => ({ ...world, handle }) } as any });
    const api = boot();
    // What the proposing agent was told.
    const told: string[] = [];
    const listen = (instance: KarmaxApi) => vi.spyOn(instance, 'sayToTask').mockImplementation(async (_taskId, text) => { told.push(text); });
    listen(api);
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
    const settled = (instance: KarmaxApi = api) => instance.environmentChanges().settled();
    const only = async () => (await taskEnvironmentChanges(store, task.id)).at(-1)!;
    // The process running a check stopped: its lease lapses (it renews it every 30 s while alive).
    const lapse = async () => { const change = await only();
      await updateEnvironmentChange(store, task.id, change.id, (current) => ({ ...current, checkBeat: Date.now() - CHECK_LEASE_MS - 1 })); };
    return { store, api, project, task, environments, ran, root, person, agent, gate, boot, listen, told, settled, only, lapse };
  }

  it('answers at once, then re-runs each new Install and Boot command in the task\'s computer in the background; never Setup', async () => {
    const f = await fixture();
    const close = f.gate('pwd > install-ran');
    const result = await f.api.proposeEnvironmentChange(await f.agent(), {
      setup: ['echo base-setup', 'echo texlive > ../setup-ran'], install: { paper: ['echo base-install', 'pwd > install-ran'] },
      boot: ['echo boot', 'echo started > boot-ran'], why: 'The paper builds with lualatex and Lean.' });
    // Recorded while its first check is still running: the agent is not held.
    expect(result).toMatchObject({ via: 'review', checkState: 'checking', message: expect.stringContaining('in the background') });
    expect(await f.only()).toMatchObject({ id: result.id, status: 'pending', checkState: 'checking',
      checks: [{ field: 'install', repository: 'paper', command: 'pwd > install-ran' }, { field: 'boot', command: 'echo started > boot-ran' }] });
    expect((await f.only()).checks[0]!.exitCode).toBeUndefined();
    close();
    await f.settled();
    // Only the Install and Boot commands the edit adds ran; Install in its repository's checkout. Setup never runs in the world.
    expect(f.ran).toEqual([{ command: 'pwd > install-ran', cwd: path.join(f.root, 'paper') }, { command: 'echo started > boot-ran' }]);
    expect(fs.existsSync(path.join(f.root, 'setup-ran'))).toBe(false);
    expect(fs.readFileSync(path.join(f.root, 'paper', 'install-ran'), 'utf8').trim()).toBe(path.join(f.root, 'paper'));
    const [change] = await f.api.listEnvironmentChanges(await f.person('dev'), f.task.id);
    expect(change).toMatchObject({ status: 'pending', via: 'review', checkState: 'passed', checkAttempts: 1,
      before: { setup: ['echo base-setup'], install: { paper: ['echo base-install'] } } });
    expect(change!.checks.every((check) => check.exitCode === 0 && typeof check.durationMs === 'number' && check.durationMs >= 0)).toBe(true);
    expect(change!.diff).toContain('+ pwd > install-ran');
    expect(f.told).toEqual([]);
    expect(await openEnvironmentChanges(f.store)).toEqual([]);
    // Nothing changed until Confirm; no one was asked.
    expect(await f.environments.spec(f.project.id)).toEqual({ setup: ['echo base-setup'], install: { paper: ['echo base-install'] }, boot: ['echo boot'] });
    expect((await f.store.eventsSince(f.task.id, 0)).map((event) => event.type)).not.toContain('environment.approval-requested');
    // A person cannot apply a Review's change outside its Review.
    await expect(f.api.decideEnvironmentChange(await f.person('owner'), f.task.id, change!.id, 'apply')).rejects.toThrow(/rides with its task's Review/);
  });

  it('a change adding only Setup, or only removing, is checked at once (Setup\'s check is its build)', async () => {
    const f = await fixture();
    expect(await f.api.proposeEnvironmentChange(await f.agent(), { setup: ['echo base-setup', 'echo more'] }))
      .toMatchObject({ checkState: 'passed', message: expect.stringContaining('image build') });
    expect(await f.api.proposeEnvironmentChange(await f.agent(), { boot: [] })).toMatchObject({ checkState: 'passed' });
    expect(f.ran).toEqual([]);
  });

  it('a failing check: the agent is told, with the output; Confirm leaves it pending, saying why', async () => {
    const f = await fixture();
    await f.api.proposeEnvironmentChange(await f.agent(), { install: { paper: ['echo base-install', 'echo cache-miss >&2; exit 3', 'echo after'] } });
    await f.settled();
    const failed = await f.only();
    expect(failed).toMatchObject({ status: 'pending', checkState: 'failed', told: true,
      checkNote: expect.stringMatching(/^`echo cache-miss >&2; exit 3` \(in paper\) exited 3 after/) });
    expect(failed.checks.map((check) => check.exitCode)).toEqual([3, undefined]);
    expect(failed.checks[0]!.output).toBe('cache-miss');
    // The command after the failing one never ran.
    expect(f.ran.map((entry) => entry.command)).toEqual(['echo cache-miss >&2; exit 3']);
    expect(f.told).toHaveLength(1);
    expect(f.told[0]).toMatch(/Install in paper\) failed its check: `echo cache-miss >&2; exit 3` \(in paper\) exited 3/);
    expect(f.told[0]).toContain('```\ncache-miss\n```');
    expect(f.told[0]).toContain('propose the change again');
    const [held] = await settleReviewedEnvironmentChanges(f.store, f.task.id);
    expect(held).toMatchObject({ status: 'pending', held: expect.stringMatching(/^Not applied: a check failed: `echo cache-miss/) });
    expect((await f.environments.spec(f.project.id))!.install).toEqual({ paper: ['echo base-install'] });
    // Told once: a later pass says nothing more.
    await f.api.followEnvironmentChanges();
    expect(f.told).toHaveLength(1);
  });

  it('refuses at once an edit that changes nothing, and an unknown repository', async () => {
    const f = await fixture();
    await expect(f.api.proposeEnvironmentChange(await f.agent(), { boot: ['echo boot'] })).rejects.toThrow(/already has exactly these commands/);
    await expect(f.api.proposeEnvironmentChange(await f.agent(), { install: { site: ['npm ci'] } })).rejects.toThrow(/no repository "site" here; its repositories: paper/);
    expect(await taskEnvironmentChanges(f.store, f.task.id)).toEqual([]);
    expect(f.ran).toEqual([]);
  });

  it('a Review confirmed while checking is applied when its checks pass, as by whoever confirmed it', async () => {
    const f = await fixture();
    const close = f.gate('echo slow-cache');
    await f.api.proposeEnvironmentChange(await f.agent(), { install: { paper: ['echo base-install', 'echo slow-cache'] } });
    await f.store.appendEvent({ taskId: f.task.id, type: 'task.transition-requested', ts: Date.now(),
      payload: { signal: 'confirm', by: 'user:owner', person: 'user:owner' } });
    const [held] = await settleReviewedEnvironmentChanges(f.store, f.task.id);
    expect(held).toMatchObject({ status: 'pending', checkState: 'checking', held: 'Applies once its checks pass.', confirmed: { by: 'user:owner' } });
    expect((await f.environments.spec(f.project.id))!.install).toEqual({ paper: ['echo base-install'] });
    // No longer the Review's to exclude.
    await expect(f.api.setEnvironmentChangeExcluded(await f.person('dev'), f.task.id, held!.id, true)).rejects.toThrow(/before its Review is confirmed/);
    close();
    await f.settled();
    expect(await f.only()).toMatchObject({ status: 'applied', checkState: 'passed', resolution: { action: 'apply', by: 'user:owner' } });
    expect((await f.environments.spec(f.project.id))!.install).toEqual({ paper: ['echo base-install', 'echo slow-cache'] });
    expect((await f.only()).held).toBeUndefined();
  });

  it('a restart mid-check runs the rest again; a second one marks it not checked and tells the agent — never stuck on checking', async () => {
    const f = await fixture();
    const closeFirst = f.gate('echo second');
    await f.api.proposeEnvironmentChange(await f.agent(), { boot: ['echo boot', 'echo first > first-ran', 'echo second >> second-ran'] });
    await vi.waitFor(async () => expect((await f.only()).checks[0]!.exitCode).toBe(0));
    // tavya restarts while "echo second" runs: the old process's check is gone; the new one picks the change up at boot.
    const restarted = f.boot();
    f.listen(restarted);
    const closeAgain = f.gate('echo second');
    // Its lease is fresh: it may still be alive (two processes overlap in a deploy), so it is left alone.
    await restarted.followEnvironmentChanges();
    expect((await f.only()).checkAttempts).toBe(1);
    await f.lapse();
    await restarted.followEnvironmentChanges();
    await vi.waitFor(async () => expect((await f.only()).checkAttempts).toBe(2));
    // The finished command is not run again; the cut one is.
    expect(f.ran.filter((entry) => entry.command.startsWith('echo first'))).toHaveLength(1);
    // The old process's run, ending late, writes nothing: the new run owns the record.
    closeFirst();
    await f.settled();
    expect((await f.only()).checkState).toBe('checking');
    closeAgain();
    await f.settled(restarted);
    expect(await f.only()).toMatchObject({ checkState: 'passed', checkAttempts: 2 });
    expect(fs.readFileSync(path.join(f.root, 'second-ran'), 'utf8').trim().split('\n')).toHaveLength(2);

    // Cut short twice: not checked, the agent told; nothing left to follow.
    const g = await fixture();
    g.gate('echo hangs');
    await g.api.proposeEnvironmentChange(await g.agent(), { boot: ['echo boot', 'echo hangs'] });
    const second = g.boot(); g.listen(second);
    await g.lapse();
    await second.followEnvironmentChanges();
    await vi.waitFor(async () => expect((await g.only()).checkAttempts).toBe(2));
    const third = g.boot(); g.listen(third);
    await g.lapse();
    await third.followEnvironmentChanges();
    await g.settled(third);
    expect(await g.only()).toMatchObject({ status: 'pending', checkState: 'not-checked', checkNote: 'tavya restarted while checking it, twice', told: true });
    expect(g.told).toEqual([expect.stringContaining('could not be checked: tavya restarted while checking it, twice')]);
    expect(await openEnvironmentChanges(g.store)).toEqual([]);
    await expect(settleReviewedEnvironmentChanges(g.store, g.task.id)).resolves.toMatchObject([{ status: 'pending', held: expect.stringContaining('could not be checked') }]);
  });

  it('on Confirm applies Install alone and leaves Setup and Boot as they are; Exclude leaves it out', async () => {
    const f = await fixture();
    await f.api.proposeEnvironmentChange(await f.agent(), { install: { paper: ['echo base-install', 'echo cache'] } });
    await f.settled();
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
    const close = f.gate('echo lake-cache');
    const proposed = await f.api.proposeEnvironmentChange(await f.agent(), { install: { paper: ['echo base-install', 'echo lake-cache'] },
      why: 'lake exe cache get needs the checkout.' });
    expect(proposed).toMatchObject({ via: 'approval', checkState: 'checking', message: expect.stringContaining('Authorizer') });
    // Until its check passes, Apply is there but disabled, saying why; the route refuses it too.
    const checking = (await f.api.listTodos(await f.person('maint'), f.task.id)).items.find((entry) => entry.kind === 'environment')!;
    expect(checking.actions).toMatchObject([{ label: 'Apply', disabled: true, tip: 'Checking its commands…' }, { label: 'Decline' }]);
    await expect(f.api.decideEnvironmentChange(await f.person('maint'), f.task.id, proposed.id, 'apply')).rejects.toThrow(/Not applied: its checks are still running/);
    close();
    await f.settled();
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
      actions: [{ label: 'Apply', primary: true, tip: 'Every new task gets it' }, { label: 'Decline' }] });
    expect(mine.actions![0]!.disabled).toBeUndefined();
    expect(mine.body).toContain('✓ `echo lake-cache`');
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
    const answer = await f.api.withdrawAsk(await f.agent(), `environment:${pending.id}`, { reason: 'Not needed after all' });
    expect((await taskEnvironmentChanges(f.store, f.task.id)).at(-1)).toMatchObject({ status: 'withdrawn' });
    // The answer says so: a withdrawn request is no longer listed, and the answer once fell back to the item as read
    // before withdrawing it, still open (tavya-error 4bfde3fb1a535f1c: withdraw_ask on a credential request said open: true).
    expect(answer).toMatchObject({ id: `environment:${pending.id}`, open: false, withdrawn: { reason: 'Not needed after all' } });
    expect(answer).not.toHaveProperty('mayDecide');
    // Withdrawing it again answers the same, changing nothing.
    expect(await f.api.withdrawAsk(await f.agent(), `environment:${pending.id}`)).toMatchObject({ open: false });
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
    await f.settled();
    // Its check passing changes nothing: a cancelled task applies nothing, and is not woken.
    expect(await f.only()).toMatchObject({ status: 'pending', checkState: 'passed' });
    expect((await f.environments.spec(f.project.id))!.boot).toEqual(['echo boot']);
  });

  it('a workflow whose Review applies no project data asks for approval instead', async () => {
    const f = await fixture({ workflowVersion: '1.10.0' });
    expect(await f.api.proposeEnvironmentChange(await f.agent(), { boot: ['echo boot', 'echo z'] })).toMatchObject({ via: 'approval' });
    await f.settled();
  });

  it('Setup\'s check is the build: a failed build is recorded on the change and told to the proposing task and to whoever applied it', async () => {
    const f = await fixture({ authorizer: ['user:maint'], worldProvider: 'e2b' });
    const environments = f.environments;
    const spec = { setup: ['echo base-setup', 'apt-get install -y texlive'], install: { paper: ['echo base-install'] }, boot: ['echo boot'] };
    // The image for exactly this recipe is building already (Build now): applying follows that build.
    const attempt = await beginEnvironmentBuild(f.store, f.project.id, { organizationId: 'org_personal', transferGeneration: '' }, 'e2b', environments.digest(spec));
    await f.api.proposeEnvironmentChange(await f.agent(), { setup: spec.setup, now: true });
    const change = await f.only();
    const applied = await f.api.decideEnvironmentChange(await f.person('maint'), f.task.id, change.id, 'apply');
    expect(applied).toMatchObject({ status: 'applied', applied: { build: { provider: 'e2b', digest: environments.digest(spec), buildId: attempt.buildId, state: 'building' } } });
    // Setup never ran in the task's computer.
    expect(f.ran).toEqual([]);
    // The build fails (here, or in another process before a restart): the next pass records it and tells both, once.
    await finishEnvironmentBuild(f.store, attempt, { status: 'failed', error: 'E: Unable to locate package texlive' });
    await f.api.followEnvironmentChanges();
    expect(await f.only()).toMatchObject({ applied: { build: { state: 'failed', error: 'E: Unable to locate package texlive', reported: true } } });
    expect(f.told).toEqual([expect.stringMatching(/was applied, but building the project's image on e2b failed:[\s\S]*Unable to locate package texlive[\s\S]*propose the corrected Setup/)]);
    const mentions = (await f.store.db.prepare("SELECT payload FROM events WHERE taskId = ? AND type = 'task.mentioned'").all(f.task.id) as Array<{ payload: string }>)
      .map((row) => JSON.parse(row.payload));
    expect(mentions).toMatchObject([{ recipients: ['user:maint'], text: expect.stringContaining('Unable to locate package texlive') }]);
    expect((await f.store.listInbox('maint', 'org_personal')).some((row) => row.taskId === f.task.id && row.kind === 'mentioned')).toBe(true);
    await f.api.followEnvironmentChanges();
    expect(f.told).toHaveLength(1);
    expect(await openEnvironmentChanges(f.store)).toEqual([]);
  });

  it('a build that succeeds is recorded ready, and nobody is told', async () => {
    const f = await fixture({ worldProvider: 'e2b' });
    const spec = { setup: ['echo base-setup', 'echo ok'] };
    const attempt = await beginEnvironmentBuild(f.store, f.project.id, { organizationId: 'org_personal', transferGeneration: '' }, 'e2b', f.environments.digest(spec));
    await f.api.proposeEnvironmentChange(await f.agent(), spec);
    await settleReviewedEnvironmentChanges(f.store, f.task.id);
    expect(await f.only()).toMatchObject({ status: 'applied', applied: { build: { state: 'building' } } });
    await finishEnvironmentBuild(f.store, attempt, { status: 'ready', ref: 'snap-1' });
    await f.api.followEnvironmentChanges();
    expect(await f.only()).toMatchObject({ applied: { build: { state: 'ready' } } });
    expect(f.told).toEqual([]);
    expect(await openEnvironmentChanges(f.store)).toEqual([]);
  });
});
