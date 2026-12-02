import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planRepositoryBranches, targetChosen, TARGET_CHOSEN_PARAM } from '../src/platform/branch-defaults.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { ensureIdentity, gitOrThrow } from '../src/world/git.js';
import { worldRepoTarget, type WorldHandle } from '../src/world/types.js';
import { forkWorldSource } from '../src/world/fork.js';
import { provisionGitRepos, type ProvisionTarget } from '../src/world/provision-git.js';
import { ensureProjectWikiRepository } from '../src/wiki/repository.js';

/**
 * Every repository of a task starts and lands on its own branches: an explicit
 * per-repository choice, then the forked task's branches for it, then the
 * common pair — and a common target nobody chose is never applied to a
 * repository that lacks it (thesis #12, 2026-11-30: a fork of an 18-repository
 * task checked cv, which has only main, against the common target master, and
 * stopped in Setup on every attempt).
 */

// thesis #12's repositories: most on master, three on main.
const MAIN_ONLY = new Set(['cv', 'notyet_research', 'thesis-wiki']);
const NAMES = ['cfcasting-paper', 'cv', 'infonomy-paper', 'lvpm', 'marketgrad', 'marketgrad-theory', 'marketic-agents-code',
  'nonvf-paper', 'nonvf-paper-succint', 'notyet_research', 'phd-thesis', 'solib-code', 'solib-paper', 'nonvf-paper-archive',
  'marketic-agents-paper', 'conceptual-validation-testbed', 'so-arena'];
const pexec = promisify(execFile);
const url = (name: string) => `git@github.com:owner/${name}.git`;
const branchOf = (name: string) => MAIN_ONLY.has(name) ? 'main' : 'master';

describe('per-repository targets', () => {
  describe('planning', () => {
    const common = { base: 'master', target: 'master', resolved: true, targetChosen: false };

    it('lands each repository of a fork where the source lands it, unless the target was chosen', () => {
      for (const name of NAMES) {
        const fork = { base: branchOf(name), target: branchOf(name) };
        expect(planRepositoryBranches({ common, fork })).toEqual({ base: branchOf(name), target: branchOf(name), targetInherited: true });
        // A chosen common target applies to every repository (and is checked before the task starts).
        expect(planRepositoryBranches({ common: { ...common, target: 'release', targetChosen: true }, fork }))
          .toEqual({ base: branchOf(name), target: 'release', targetInherited: false });
      }
    });

    it('keeps an explicit per-repository target above the fork source and the common pair', () => {
      const fork = { base: 'main', target: 'main' };
      expect(planRepositoryBranches({ common, fork, own: { target: 'gh-pages' } })).toEqual({ base: 'main', target: 'gh-pages', targetInherited: false });
      expect(planRepositoryBranches({ common, fork, attachment: { targetBranch: 'deploy', defaultBranch: 'main' } }))
        .toEqual({ base: 'main', target: 'deploy', targetInherited: false });
      // Without a fork, an own target equal to the common one still counts as chosen for that repository.
      expect(planRepositoryBranches({ common, own: { base: 'master', target: 'master' } })).toEqual({ base: 'master', targetInherited: false });
      // A repository with no policy follows the common pair (and the world's inherited flag).
      expect(planRepositoryBranches({ common, attachment: { defaultBranch: 'main' } })).toBeUndefined();
    });

    it('counts a target as chosen only when it differs from what the task would inherit and from where its source lands', () => {
      expect(targetChosen(undefined, 'master', undefined)).toBe(false);
      expect(targetChosen('master', 'master', undefined)).toBe(false);
      expect(targetChosen('main', 'master', 'main')).toBe(false);
      expect(targetChosen('release', 'master', 'main')).toBe(true);
    });
  });

  describe('worlds', () => {
    let home: string, content: string, store: Store;
    beforeEach(async () => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-repo-targets-'));
      content = path.join(home, 'content');
      store = await Store.create(':memory:');
      await store.claimPersonalOrganization('owner');
    });
    afterEach(async () => {
      await store.close();
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('provisions an 18-repository fork with mixed main/master on each repository\'s own target (thesis #12)', async () => {
      const urls = NAMES.map(url);
      const wikiUrl = url('thesis-wiki');
      const project = await store.createProject('Thesis', { repos: urls, worldProvider: 'fake-cloud', remote: 'pr' });
      const connection = await store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
        installationId: '42', accountLogin: 'owner', accountType: 'User' });
      for (const name of NAMES) {
        const repository = await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: name,
          owner: 'owner', name, sshUrl: url(name), defaultBranch: branchOf(name), private: true, gitConnectionId: connection.id });
        await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id });
      }
      const wiki = await store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', owner: 'owner',
        name: 'thesis-wiki', sshUrl: wikiUrl, defaultBranch: 'main', private: true });
      await store.setProjectWikiRepository(project.id, wiki.id);
      await gitOrThrow(ensureProjectWikiRepository(content, project.id), ['remote', 'add', 'origin', wikiUrl]);

      // The source landed: each checkout on its own target, cv's after setup moved it off master.
      const source = await store.createTask({ projectId: project.id, title: 'Source', workflow: 'software-dev', workflowVersion: '1.30.0',
        params: { prompt: 'x', base: 'master', target: 'master', _repositoryBranchesResolved: true } });
      const sourceHandle = { kind: 'fake-cloud', id: source.id, root: '/workspace', branch: `tavya/${source.id}`, base: 'master', target: 'master',
        repos: [...NAMES, 'thesis-wiki'].map((name) => ({ name, repo: url(name), root: `/workspace/${name}`, branch: `tavya/${source.id}`,
          base: branchOf(name), target: branchOf(name), targetPinned: name === 'thesis-wiki' || name === 'notyet_research',
          ...(name === 'cv' ? { branchAdjustment: { requestedBase: 'master', requestedTarget: 'master', base: 'main', target: 'main', warning: '' } } : {}),
          ...(name === 'thesis-wiki' ? { role: 'project-wiki' as const } : {}) })) } as WorldHandle;
      await store.saveView(source.id, { taskId: source.id, status: 'done', branch: `tavya/${source.id}`, targetBranch: 'master', messages: [], state: {} } as any);
      const plan = forkWorldSource((await store.getTask(source.id))!, sourceHandle)!;
      expect(plan.repos.filter((repo) => repo.target === 'main').map((repo) => repo.name)).toEqual(['cv', 'notyet_research', 'thesis-wiki']);

      let received: any;
      const worlds = new WorldRegistry();
      worlds.register({ kind: 'fake-cloud', capabilities: { remote: true },
        async create(spec: any) {
          received = spec;
          return { handle: { kind: 'fake-cloud', id: spec.taskId, root: '/workspace', branch: `tavya/${spec.taskId}`, base: spec.base,
            repos: spec.repos.map((repo: string, index: number) => ({ name: `r${index}`, repo, root: `/workspace/r${index}`,
              branch: `tavya/${spec.taskId}`, base: spec.repositoryBranches?.[repo]?.base ?? spec.base })) }, async destroy() {} } as any;
        },
        async open() { throw new Error('unused'); }, async destroy() {} } as any);
      const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'), contentDir: content,
        githubApp: { async repositoryCloneToken() { return 'token'; } } as any });

      // #12's record as it was written: the common pair is the inherited master.
      const fork = await store.createTask({ projectId: project.id, title: 'Fork', workflow: 'software-dev', workflowVersion: '1.30.0',
        params: { prompt: 'x', base: 'master', target: 'master', _repositoryBranchesResolved: true, _forkWorld: plan as any } });
      await core.createWorld({ taskId: fork.id, repos: urls, base: 'master', target: 'master', kind: 'fake-cloud' });
      for (const name of NAMES)
        expect([name, received.repositoryBranches[url(name)]]).toEqual([name, { base: branchOf(name), target: branchOf(name), targetInherited: true }]);
      expect(received.repositoryBranches[wikiUrl]).toEqual({ base: 'main', target: 'main', targetInherited: false });
      expect(received.targetInherited).toBe(true);

      // A target someone chose applies to every repository.
      const chosen = await store.createTask({ projectId: project.id, title: 'Chosen', workflow: 'software-dev', workflowVersion: '1.30.0',
        params: { prompt: 'x', base: 'master', target: 'release', _repositoryBranchesResolved: true, [TARGET_CHOSEN_PARAM]: true, _forkWorld: plan as any } });
      await core.createWorld({ taskId: chosen.id, repos: urls, base: 'master', target: 'release', kind: 'fake-cloud' });
      expect(received.repositoryBranches[url('cv')]).toEqual({ base: 'main', target: 'release', targetInherited: false });
      expect(received.targetInherited).toBeUndefined();
    });
  });

  describe('setup', () => {
    const cleanups: string[] = [];
    afterEach(() => { for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

    const hostTarget = (env: Record<string, string>): ProvisionTarget => ({
      async run(command, timeoutMs) {
        try {
          const { stdout, stderr } = await pexec('bash', ['-c', command], {
            timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } });
          return { stdout, stderr, code: 0 };
        } catch (e: any) {
          return { stdout: e.stdout ?? '', stderr: e.stderr ?? String(e?.message ?? e), code: e.code ?? 1 };
        }
      },
      async writeFile(remotePath, data) {
        await fs.promises.mkdir(path.dirname(remotePath), { recursive: true });
        await fs.promises.writeFile(remotePath, data);
      },
    });

    async function remotes(): Promise<{ root: string; env: Record<string, string> }> {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-inherited-target-'));
      cleanups.push(root);
      for (const [name, branch] of [['cv', 'main'], ['thesis', 'master']] as const) {
        const source = path.join(root, `${name}-src`);
        fs.mkdirSync(source);
        await gitOrThrow(source, ['init', '-q', '-b', branch]);
        await ensureIdentity(source);
        fs.writeFileSync(path.join(source, 'README.md'), `${name}\n`);
        await gitOrThrow(source, ['add', '-A']);
        await gitOrThrow(source, ['commit', '-q', '-m', 'init']);
        await gitOrThrow(source, ['branch', 'feature']);
        await gitOrThrow(root, ['clone', '-q', '--bare', source, path.join(root, `${name}.git`)]);
      }
      const config = [[`url.file://${root}/.insteadOf`, 'git@example:'], ['maintenance.auto', 'false'], ['gc.auto', '0']];
      const env: Record<string, string> = { GIT_CONFIG_COUNT: String(config.length) };
      config.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key!; env[`GIT_CONFIG_VALUE_${index}`] = value!; });
      return { root, env };
    }

    it('lands a repository lacking an inherited target on its own default, and still refuses a chosen one', async () => {
      const { root, env } = await remotes();
      const spec = { taskId: 'inherited', base: 'feature', target: 'master', repos: ['git@example:cv.git', 'git@example:thesis.git'] };
      const result = await provisionGitRepos(hostTarget(env), { ...spec, targetInherited: true },
        { root: path.join(root, 'world'), home: root, sshUrlError: 'ssh only', copyGlobsWarning: 'none' });
      // The first checkout's pair is the task's, so thesis keeps master as a target of its own.
      expect(result.repos.map((repo) => [repo.name, repo.base, repo.target, repo.targetPinned])).toEqual([
        ['cv', 'feature', 'main', true], ['thesis', 'feature', 'master', true]]);
      // A later retarget of the task never sends cv back to the name it lacks.
      expect(result.repos.map((repo) => worldRepoTarget(repo, 'master'))).toEqual(['main', 'master']);
      expect(result.warnings).toEqual(['repo "cv": target branch changed to "main", its default, because "master" did not exist.']);

      await expect(provisionGitRepos(hostTarget(env), { ...spec, taskId: 'chosen' },
        { root: path.join(root, 'chosen'), home: root, sshUrlError: 'ssh only', copyGlobsWarning: 'none' }))
        .rejects.toThrow('repository "git@example:cv.git": target branch "master" does not exist');
    });
  });

  describe('before a task starts', () => {
    async function fixture() {
      const store = await Store.create(':memory:');
      await store.claimPersonalOrganization('owner');
      const urls = ['cfcasting-paper', 'cv', 'notyet_research'].map(url);
      const project = await store.createProject('Thesis', { repos: urls, defaultBase: 'master' });
      const authorization = await AuthorizationService.create(store);
      await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
      const tokens = new TokenAuthority(store);
      const token = (await tokens.mintPrincipal('user:owner', await authorization.capabilities('user:owner', project.id, 'org_personal'),
        project.id, undefined, 'org_personal')).token;
      const listed: string[] = [];
      const branches: Record<string, string[]> = { [url('cfcasting-paper')]: ['master', 'release'], [url('cv')]: ['gh-pages', 'main'],
        [url('notyet_research')]: ['main', 'release'] };
      const projectFiles = { async remoteBranches(_projectId: string, source: string) { listed.push(source); return branches[source] ?? []; } };
      const client = { workflow: { getHandle: () => ({ executeUpdate: async () => undefined }),
        start: async (_type: string, options: any) => ({ workflowId: options.workflowId }) } } as any;
      const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, projectFiles: projectFiles as any });
      const source = await store.createTask({ projectId: project.id, title: 'Source', workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'source', base: 'master', target: 'master', _repositoryBranchesResolved: true } });
      await store.kvSet(`session:${source.id}:do`, 'source-session');
      await store.registerWorld({ kind: 'e2b', id: source.id, root: '/workspace', branch: `tavya/${source.id}`, base: 'master', target: 'master',
        repos: ['cfcasting-paper', 'cv', 'notyet_research'].map((name) => ({ name, repo: url(name), root: `/workspace/${name}`,
          branch: `tavya/${source.id}`, base: branchOf(name), target: branchOf(name), targetPinned: MAIN_ONLY.has(name) })) } as any, project.id);
      await store.saveView(source.id, { taskId: source.id, status: 'done', branch: `tavya/${source.id}`, targetBranch: 'master', messages: [], state: {} } as any);
      return { store, project, api, token, source, listed };
    }

    it('starts a fork that keeps its source\'s target without reading any branches', async () => {
      const f = await fixture();
      try {
        const fork = await f.api.forkTaskAgent(f.token, { taskId: f.source.id, message: 'continue' });
        expect(fork.params).toMatchObject({ base: 'master', target: 'master', [TARGET_CHOSEN_PARAM]: false });
        expect((fork.params._forkWorld as any).repos.map((repo: any) => repo.target)).toEqual(['master', 'main', 'main']);
        expect(f.listed).toEqual([]);
      } finally { await f.store.close(); }
    });

    it('refuses a chosen target a repository lacks, naming it and its branches', async () => {
      const f = await fixture();
      try {
        await expect(f.api.forkTaskAgent(f.token, { taskId: f.source.id, message: 'continue', base: 'master', target: 'release' }))
          .rejects.toThrow('cv has no branch "release" (it has "gh-pages", "main"). Choose a target it has, or set its own under Different branches per repo.');
        const created = await f.api.createTask(f.token, { projectId: f.project.id, title: 'Release', prompt: 'x', params: { prompt: 'x', target: 'release',
          repoBranches: { [url('cv')]: { base: 'main', target: 'main' } } } });
        expect(created.params).toMatchObject({ target: 'release' });

        // A draft is checked when it is queued, not when it is saved.
        const draft = await f.api.createTask(f.token, { projectId: f.project.id, title: 'Later', prompt: 'x', draft: true,
          params: { prompt: 'x', target: 'release' } });
        await expect(f.api.queueTask(f.token, draft.id)).rejects.toThrow('cv has no branch "release"');

        // An inherited target is never read: a repository lacking it lands on its own default.
        const inherited = await f.api.createTask(f.token, { projectId: f.project.id, title: 'Default', prompt: 'x' });
        expect(inherited.params[TARGET_CHOSEN_PARAM]).toBe(false);
      } finally { await f.store.close(); }
    });
  });
});
