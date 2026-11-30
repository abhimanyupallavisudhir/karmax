import { describe, expect, it, vi } from 'vitest';
import { TokenAuthority } from '../src/platform/tokens.js';
import { storeBackends } from './helpers/store-backends.js';
import { KarmaxApi, CapabilityError, NotFoundError } from '../src/platform/api.js';

describe.each(storeBackends)('task-scoped GitHub Actions authority ($name)', ({ open }) => {
  it('allows bounded reads only for attached repositories, audits them, and separates mutations', async () => {
    const store = (await open());
    const tokens = new TokenAuthority();
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const project = (await store.createProject('Application', {}, organization.id));
    const other = (await store.createProject('Other', {}, organization.id));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '9', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '11',
      owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git', defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));
    const outside = (await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '12',
      owner: 'acme', name: 'outside', sshUrl: 'git@github.com:acme/outside.git', defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));
    (await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    (await store.attachProjectRepository({ projectId: other.id, repositoryId: outside.id }));
    const task = (await store.createTask({ projectId: project.id, title: 'Repair deploy', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'diagnose it' } }));
    const actions = {
      listWorkflows: vi.fn(async () => ({ page: 1, workflows: [] })),
      listRuns: vi.fn(async () => ({ total: 1, page: 1, perPage: 30, runs: [{ id: 42 }] })),
      inspectRun: vi.fn(async () => ({ run: { id: 42 }, jobs: [], failedJobs: [], artifacts: [], notices: [] })),
      rerun: vi.fn(async () => ({ accepted: true, action: 'rerun-failed' })),
      cancel: vi.fn(async () => ({ accepted: true, action: 'cancel' })),
      dispatch: vi.fn(async () => ({ accepted: true, workflow: 'deploy.yml', ref: 'main' })),
    };
    const githubApp = { actions: vi.fn(() => actions) } as any;
    const api = new KarmaxApi({ store, client: {} as any, taskQueue: 'test', tokens, githubApp });
    const read = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      ceiling: ['github:actions:read'], grantorCaps: ['github:actions:read'] })).token;

    await expect(api.listGithubActionsRuns(read, { repository: 'acme/app', branch: 'main' }))
      .resolves.toMatchObject({ total: 1, runs: [{ id: 42 }] });
    expect(actions.listRuns).toHaveBeenCalledWith('acme/app', expect.objectContaining({ branch: 'main' }));
    await expect(api.inspectGithubActionsRun(read, { repository: repository.id, runId: 42 }))
      .resolves.toMatchObject({ run: { id: 42 } });
    await expect(api.listGithubActionsRuns(read, { repository: 'acme/outside' })).rejects.toBeInstanceOf(CapabilityError);
    await expect(api.listGithubActionsRuns(read, { repository: 'acme/nowhere' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(api.manageGithubActionsRun(read, { repository: 'app', runId: 42, action: 'rerun-failed' }))
      .rejects.toBeInstanceOf(CapabilityError);
    expect((await store.eventsSince(task.id, 0)).map((event) => event.type)).toEqual([
      'github.actions.runs-read', 'github.actions.run-inspected',
    ]);
    expect(JSON.stringify((await store.eventsSince(task.id, 0)))).not.toContain('token');

    const human = (await tokens.mintPrincipal('user:owner', ['github:actions:read'], project.id)).token;
    await expect(api.listGithubActionsWorkflows(human, { taskId: task.id })).resolves.toMatchObject({ workflows: [] });
    await expect(api.listGithubActionsRuns(human, { taskId: task.id, repository: 'acme/outside' })).rejects.toBeInstanceOf(CapabilityError);
    const write = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      ceiling: ['github:actions:write'], grantorCaps: ['github:actions:write'] })).token;
    await expect(api.manageGithubActionsRun(write, { repository: 'app', runId: 42, action: 'rerun-failed' }))
      .resolves.toMatchObject({ accepted: true });
    for (const ref of ['karmax/task_unreviewed', 'v1.0', 'refs/tags/main', 'deadbeef']) {
      await expect(api.dispatchGithubActionsWorkflow(write, {
        repository: 'app', workflow: 'deploy.yml', ref,
      })).rejects.toThrow(/default branch/);
    }
    expect(actions.dispatch).not.toHaveBeenCalled();
    await expect(api.dispatchGithubActionsWorkflow(write, {
      repository: 'app', workflow: 'deploy.yml', ref: 'main', inputs: { environment: 'production' },
    })).resolves.toMatchObject({ accepted: true });
    expect(actions.rerun).toHaveBeenCalledWith('acme/app', 42, true);
    expect(actions.dispatch).toHaveBeenCalledWith('acme/app', 'deploy.yml', 'refs/heads/main', { environment: 'production' });
    expect((await store.eventsSince(task.id, 0)).map((event) => event.type)).toEqual([
      'github.actions.runs-read', 'github.actions.run-inspected',
      'github.actions.workflows-read', 'github.actions.run-operated', 'github.actions.workflow-dispatched',
    ]);
    for (const view of ['jobs', 'log', 'artifacts', 'annotations', 'pending-deployments'] as const) {
      await api.inspectGithubActionsRun(read, { runId: 42, view, attempt: 1, jobId: 99, page: 2 });
      expect(actions.inspectRun).toHaveBeenLastCalledWith('acme/app', 42, { view, attempt: 1, jobId: 99, page: 2 });
      await expect(api.inspectGithubActionsRun(write, { runId: 42, view })).rejects.toBeInstanceOf(CapabilityError);
      await expect(api.inspectGithubActionsRun(read, { runId: 42, view, repository: 'acme/outside' })).rejects.toBeInstanceOf(CapabilityError);
    }
    await api.listGithubActionsWorkflows(read, { page: 1 });
    await expect(api.listGithubActionsWorkflows(write, {})).rejects.toBeInstanceOf(CapabilityError);
    await expect(api.listGithubActionsWorkflows(read, { repository: 'acme/outside' })).rejects.toBeInstanceOf(CapabilityError);
    const wrongProject = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: other.id,
      ceiling: ['github:actions:read'], grantorCaps: ['github:actions:read'] })).token;
    await expect(api.inspectGithubActionsRun(wrongProject, { runId: 42, view: 'log', jobId: 99 })).rejects.toBeInstanceOf(CapabilityError);
    expect(JSON.stringify((await store.eventsSince(task.id, 0)))).not.toMatch(/excerpt|failedJobs|installation-secret/);
    (await store.close());
  });

  it('requires an explicit repository when a task project has several attachments', async () => {
    const store = (await open());
    const tokens = new TokenAuthority();
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const project = (await store.createProject('Multi', {}, organization.id));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '9', accountLogin: 'acme', accountType: 'Organization' }));
    for (const [id, name] of [['1', 'one'], ['2', 'two']] as Array<[string, string]>) {
      const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: id,
        owner: 'acme', name, sshUrl: `git@github.com:acme/${name}.git`, defaultBranch: 'main', private: true,
        gitConnectionId: connection.id }));
      (await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    }
    const listed = (await store.listRepositories(organization.id)).map((entry) => `acme/${entry.name} (${entry.id})`).join(', ');
    const task = (await store.createTask({ projectId: project.id, title: 'Choose repo', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' } }));
    const token = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      ceiling: ['github:actions:read'], grantorCaps: ['github:actions:read'] })).token;
    const api = new KarmaxApi({ store, client: {} as any, taskQueue: 'test', tokens,
      githubApp: { actions: () => ({ listRuns: async () => ({}) }) } as any });
    await expect(api.listGithubActionsRuns(token, {})).rejects.toThrow(
      `Project "Multi" (${project.id}) has several GitHub repositories: ${listed}. Say which one with repository, as owner/name or by its id.`);
    (await store.close());
  });

  /** An organization whose co-ordinator's project has no repository, beside two projects
   * that have one each and another organization that has its own. */
  async function firm() {
    const store = await open();
    const tokens = new TokenAuthority(store);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const rival = await store.createOrganization({ name: 'Rival', ownerUserId: 'rival' });
    const ceo = await store.createProject('Office', {}, organization.id);
    const app = await store.createProject('App', {}, organization.id);
    const site = await store.createProject('Site', {}, organization.id);
    const secret = await store.createProject('Secret', {}, rival.id);
    let providerId = 0;
    const attach = async (projectId: string, owner: string, name: string) => {
      const organizationId = (await store.getProject(projectId))!.organizationId!;
      const connection = await store.upsertGitConnection({ organizationId, provider: 'github',
        installationId: organizationId, accountLogin: owner, accountType: 'Organization' });
      const repository = await store.upsertRepository({ organizationId, provider: 'github', providerId: String(++providerId),
        owner, name, sshUrl: `git@github.com:${owner}/${name}.git`, defaultBranch: 'main', private: true,
        gitConnectionId: connection.id });
      await store.attachProjectRepository({ projectId, repositoryId: repository.id });
      return repository;
    };
    await attach(app.id, 'acme', 'app');
    await attach(site.id, 'acme', 'site');
    await attach(secret.id, 'rival', 'secret');
    const task = await store.createTask({ projectId: ceo.id, title: 'CEO', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'Run the firm' } });
    const actions = { listRuns: vi.fn(async () => ({ total: 0, page: 1, perPage: 30, runs: [] })),
      dispatch: vi.fn(async () => ({ accepted: true })) };
    const actionsFor = vi.fn(() => actions);
    const api = new KarmaxApi({ store, client: {} as any, taskQueue: 'test', tokens, githubApp: { actions: actionsFor } as any });
    const mint = async (caps: string[], scope: { projectId?: string; projectIds?: string[]; organizationId?: string }) =>
      (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', ceiling: caps, grantorCaps: caps, ...scope })).token;
    return { store, tokens, organization, ceo, app, site, secret, task, attach, actions, actionsFor, api, mint };
  }
  const promote = { workflow: 'promote.yml', ref: 'main', inputs: { sha: 'a'.repeat(40) } };

  it('dispatches on a repository of another project the task is authorized in', async () => {
    const f = await firm();
    const ceo = await f.mint(['github:actions:*'], { organizationId: f.organization.id });
    await expect(f.api.dispatchGithubActionsWorkflow(ceo, { repository: 'acme/app', ...promote })).resolves.toMatchObject({ accepted: true });
    expect(f.actions.dispatch).toHaveBeenCalledWith('acme/app', 'promote.yml', 'refs/heads/main', promote.inputs);
    await expect(f.api.listGithubActionsRuns(ceo, { repository: 'SITE' })).resolves.toMatchObject({ runs: [] });
    expect(f.actions.listRuns).toHaveBeenCalledWith('acme/site', expect.anything());
    // Recorded on the calling task, with the project acted in.
    expect((await f.store.eventsSince(f.task.id, 0)).map((event) => [event.type, (event.payload as any).projectId])).toEqual([
      ['github.actions.workflow-dispatched', f.app.id], ['github.actions.runs-read', f.site.id]]);
    // Selected projects are enough, whether or not the task's own is one of them.
    const selected = await f.mint(['github:actions:write'], { organizationId: f.organization.id, projectIds: [f.app.id] });
    await expect(f.api.dispatchGithubActionsWorkflow(selected, { repository: 'app', ...promote })).resolves.toMatchObject({ accepted: true });
    await f.store.close();
  });

  it('refuses a repository of a project the task has no authority in, naming that project', async () => {
    const f = await firm();
    const own = await f.mint(['github:actions:*'], { organizationId: f.organization.id, projectIds: [f.ceo.id, f.site.id] });
    const refused = f.api.dispatchGithubActionsWorkflow(own, { repository: 'acme/app', ...promote });
    await expect(refused).rejects.toBeInstanceOf(CapabilityError);
    await expect(refused).rejects.toThrow(
      `github:actions:write on acme/app is refused in its project "App" (${f.app.id}): token is scoped to selected projects ${f.ceo.id}, ${f.site.id}. Ask for it with request_permission (projectIds: ["${f.app.id}"]).`);
    // Reading there is not writing there.
    const reader = await f.mint(['github:actions:read'], { organizationId: f.organization.id });
    await expect(f.api.dispatchGithubActionsWorkflow(reader, { repository: 'acme/app', ...promote })).rejects.toBeInstanceOf(CapabilityError);
    // Another organization's repository is not even confirmed to exist.
    const ceo = await f.mint(['github:actions:*'], { organizationId: f.organization.id });
    const foreign = f.api.listGithubActionsRuns(ceo, { repository: 'rival/secret' });
    await expect(foreign).rejects.toBeInstanceOf(NotFoundError);
    await expect(foreign).rejects.not.toThrow(/Secret|Rival/);
    expect(f.actionsFor).not.toHaveBeenCalled();
    expect(await f.store.eventsSince(f.task.id, 0)).toEqual([]);
    await f.store.close();
  });

  it('keeps a person naming the task their request is recorded on to tasks they reach', async () => {
    const f = await firm();
    const person = (await f.tokens.mintPrincipal('user:owner', ['github:actions:write'], f.app.id)).token;
    await expect(f.api.dispatchGithubActionsWorkflow(person, { taskId: f.task.id, repository: 'acme/app', ...promote }))
      .rejects.toBeInstanceOf(CapabilityError);
    const everywhere = (await f.tokens.mintPrincipal('user:owner', ['github:actions:write'], undefined, undefined, f.organization.id)).token;
    await expect(f.api.dispatchGithubActionsWorkflow(everywhere, { taskId: f.task.id, repository: 'acme/app', ...promote }))
      .resolves.toMatchObject({ accepted: true });
    await f.store.close();
  });

  it('uses the one authorized project among several that share a repository', async () => {
    const f = await firm();
    const shared = (await f.store.listProjectRepositories(f.app.id))[0]!.repository;
    await f.store.attachProjectRepository({ projectId: f.site.id, repositoryId: shared.id });
    const site = await f.mint(['github:actions:write'], { organizationId: f.organization.id, projectIds: [f.site.id] });
    await expect(f.api.dispatchGithubActionsWorkflow(site, { repository: 'acme/app', ...promote })).resolves.toMatchObject({ accepted: true });
    expect((await f.store.eventsSince(f.task.id, 0)).at(-1)!.payload).toMatchObject({ projectId: f.site.id });
    await f.store.close();
  });

  it('never picks another project’s repository by itself, and lists what an ambiguous name could mean', async () => {
    const f = await firm();
    const ceo = await f.mint(['github:actions:*'], { organizationId: f.organization.id });
    await expect(f.api.dispatchGithubActionsWorkflow(ceo, promote)).rejects.toThrow(
      `Project "Office" (${f.ceo.id}) has no GitHub repository connected through the GitHub App. To use a repository of another project you are authorized in, name it with repository, as owner/name.`);
    const labs = await f.attach(f.site.id, 'acme-labs', 'app');
    const acme = (await f.store.listProjectRepositories(f.app.id))[0]!.repository;
    await expect(f.api.dispatchGithubActionsWorkflow(ceo, { repository: 'app', ...promote })).rejects.toThrow(
      `"app" could be any of these GitHub repositories: acme/app (${acme.id}), acme-labs/app (${labs.id}). Say which one with repository, as owner/name or by its id.`);
    // Only what the task may use counts: elsewhere's namesake makes nothing ambiguous.
    const app = await f.mint(['github:actions:*'], { organizationId: f.organization.id, projectIds: [f.app.id] });
    await expect(f.api.dispatchGithubActionsWorkflow(app, { repository: 'app', ...promote })).resolves.toMatchObject({ accepted: true });
    expect(f.actions.dispatch).toHaveBeenLastCalledWith('acme/app', 'promote.yml', 'refs/heads/main', promote.inputs);
    // The task's own project comes first, with or without a name.
    await f.attach(f.ceo.id, 'acme-ceo', 'app');
    for (const repository of [undefined, 'app']) {
      await f.api.dispatchGithubActionsWorkflow(ceo, { repository, ...promote });
      expect(f.actions.dispatch).toHaveBeenLastCalledWith('acme-ceo/app', 'promote.yml', 'refs/heads/main', promote.inputs);
    }
    await f.store.close();
  });
});
