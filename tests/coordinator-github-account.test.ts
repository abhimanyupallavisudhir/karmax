import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { followActiveGithubAccount } from '../src/platform/coordinator-github-account.js';
import type { TaskRecord } from '../src/domain/types.js';
import { worldRepos, type WorldHandle } from '../src/world/types.js';

/** A world as setup leaves it: no checkout (a zero-repo co-ordinator's), or these. */
const world = (...checkouts: string[]): WorldHandle => ({ kind: 'e2b', id: 'w', root: '/home/user/karmax', branch: 'tavya/ceo', base: 'master',
  repos: checkouts.map((name) => ({ name, repo: `git@github.com:acme/${name}.git`, root: `/home/user/karmax/${name}`, branch: 'tavya/ceo', base: 'master' })) });

// #1112: the organization CEO was pinned to the account the owner had active
// when it started (@tshangdas), and kept handing it to its sub-tasks after the
// owner switched back. Between turns a co-ordinator holding nothing bound to an
// account now takes the person's Active one.
describe('a permanent co-ordinator follows its person\'s Active GitHub account', () => {
  let store: Store;
  let tokens: TokenAuthority;
  let active: string | undefined;
  let projects = 0;
  const deps = () => ({ store, tokens, activeAccount: async (userId: string) => userId === 'owner' ? active : undefined });

  beforeEach(async () => {
    store = (await Store.create(':memory:'));
    (await store.claimPersonalOrganization('owner'));
    tokens = new TokenAuthority(store);
    active = 'abhimanyu';
  });
  afterEach(async () => { (await store.close()); });

  async function coordinator(params: Record<string, unknown> = {}, lastView?: Partial<NonNullable<TaskRecord['lastView']>>) {
    const project = (await store.createProject(`Plans ${++projects}`));
    // Setup gives every project's wiki a repository, also one a zero-repo world never clones.
    const wiki = (await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', owner: 'acme',
      name: `wiki-${projects}`, sshUrl: `git@github.com:acme/wiki-${projects}.git`, defaultBranch: 'main', private: true }));
    (await store.setProjectWikiRepository(project.id, wiki.id));
    let task = (await store.createTask({ projectId: project.id, title: 'CEO (Organization Co-ordinator)', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'Run it', coordinator: { wakeHours: 24 }, ...params },
      createdBy: { kind: 'user', userId: 'owner' } }));
    const human = (await tokens.mintPrincipal('user:owner', ['task:create'], project.id, 60_000, project.organizationId));
    const delegation = (await tokens.delegateHuman(human.token, { taskId: task.id, projectId: project.id,
      organizationId: project.organizationId, externalIdentities: { githubAccountId: 'tshangdas' } }))!;
    (await store.patchTaskParams(task.id, { _authorization: { principal: 'user:owner', capabilities: ['task:create'], delegationId: delegation.id },
      _githubAccountId: 'tshangdas' }));
    if (lastView) (await store.saveView(task.id, { taskId: task.id, stage: 'do', status: 'waiting', actions: [], ...lastView } as any));
    task = (await store.getTask(task.id))!;
    return { project, task, delegation };
  }

  it('takes the Active account between turns; tokens and sub-tasks from before keep theirs, and stay revocable with it', async () => {
    const { project, task, delegation } = await coordinator();
    const turnBefore = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      organizationId: project.organizationId, ceiling: ['task:create'], grantorCaps: ['task:create'], delegationId: delegation.id }));
    const subTaskBefore = (await tokens.deriveHumanDelegation(delegation.id, { taskId: 'sub-before', projectId: project.id,
      organizationId: project.organizationId }));

    const followed = (await followActiveGithubAccount(deps(), task, world()));

    expect(followed.params._githubAccountId).toBe('abhimanyu');
    const delegationId = (followed.params._authorization as { delegationId: string }).delegationId;
    expect(delegationId).not.toBe(delegation.id);
    // The next turn acts as the Active account, and so does what it makes.
    const turnAfter = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      organizationId: project.organizationId, ceiling: ['task:create'], grantorCaps: ['task:create'], delegationId }));
    expect(turnAfter.record.externalIdentities).toEqual({ githubAccountId: 'abhimanyu' });
    expect((await tokens.deriveHumanDelegation(delegationId, { taskId: 'sub-after', projectId: project.id,
      organizationId: project.organizationId })).externalIdentities).toEqual({ githubAccountId: 'abhimanyu' });
    // Nothing made before moves.
    expect((await tokens.verify(turnBefore.token))?.externalIdentities).toEqual({ githubAccountId: 'tshangdas' });
    expect(await tokens.delegationCovers(subTaskBefore.id, { projectId: project.id, organizationId: project.organizationId })).toBe(true);
    expect((await store.eventsOfTypes(task.id, ['github.account.followed']))[0]?.payload).toEqual({ from: 'tshangdas', to: 'abhimanyu' });
    // Withdrawing the co-ordinator's permission still withdraws all of it.
    (await tokens.revokeTaskDelegation(task.id));
    expect(await tokens.delegationCovers(delegationId, { projectId: project.id, organizationId: project.organizationId })).toBe(false);
    expect(await tokens.delegationCovers(delegation.id, { projectId: project.id, organizationId: project.organizationId })).toBe(false);
  });

  it('does nothing when the account is already the Active one, or the person chose none', async () => {
    const { task, delegation } = await coordinator();
    active = 'tshangdas';
    const same = (await followActiveGithubAccount(deps(), task, world()));
    expect((same.params._authorization as { delegationId: string }).delegationId).toBe(delegation.id);
    active = undefined;
    const none = (await followActiveGithubAccount(deps(), task, world()));
    expect(none.params._githubAccountId).toBe('tshangdas');
  });

  it('keeps the account of a co-ordinator whose world holds repositories, or that has a pull request open', async () => {
    const withRepositories = (await coordinator());
    expect((await followActiveGithubAccount(deps(), withRepositories.task, world('karmax')))
      .params._githubAccountId).toBe('tshangdas');
    const withPr = (await coordinator({}, { prs: [{ repo: 'karmax', slug: 'acme/karmax', number: 7, url: 'https://github.test/acme/karmax/pull/7',
      state: 'open', merged: false, headSha: 'h' }] }));
    expect((await followActiveGithubAccount(deps(), withPr.task, world())).params._githubAccountId).toBe('tshangdas');
  });

  // The CEO's world was made on 2026-11-27, when setup recorded the project
  // wiki in `meta.repositoryIds` although a zero-repo world never checks it out
  // (#1160 fixed that for new worlds only), and the project has a wiki
  // repository. What a world holds is its checkouts, nothing else.
  it('follows from a world that checked nothing out, whatever its older meta or its project\'s wiki say', async () => {
    const { task } = await coordinator();
    const followed = (await followActiveGithubAccount(deps(), task, { ...world(), meta: { repositoryIds: ['repo_wiki'] } }));
    expect(followed.params._githubAccountId).toBe('abhimanyu');
    expect(await store.eventsOfTypes(task.id, ['github.account.kept'])).toEqual([]);
  });

  it('says why it keeps another account than the Active one, once per reason', async () => {
    const { task } = await coordinator();
    const kept = async () => (await store.eventsOfTypes(task.id, ['github.account.kept'])).map((event) => event.payload);
    (await followActiveGithubAccount(deps(), task, world('karmax')));
    (await followActiveGithubAccount(deps(), task, world('karmax')));
    expect(await kept()).toEqual([{ reason: 'repositories', account: 'tshangdas', active: 'abhimanyu' }]);
    // Nothing to say once it is on the Active account, or there is none.
    active = 'tshangdas';
    (await followActiveGithubAccount(deps(), task, world('karmax')));
    expect(await kept()).toHaveLength(1);
    // A new reason is said again; following leaves no such record.
    active = 'abhimanyu';
    const withPr = (await coordinator({}, { prs: [{ repo: 'karmax', slug: 'acme/karmax', number: 7, url: 'https://github.test/acme/karmax/pull/7',
      state: 'open', merged: false, headSha: 'h' }] }));
    (await followActiveGithubAccount(deps(), withPr.task, world()));
    expect((await store.eventsOfTypes(withPr.task.id, ['github.account.kept']))[0]?.payload).toMatchObject({ reason: 'pull-request' });
    (await followActiveGithubAccount(deps(), task, world()));
    expect(await kept()).toHaveLength(1);
  });

  it('never moves an ordinary task, nor one whose permission was withdrawn', async () => {
    const ordinary = (await coordinator({ coordinator: undefined }));
    expect((await followActiveGithubAccount(deps(), ordinary.task, world())).params._githubAccountId).toBe('tshangdas');
    const withdrawn = (await coordinator());
    (await tokens.revokeTaskDelegation(withdrawn.task.id));
    const after = (await followActiveGithubAccount(deps(), withdrawn.task, world()));
    expect(after.params._githubAccountId).toBe('tshangdas');
    expect((after.params._authorization as { delegationId: string }).delegationId).toBe(withdrawn.delegation.id);
  });
});

// The seam #1112's unit tests missed: what the turn hands the rule. A zero-repo
// co-ordinator's world, made before #1160 with the project wiki in its
// `meta.repositoryIds`, takes the Active account at its next turn.
describe('a co-ordinator\'s turn follows the Active GitHub account', () => {
  it('from a world made before #1160 that checked nothing out', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-coordinator-account-'));
    const previous = { home: process.env.KARMAX_HOME, memory: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };
    process.env.KARMAX_HOME = dir;
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    try {
      const store = (await Store.create(':memory:'));
      (await store.claimPersonalOrganization('owner'));
      const project = (await store.createProject('Plans'));
      const task = (await store.createTask({ projectId: project.id, title: 'CEO (Organization Co-ordinator)', workflow: 'software-dev',
        workflowVersion: '1.30.0', params: { prompt: 'Run it', coordinator: { wakeHours: 24 } }, createdBy: { kind: 'user', userId: 'owner' } }));
      const tokens = new TokenAuthority(store);
      const human = (await tokens.mintPrincipal('user:owner', ['task:create'], project.id, 60_000, project.organizationId));
      const delegation = (await tokens.delegateHuman(human.token, { taskId: task.id, projectId: project.id,
        organizationId: project.organizationId, externalIdentities: { githubAccountId: 'tshangdas' } }))!;
      (await store.patchTaskParams(task.id, { _authorization: { principal: 'user:owner', capabilities: ['task:create'], delegationId: delegation.id },
        _githubAccountId: 'tshangdas' }));
      const adapter = {
        provider: 'mock' as const,
        async runTurn() { return { termination: { kind: 'success' as const, status: 'mock.completed' }, output: 'done' }; },
      };
      const githubApp = { activeUserAccountId: async (userId: string) => userId === 'owner' ? 'abhimanyu' : undefined } as never;
      const core = makeCoreActivities({ store, worlds: new WorldRegistry(), tokens, githubApp,
        adapters: new Map([['mock', adapter]]), profiles: new ProfileResolver(store, 'mock') });
      const made = await core.createWorld({ taskId: task.id, projectId: project.id, kind: 'memory', base: 'main' });
      expect(worldRepos(made)).toEqual([]);
      // As setup recorded it before #1160: the project's wiki, never cloned.
      const wiki = (await store.projectWiki(project.id))?.repository
        ?? (await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', owner: 'acme', name: 'ceo-wiki',
          sshUrl: 'git@github.com:acme/ceo-wiki.git', defaultBranch: 'main', private: true }));
      (await store.setProjectWikiRepository(project.id, wiki.id));
      const stale = (await store.registerWorld({ ...made, generation: (made.generation ?? 1) + 1, meta: { ...made.meta, repositoryIds: [wiki.id] } }, project.id));

      await core.runAgentTurn({ taskId: task.id, role: 'do', worldHandle: stale, messages: [],
        task: { projectId: project.id, title: task.title, prompt: 'Run it', project: {}, workflow: 'software-dev' } as never });

      expect((await store.getTask(task.id))?.params._githubAccountId).toBe('abhimanyu');
      expect((await store.eventsOfTypes(task.id, ['github.account.followed']))[0]?.payload).toEqual({ from: 'tshangdas', to: 'abhimanyu' });
      expect(await store.eventsOfTypes(task.id, ['github.account.kept'])).toEqual([]);
    } finally {
      for (const [key, value] of [['KARMAX_HOME', previous.home], ['KARMAX_AGENT_MIN_FREE_MB', previous.memory], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const)
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
