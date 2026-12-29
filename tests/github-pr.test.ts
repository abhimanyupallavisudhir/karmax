import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setPersonAutoApprove } from '../src/platform/task-authorizer.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { WorktreeProvider } from '../src/world/worktree.js';
import { git, gitOrThrow, ensureIdentity } from '../src/world/git.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { GithubPrApi, githubSlug, taskIdOfBranch, pullRequestWebhookEvent, reconcilePullRequestView, upstreamPullRequestUrl } from '../src/integrations/github-pr.js';
import { GithubActionsApi, GithubActionsApiError } from '../src/integrations/github-actions.js';
import type { TaskPullRequest } from '../src/domain/types.js';
import { ensureProjectWikiRepository } from '../src/wiki/repository.js';
import { GitProfiles, userGitScope } from '../src/autonomy/git-profiles.js';
import { closeWhenTestEnds } from './helpers/temp-database.js';

/** The GitHub pull-request integration (SPEC §5.2, wiki plans/PLAN-git-config §5):
 *  the REST client, the PR stage activity, merge/cancel reconciliation, and the
 *  webhook → karmax event feed. */

let tmp: string;
let broker: CredentialBroker;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-ghpr-'));
  broker = new CredentialBroker(new Vault(path.join(tmp, 'vault')));
  process.env.GH_TOKEN = 'ghp_test';
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.GH_TOKEN;
});

const SLUG = 'acme/widgets';
const REMOTE = `git@github.com:${SLUG}.git`;

/** An in-memory GitHub, exercising the exact REST surface karmax uses. */
function fakeGithub(repository: { private?: boolean } = {}) {
  const prs: any[] = [];
  const comments: { number: number; body: string }[] = [];
  const calls: string[] = [];
  const tokens: string[] = [];
  let next = 1;
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${method} ${u.pathname}${u.search}`);
    tokens.push(new Headers(init.headers).get('authorization') ?? '');
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname.includes('/compare/')) return json(200, { ahead_by: 0 });
    // Who can read it: answered only when a test says (else GitHub's 404, read as public).
    if (repository.private !== undefined && /^\/repos\/[^/]+\/[^/]+$/.test(u.pathname) && method === 'GET')
      return json(200, { private: repository.private });
    const list = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/);
    if (list && method === 'GET') {
      const head = u.searchParams.get('head');
      const branch = head?.split(':')[1];
      return json(200, prs.filter((pr) => pr.head.ref === branch && pr.repo === list[1]).reverse());
    }
    if (list && method === 'POST') {
      if (prs.some((pr) => pr.repo === list[1] && pr.head.ref === body.head && pr.state === 'open'))
        return json(422, { message: 'A pull request already exists' });
      const pr = { repo: list[1], number: next, html_url: `https://github.com/${list[1]}/pull/${next}`,
        state: 'open', merged_at: null, title: body.title, body: body.body,
        head: { ref: body.head }, base: { ref: body.base } };
      next++;
      prs.push(pr);
      return json(201, pr);
    }
    const one = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
    if (one) {
      const pr = prs.find((candidate) => candidate.number === Number(one[2]) && candidate.repo === one[1]);
      if (!pr) return json(404, { message: 'Not Found' });
      // Real GitHub rule (task 387): a closed PR's base cannot change.
      if (method === 'PATCH' && pr.state === 'closed' && body.state !== 'open' && 'base' in body)
        return json(422, { message: 'Validation Failed', errors: [{ message: 'Cannot change the base branch of a closed pull request.' }] });
      if (method === 'PATCH' && pr.state === 'closed' && body.state === 'open' && pr.unreopenable)
        return json(422, { message: 'Validation Failed', errors: [{ message: 'state cannot be changed. The branch was force-pushed or recreated.' }] });
      if (method === 'PATCH') Object.assign(pr, body);
      return json(200, pr);
    }
    const comment = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/);
    if (comment && method === 'GET') {
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(200, comments.filter(row => row.number === Number(comment[1])).slice((page - 1) * 100, page * 100));
    }
    if (comment && method === 'POST') {
      comments.push({ number: Number(comment[1]), body: body.body });
      return json(201, { id: comments.length });
    }
    return json(404, { message: `unrouted ${method} ${u.pathname}` });
  }) as unknown as typeof fetch;
  return { fetcher, prs, comments, calls, tokens, options: { apiBase: 'https://api.github.test', fetch: fetcher } };
}

/** A repo whose origin *reads* as GitHub but pushes to a local bare repo, so
 *  the whole activity (slug detection + real push + API) runs unmodified. */
async function repoWithGithubOrigin(name: string, slug = SLUG): Promise<string> {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
  await ensureIdentity(repo);
  fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1)\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'init']);
  const origin = path.join(tmp, `${name}-origin.git`);
  await gitOrThrow(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
  const remote = `git@github.com:${slug}.git`;
  await git(repo, ['remote', 'add', 'origin', remote]);
  await git(repo, ['config', `url.${origin}.insteadOf`, remote]);
  await git(repo, ['push', '-q', 'origin', 'main']);
  return repo;
}

async function coreFor(github: { options: { apiBase?: string; fetch?: typeof fetch } },
  githubApp?: Record<string, unknown>, dbPath = ':memory:', extra: { authorization?: (store: any) => Promise<unknown> } = {}) {
  const { Store } = await import('../src/store/db.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { ProfileResolver } = await import('../src/agent/profiles.js');
  const { makeCoreActivities } = await import('../src/activities/core.js');
  const store = (await Store.create(dbPath));
  // A database file outlives a restart of the activities, not the test.
  if (dbPath !== ':memory:') closeWhenTestEnds(store);
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(tmp, 'worlds')));
  const core = makeCoreActivities({ store, worlds, adapters: new Map(),
    profiles: new ProfileResolver(store, 'mock'), broker, githubPr: github.options,
    contentDir: path.join(tmp, 'content'),
    ...(githubApp ? { githubApp: githubApp as any } : {}),
    ...(extra.authorization ? { authorization: (await extra.authorization(store)) as any } : {}) });
  return Object.assign(core, { store });
}

async function remoteCoreFor(github: { options: { apiBase?: string; fetch?: typeof fetch } },
  githubApp: Record<string, unknown>, contentDir: string) {
  const { Store } = await import('../src/store/db.js');
  const { WorldRegistry } = await import('../src/world/registry.js');
  const { ProfileResolver } = await import('../src/agent/profiles.js');
  const { makeCoreActivities } = await import('../src/activities/core.js');
  const store = (await Store.create(':memory:'));
  const worlds = new WorldRegistry();
  const backing = new WorktreeProvider(path.join(tmp, 'remote-worlds'));
  const active = new Map<string, any>();
  worlds.register({
    kind: 'fake-remote', capabilities: { remote: true },
    async create(spec: any) {
      const sources = spec.copySources as string[];
      const world = await backing.create({ ...spec, repo: undefined, repos: sources, copySources: undefined });
      world.handle.kind = 'fake-remote';
      const remotes: string[] = spec.repos ?? [spec.repo];
      for (const [index, repo] of world.handle.repos!.entries()) {
        repo.repo = remotes[index]!;
        repo.localPath = sources[index]!;
      }
      world.handle.repo = remotes[0]!;
      // The backing worktrees are released from their host checkouts. Their
      // SSH-shaped remote names would otherwise be locked as paths relative to
      // the test's working directory, leaving `git@github.com:…/` behind.
      const destroy = world.destroy.bind(world);
      world.destroy = async () => {
        for (const [index, repo] of world.handle.repos!.entries()) repo.repo = sources[index]!;
        world.handle.repo = sources[0]!;
        await destroy();
      };
      active.set(spec.taskId, world);
      return world;
    },
    async open(handle: any) { return active.get(handle.id)!; },
    async destroy(handle: any) { await active.get(handle.id)?.destroy(); active.delete(handle.id); },
  } as any);
  const core = makeCoreActivities({ store, worlds, adapters: new Map(),
    profiles: new ProfileResolver(store, 'mock'), broker, githubPr: github.options,
    githubApp: githubApp as any, contentDir });
  return Object.assign(core, { store });
}

describe('GitHub PR client', () => {
  it('reads a slug from every remote shape and correlates karmax task branches', () => {
    expect(githubSlug('git@github.com:acme/widgets.git')).toBe('acme/widgets');
    expect(githubSlug('https://github.com/acme/widgets')).toBe('acme/widgets');
    expect(githubSlug('ssh://git@github.com/acme/widgets.git')).toBe('acme/widgets');
    expect(githubSlug('git@gitlab.com:acme/widgets.git')).toBeUndefined();
    expect(githubSlug('/home/me/widgets')).toBeUndefined();
    expect(taskIdOfBranch('tavya/task_abc')).toBe('task_abc');
    expect(taskIdOfBranch('feature/x')).toBeUndefined();
  });

  it('refuses malformed repository slugs before making requests', async () => {
    const gh = fakeGithub();
    const api = new GithubPrApi('t', gh.options);
    for (const slug of ['acme/app?x=1', 'acme/app#fragment', '../app', 'acme/..', 'acme/app/extra', 'acme/a%2Fb'])
      await expect(api.get(slug, 7)).rejects.toThrow(/repository slug/);
    expect(gh.calls).toEqual([]);
  });

  it('opens once, then updates the same PR instead of opening a second one', async () => {
    const gh = fakeGithub();
    const api = new GithubPrApi('t', gh.options);
    const first = await api.openOrUpdate(SLUG, { head: 'tavya/t1', base: 'main', title: 'One', description: { text: 'first' } });
    expect(first.created).toBe(true);
    const second = await api.openOrUpdate(SLUG, { head: 'tavya/t1', base: 'main', title: 'Two', description: { text: 'second' } });
    expect(second.created).toBe(false);
    expect(second.pr.number).toBe(first.pr.number);
    expect(gh.prs).toHaveLength(1);
    expect(gh.prs[0].title).toBe('Two');
    // Its own marked section (src/integrations/pr-description.ts), refreshed in place.
    expect(gh.prs[0].body).toMatch(/^<!-- tavya:description ([0-9a-f]{32}) -->\nsecond\n<!-- \/tavya:description \1 -->$/);
  });

  it('proposes a fork branch to its upstream and links GitHub\'s prefilled pull-request page', async () => {
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    const opened: any[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: `${url.pathname}${url.search}`, body });
      if (url.pathname === '/repos/acme/widgets/pulls' && method === 'GET')
        return Response.json(opened.filter((pr) => `${pr.owner}:${pr.head.ref}` === url.searchParams.get('head')));
      if (url.pathname === '/repos/acme/widgets/pulls' && method === 'POST') {
        const [owner, ref] = String(body.head).split(':');
        const pr = { owner, number: 3, html_url: 'https://github.com/acme/widgets/pull/3', state: 'open', head: { ref }, base: { ref: body.base } };
        opened.push(pr);
        return Response.json(pr, { status: 201 });
      }
      return Response.json({ message: 'not found' }, { status: 404 });
    }) as typeof fetch;
    const api = new GithubPrApi('personal-token', { apiBase: 'https://api.github.test', fetch: fetcher });
    const first = await api.openOrUpdate('acme/widgets', { head: 'tavya/t1', base: 'main', title: 'Fix', description: { text: 'Why' }, headOwner: 'jane' });
    expect(first).toMatchObject({ created: true, pr: { number: 3 } });
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ head: 'jane:tavya/t1', base: 'main' });
    expect(calls[0]?.path).toBe('/repos/acme/widgets/pulls?state=all&per_page=1&head=jane%3Atavya%2Ft1');
    await expect(api.findByHead('acme/widgets', 'tavya/t1', 'jane')).resolves.toMatchObject({ number: 3 });
    // A same-named branch in the upstream itself is a different proposal.
    await expect(api.findByHead('acme/widgets', 'tavya/t1')).resolves.toBeUndefined();

    const link = new URL(upstreamPullRequestUrl('acme/widgets', {
      base: 'main', headRepository: 'jane/widgets', head: 'tavya/t1', title: 'Fix the widget', description: { text: 'x'.repeat(5000) },
    }));
    expect(`${link.origin}${link.pathname}`).toBe('https://github.com/acme/widgets/compare/main...jane:widgets:tavya/t1');
    expect(link.searchParams.get('quick_pull')).toBe('1');
    expect(link.searchParams.get('title')).toBe('Fix the widget');
    expect(link.searchParams.get('body')!.length).toBeLessThan(3100);
    expect(() => upstreamPullRequestUrl('acme/widgets', { base: 'main', headRepository: '../x', head: 'b', title: '', description: { text: '' } }))
      .toThrow(/repository slug/);
  });

  it('binds a merge to the reviewed head and can enter a GitHub merge queue', async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      calls.push({ path: url.pathname, body });
      if (url.pathname.endsWith('/pulls/7/reviews')) return Response.json({ id: 9 });
      if (url.pathname.endsWith('/pulls/7/merge')) return Response.json({ merged: true, sha: 'merge-sha', message: 'merged' });
      if (url.pathname.endsWith('/git/refs/heads/main'))
        return Response.json({ ref: 'refs/heads/main', object: { sha: body.sha } });
      if (url.pathname === '/graphql') return Response.json({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'queue-1' } } } });
      return Response.json({ message: 'not found' }, { status: 404 });
    }) as typeof fetch;
    const api = new GithubPrApi('user-token', { apiBase: 'https://api.github.test', fetch: fetcher });
    await api.approve(SLUG, 7, 'reviewed-sha', 'approved in krmax');
    await expect(api.merge(SLUG, 7, 'reviewed-sha')).resolves.toEqual({ merged: true, sha: 'merge-sha', message: 'merged' });
    await expect(api.fastForwardTarget(SLUG, 'main', 'reviewed-sha')).resolves.toEqual({
      updated: true, message: 'Target advanced to the validated pull-request head',
    });
    await expect(api.enqueue('PR_node', 'reviewed-sha')).resolves.toMatchObject({ queued: true, merged: false });
    expect(calls[0]).toMatchObject({ path: `/repos/${SLUG}/pulls/7/reviews`,
      body: { commit_id: 'reviewed-sha', event: 'APPROVE' } });
    expect(calls[1]).toMatchObject({ path: `/repos/${SLUG}/pulls/7/merge`, body: { sha: 'reviewed-sha' } });
    expect(calls[2]).toMatchObject({ path: `/repos/${SLUG}/git/refs/heads/main`,
      body: { sha: 'reviewed-sha', force: false } });
    expect(calls[3]!.body).toMatchObject({ variables: { input: {
      pullRequestId: 'PR_node', expectedHeadOid: 'reviewed-sha',
    } } });
  });

  it('inspects review, checks, queue, and auto-merge readiness through GraphQL', async () => {
    let request: any;
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      expect(new URL(String(input)).pathname).toBe('/graphql');
      request = JSON.parse(String(init.body));
      return Response.json({ data: { repository: { pullRequest: {
        id: 'PR_node', url: 'https://github.test/acme/widgets/pull/7', state: 'OPEN', isDraft: false,
        merged: false, headRefOid: 'abc123', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED', statusCheckRollup: { state: 'SUCCESS' },
        mergeQueueEntry: { id: 'MQ_node' }, autoMergeRequest: { enabledAt: '2026-08-03T00:00:00Z', mergeMethod: 'SQUASH' },
        viewerCanEnableAutoMerge: true, viewerCanMergeAsAdmin: false,
      } } } });
    }) as typeof fetch;
    const api = new GithubPrApi('user-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.readiness(SLUG, 7)).resolves.toEqual({
      nodeId: 'PR_node', url: 'https://github.test/acme/widgets/pull/7', state: 'open', draft: false,
      merged: false, headSha: 'abc123', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED', checks: 'SUCCESS', mergeQueueEntryId: 'MQ_node',
      autoMerge: { enabledAt: '2026-08-03T00:00:00Z', mergeMethod: 'squash' },
      viewerCanEnableAutoMerge: true, viewerCanMergeAsAdmin: false,
    });
    expect(request.variables).toEqual({ owner: 'acme', name: 'widgets', number: 7 });
    expect(request.query).toContain('mergeStateStatus');
    expect(request.query).toContain('statusCheckRollup');
    expect(request.query).toContain('contexts(first: 50)');
    expect(request.query).not.toContain('output {');
  });

  it('extracts actionable details from failed check runs and legacy statuses', async () => {
    const fetcher = (async (input: string | URL | Request) => {
      if (new URL(String(input)).pathname.endsWith('/check-runs/101/annotations')) return Response.json([{
        path: 'src/math.test.ts', start_line: 42, annotation_level: 'failure',
        title: 'AssertionError', message: 'expected 2, received 3',
      }]);
      if (new URL(String(input)).pathname.endsWith('/check-runs/101')) return Response.json({ output: {
        title: 'Vitest failed', summary: 'One test failed', text: 'Complete captured check output',
      } });
      return Response.json({ data: { repository: { pullRequest: {
      id: 'PR_failed', url: 'https://github.test/acme/widgets/pull/9', state: 'OPEN', isDraft: false,
      merged: false, headRefOid: 'failed-head', mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
        { __typename: 'CheckRun', databaseId: 101, name: 'unit tests', status: 'COMPLETED', conclusion: 'FAILURE',
          detailsUrl: 'https://github.test/checks/1' },
        { __typename: 'StatusContext', context: 'lint', state: 'ERROR',
          targetUrl: 'https://ci.test/lint', description: 'runner crashed' },
        { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ] } },
      viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
    } } } });
    }) as typeof fetch;
    const api = new GithubPrApi('user-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.readiness(SLUG, 9)).resolves.toMatchObject({
      checks: 'FAILURE',
      failedChecks: [
        { name: 'unit tests', state: 'FAILURE', url: 'https://github.test/checks/1', detail: expect.stringMatching(/Complete captured check output.*src\/math\.test\.ts:42.*AssertionError/is) },
        { name: 'lint', state: 'ERROR', url: 'https://ci.test/lint', detail: 'runner crashed' },
      ],
    });
  });

  it('treats a newer successful same-context check run as authoritative over a cancelled duplicate', async () => {
    let hasNextPage = false;
    const fetcher = (async () => Response.json({ data: { repository: { pullRequest: {
      id: 'PR_superseded', url: 'https://github.test/acme/widgets/pull/10', state: 'OPEN', isDraft: false,
      merged: false, headRefOid: 'same-head', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'FAILURE', contexts: { pageInfo: { hasNextPage }, nodes: [
        { __typename: 'CheckRun', databaseId: 101, name: 'typecheck + tests', status: 'COMPLETED',
          conclusion: 'CANCELLED', startedAt: '2026-08-19T23:56:59Z', completedAt: '2026-08-19T23:57:00Z',
          detailsUrl: 'https://github.com/acme/widgets/actions/runs/32315364360/job/96266354140',
          checkSuite: { databaseId: 87605644005, createdAt: '2026-08-19T23:56:58Z',
            app: { id: 'MDM6QXBwNDMxNjQ2Nw==' } } },
        { __typename: 'CheckRun', databaseId: 102, name: 'typecheck + tests', status: 'COMPLETED',
          conclusion: 'SUCCESS', startedAt: '2026-08-19T23:57:03Z', completedAt: '2026-08-20T00:11:45Z',
          detailsUrl: 'https://github.com/acme/widgets/actions/runs/32315365515/job/96266359059',
          checkSuite: { databaseId: 87605646835, createdAt: '2026-08-19T23:57:00Z',
            app: { id: 'MDM6QXBwNDMxNjQ2Nw==' } } },
        { __typename: 'CheckRun', databaseId: 103, name: 'deploy artifacts', status: 'COMPLETED',
          conclusion: 'CANCELLED', startedAt: '2026-08-19T23:56:59Z', completedAt: '2026-08-19T23:57:00Z',
          detailsUrl: 'https://github.com/acme/widgets/actions/runs/32315364360/job/96266354015',
          checkSuite: { databaseId: 87605644005, createdAt: '2026-08-19T23:56:58Z',
            app: { id: 'MDM6QXBwNDMxNjQ2Nw==' } } },
        { __typename: 'CheckRun', databaseId: 104, name: 'deploy artifacts', status: 'COMPLETED',
          conclusion: 'SUCCESS', startedAt: '2026-08-19T23:57:03Z', completedAt: '2026-08-20T00:00:26Z',
          detailsUrl: 'https://github.com/acme/widgets/actions/runs/32315365515/job/96266359214',
          checkSuite: { databaseId: 87605646835, createdAt: '2026-08-19T23:57:00Z',
            app: { id: 'MDM6QXBwNDMxNjQ2Nw==' } } },
      ] } },
      viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
    } } } })) as typeof fetch;
    const api = new GithubPrApi('app-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    const current = await api.readiness(SLUG, 10);
    expect(current).toMatchObject({
      checks: 'SUCCESS',
      mergeStateStatus: 'CLEAN',
    });
    expect(current.failedChecks).toBeUndefined();

    // Never turn an aggregate failure green when another failing context may
    // exist beyond the bounded GraphQL page.
    hasNextPage = true;
    await expect(api.readiness(SLUG, 10)).resolves.toMatchObject({ checks: 'FAILURE' });
  });

  it('reports native queue removal and reads failures from the speculative merge-group commit', async () => {
    const fetcher = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/commits/merge-group-sha/check-runs')) return Response.json({ check_runs: [{
        id: 202, name: 'merge train', status: 'completed', conclusion: 'failure',
        details_url: 'https://github.test/checks/202',
      }] });
      if (path.endsWith('/commits/merge-group-sha/status')) return Response.json({ statuses: [{
        context: 'external CI', state: 'error', target_url: 'https://ci.test/group', description: 'runner lost',
      }] });
      if (path.endsWith('/check-runs/202/annotations')) return Response.json([{
        path: 'src/queue.test.ts', start_line: 19, title: 'AssertionError', message: 'combined code failed',
      }]);
      if (path.endsWith('/check-runs/202')) return Response.json({ output: {
        title: 'Merge-group CI failed', summary: 'The speculative prefix is incompatible', text: 'full queue output',
      } });
      return Response.json({ data: { repository: { pullRequest: {
        id: 'PR_queue', url: 'https://github.test/acme/widgets/pull/12', state: 'OPEN', isDraft: false,
        merged: false, headRefOid: 'green-pr-head', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
        statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } },
        timelineItems: { nodes: [{ createdAt: '2026-08-06T12:00:00Z',
          reason: 'Required status check failed', beforeCommit: { oid: 'merge-group-sha' } }] },
        viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
      } } } });
    }) as typeof fetch;
    const api = new GithubPrApi('app-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.readiness(SLUG, 12)).resolves.toMatchObject({
      checks: 'SUCCESS',
      removedFromMergeQueue: {
        createdAt: '2026-08-06T12:00:00Z', reason: 'Required status check failed',
        beforeCommitSha: 'merge-group-sha',
      },
    });
    await expect(api.failedChecksForRef(SLUG, 'merge-group-sha')).resolves.toEqual([
      expect.objectContaining({ name: 'merge train', state: 'FAILURE',
        detail: expect.stringMatching(/full queue output.*src\/queue\.test\.ts:19.*combined code failed/is) }),
      { name: 'external CI', state: 'ERROR', url: 'https://ci.test/group', detail: 'runner lost' },
    ]);
  });

  it('falls back to aggregate check state when the App cannot enumerate CheckRuns', async () => {
    const requests: any[] = [];
    const fetcher = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      const request = JSON.parse(String(init.body));
      requests.push(request);
      if (request.query.includes('contexts(first: 50)')) {
        return Response.json({ errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
      }
      return Response.json({ data: { repository: { pullRequest: {
        id: 'PR_limited', url: 'https://github.test/acme/widgets/pull/10', state: 'OPEN', isDraft: false,
        merged: false, headRefOid: 'limited-head', mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
        statusCheckRollup: { state: 'FAILURE' }, viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
      } } } });
    }) as typeof fetch;
    const api = new GithubPrApi('limited-app-user-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.readiness(SLUG, 10)).resolves.toMatchObject({
      headSha: 'limited-head', checks: 'FAILURE',
    });
    expect(requests).toHaveLength(2);
    expect(requests[0].query).toContain('contexts(first: 50)');
    expect(requests[1].query).not.toContain('contexts(first: 50)');
  });

  it('fails closed on policy state when an older App cannot read any CI rollup', async () => {
    const requests: any[] = [];
    const fetcher = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      const request = JSON.parse(String(init.body));
      requests.push(request);
      if (request.query.includes('statusCheckRollup')) {
        return Response.json({ errors: [{ type: 'FORBIDDEN', path: ['repository', 'pullRequest', 'statusCheckRollup'],
          message: 'Resource not accessible by integration' }] });
      }
      return Response.json({ data: { repository: { pullRequest: {
        id: 'PR_legacy_app', url: 'https://github.test/acme/widgets/pull/11', state: 'OPEN', isDraft: false,
        merged: false, headRefOid: 'legacy-head', mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
        viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
      } } } });
    }) as typeof fetch;
    const api = new GithubPrApi('legacy-app-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.readiness(SLUG, 11)).resolves.toMatchObject({
      headSha: 'legacy-head', mergeStateStatus: 'UNSTABLE', checksUnavailable: true,
    });
    expect(requests).toHaveLength(3);
    expect(requests[0].query).toContain('contexts(first: 50)');
    expect(requests[1].query).toContain('statusCheckRollup');
    expect(requests[1].query).not.toContain('contexts(first: 50)');
    expect(requests[2].query).not.toContain('statusCheckRollup');
  });

  it('enables auto-merge only for the expected head SHA', async () => {
    let request: any;
    const fetcher = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      request = JSON.parse(String(init.body));
      return Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: {
        id: 'PR_node', autoMergeRequest: { enabledAt: '2026-08-03T00:00:00Z', mergeMethod: 'REBASE' },
      } } } });
    }) as typeof fetch;
    const api = new GithubPrApi('user-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.enableAutoMerge('PR_node', 'abc123', 'rebase')).resolves.toEqual({
      enabled: true, pullRequestId: 'PR_node', enabledAt: '2026-08-03T00:00:00Z',
      mergeMethod: 'rebase', message: 'Pull request auto-merge enabled',
    });
    expect(request.variables).toEqual({ input: {
      pullRequestId: 'PR_node', expectedHeadOid: 'abc123', mergeMethod: 'REBASE',
    } });
  });

  it('mechanically updates a behind branch with an expected-head guard', async () => {
    let head = 'old-head';
    let body: any;
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/update-branch')) {
        body = JSON.parse(String(init.body));
        head = 'updated-head';
        return Response.json({ message: 'Updating pull request branch.' }, { status: 202 });
      }
      return Response.json({ number: 7, html_url: 'https://github.test/acme/widgets/pull/7', state: 'open',
        merged: false, head: { ref: 'tavya/task_update', sha: head }, base: { ref: 'main' } });
    }) as typeof fetch;
    const api = new GithubPrApi('user-token', { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.updateBranch(SLUG, 7, 'old-head')).resolves.toEqual({
      requested: true, headSha: 'updated-head', message: 'Updating pull request branch.',
    });
    expect(body).toEqual({ expected_head_sha: 'old-head' });
  });

  it('refreshes a GitHub App user token once when GitHub rejects it', async () => {
    const forced: boolean[] = [];
    const fetcher = (async (_url: string, init: RequestInit = {}) => {
      const token = new Headers(init.headers).get('authorization');
      if (token === 'Bearer dead') return new Response('bad credentials', { status: 401 });
      return Response.json({ number: 7, html_url: 'https://github.test/acme/widgets/pull/7', state: 'open' });
    }) as typeof fetch;
    const api = new GithubPrApi(async (options) => {
      forced.push(Boolean(options?.forceRefresh));
      return options?.forceRefresh ? 'fresh' : 'dead';
    }, { apiBase: 'https://api.github.test', fetch: fetcher });

    await expect(api.get(SLUG, 7)).resolves.toMatchObject({ number: 7, state: 'open' });
    expect(forced).toEqual([false, true]);
  });

  it('reopens a PR that was closed without merging, but never reopens a merged one', async () => {
    const gh = fakeGithub();
    const api = new GithubPrApi('t', gh.options);
    const { pr } = await api.openOrUpdate(SLUG, { head: 'tavya/t2', base: 'main', title: 'T', description: { text: 'b' } });
    await api.update(SLUG, pr.number, { state: 'closed' });
    expect((await api.openOrUpdate(SLUG, { head: 'tavya/t2', base: 'main', title: 'T', description: { text: 'b' } })).pr.state).toBe('open');

    // Retargeted while closed: reopen first, then change the base (task 387).
    await api.update(SLUG, pr.number, { state: 'closed' });
    const retargeted = await api.openOrUpdate(SLUG, { head: 'tavya/t2', base: 'release', title: 'T', description: { text: 'b' } });
    expect(retargeted.pr).toMatchObject({ number: pr.number, state: 'open' });
    expect(gh.prs[0].base.ref ?? gh.prs[0].base).toBe('release');

    // A closed PR GitHub will not reopen is replaced by a fresh one.
    await api.update(SLUG, pr.number, { state: 'closed' });
    gh.prs[0].unreopenable = true;
    const replaced = await api.openOrUpdate(SLUG, { head: 'tavya/t2', base: 'main', title: 'T', description: { text: 'b' } });
    expect(replaced).toMatchObject({ created: true, pr: { state: 'open' } });
    expect(replaced.pr.number).not.toBe(pr.number);
    gh.prs.splice(1);
    gh.prs[0].unreopenable = false;

    gh.prs[0].state = 'closed';
    gh.prs[0].merged_at = '2026-01-01T00:00:00Z';
    const merged = await api.openOrUpdate(SLUG, { head: 'tavya/t2', base: 'main', title: 'T', description: { text: 'b' } });
    expect(merged.pr.state).toBe('closed');
    expect(merged.pr.merged).toBe(true);
  });

  it.each(['merged', 'closed'])('opens a fresh PR for new work after a %s PR', async (state) => {
    const gh = fakeGithub();
    const api = new GithubPrApi('t', gh.options);
    const input = { head: 'karmax/followup', base: 'main', title: 'Follow-up', description: { text: 'New work' } };
    const original = await api.openOrUpdate(SLUG, input);
    gh.prs[0].state = 'closed';
    if (state === 'merged') gh.prs[0].merged_at = '2026-01-01T00:00:00Z';
    const followup = new GithubPrApi('t', { ...gh.options, fetch: (async (url: any, init: any = {}) => {
      if (String(url).includes('/compare/')) return Response.json({ ahead_by: 2 });
      if (init.method === 'PATCH') return Response.json({ message: 'Head branch was force pushed' }, { status: 422 });
      return gh.fetcher(url, init);
    }) as typeof fetch });
    const result = await followup.openOrUpdate(SLUG, input);
    expect(result.created).toBe(true);
    expect(result.pr.number).not.toBe(original.pr.number);
    expect(result.pr).toMatchObject({ state: 'open', merged: false });
    expect((await api.openOrUpdate(SLUG, input)).pr.number).toBe(result.pr.number);
  });

  it('adopts the existing PR when GitHub rejects the create as a duplicate', async () => {
    const gh = fakeGithub();
    const api = new GithubPrApi('t', gh.options);
    await api.openOrUpdate(SLUG, { head: 'tavya/t3', base: 'main', title: 'T', description: { text: 'b' } });
    // A racing creator sees no PR from `findByHead`, so it POSTs and gets a 422.
    const raced = new GithubPrApi('t', { ...gh.options, fetch: (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'GET' && String(url).includes('/pulls?')) {
        const seen = new URL(String(url));
        if (!seen.searchParams.get('raced')) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return gh.fetcher(url as any, init);
    }) as unknown as typeof fetch });
    const result = await raced.openOrUpdate(SLUG, { head: 'tavya/t3', base: 'main', title: 'T', description: { text: 'b' } })
      .catch((e) => e as Error);
    expect(result).toBeInstanceOf(Error); // both lookups blind → the 422 surfaces
    expect(gh.prs).toHaveLength(1);
  });
});

describe('GitHub-authoritative merge activity', () => {
  it('completes a no-change task without requiring a GitHub authorizer', async () => {
    const core = await coreFor(fakeGithub());
    await expect(core.mergeGithubPrs({ id: 'task_no_changes' } as any, []))
      .resolves.toEqual({ status: 'merged', prs: [] });
  });

  it('fast-forwards a clean enrolled local target after a provider merge', async () => {
    const repo = await repoWithGithubOrigin('mirror-after-merge');
    const writer = path.join(tmp, 'provider-writer');
    await gitOrThrow(tmp, ['clone', '-q', path.join(tmp, 'mirror-after-merge-origin.git'), writer]);
    await ensureIdentity(writer);
    fs.writeFileSync(path.join(writer, 'landed.txt'), 'landed by GitHub\n');
    await gitOrThrow(writer, ['add', '-A']);
    await gitOrThrow(writer, ['commit', '-q', '-m', 'provider merge']);
    await gitOrThrow(writer, ['push', '-q', 'origin', 'main']);
    const landedSha = (await gitOrThrow(writer, ['rev-parse', 'HEAD'])).trim();

    const fetcher = (async () => Response.json({
      number: 91, html_url: 'https://github.test/acme/widgets/pull/91', state: 'closed', merged: true,
      merged_at: '2026-08-04T00:00:00Z', merge_commit_sha: landedSha,
      head: { ref: 'tavya/task_mirror', sha: landedSha }, base: { ref: 'main' },
    })) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Provider mirror'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Mirror me', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = {
      id: task.id, kind: 'worktree', root: repo, workdir: repo, branch: 'tavya/task_mirror', base: 'main',
      repo, meta: { projectId: project.id }, repos: [{ name: 'widgets', repo, root: repo,
        branch: 'tavya/task_mirror', base: 'main', target: 'main', localPath: repo, sourceAuthority: 'origin' }],
    } as any;
    const ref: TaskPullRequest = { repo: 'widgets', slug: SLUG, number: 91,
      url: 'https://github.test/acme/widgets/pull/91', state: 'open', headSha: landedSha };

    await expect(core.mergeGithubPrs(handle, [{ ...ref, headSha: 'new-unmerged-head' }])).resolves.toMatchObject({
      status: 'needs-revision',
    });
    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({
      status: 'merged', sha: landedSha,
    });
    expect((await gitOrThrow(repo, ['rev-parse', 'main'])).trim()).toBe(landedSha);
    expect(fs.readFileSync(path.join(repo, 'landed.txt'), 'utf8')).toBe('landed by GitHub\n');
    expect((await core.store.eventsSince(task.id, 0)).map((event: any) => event.type)).toEqual(
      expect.arrayContaining(['checkout.synced', 'merge.result']),
    );
  });

  it('reconciles concurrent canonical and task edits after a project-wiki PR merge', async () => {
    const repo = await repoWithGithubOrigin('wiki-divergence-after-merge');
    const writer = path.join(tmp, 'wiki-provider-writer');
    await gitOrThrow(tmp, ['clone', '-q', path.join(tmp, 'wiki-divergence-after-merge-origin.git'), writer]);
    await ensureIdentity(writer);

    fs.writeFileSync(path.join(repo, 'canonical-memory.md'), 'saved through the live wiki\n');
    await gitOrThrow(repo, ['add', '-A']);
    await gitOrThrow(repo, ['commit', '-q', '-m', 'wiki: update canonical-memory']);

    fs.writeFileSync(path.join(writer, 'task-memory.md'), 'landed through Review\n');
    await gitOrThrow(writer, ['add', '-A']);
    await gitOrThrow(writer, ['commit', '-q', '-m', 'wiki: update task-memory']);
    await gitOrThrow(writer, ['push', '-q', 'origin', 'main']);
    const landedSha = (await gitOrThrow(writer, ['rev-parse', 'HEAD'])).trim();

    const fetcher = (async () => Response.json({
      number: 93, html_url: 'https://github.test/acme/widgets/pull/93', state: 'closed', merged: true,
      merged_at: '2026-08-09T00:00:00Z', merge_commit_sha: landedSha,
      head: { ref: 'tavya/task_wiki', sha: landedSha }, base: { ref: 'main' },
    })) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
      brokerCredentials: async () => ({ env: {} }),
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Wiki divergence'));
    const wiki = (await core.store.upsertRepository({
      organizationId: project.organizationId!, provider: 'github', providerId: 'wiki-93',
      owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main', private: true,
    }));
    (await core.store.setProjectWikiRepository(project.id, wiki.id));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Merge wiki memory', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = {
      id: task.id, kind: 'worktree', root: repo, workdir: repo, branch: 'tavya/task_wiki', base: 'main',
      repo, meta: { projectId: project.id }, repos: [{ name: 'widgets', role: 'project-wiki', repo, root: repo,
        branch: 'tavya/task_wiki', base: 'main', target: 'main', localPath: repo, sourceAuthority: 'origin' }],
    } as any;
    const ref: TaskPullRequest = { repo: 'widgets', slug: SLUG, number: 93,
      url: 'https://github.test/acme/widgets/pull/93', state: 'open', headSha: landedSha };

    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({ status: 'merged' });
    expect(fs.readFileSync(path.join(repo, 'canonical-memory.md'), 'utf8')).toBe('saved through the live wiki\n');
    expect(fs.readFileSync(path.join(repo, 'task-memory.md'), 'utf8')).toBe('landed through Review\n');
    const reconciledSha = (await gitOrThrow(repo, ['rev-parse', 'main'])).trim();
    expect((await gitOrThrow(repo, ['rev-list', '--parents', '-n', '1', reconciledSha])).trim().split(' ')).toHaveLength(3);
    const origin = path.join(tmp, 'wiki-divergence-after-merge-origin.git');
    expect((await gitOrThrow(origin, ['show', 'main:canonical-memory.md'])).trim()).toBe('saved through the live wiki');
    expect((await gitOrThrow(origin, ['show', 'main:task-memory.md'])).trim()).toBe('landed through Review');
    const events = (await core.store.eventsSince(task.id, 0)).map((event: any) => event.type);
    expect(events).toEqual(expect.arrayContaining(['checkout.synced', 'merge.result']));
    expect(events).not.toContain('checkout.sync-blocked');
  });

  it('completes an authoritative provider merge while preserving a dirty local target checkout', async () => {
    const repo = await repoWithGithubOrigin('dirty-mirror-after-merge');
    const writer = path.join(tmp, 'dirty-provider-writer');
    await gitOrThrow(tmp, ['clone', '-q', path.join(tmp, 'dirty-mirror-after-merge-origin.git'), writer]);
    await ensureIdentity(writer);
    fs.writeFileSync(path.join(writer, 'landed.txt'), 'landed by GitHub\n');
    await gitOrThrow(writer, ['add', '-A']);
    await gitOrThrow(writer, ['commit', '-q', '-m', 'provider merge']);
    await gitOrThrow(writer, ['push', '-q', 'origin', 'main']);
    const landedSha = (await gitOrThrow(writer, ['rev-parse', 'HEAD'])).trim();
    const localBefore = (await gitOrThrow(repo, ['rev-parse', 'main'])).trim();
    fs.writeFileSync(path.join(repo, 'operator-work.txt'), 'preserve me\n');

    const fetcher = (async () => Response.json({
      number: 92, html_url: 'https://github.test/acme/widgets/pull/92', state: 'closed', merged: true,
      merged_at: '2026-08-07T00:00:00Z', merge_commit_sha: landedSha,
      head: { ref: 'tavya/task_dirty_mirror', sha: landedSha }, base: { ref: 'main' },
    })) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Dirty provider mirror'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Preserve local work', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = {
      id: task.id, kind: 'worktree', root: repo, workdir: repo, branch: 'tavya/task_dirty_mirror', base: 'main',
      repo, meta: { projectId: project.id }, repos: [{ name: 'widgets', repo, root: repo,
        branch: 'tavya/task_dirty_mirror', base: 'main', target: 'main', localPath: repo, sourceAuthority: 'origin' }],
    } as any;
    const ref: TaskPullRequest = { repo: 'widgets', slug: SLUG, number: 92,
      url: 'https://github.test/acme/widgets/pull/92', state: 'open', headSha: landedSha };

    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({
      status: 'merged', sha: landedSha,
      prs: [expect.objectContaining({ number: 92, merged: true, state: 'closed' })],
    });
    expect((await gitOrThrow(repo, ['rev-parse', 'main'])).trim()).toBe(localBefore);
    expect(fs.readFileSync(path.join(repo, 'operator-work.txt'), 'utf8')).toBe('preserve me\n');
    expect((await core.store.eventsSince(task.id, 0)).map((event: any) => event.type)).toContain('checkout.sync-blocked');
  });

  it('uses an eligible confirming human and refuses to move beyond the reviewed head', async () => {
    const requests: Array<{ auth: string; method: string; path: string; body: any }> = [];
    let liveHead = 'reviewed-head';
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const auth = new Headers(init.headers).get('authorization') ?? '';
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : {};
      requests.push({ auth, method, path: url.pathname, body });
      if (method === 'GET') return Response.json({
        number: 7, node_id: 'PR_node', html_url: 'https://github.test/acme/widgets/pull/7', state: 'open',
        merged: false, head: { ref: 'tavya/task_merge', sha: liveHead }, base: { ref: 'main' },
      });
      if (method === 'PUT' && url.pathname.endsWith('/merge'))
        return Response.json({ merged: true, sha: 'merge-sha', message: 'merged' });
      return Response.json({ message: 'not found' }, { status: 404 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: (userId: string) => `${userId}-account`,
      repositoryPermission: async (userId: string) => ({ slug: SLUG, permission: userId === 'reviewer' ? 'write' : 'read', canMerge: userId === 'reviewer' }),
      userAccessToken: async (userId: string) => `${userId}-token`,
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Merge authorization'));
    (await core.store.setOrganizationMembership(project.organizationId!, 'reviewer', 'member'));
    (await core.store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'reviewer'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Merge me', workflow: 'software-dev',
      workflowVersion: '1.12.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1,
      payload: { userId: 'reviewer', satisfied: true, githubMergeAuthorized: true,
        githubPrHeads: [{ slug: SLUG, number: 7, headSha: 'reviewed-head' }] } }));
    const result = await core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_merge',
      base: 'main', repo: tmp, root: tmp } as any, [{ repo: 'widgets', slug: SLUG, number: 7,
      url: 'https://github.test/acme/widgets/pull/7', state: 'open', headSha: 'reviewed-head' }]);
    expect(result).toMatchObject({ status: 'merged', actorUserId: 'reviewer', sha: 'merge-sha' });
    expect(requests.find((request) => request.method === 'PUT')).toMatchObject({
      auth: 'Bearer reviewer-token', body: { sha: 'reviewed-head' },
    });

    liveHead = 'replacement-head';
    const stale = await core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_merge',
      base: 'main', repo: tmp, root: tmp } as any, [{ repo: 'widgets', slug: SLUG, number: 7,
      url: 'https://github.test/acme/widgets/pull/7', state: 'open', headSha: 'reviewed-head' }]);
    expect(stale).toMatchObject({ status: 'stale-review', eligibleUserIds: ['reviewer'] });
    const unapprovedReplacement = await core.mergeGithubPrs({ id: task.id, kind: 'worktree',
      branch: 'tavya/task_merge', base: 'main', repo: tmp, root: tmp } as any, stale.prs);
    expect(unapprovedReplacement).toMatchObject({ status: 'needs-authorizer', eligibleUserIds: ['reviewer'] });
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 2,
      payload: { userId: 'reviewer', satisfied: true, githubMergeAuthorized: true,
        githubPrHeads: [{ slug: SLUG, number: 7, headSha: 'replacement-head' }] } }));
    await expect(core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_merge',
      base: 'main', repo: tmp, root: tmp } as any, stale.prs)).resolves.toMatchObject({
        status: 'merged', actorUserId: 'reviewer',
      });
  });

  // #1112: consent is not authorship. The pull request lands as the person
  // whose work it is, with the account the task pushed and opened it with.
  describe('the account a pull request lands with', () => {
    async function land(options: { stamped: 'task' | 'parent'; creatorCanMerge?: boolean; asMaintainer?: boolean }) {
      const puts: Array<{ auth: string; body: any }> = [];
      const approvals: Array<{ auth: string; body: any }> = [];
      const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const method = init.method ?? 'GET';
        if (method === 'GET') return Response.json({
          number: 7, node_id: 'PR_node', html_url: 'https://github.test/acme/widgets/pull/7', state: 'open',
          merged: false, head: { ref: 'tavya/task_merge', sha: 'reviewed-head' }, base: { ref: 'main' },
        });
        if (method === 'PUT' && url.pathname.endsWith('/merge')) {
          puts.push({ auth: new Headers(init.headers).get('authorization') ?? '', body: JSON.parse(String(init.body)) });
          return Response.json({ merged: true, sha: 'merge-sha', message: 'merged' });
        }
        if (method === 'POST' && url.pathname.endsWith('/reviews')) {
          approvals.push({ auth: new Headers(init.headers).get('authorization') ?? '', body: JSON.parse(String(init.body)) });
          return Response.json({ id: 1 });
        }
        return Response.json({ message: 'not found' }, { status: 404 });
      }) as typeof fetch;
      // The owner's Active account is another of theirs: what a coordinator was
      // pinned to (#1070) or what they switched to after the task started.
      const app = {
        activeUserAccountId: async (userId: string) => `${userId}-active`,
        repositoryPermission: async (userId: string, _slug: string, accountId?: string) => {
          const canMerge = userId === 'owner' ? (options.creatorCanMerge ?? true) && accountId === '111' : true;
          return { slug: SLUG, permission: canMerge ? 'write' : 'read', canMerge };
        },
        userAccessToken: async (userId: string, opts: { accountId?: string } = {}) =>
          `${userId}:${opts.accountId ?? (await app.activeUserAccountId(userId))}`,
      };
      const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
      (await core.store.claimPersonalOrganization('owner'));
      const project = (await core.store.createProject('Merge as the task'));
      (await core.store.setOrganizationMembership(project.organizationId!, 'reviewer', 'member'));
      const parent = options.stamped === 'parent'
        ? (await core.store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev',
          workflowVersion: '1.12.0', params: { prompt: 'x', _githubAccountId: '111' }, createdBy: { kind: 'user', userId: 'owner' } }))
        : undefined;
      const task = (await core.store.createTask({ projectId: project.id, title: 'Merge me', workflow: 'software-dev',
        workflowVersion: '1.12.0', params: { prompt: 'x', ...(options.stamped === 'task' ? { _githubAccountId: '111' } : {}) },
        ...(parent ? { parentTaskId: parent.id } : {}), createdBy: { kind: 'user', userId: 'owner' } }));
      // A reviewer who can merge confirmed it (as the CEO did #1099) — or, `asMaintainer`, a maintainer
      // the Review did not wait on confirmed it for the people it did (#1704), as the route records it.
      (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1,
        payload: { userId: 'reviewer', satisfied: true, githubMergeAuthorized: true,
          ...(options.asMaintainer ? { by: 'user:reviewer', audience: ['@creator'], asMaintainer: true, githubMergeIntentAuthorized: true } : {}),
          githubPrHeads: [{ slug: SLUG, number: 7, headSha: 'reviewed-head' }] } }));
      const result = await core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_merge',
        base: 'main', repo: tmp, root: tmp } as any, [{ repo: 'widgets', slug: SLUG, number: 7,
        url: 'https://github.test/acme/widgets/pull/7', state: 'open', headSha: 'reviewed-head' }]);
      return { result, puts, approvals };
    }

    it('is the task\'s own, never the confirmer\'s, when the task\'s account can merge', async () => {
      const { result, puts, approvals } = await land({ stamped: 'task' });
      expect(result).toMatchObject({ status: 'merged', actorUserId: 'owner' });
      expect(puts).toEqual([{ auth: 'Bearer owner:111', body: expect.objectContaining({ sha: 'reviewed-head' }) }]);
      // The Review is still mirrored on GitHub as the reviewer who gave it.
      expect(approvals).toEqual([{ auth: 'Bearer reviewer:reviewer-active',
        body: expect.objectContaining({ commit_id: 'reviewed-head', event: 'APPROVE' }) }]);
    });

    it('is the one its pull request was opened with when the task inherits it, not the person\'s Active one', async () => {
      const { result, puts } = await land({ stamped: 'parent' });
      expect(result).toMatchObject({ status: 'merged', actorUserId: 'owner' });
      expect(puts.map((put) => put.auth)).toEqual(['Bearer owner:111']);
    });

    it('is the task\'s own when a maintainer confirmed for the person it waited on (#1704)', async () => {
      const { result, puts, approvals } = await land({ stamped: 'task', asMaintainer: true });
      expect(result).toMatchObject({ status: 'merged', actorUserId: 'owner' });
      expect(puts.map((put) => put.auth)).toEqual(['Bearer owner:111']);
      // The maintainer's consent is mirrored on GitHub as theirs.
      expect(approvals.map((approval) => approval.auth)).toEqual(['Bearer reviewer:reviewer-active']);
    });

    it('falls to a confirmer only when GitHub refuses the task\'s account the merge', async () => {
      const { result, puts } = await land({ stamped: 'task', creatorCanMerge: false });
      expect(result).toMatchObject({ status: 'merged', actorUserId: 'reviewer' });
      expect(puts.map((put) => put.auth)).toEqual(['Bearer reviewer:reviewer-active']);
    });
  });

  describe('a person without GitHub whom tavya lets land the work', () => {
    async function landing(options: { linked?: boolean; level?: 'developer' | 'viewer' } = {}) {
      const requests: Array<{ auth: string | null; method: string; path: string; body: any }> = [];
      const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const method = init.method ?? 'GET';
        requests.push({ auth: new Headers(init.headers).get('authorization'), method, path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : {} });
        if (method === 'GET' && url.pathname === `/repos/${SLUG}`) return Response.json({ allow_merge_commit: false, allow_squash_merge: true });
        if (method === 'GET') return Response.json({ number: 7, node_id: 'PR_node', html_url: 'https://github.test/acme/widgets/pull/7',
          state: 'open', merged: false, head: { ref: 'tavya/task_app', sha: 'reviewed-head' }, base: { ref: 'main' } });
        if (method === 'PUT' && url.pathname.endsWith('/merge')) return Response.json({ merged: true, sha: 'merge-sha', message: 'merged' });
        return Response.json({ message: 'not found' }, { status: 404 });
      }) as typeof fetch;
      const app = {
        activeUserAccountId: async () => undefined,
        hasLinkedUserAccount: async () => options.linked ?? false,
        repositoryPermission: async () => { throw new Error('no GitHub account'); },
        userAccessToken: async () => { throw new Error('no GitHub account'); },
        installationToken: async () => 'installation-token',
      };
      let authorization: any;
      const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app, ':memory:', {
        authorization: async (store) => {
          const { AuthorizationService } = await import('../src/platform/authorization.js');
          return (authorization = await AuthorizationService.create(store));
        },
      });
      (await core.store.claimPersonalOrganization('owner'));
      const project = (await core.store.createProject('Merge without GitHub'));
      (await core.store.setOrganizationMembership(project.organizationId!, 'pat', 'member'));
      await authorization.replacePrincipalAuthorization('system:test', 'user:pat', project.organizationId!, { level: options.level ?? 'developer', scope: 'organization' }, ['*']);
      const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
        installationId: 'app-installation', accountLogin: 'acme', accountType: 'Organization' }));
      const enrolled = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
        providerId: 'widgets-id', owner: 'acme', name: 'widgets', sshUrl: 'git@github.com:acme/widgets.git',
        defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
      (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
      const task = (await core.store.createTask({ projectId: project.id, title: 'Land me', workflow: 'software-dev',
        workflowVersion: '1.12.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'pat' } }));
      (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1,
        payload: { userId: 'pat', satisfied: true, githubMergeAuthorized: true,
          githubPrHeads: [{ slug: SLUG, number: 7, headSha: 'reviewed-head' }] } }));
      const result = await core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_app',
        base: 'main', repo: tmp, root: tmp } as any, [{ repo: 'widgets', slug: SLUG, number: 7,
        url: 'https://github.test/acme/widgets/pull/7', state: 'open', headSha: 'reviewed-head' }]);
      return { core, task, result, requests };
    }

    it('has the App land it for them, in the repository’s merge method, and says so', async () => {
      const { core, task, result, requests } = await landing();
      expect(result).toMatchObject({ status: 'merged', actorUserId: 'pat', sha: 'merge-sha' });
      expect(requests.find((request) => request.method === 'PUT')).toMatchObject({
        auth: 'Bearer installation-token', body: { sha: 'reviewed-head', merge_method: 'squash' },
      });
      const [event] = (await core.store.eventsOfTypes(task.id, ['github.merge.by-app']));
      expect(event?.payload).toMatchObject({ userId: 'pat', repositories: [SLUG] });
    });

    it('leaves someone who linked GitHub to GitHub’s own merge rights', async () => {
      const { result, requests } = await landing({ linked: true });
      expect(result).toMatchObject({ status: 'needs-authorizer' });
      expect(requests.some((request) => request.method === 'PUT')).toBe(false);
    });

    it('needs a tavya role that may land the work', async () => {
      const { result, requests } = await landing({ level: 'viewer' });
      expect(result).toMatchObject({ status: 'needs-authorizer' });
      expect(requests.some((request) => request.method === 'PUT')).toBe(false);
    });
  });

  it('returns a conflicting current proposal to Do instead of attempting a GitHub merge', async () => {
    const methods: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      methods.push(method);
      if (method === 'GET') return Response.json({
        number: 17, node_id: 'PR_conflict', html_url: 'https://github.test/acme/widgets/pull/17', state: 'open',
        merged: false, head: { ref: 'tavya/task_conflict', sha: 'reviewed-head' }, base: { ref: 'main' },
      });
      if (method === 'POST') return Response.json({ data: { repository: { pullRequest: {
        id: 'PR_conflict', url: 'https://github.test/acme/widgets/pull/17', state: 'OPEN', isDraft: false,
        merged: false, headRefOid: 'reviewed-head', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY',
        viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
      } } } });
      return Response.json({ message: 'merge must not be attempted' }, { status: 500 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'reviewer-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'reviewer-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Conflicting GitHub proposal'));
    (await core.store.setOrganizationMembership(project.organizationId!, 'reviewer', 'member'));
    (await core.store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'reviewer'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Repair me', workflow: 'software-dev',
      workflowVersion: '1.13.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1,
      payload: { userId: 'reviewer', satisfied: true, githubMergeAuthorized: true,
        githubPrHeads: [{ slug: SLUG, number: 17, headSha: 'reviewed-head' }] } }));

    await expect(core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_conflict',
      base: 'main', repo: tmp, root: tmp } as any, [{ repo: 'widgets', slug: SLUG, number: 17,
      nodeId: 'PR_conflict', url: 'https://github.test/acme/widgets/pull/17', state: 'open',
      headSha: 'reviewed-head' }])).resolves.toMatchObject({
        // The task's person lands it; the reviewer only consented (#1112).
        status: 'needs-revision', actorUserId: 'owner',
        detail: expect.stringMatching(/conflicts with its target/i),
      });
    expect(methods).not.toContain('PUT');

    // With several checkouts, it names which one, and its branch, so the
    // agent repairs that one (pramana #137 repaired the other pull request's).
    const several = { id: task.id, kind: 'worktree', branch: 'tavya/task_conflict', base: 'main', repo: tmp, root: tmp,
      repos: [{ name: 'app', repo: tmp, root: `${tmp}/app`, branch: 'tavya/task_conflict', base: 'main' },
        { name: 'widgets', repo: tmp, root: `${tmp}/widgets`, branch: 'tavya/task_conflict-widgets', base: 'main' }] } as any;
    const named = await core.mergeGithubPrs(several, [{ repo: 'widgets', slug: SLUG, number: 17,
      nodeId: 'PR_conflict', url: 'https://github.test/acme/widgets/pull/17', state: 'open', headSha: 'reviewed-head' }]);
    expect(named).toMatchObject({ status: 'needs-revision' });
    expect(named.detail).toContain(`${SLUG}#17 (checkout "widgets", branch tavya/task_conflict-widgets) conflicts with its target`);
    const { prCheckoutPhrase } = await import('../src/activities/core.js');
    expect(prCheckoutPhrase(several, { repo: 'app' })).toBe(' (checkout "app", branch tavya/task_conflict)');
    expect(prCheckoutPhrase(several, { repo: 'gone' })).toBe('');
  });

  // #1214 (2026-12-04): its CI failed on a type error in its own new test
  // file, but GitHub answered 502 to every listing of the run's jobs in pages
  // of 100, so inspection failed four times and the owner was asked "GitHub
  // failed 3 consecutive times". With smaller pages the failure is its own,
  // and goes to its agent as a repair.
  it('sends an own type error to the agent when GitHub cannot list the run\'s jobs in large pages (#1214)', async () => {
    const jobs = [
      { id: 1001, name: 'deploy artifacts', conclusion: 'success', step: 'Publish the release image' },
      { id: 1002, name: 'workflows + typecheck', conclusion: 'failure', step: 'Run npm run typecheck' },
      ...Array.from({ length: 9 }, (_, index) => ({ id: 1010 + index, name: `tests ${index + 1}/11`, conclusion: 'success', step: 'Run npm test' })),
    ].map((job) => ({ id: job.id, run_id: 42, run_attempt: 1, head_sha: 'own-head', name: job.name, status: 'completed',
      conclusion: job.conclusion, html_url: `https://github.com/${SLUG}/actions/runs/42/job/${job.id}`,
      started_at: '2026-12-04T00:26:29Z', completed_at: '2026-12-04T00:27:59Z',
      steps: [{ number: 9, name: job.step, status: 'completed', conclusion: job.conclusion }] }));
    const run = { id: 42, name: 'CI', workflow_id: 7, run_number: 3623, run_attempt: 1, event: 'pull_request', status: 'completed',
      conclusion: 'failure', head_branch: 'tavya/task_own', head_sha: 'own-head', html_url: `https://github.com/${SLUG}/actions/runs/42`,
      created_at: '2026-12-04T00:26:24Z', updated_at: '2026-12-04T00:52:39Z' };
    const jobPages: number[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.pathname.endsWith('/pulls/94')) return Response.json({
        number: 94, node_id: 'PR_own', html_url: 'https://github.test/acme/widgets/pull/94', state: 'open',
        merged: false, head: { ref: 'tavya/task_own', sha: 'own-head' }, base: { ref: 'main' },
      });
      if (url.pathname.includes('/compare/')) {
        const [base] = decodeURIComponent(url.pathname.split('/compare/')[1]!).split('...');
        return Response.json(base === 'own-head' ? { ahead_by: 0, behind_by: 0, files: [] }
          : { ahead_by: 1, behind_by: 0, files: [{ filename: 'tests/authz-properties.test.ts' }] });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_own', url: 'https://github.test/acme/widgets/pull/94', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'own-head', baseRefOid: 'main-base', viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
          statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
            __typename: 'CheckRun', name: 'workflows + typecheck', status: 'COMPLETED', conclusion: 'FAILURE',
            detailsUrl: `https://github.com/${SLUG}/actions/runs/42/job/1002`,
          }] } },
        } } } });
      if (method === 'GET' && /\/check-runs\/\d+/.test(url.pathname)) return Response.json(url.pathname.endsWith('/annotations') ? [] : { output: {} });
      // GitHub Actions, as it answered for karmax run 47236225432.
      if (url.pathname === `/repos/${SLUG}/actions/runs/42`) return Response.json(run);
      if (url.pathname === `/repos/${SLUG}/actions/runs/42/artifacts`) return Response.json({ total_count: 0, artifacts: [] });
      if (url.pathname === `/repos/${SLUG}/actions/runs/42/jobs`) {
        const perPage = Number(url.searchParams.get('per_page'));
        jobPages.push(perPage);
        if (perPage > 5) return Response.json({ message: 'Server Error' }, { status: 502 });
        const page = Number(url.searchParams.get('page'));
        return Response.json({ total_count: jobs.length, jobs: jobs.slice((page - 1) * perPage, page * perPage) });
      }
      if (url.pathname === `/repos/${SLUG}/actions/jobs/1002/logs`) return new Response(
        "tests/authz-properties.test.ts(730,8): error TS2339: Property 'skipIf' does not exist on type 'TypedChainableFunction'.\n##[error]Process completed with exit code 2.\n");
      if (url.pathname.endsWith('/actions/workflows/7/runs')) return Response.json(url.searchParams.get('event') === 'push'
        ? { total_count: 0, workflow_runs: [] } : { total_count: 1, workflow_runs: [run] });
      return Response.json({ message: `unexpected ${method} ${url.pathname}` }, { status: 404 });
    }) as typeof fetch;
    const actions = new GithubActionsApi('installation-token', { apiBase: 'https://api.github.test', fetch: fetcher, sleep: async () => {} });
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
      installationToken: async () => 'installation-token',
      actions: () => actions,
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Own type error', { landingAuthority: 'auto' }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'own', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'own-repo', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Own type error', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_own', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 94, nodeId: 'PR_own',
      url: 'https://github.test/acme/widgets/pull/94', state: 'open', headSha: 'own-head' }];

    const decision = await core.mergeGithubPrs(handle, refs, { mode: 'preflight' });
    expect(decision).toMatchObject({ status: 'needs-revision', repair: { kind: 'ci' } });
    expect(decision.detail).toContain("Property 'skipIf' does not exist");
    expect((await core.store.eventsOfType(task.id, 'github.ci.inspection-failed'))).toEqual([]);
    expect(jobPages.slice(0, 3)).toEqual([100, 25, 5]);
  });

  // #1202 (2026-12-04): PR 1088 was left a draft; landing held it on the
  // owner, and its agent could not mark it ready (no `gh` login, and tavya
  // lends no GitHub access to the CLI). Landing marks it ready itself, with
  // the repository's App installation — never a person's account.
  it('marks a reviewed draft ready with the App installation, and says which permission GitHub lacks when it refuses', async () => {
    let draft = true;
    let refuse = false;
    let outage = false;
    const marks: Array<string | undefined> = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/pulls/88')) return Response.json({
        number: 88, node_id: 'PR_draft', html_url: 'https://github.test/acme/widgets/pull/88', state: 'open',
        merged: false, head: { ref: 'tavya/task_draft', sha: 'reviewed-head' }, base: { ref: 'main' },
      });
      if (url.pathname === '/graphql' && String(body.query).includes('markPullRequestReadyForReview')) {
        marks.push(auth);
        if (outage) return Response.json({ message: 'Server Error' }, { status: 502 });
        if (refuse) return Response.json({ data: { markPullRequestReadyForReview: null },
          errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        draft = false;
        return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_draft', isDraft: false } } } });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_draft', url: 'https://github.test/acme/widgets/pull/88', state: 'OPEN', isDraft: draft,
          merged: false, headRefOid: 'reviewed-head', mergeable: 'MERGEABLE', mergeStateStatus: draft ? 'DRAFT' : 'CLEAN',
          statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } },
          viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
        } } } });
      return Response.json({ message: `unexpected ${init.method ?? 'GET'} ${url.pathname}` }, { status: 500 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
      installationToken: async () => 'installation-token',
      permissionStatus: async () => ({ ready: false, appSettingsUrl: 'https://github.com/settings/apps/tavya/permissions',
        installationSettingsUrl: 'https://github.com/organizations/acme/settings/installations/7',
        permissions: [{ key: 'pull_requests', label: 'Pull requests', required: 'write', app: 'write', installation: 'read', ready: false }],
        missingApp: [], missingInstallation: ['Pull requests'] }),
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Draft at landing', { landingAuthority: 'auto' }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'draft', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'draft-repo', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Draft', workflow: 'software-dev',
      workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_draft', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 88, nodeId: 'PR_draft',
      url: 'https://github.test/acme/widgets/pull/88', state: 'open', headSha: 'reviewed-head' }];

    // While Review waits nothing is changed on GitHub.
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'review-ci' })).resolves.toMatchObject({ status: 'needs-human' });
    expect(marks).toEqual([]);

    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight' })).resolves.toMatchObject({
      status: 'waiting', detail: expect.stringMatching(/marked pull request acme\/widgets#88 ready for review; waiting for its checks/) });
    expect(marks).toEqual(['Bearer installation-token']);
    expect((await core.store.eventsOfType(task.id, 'github.pr.marked-ready'))).toHaveLength(1);

    draft = true;
    refuse = true;
    const refused = await core.mergeGithubPrs(handle, refs, { mode: 'preflight' });
    expect(refused).toMatchObject({ status: 'needs-human' });
    expect(refused.detail).toContain('could not mark it ready: GitHub answered "Resource not accessible by integration".');
    expect(refused.detail).toContain('Its installation on acme has not approved Pull requests: Read and write (https://github.com/organizations/acme/settings/installations/7).');
    expect(marks).toEqual(['Bearer installation-token', 'Bearer installation-token']);

    // GitHub not answering is retried, never put to a person (#1006).
    outage = true;
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight' })).resolves.toMatchObject({
      status: 'retryable-error', detail: expect.stringMatching(/502/) });
  });

  it('classifies terminal CI, GitHub review, draft/closed PRs, and stale targets instead of polling forever', async () => {
    let liveState: 'open' | 'closed' = 'open';
    let readiness: any = {};
    const methods: string[] = [];
    const fetcher = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      methods.push(method);
      if (method === 'GET') return Response.json({
        number: 21, node_id: 'PR_policy', html_url: 'https://github.test/acme/widgets/pull/21', state: liveState,
        merged: false, head: { ref: 'tavya/task_policy', sha: 'reviewed-head' }, base: { ref: 'main' },
      });
      if (method === 'POST') return Response.json({ data: { repository: { pullRequest: {
        id: 'PR_policy', url: 'https://github.test/acme/widgets/pull/21', state: liveState.toUpperCase(),
        isDraft: false, merged: false, headRefOid: 'reviewed-head', mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN', viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
        ...readiness,
      } } } });
      return Response.json({ merged: false, message: 'merge must not be attempted' }, { status: 409 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('GitHub policy classification'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Classify me', workflow: 'software-dev',
      workflowVersion: '1.14.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_policy', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 21, nodeId: 'PR_policy',
      url: 'https://github.test/acme/widgets/pull/21', state: 'open', headSha: 'reviewed-head' }];

    readiness = { mergeStateStatus: 'UNSTABLE', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
      { __typename: 'CheckRun', name: 'unit tests', conclusion: 'FAILURE', detailsUrl: 'https://github.test/checks/21' },
    ] } } };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({
      status: 'needs-revision', detail: expect.stringMatching(/unit tests.*checks\/21/is),
    });

    readiness = { reviewDecision: 'CHANGES_REQUESTED' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({
      status: 'needs-revision', detail: expect.stringMatching(/requested changes/i),
    });

    readiness = { isDraft: true, mergeStateStatus: 'DRAFT' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({ status: 'needs-human', detail: expect.stringMatching(/draft/i) });

    readiness = { reviewDecision: 'REVIEW_REQUIRED' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({ status: 'needs-human', detail: expect.stringMatching(/requires a GitHub review/i) });
    expect(methods).not.toContain('PUT');
    methods.length = 0;

    readiness = { mergeStateStatus: 'BLOCKED' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({ status: 'needs-human', detail: expect.stringMatching(/GitHub policy is blocking/i) });

    readiness = { mergeStateStatus: 'BEHIND' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({ status: 'needs-revision', detail: expect.stringMatching(/updated with its target/i) });

    liveState = 'closed';
    readiness = {};
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({ status: 'needs-human', detail: expect.stringMatching(/closed without merging/i) });

    liveState = 'open';
    readiness = { mergeStateStatus: 'BLOCKED', statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({ status: 'waiting', detail: expect.stringMatching(/merge must not be attempted/i) });
    expect(methods).toContain('PUT');
  });

  it('reconciles a cancelled merge-ref run before bounded retry and follows a newer successful run without reopening the PR', async () => {
    const cancellation = 'Canceling since a higher priority waiting request for CI-refs/pull/113/merge exists.';
    let checkSummary = cancellation;
    let inspectionLog = cancellation;
    let cancelledAttempt = 1;
    let newerSucceeded = false;
    let newerActive = false;
    let earlierHeadSucceeded = false;
    let actionsAvailable = true;
    let actionsForbidden = false;
    let readiness: any = { mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'CheckRun', databaseId: 501, name: 'CI', status: 'COMPLETED', conclusion: 'CANCELLED',
        detailsUrl: `https://github.com/${SLUG}/actions/runs/31737743200/job/501`,
      }] } } };
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/pulls/113')) return Response.json({
        number: 113, node_id: 'PR_preempted', html_url: 'https://github.test/acme/widgets/pull/113', state: 'open',
        merged: false, head: { ref: 'tavya/task_preempted', sha: 'pr-head' }, base: { ref: 'main' },
      });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_preempted', url: 'https://github.test/acme/widgets/pull/113', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'pr-head', baseRefOid: 'base-head', viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, ...readiness,
        } } } });
      if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/check-runs/501'))
        return Response.json({ output: { title: 'Concurrency cancellation', summary: checkSummary } });
      return Response.json({ message: `unexpected ${init.method ?? 'GET'} ${url.pathname}` }, { status: 500 });
    }) as typeof fetch;
    let reruns = 0;
    const actions = {
      inspectFailure: async () => {
        if (actionsForbidden) throw new GithubActionsApiError(403, 'Resource not accessible by integration');
        return {
          run: { id: 31737743200, name: 'CI', workflowId: 9, runNumber: 100, attempt: cancelledAttempt,
            event: 'pull_request', status: 'completed', conclusion: 'cancelled', branch: 'tavya/task_preempted',
            // A pull_request run's head_sha is the PR head it tested.
            headSha: 'pr-head', url: 'https://github.test/run/31737743200',
            createdAt: '2026-08-14T00:00:00Z', updatedAt: '2026-08-14T00:01:00Z' },
          jobs: [], failedJobs: [{ id: 501, name: 'CI', status: 'completed', conclusion: 'cancelled', url: '',
            steps: [], log: { excerpt: inspectionLog, downloadedBytes: inspectionLog.length, truncated: false } }],
          artifacts: [], notices: [],
        };
      },
      listRuns: async () => earlierHeadSucceeded ? { total: 2, page: 1, perPage: 100, runs: [{
        // The previous head's green run. GitHub reports the PR's current head
        // in pull_requests[], but the run tested `earlier-head` (PR #540).
        id: 31737743100, name: 'CI', workflowId: 9, runNumber: 99, attempt: 1,
        event: 'pull_request', status: 'completed', conclusion: 'success', branch: 'tavya/task_preempted',
        headSha: 'earlier-head', url: 'https://github.test/run/31737743100',
        createdAt: '2026-08-13T23:00:00Z', updatedAt: '2026-08-13T23:20:00Z',
        pullRequests: [{ number: 113, headSha: 'pr-head' }],
      }] } : ({ total: newerSucceeded || newerActive ? 2 : 1, page: 1, perPage: 100,
        runs: newerSucceeded || newerActive ? [{
        id: 31737743300, name: 'CI', workflowId: 9, runNumber: 101, attempt: 1,
        event: 'pull_request', status: newerSucceeded ? 'completed' : 'in_progress',
        ...(newerSucceeded ? { conclusion: 'success' } : {}), branch: 'tavya/task_preempted',
        headSha: 'pr-head', url: 'https://github.test/run/31737743300',
        createdAt: '2026-08-14T00:02:00Z', updatedAt: '2026-08-14T00:03:00Z',
        pullRequests: [{ number: 113, headSha: 'pr-head' }],
      }] : [] }),
      rerun: async () => { reruns++; return { accepted: true as const, action: 'rerun-failed' as const }; },
    };
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
      installationToken: async () => 'installation-token',
      actions: () => actionsAvailable ? actions : undefined,
    };
    const dbPath = path.join(tmp, 'restart-safe.sqlite');
    let core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app, dbPath);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Superseded PR CI', { landingAuthority: 'auto' }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'preempted', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'preempted-repo', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Do not reopen', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1, payload: {
      userId: 'owner', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 113, headSha: 'pr-head' }],
    } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_preempted', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 113, nodeId: 'PR_preempted',
      url: 'https://github.test/acme/widgets/pull/113', state: 'open', headSha: 'pr-head' }];

    const first = await core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });
    const repeated = await core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });
    expect(first).toMatchObject({ status: 'waiting',
      detail: expect.stringMatching(/bounded exact-head reconciliation/is) });
    expect(first).not.toHaveProperty('releaseAdmission');
    expect(repeated).toMatchObject({ status: 'waiting',
      detail: expect.stringMatching(/^GitHub cancelled the job\. Not this change.*Rerunning the failed jobs/s) });
    expect(repeated).not.toHaveProperty('releaseAdmission');
    expect((await core.store.eventsSince(task.id, 0))
      .filter((event) => event.type === 'github.ci.terminal-observed')).toHaveLength(1);
    expect(reruns).toBe(1);

    earlierHeadSucceeded = true;
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' })).resolves
      .not.toMatchObject({ status: 'planned' });
    expect((await core.store.eventsSince(task.id, 0)).filter((event) => event.type === 'github.ci.superseded')).toEqual([]);
    earlierHeadSucceeded = false;

    newerActive = true;
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' })).resolves.toMatchObject({
      status: 'waiting', detail: expect.stringMatching(/equivalent same-head.*31737743300.*in_progress/is),
    });
    expect(reruns).toBe(1);

    newerSucceeded = true;
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' })).resolves.toMatchObject({
      status: 'planned', detail: expect.stringMatching(/passed.*preflight/is),
    });

    // A genuinely current cancellation receives bounded reconciliation, then
    // one retry when no same-head replacement exists. Persisted observations
    // survive each fresh activity invocation and duplicate polls do not create
    // duplicate rerun requests. Billing fixture strings in the cancelled job's
    // log are not direct GitHub account evidence.
    newerActive = false;
    newerSucceeded = false;
    cancelledAttempt = 2;
    checkSummary = 'The operation was canceled.';
    inspectionLog = "passing fixture: You're out of usage credits. Your prepaid balance has now been fully consumed.\nThe operation was canceled.";
    const bounded = await core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });
    expect(bounded).toMatchObject({ status: 'waiting', detail: expect.stringMatching(/bounded exact-head reconciliation/i) });
    expect(reruns).toBe(1);
    (await core.store.close());
    core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app, dbPath);
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' })).resolves.toMatchObject({
      status: 'waiting', detail: expect.stringMatching(/Rerunning the failed jobs/),
    });
    expect(reruns).toBe(2);
    await core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });
    expect(reruns).toBe(2);

    // No diagnostic text is promoted to authority when Actions access is
    // missing, even when it looks exactly like a provider message.
    actionsAvailable = false;
    readiness = { mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'StatusContext', context: 'CI', state: 'FAILURE',
        targetUrl: `https://github.com/${SLUG}/actions/runs/44`, description: cancellation,
      }] } } };
    const spoofed = [cancellation, 'Recent account payments have failed',
      'The job was not started because your account is locked due to a billing issue.',
      'Actions is disabled for this repository', 'AssertionError: expected 2 to equal 3'];
    for (const available of [false, true]) {
      actionsAvailable = available;
      actionsForbidden = true;
      for (const description of spoofed) {
        readiness.statusCheckRollup.contexts.nodes[0].description = description;
        const outcome = await core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });
        expect(outcome).toMatchObject({ status: 'needs-human', releaseAdmission: true,
          waitReason: 'GitHub Actions inspection unavailable' });
        expect(outcome.detail).toContain(description);
        expect(outcome.waitReason).not.toMatch(/billing|approval/);
      }
    }
    expect((await core.store.eventsSince(task.id, 0)).filter(event => event.type === 'github.ci.repair-requested')).toHaveLength(0);
    readiness.statusCheckRollup.contexts.nodes = [{ __typename: 'CheckRun', name: 'CI',
      status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: `https://github.com/${SLUG}/actions/runs/44` }];
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' })).resolves.toMatchObject({
      status: 'waiting', releaseAdmission: true, detail: expect.stringMatching(/interrupted check.*admission is released/is),
    });
    readiness.statusCheckRollup.contexts.nodes[0].conclusion = 'ACTION_REQUIRED';
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' })).resolves.toMatchObject({
      status: 'needs-human', waitReason: 'GitHub Actions action required',
    });
  });

  // Task #735: GitHub locked the account, so every job failed unstarted and
  // the failure was held for a person. The owner replaced the card and
  // confirmed twice, but each Confirm re-read the same failed attempt.
  it('reruns a held failure once per Confirm given after the hold', async () => {
    let attempt = 1;
    let refuse = false;
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/pulls/114')) return Response.json({
        number: 114, node_id: 'PR_locked', html_url: 'https://github.test/acme/widgets/pull/114', state: 'open',
        merged: false, head: { ref: 'tavya/task_locked', sha: 'pr-head' }, base: { ref: 'main' },
      });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_locked', url: 'https://github.test/acme/widgets/pull/114', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'pr-head', baseRefOid: 'base-head', viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
          statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
            __typename: 'CheckRun', databaseId: 601, name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE',
            detailsUrl: `https://github.com/${SLUG}/actions/runs/39673410455/job/601`,
          }] } },
        } } } });
      if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/check-runs/601'))
        return Response.json({ output: { title: '', summary: '' } });
      return Response.json({ message: `unexpected ${init.method ?? 'GET'} ${url.pathname}` }, { status: 500 });
    }) as typeof fetch;
    const reruns: number[] = [];
    const failedRun = () => ({
      id: 39673410455, name: 'CI', workflowId: 9, runNumber: 2250, attempt,
      event: 'pull_request', status: 'completed', conclusion: 'failure', branch: 'tavya/task_locked',
      headSha: 'pr-head', url: 'https://github.test/run/39673410455',
      createdAt: '2026-10-21T20:47:56Z', updatedAt: '2026-10-21T20:48:03Z',
      pullRequests: [{ number: 114, headSha: 'pr-head' }],
    });
    const actions = {
      inspectFailure: async () => ({
        run: failedRun(),
        // Never started: no step ran, so nothing names the revision.
        jobs: [], failedJobs: [{ id: 601, name: 'tests', status: 'completed', conclusion: 'failure', url: '', steps: [],
          startupErrors: ['The job was not started because your account is locked due to a billing issue.'] }],
        artifacts: [], notices: [],
      }),
      listRuns: async () => ({ total: 1, page: 1, perPage: 100, runs: [failedRun()] }),
      rerun: async () => {
        if (refuse) throw new GithubActionsApiError(403, 'GitHub Actions API request failed (403): account locked');
        reruns.push(attempt);
        return { accepted: true as const, action: 'rerun-failed' as const };
      },
    };
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
      installationToken: async () => 'installation-token',
      actions: () => actions,
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Locked CI', { landingAuthority: 'auto' }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'locked', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'locked-repo', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Locked', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    const confirm = async () => (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted',
      ts: Date.now(), payload: { userId: 'owner', satisfied: true, githubMergeAuthorized: true,
        githubMergeIntentAuthorized: true, githubPrHeads: [{ slug: SLUG, number: 114, headSha: 'pr-head' }] } }));
    (await confirm());
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_locked', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 114, nodeId: 'PR_locked',
      url: 'https://github.test/acme/widgets/pull/114', state: 'open', headSha: 'pr-head' }];
    const land = () => core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });
    const held = { status: 'needs-human', waitReason: 'GitHub Actions failure needs inspection', ci: expect.any(Object),
      detail: expect.stringMatching(/account is locked due to a billing issue.*Retry CI reruns the failed jobs/s) };

    // The Confirm that started landing came before the hold: it cannot have resolved it.
    await expect(land()).resolves.toMatchObject(held);
    await expect(land()).resolves.toMatchObject(held);
    expect(reruns).toEqual([]);

    (await confirm());
    await expect(land()).resolves.toMatchObject({ status: 'waiting', detail: 'Rerunning CI' });
    // GitHub still shows the old attempt for a moment: no second rerun.
    await expect(land()).resolves.toMatchObject({ status: 'waiting', detail: 'Rerunning CI' });
    expect(reruns).toEqual([1]);

    // The rerun failed the same way: held again until the next Confirm.
    attempt = 2;
    await expect(land()).resolves.toMatchObject(held);
    expect(reruns).toEqual([1]);
    (await confirm());
    await expect(land()).resolves.toMatchObject({ status: 'waiting', detail: 'Rerunning CI' });
    expect(reruns).toEqual([1, 2]);

    // A rerun GitHub refuses goes back to the person as a CI hold, with
    // GitHub's answer and what to do there; it is not asked again until the
    // next Confirm.
    attempt = 3;
    refuse = true;
    await land();
    (await confirm());
    let refusals = 0;
    const refusing = actions.rerun;
    actions.rerun = async () => { refusals++; return refusing(); };
    const refused = { status: 'needs-human', waitReason: 'GitHub refused the CI rerun', ci: expect.any(Object),
      detail: expect.stringMatching(/GitHub refused to rerun the failed jobs: “account locked”.*rerun the failed jobs yourself at https:\/\/github\.test\/run\/39673410455.*Retry CI/s) };
    await expect(land()).resolves.toMatchObject(refused);
    await expect(land()).resolves.toMatchObject(refused);
    expect(refusals).toBe(1);
    expect(reruns).toEqual([1, 2]);
    (await core.store.close());
  });

  // #1861 (2026-12-29): two failing checks of one pull request reconciled to
  // the same run (a check of an older duplicate run is classified by the
  // newest). Landing asked GitHub to rerun that run once per check; GitHub
  // started the first and answered the second "403 This workflow is already
  // running", which parked the task on its owner for 18 h, while the rerun went
  // on to fail on the change's own account.
  it('follows a run GitHub is already rerunning, then sends its repeated failure to Do', async () => {
    let attempt = 1;
    let running = false;
    let pending = false;
    const posts: number[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/pulls/115')) return Response.json({
        number: 115, node_id: 'PR_race', html_url: 'https://github.test/acme/widgets/pull/115', state: 'open',
        merged: false, head: { ref: 'tavya/task_race', sha: 'pr-head' }, base: { ref: 'main' },
      });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_race', url: 'https://github.test/acme/widgets/pull/115', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'pr-head', baseRefOid: 'base-head', viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, mergeable: 'MERGEABLE', mergeStateStatus: pending ? 'BLOCKED' : 'UNSTABLE',
          statusCheckRollup: { state: pending ? 'PENDING' : 'FAILURE', contexts: { nodes: pending ? [] : [
            { __typename: 'CheckRun', databaseId: 701, name: 'tests 20/24', status: 'COMPLETED', conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/widgets/actions/runs/52443428585/job/701' },
            { __typename: 'CheckRun', databaseId: 702, name: 'workflows + typecheck', status: 'COMPLETED', conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/acme/widgets/actions/runs/52443428000/job/702' },
          ] } },
        } } } });
      if ((init.method ?? 'GET') === 'GET' && /\/check-runs\/70\d$/.test(url.pathname))
        return Response.json({ output: { title: '', summary: '' } });
      return Response.json({ message: `unexpected ${init.method ?? 'GET'} ${url.pathname}` }, { status: 500 });
    }) as typeof fetch;
    const run = (id: number, runAttempt: number, created: string) => ({
      id, name: 'CI', workflowId: 9, runNumber: id === 52443428585 ? 5528 : 5527, attempt: runAttempt,
      event: 'pull_request', status: 'completed', conclusion: 'failure', branch: 'tavya/task_race',
      headSha: 'pr-head', url: `https://github.test/acme/widgets/actions/runs/${id}`,
      createdAt: created, updatedAt: created, pullRequests: [{ number: 115, headSha: 'pr-head' }],
    });
    const newest = () => run(52443428585, attempt, '2026-12-29T03:46:10Z');
    const older = run(52443428000, 1, '2026-12-29T03:45:00Z');
    const actions = {
      inspectFailure: async (_slug: string, id: number) => ({
        run: id === older.id ? older : newest(),
        jobs: [], artifacts: [], notices: [],
        failedJobs: [{ id: 701, name: 'tests 20/24', status: 'completed', conclusion: 'failure', url: '',
          steps: [{ number: 1, name: 'Run npm test -- --shard=20/24', status: 'completed', conclusion: 'failure' }],
          log: { excerpt: 'FAIL tests/default-organization-ui.test.ts > the organization home\nReferenceError: takePushOpen is not defined\n' } }],
      }),
      listRuns: async () => ({ total: 2, page: 1, perPage: 100, runs: [newest(), older] }),
      // GitHub starts the first request's rerun and refuses every other one
      // while it runs, as it did.
      rerun: async (_slug: string, id: number) => {
        posts.push(id);
        if (running) throw new GithubActionsApiError(403, 'GitHub Actions API request failed (403): This workflow is already running');
        running = true;
        return { accepted: true as const, action: 'rerun-failed' as const };
      },
    };
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
      installationToken: async () => 'installation-token',
      actions: () => actions,
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Rerun race', { landingAuthority: 'auto' }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'race', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'race-repo', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Race', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted',
      ts: Date.now(), payload: { userId: 'owner', satisfied: true, githubMergeAuthorized: true,
        githubMergeIntentAuthorized: true, githubPrHeads: [{ slug: SLUG, number: 115, headSha: 'pr-head' }] } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_race', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 115, nodeId: 'PR_race',
      url: 'https://github.test/acme/widgets/pull/115', state: 'open', headSha: 'pr-head' }];
    const land = () => core.mergeGithubPrs(handle, refs, { mode: 'preflight', authority: 'auto' });

    // A test the change does not touch failed: rerun once first. Both failing
    // checks are the same run: one rerun, and no person.
    await expect(land()).resolves.toMatchObject({ status: 'waiting' });
    expect(posts).toEqual([52443428585]);
    // Before GitHub shows attempt 2, a look asks nothing again.
    await expect(land()).resolves.toMatchObject({ status: 'waiting' });
    // While attempt 2 runs, landing waits for it.
    pending = true;
    await expect(land()).resolves.not.toMatchObject({ status: 'needs-human' });
    expect(posts).toEqual([52443428585]);

    // Attempt 2 fails the same way: the change's own failure goes to Do.
    attempt = 2;
    running = false;
    pending = false;
    await expect(land()).resolves.toMatchObject({ status: 'needs-revision',
      detail: expect.stringContaining('takePushOpen is not defined') });
    const events = await core.store.eventsSince(task.id, 0);
    expect(events.filter((event) => event.type === 'github.ci.rerun-requested').map((event) => event.payload))
      .toEqual(expect.arrayContaining([expect.objectContaining({ runId: 52443428585, observedAttempt: 1, reason: 'flake-check' })]));
    expect(events.some((event) => event.type === 'github.ci.held' || event.type === 'github.ci.rerun-refused')).toBe(false);
    expect(posts).toEqual([52443428585]);
    (await core.store.close());
  });

  // Task #1140 (2026-12-01): an approved fix failed CI five times, none of
  // them its own doing — an audit advisory every branch failed, a test master
  // itself failed, a flake, two apt outages — and each woke its agent as a
  // repair until all five were spent and it parked on the owner. Replayed
  // here, only the control (a failure in the change's own test) reaches Do.
  it('replays #1140: infrastructure reruns, shared failures wait, only the change\'s own failure is a repair', async () => {
    const { REPLAY_1140, OWN_FAILURE, PR_FILES } = await import('./fixtures/ci-1140.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let step = REPLAY_1140[0]!;
      let attempt = 1;
      let failedAt = step.failed.run.updatedAt;
      let green = false;
      /** What the next rerun of the failed jobs does. */
      let rerunOutcome: 'fail' | 'pass' = 'fail';
      const reruns: Array<{ ci: number; attempt: number }> = [];
      const ourRun = () => ({ ...step.failed.run, attempt, updatedAt: failedAt, conclusion: green ? 'success' : 'failure' });
      const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const body = init.body ? JSON.parse(String(init.body)) : {};
        const headSha = step.failed.run.headSha;
        if ((init.method ?? 'GET') === 'GET' && url.pathname.endsWith('/pulls/1034')) return Response.json({
          number: 1034, node_id: 'PR_1140', html_url: 'https://github.test/acme/widgets/pull/1034', state: 'open',
          merged: false, head: { ref: 'tavya/task_mx4n3cww86dd32a2fc', sha: headSha }, base: { ref: 'master' },
        });
        if (url.pathname.includes('/compare/')) {
          const [base] = decodeURIComponent(url.pathname.split('/compare/')[1]!).split('...');
          // The head against master: nothing new on master. The PR's own diff: its files.
          return Response.json(base === headSha ? { ahead_by: 0, behind_by: 0, files: [] }
            : { ahead_by: 1, behind_by: 0, files: PR_FILES.map((filename) => ({ filename })) });
        }
        if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
          return Response.json({ data: { repository: { pullRequest: {
            id: 'PR_1140', url: 'https://github.test/acme/widgets/pull/1034', state: 'OPEN', isDraft: false,
            merged: false, headRefOid: headSha, baseRefOid: 'master-base', viewerCanEnableAutoMerge: false,
            viewerCanMergeAsAdmin: false, mergeable: 'MERGEABLE', mergeStateStatus: green ? 'CLEAN' : 'UNSTABLE',
            statusCheckRollup: { state: green ? 'SUCCESS' : 'FAILURE', contexts: { nodes: green ? [] : [{
              __typename: 'CheckRun', databaseId: 701, name: 'typecheck + tests', status: 'COMPLETED', conclusion: 'FAILURE',
              detailsUrl: `https://github.com/${SLUG}/actions/runs/${step.failed.run.id}/job/701`,
            }] } },
          } } } });
        if ((init.method ?? 'GET') === 'GET' && /\/check-runs\/\d+$/.test(url.pathname))
          return Response.json({ output: { title: '', summary: '' } });
        return Response.json({ message: `unexpected ${init.method ?? 'GET'} ${url.pathname}` }, { status: 500 });
      }) as typeof fetch;
      const actions = {
        inspectFailure: async (_slug: string, id: number) => {
          if (id === step.failed.run.id) return { ...step.failed.inspection, run: ourRun() };
          const other = [step.target, ...step.elsewhere].find((fixture) => fixture.run.id === id);
          if (!other) throw new GithubActionsApiError(404, `no run ${id}`);
          return other.inspection;
        },
        listRuns: async (_slug: string, options: { branch?: string; event?: string } = {}) => {
          const runs = options.branch === 'master' ? [step.target.run] : [ourRun(), ...step.elsewhere.map((other) => other.run)];
          return { total: runs.length, page: 1, perPage: 100, runs };
        },
        rerun: async () => {
          reruns.push({ ci: step.ci, attempt });
          attempt++;
          // GitHub finishes the failed jobs again a quarter of an hour later.
          failedAt = new Date(Date.now() + 15 * 60_000).toISOString();
          if (rerunOutcome === 'pass') green = true;
          return { accepted: true as const, action: 'rerun-failed' as const };
        },
      };
      const app = {
        activeUserAccountId: () => 'owner-account',
        repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
        userAccessToken: async () => 'owner-token',
        installationToken: async () => 'installation-token',
        actions: () => actions,
      };
      vi.setSystemTime(new Date('2026-12-01T10:06:00Z'));
      const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
      (await core.store.claimPersonalOrganization('owner'));
      const project = (await core.store.createProject('Replay 1140', { landingAuthority: 'auto' }));
      const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
        installationId: 'replay', accountLogin: 'acme', accountType: 'Organization' }));
      const repository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
        providerId: 'replay-repo', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'master',
        private: true, gitConnectionId: connection.id }));
      (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
      const task = (await core.store.createTask({ projectId: project.id, title: 'Stream Claude histories over 512 MiB',
        workflow: 'software-dev', workflowVersion: '1.29.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
        createdBy: { kind: 'user', userId: 'owner' } }));
      const confirm = async () => (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted',
        ts: Date.now(), payload: { userId: 'owner', satisfied: true, githubMergeAuthorized: true,
          githubMergeIntentAuthorized: true, githubPrHeads: [{ slug: SLUG, number: 1034, headSha: step.failed.run.headSha }] } }));
      const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_mx4n3cww86dd32a2fc', base: 'master', repo: tmp, root: tmp } as any;
      const land = () => core.mergeGithubPrs(handle, [{ repo: 'widgets', slug: SLUG, number: 1034, nodeId: 'PR_1140',
        url: 'https://github.test/acme/widgets/pull/1034', state: 'open', headSha: step.failed.run.headSha }],
        { mode: 'preflight', authority: 'auto' });
      const at = (time: string) => vi.setSystemTime(new Date(`2026-12-01T${time}:00Z`));
      const begin = async (ci: number, time: string, outcome: 'fail' | 'pass') => {
        step = [...REPLAY_1140, OWN_FAILURE].find((candidate) => candidate.ci === ci)!;
        attempt = 1; failedAt = step.failed.run.updatedAt; green = false; rerunOutcome = outcome;
        at(time);
        (await confirm());
      };
      const events = async (type: string) => (await core.store.eventsSince(task.id, 0)).filter((event) => event.type === type);

      // 1. CI #3392 — the audit failed on every branch: rerun once, then wait for master's fix.
      await begin(3392, '10:06', 'fail');
      await expect(land()).resolves.toMatchObject({ status: 'waiting', detail: expect.stringMatching(
        /^The dependency audit failed \(a new security advisory\)\. Not this change: 2 other branches fail the same way\. Rerunning the failed jobs once first\./) });
      expect(reruns).toEqual([{ ci: 3392, attempt: 1 }]);
      at('10:25');
      const waiting = await land();
      expect(waiting).toMatchObject({ status: 'waiting', releaseAdmission: true, detail: expect.stringMatching(
        /fails on tavya\/task_mx4m1aaaaa, tavya\/task_mx4m2bbbbb too\. Waiting for "master": a task to fix it is starting.*Nothing for this task's agent to repair/s),
        waitReason: 'Waiting for master: a task to fix it is starting' });
      expect(waiting.detail).not.toMatch(/GHSA|npm audit report/);
      expect(await events('github.ci.elsewhere-red')).toHaveLength(1);
      // One repair is asked for, however often it is looked at, and nobody is
      // told until it has lasted four hours: then the admins are, once.
      at('11:00');
      await land();
      await land();
      const asks = async () => (await core.store.kvEntries('ci-shared:ask:')).map(({ value }) => JSON.parse(value).event.payload);
      expect(await asks()).toEqual([expect.objectContaining({ source: 'landing', branch: 'master',
        incidentKey: expect.stringMatching(/^shared:/), evidence: expect.objectContaining({ signatures: ['audit'],
          branches: ['tavya/task_mx4m1aaaaa', 'tavya/task_mx4m2bbbbb'] }) })]);
      at('14:20');
      await land();
      expect(await events('task.mentioned')).toEqual([]);
      at('14:26');
      await land();
      await land();
      expect((await events('task.mentioned')).map((event) => event.payload)).toEqual([expect.objectContaining({
        recipients: ['@admins'], ask: false, text: expect.stringMatching(/^master needs a fix in acme\/widgets.*dependency audit.*over 4 hours/) })]);

      // 2. CI #3395 — master fails the same two tests (on other shards): wait for it.
      await begin(3395, '11:21', 'fail');
      await expect(land()).resolves.toMatchObject({ status: 'waiting', releaseAdmission: true,
        detail: expect.stringMatching(/^Tests failed: tests\/opencode-tools\.test\.ts; tests failed: tests\/opencode-effort\.test\.ts\. Not this change: master fails the same way\. "master" fails the same check on its own latest run/) });
      expect(await events('github.ci.target-red')).toHaveLength(1);
      expect(reruns).toHaveLength(1);
      // Asked for under the key master's own webhook uses, so the two never start two repairs.
      expect((await asks()).map((payload) => payload.incidentKey ?? payload.runId)).toContain(step.target.run.id);

      // 3. CI #3399 — a flake in a test the change does not touch: one rerun, and it passes.
      await begin(3399, '12:31', 'pass');
      await expect(land()).resolves.toMatchObject({ status: 'waiting', detail: expect.stringMatching(/Probably not this change.*Rerunning the failed jobs once to see whether it is flaky/s) });
      at('12:50');
      await expect(land()).resolves.toMatchObject({ status: 'planned' });
      expect(reruns.at(-1)).toEqual({ ci: 3399, attempt: 1 });

      // 4. CI #3401 — Ubuntu's mirror: reruns with backoff (1, 5, 20 minutes after each failure), then a person.
      await begin(3401, '13:10', 'fail');
      await expect(land()).resolves.toMatchObject({ status: 'waiting', releaseAdmission: true,
        detail: expect.stringMatching(/^Installing system packages failed: Ubuntu’s package mirror did not answer\. Not this change: it failed before any of its code ran\. Rerunning the failed jobs at 13:11 UTC\./) });
      const apt = () => reruns.filter((rerun) => rerun.ci === 3401).length;
      expect(apt()).toBe(0);
      at('13:12'); await land();
      expect(apt()).toBe(1);
      // The rerun failed at 13:27: the next one waits five minutes.
      at('13:28'); await expect(land()).resolves.toMatchObject({ detail: expect.stringMatching(/at 13:32 UTC/) });
      at('13:33'); await land();
      at('13:49'); await land();
      expect(apt()).toBe(2);
      at('14:09'); await land();
      expect(apt()).toBe(3);
      at('14:25');
      const held = await land();
      expect(held).toMatchObject({ status: 'needs-human', waitReason: 'CI keeps failing on GitHub’s side', ci: { repair: expect.stringMatching(/E: Failed to fetch/) },
        detail: expect.stringMatching(/^Installing system packages failed.*Not this change.*failed 4 times in a row/s) });
      // The hold says it in words and links the run; the log is for the agent.
      expect(held.detail).not.toMatch(/E: Failed to fetch|##\[error\]/);
      expect(held.detail).toContain(`Run: ${step.failed.run.url}`);
      // Retry CI (Confirm) reruns it, with a fresh set of reruns after.
      (await confirm());
      await expect(land()).resolves.toMatchObject({ status: 'waiting' });
      expect(apt()).toBe(4);

      // 5. CI #3402 — apt again: one rerun after a minute, and it passes.
      await begin(3402, '13:40', 'pass');
      await expect(land()).resolves.toMatchObject({ detail: expect.stringMatching(/Rerunning the failed jobs at 13:41 UTC/) });
      expect(reruns.filter((rerun) => rerun.ci === 3402)).toHaveLength(0);
      at('13:42'); await land();
      expect(reruns.filter((rerun) => rerun.ci === 3402)).toHaveLength(1);
      await expect(land()).resolves.toMatchObject({ status: 'planned' });

      // Not one of the five asked the agent for a repair.
      expect(await events('github.ci.repair-requested')).toEqual([]);

      // The control: the change's own test fails. That is the agent's, and it counts.
      await begin(3403, '14:11', 'fail');
      const repair = await land();
      expect(repair).toMatchObject({ status: 'needs-revision', repair: { kind: 'ci', preserveAuthorization: true, fingerprint: expect.any(String) },
        brief: expect.stringMatching(/^Tests failed: tests\/claude-history\.test\.ts\. Probably this change: it fails only here\./) });
      expect(repair.detail).toMatch(/^Why this comes to you: .*merge it in first/s);
      expect(repair.detail).toContain('AssertionError: expected 536870913 to be 536870912');
      expect(await events('github.ci.repair-requested')).toHaveLength(1);

      // The task repairing master would wait for itself: what master still
      // fails goes to its agent.
      (await core.store.updateTaskParams(task.id, { ...task.params, trigger: { eventId: 'pev_1', source: 'github',
        type: 'github.workflow.failed', key: 'workflow:r:1', receivedAt: 0, hops: 0,
        payload: { repository: SLUG, workflow: REPLAY_1140[1]!.failed.run.name } } } as any));
      await begin(3395, '14:40', 'fail');
      await expect(land()).resolves.toMatchObject({ status: 'needs-revision', brief: expect.stringMatching(
        /^Tests failed: tests\/opencode-tools\.test\.ts.*This task is repairing master, and this failure is part of what it still has to fix\./) });
      (await core.store.close());
    } finally {
      vi.useRealTimers();
    }
  });

  it('recognizes a recorded legacy conflict wait without mistaking pending GitHub work for a repair', async () => {
    const { githubWaitNeedsProposalRevision, landingRepairProgress, landingRepairExhaustionDetail } =
      await import('../src/workflows/software-dev.js');

    expect(githubWaitNeedsProposalRevision({
      status: 'waiting',
      detail: 'Pull Request has merge conflicts',
    })).toBe(true);
    expect(githubWaitNeedsProposalRevision({
      status: 'waiting',
      detail: 'GitHub says the branch is conflicting with the target branch.',
    })).toBe(true);
    expect(githubWaitNeedsProposalRevision({
      status: 'waiting',
      detail: 'Required status checks are pending.',
    })).toBe(false);
    expect(githubWaitNeedsProposalRevision({
      status: 'queued',
      detail: 'Pull Request has merge conflicts',
    })).toBe(false);

    const unchanged = landingRepairProgress({
      authorization: 'authorized', validation: 'failed', provider: 'ejected',
      repairAttempts: 1, lastRepairFingerprint: 'ci:head-a:run-42:attempt-1',
    }, { kind: 'ci', preserveAuthorization: true, fingerprint: 'ci:head-a:run-42:attempt-1' });
    expect(unchanged).toMatchObject({ attempts: 1, duplicate: true });

    let landing: any = { authorization: 'authorized', validation: 'failed', provider: 'ejected', repairAttempts: 0 };
    for (let base = 1; base <= 5; base++) {
      const progress = landingRepairProgress(landing, {
        kind: 'conflict', preserveAuthorization: true, fingerprint: `conflict:head-${base}:base-${base}`,
      });
      expect(progress.duplicate).toBe(false);
      landing = { ...landing, repairAttempts: progress.attempts,
        lastRepairFingerprint: progress.lastRepairFingerprint };
    }
    expect(landing.repairAttempts).toBe(5);
    expect(landingRepairExhaustionDetail(landing.repairAttempts, {
      kind: 'conflict', preserveAuthorization: true,
    }, 'The target rejected the fifth distinct repaired head.', false)).toMatch(
      /exhausted 5 substantive.*Last cause: conflict.*fifth distinct repaired head.*outside every queue/is,
    );
    expect(landingRepairExhaustionDetail(5, {
      kind: 'conflict', preserveAuthorization: true,
    }, 'conflict', false)).not.toMatch(/target kept moving/i);
  });

  it('returns an explicit merge-conflict refusal to Do for legacy pinned tasks and does not repeat impossible self-approval', async () => {
    let reviewPosts = 0;
    let mergeMessage = 'Pull Request has merge conflicts';
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      if (method === 'GET') return Response.json({
        number: 23, node_id: 'PR_legacy_conflict', html_url: 'https://github.test/acme/widgets/pull/23', state: 'open',
        merged: false, head: { ref: 'tavya/task_legacy_conflict', sha: 'reviewed-head' }, base: { ref: 'main' },
      });
      if (url.pathname.endsWith('/reviews')) {
        reviewPosts++;
        return Response.json({ message: 'Review Can not approve your own pull request' }, { status: 422 });
      }
      if (url.pathname === '/graphql') {
        const body = JSON.parse(String(init.body ?? '{}'));
        if (String(body.query).includes('PullRequestReadiness')) return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_legacy_conflict', url: 'https://github.test/acme/widgets/pull/23', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'reviewed-head', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN',
          viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
        } } } });
        return Response.json({ errors: [{ message: mergeMessage }] });
      }
      if (method === 'PUT') return Response.json({ merged: false, message: mergeMessage }, { status: 409 });
      return Response.json({ message: 'unexpected request' }, { status: 500 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Legacy GitHub conflict'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Unstick me', workflow: 'software-dev',
      workflowVersion: '1.12.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1,
      payload: { userId: 'owner', satisfied: true, githubMergeAuthorized: true,
        githubPrHeads: [{ slug: SLUG, number: 23, headSha: 'reviewed-head' }] } }));
    const ref = { repo: 'widgets', slug: SLUG, number: 23, nodeId: 'PR_legacy_conflict',
      url: 'https://github.test/acme/widgets/pull/23', state: 'open', headSha: 'reviewed-head' } as TaskPullRequest;
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_legacy_conflict', base: 'main', repo: tmp, root: tmp } as any;

    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({
      status: 'needs-revision',
      detail: expect.stringMatching(/conflicts with its target.*Pull Request has merge conflicts/is),
    });
    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({ status: 'needs-revision' });
    expect(reviewPosts).toBe(1);

    mergeMessage = 'GitHub could not determine whether this pull request is mergeable';
    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({
      status: 'retryable-error', detail: expect.stringMatching(/could not determine/i),
    });
    expect(reviewPosts).toBe(1);
  });

  it('v1.16 preserves intent across repairable failures and hands durable queueing to GitHub', async () => {
    let liveHead = 'reviewed-head';
    let readiness: any = { mergeStateStatus: 'CLEAN', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    let denyChecks = false;
    let queueEnabled = true;
    let refUpdateMessage: string | undefined;
    const requests: Array<{ method: string; path: string; query?: string }> = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : {};
      requests.push({ method, path: url.pathname, query: body.query });
      if (method === 'GET') return Response.json({
        number: 31, node_id: 'PR_landing', html_url: 'https://github.test/acme/widgets/pull/31', state: 'open',
        merged: false, head: { ref: 'tavya/task_landing', sha: liveHead }, base: { ref: 'main' },
      });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness')) {
        if (denyChecks && String(body.query).includes('statusCheckRollup'))
          return Response.json({ errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_landing', url: 'https://github.test/acme/widgets/pull/31', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: liveHead, mergeable: 'MERGEABLE', viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, ...readiness,
        } } } });
      }
      if (url.pathname.endsWith('/reviews')) return Response.json({ id: 1 });
      if (method === 'PUT') return Response.json({ merged: false, message: 'merge queue required' }, { status: 409 });
      if (url.pathname === '/graphql' && String(body.query).includes('enqueuePullRequest')) {
        if (!queueEnabled) return Response.json({ errors: [{ message: 'This branch has no merge queue' }] });
        return Response.json({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQ_31' } } } });
      }
      if (method === 'PATCH' && url.pathname.endsWith('/git/refs/heads/main')) {
        if (refUpdateMessage) return Response.json({ message: refUpdateMessage }, { status: 422 });
        return Response.json({ ref: 'refs/heads/main', object: { sha: body.sha } });
      }
      return Response.json({ message: 'unexpected request' }, { status: 500 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'reviewer-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'reviewer-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Intent-authorized landing'));
    (await core.store.setOrganizationMembership(project.organizationId!, 'reviewer', 'member'));
    (await core.store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'reviewer'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Land me', workflow: 'software-dev',
      workflowVersion: '1.16.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1, payload: {
      userId: 'reviewer', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 31, headSha: 'reviewed-head' }],
    } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_landing', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 31, nodeId: 'PR_landing',
      url: 'https://github.test/acme/widgets/pull/31', state: 'open', headSha: 'reviewed-head' }];

    readiness = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({
      status: 'needs-revision', repair: { kind: 'conflict', preserveAuthorization: true },
    });

    readiness = { mergeStateStatus: 'UNSTABLE', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({
      status: 'needs-revision', repair: { kind: 'ci', preserveAuthorization: true },
    });

    readiness = { mergeStateStatus: 'CLEAN', reviewDecision: 'CHANGES_REQUESTED' };
    await expect(core.mergeGithubPrs(handle, refs)).resolves.toMatchObject({
      status: 'needs-revision', repair: { kind: 'changes-requested', preserveAuthorization: false },
    });

    // A new full Review restores intent authorization after CHANGES_REQUESTED.
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 2, payload: {
      userId: 'reviewer', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 31, headSha: 'reviewed-head' }],
    } }));
    readiness = { mergeStateStatus: 'BEHIND', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'submit' })).resolves.toMatchObject({
      status: 'queued', providerQueue: { state: 'queued' },
    });
    expect(requests.some((request) => request.query?.includes('enqueuePullRequest'))).toBe(true);

    const mutationsBeforeObserve = requests.filter((request) => request.method === 'PUT'
      || request.query?.includes('enqueuePullRequest')).length;
    readiness = { mergeStateStatus: 'CLEAN', mergeQueueEntry: { id: 'MQ_31' },
      statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'observe' })).resolves.toMatchObject({
      status: 'queued', providerQueue: { state: 'validating', entryIds: ['MQ_31'] },
    });
    expect(requests.filter((request) => request.method === 'PUT'
      || request.query?.includes('enqueuePullRequest')).length).toBe(mutationsBeforeObserve);

    readiness = { mergeStateStatus: 'CLEAN', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'observe' })).resolves.toMatchObject({
      status: 'needs-revision',
      repair: { kind: 'ci', preserveAuthorization: true },
      detail: expect.stringMatching(/ejected.*merge-group checks/is),
    });

    // Without a native queue, land only the exact tested head. A target race is
    // an automatic base repair—not a direct PR merge against an unbound base.
    queueEnabled = false;
    readiness = { mergeStateStatus: 'CLEAN', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'submit' })).resolves.toMatchObject({
      status: 'merged', sha: 'reviewed-head',
    });
    expect(requests.some((request) => request.method === 'PATCH'
      && request.path.endsWith('/git/refs/heads/main'))).toBe(true);
    expect(requests.some((request) => request.method === 'PUT')).toBe(false);

    refUpdateMessage = 'Update is not a fast forward';
    await expect(core.mergeGithubPrs(handle, refs, { mode: 'submit' })).resolves.toMatchObject({
      status: 'needs-revision', repair: { kind: 'base-moved', preserveAuthorization: true },
    });

    liveHead = 'repaired-head';
    readiness = { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle, [{ ...refs[0]!, headSha: 'repaired-head' }], { mode: 'submit' }))
      .resolves.toMatchObject({
        status: 'needs-human',
        detail: expect.stringMatching(/fresh human approval.*parked outside the provider queue/is),
      });

    // v1.17 separates read-only exact-candidate certification from the atomic
    // landing mutation and never asks GitHub's provider queue to own ordering.
    liveHead = 'reviewed-head';
    readiness = { mergeStateStatus: 'CLEAN', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    refUpdateMessage = undefined;
    const task17 = (await core.store.createTask({ projectId: project.id, title: 'Front-held landing', workflow: 'software-dev',
      workflowVersion: '1.17.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task17.id, type: 'task.confirmation-voted', ts: 3, payload: {
      userId: 'reviewer', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 31, headSha: 'reviewed-head' }],
    } }));
    const handle17 = { ...handle, id: task17.id };
    const enqueueBefore = requests.filter((request) => request.query?.includes('enqueuePullRequest')).length;
    const patchBefore = requests.filter((request) => request.method === 'PATCH').length;
    readiness = { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle17, refs, { mode: 'inspect-exact' })).resolves.toMatchObject({
      status: 'waiting', detail: expect.stringMatching(/still computing mergeability.*retains the front landing slot.*retry automatically/is),
    });
    expect(requests.filter((request) => request.query?.includes('enqueuePullRequest')).length).toBe(enqueueBefore);
    expect(requests.filter((request) => request.method === 'PATCH').length).toBe(patchBefore);
    readiness = { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    await expect(core.mergeGithubPrs(handle17, refs, { mode: 'inspect-exact' })).resolves.toMatchObject({
      status: 'candidate-ready', prs: [expect.objectContaining({ headSha: 'reviewed-head' })],
    });
    denyChecks = true;
    await expect(core.mergeGithubPrs(handle17, refs, { mode: 'inspect-exact' })).resolves.toMatchObject({
      status: 'waiting', detail: expect.stringMatching(/read access to CI.*Checks and Commit statuses.*retry automatically/is),
    });
    denyChecks = false;
    expect(requests.filter((request) => request.query?.includes('enqueuePullRequest')).length).toBe(enqueueBefore);
    expect(requests.filter((request) => request.method === 'PATCH').length).toBe(patchBefore);
    refUpdateMessage = 'Update is not a fast forward';
    await expect(core.mergeGithubPrs(handle17, refs, { mode: 'submit-exact' })).resolves.toMatchObject({
      status: 'needs-revision', repair: { kind: 'base-moved', preserveAuthorization: true },
    });
    refUpdateMessage = undefined;
    await expect(core.mergeGithubPrs(handle17, refs, { mode: 'submit-exact' })).resolves.toMatchObject({
      status: 'merged', sha: 'reviewed-head',
    });
    expect(requests.filter((request) => request.query?.includes('enqueuePullRequest')).length).toBe(enqueueBefore);
  });

  it('v1.20 treats behind as mechanical fallback admission and failures as ejection', async () => {
    let liveHead = 'reviewed-head';
    let speculativeConclusion = 'failure';
    let readiness: any = { mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    const mutations: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (method === 'GET' && url.pathname.endsWith('/pulls/40')) return Response.json({
        number: 40, node_id: 'PR_fair', html_url: 'https://github.test/acme/widgets/pull/40', state: 'open',
        merged: false, head: { ref: 'tavya/task_fair', sha: liveHead }, base: { ref: 'main' },
      });
      if (method === 'GET' && url.pathname.endsWith('/commits/merge-group-failure/check-runs'))
        return Response.json({ check_runs: [{ id: 501, name: 'speculative CI', conclusion: speculativeConclusion,
          details_url: 'https://github.test/checks/501' }] });
      if (method === 'GET' && url.pathname.endsWith('/commits/merge-group-failure/status'))
        return Response.json({ statuses: [] });
      if (method === 'GET' && url.pathname.endsWith('/check-runs/501/annotations'))
        return Response.json([{ path: 'src/prefix.ts', start_line: 7, message: 'prefix assertion failed: expected "recent account payments have failed" and "requires approval"' }]);
      if (method === 'GET' && url.pathname.endsWith('/check-runs/501'))
        return Response.json({ output: { title: 'Queue build failed', summary: 'A + B is incompatible' } });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_fair', url: 'https://github.test/acme/widgets/pull/40', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: liveHead, viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, ...readiness,
        } } } });
      if (url.pathname === '/graphql' && String(body.query).includes('enqueuePullRequest')) {
        mutations.push('enqueue');
        return Response.json({ errors: [{ message: 'This branch has no merge queue' }] });
      }
      if (url.pathname.endsWith('/update-branch')) {
        mutations.push('update');
        expect(body).toEqual({ expected_head_sha: 'reviewed-head' });
        liveHead = 'mechanically-updated-head';
        return Response.json({ message: 'Updating pull request branch.' }, { status: 202 });
      }
      if (url.pathname.endsWith('/reviews')) return Response.json({ id: 1 });
      return Response.json({ errors: [{ message: 'Auto-merge unavailable' }] });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'reviewer-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'reviewer-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Fair landing', { landingAuthority: 'auto' }));
    (await core.store.setOrganizationMembership(project.organizationId!, 'reviewer', 'member'));
    (await core.store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'reviewer'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Land fairly', workflow: 'software-dev',
      workflowVersion: '1.20.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1, payload: {
      userId: 'reviewer', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 40, headSha: 'reviewed-head' }],
    } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_fair', base: 'main', repo: tmp, root: tmp } as any;
    const refs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number: 40, nodeId: 'PR_fair',
      url: 'https://github.test/acme/widgets/pull/40', state: 'open', headSha: 'reviewed-head' }];

    const updated = await core.mergeGithubPrs(handle, refs, { mode: 'submit', authority: 'auto' });
    expect(updated).toMatchObject({
      status: 'waiting', landingOwner: 'karmax',
      prs: [expect.objectContaining({ headSha: 'mechanically-updated-head' })],
      detail: expect.stringMatching(/mechanically updated.*fallback admission/is),
    });
    expect(mutations).toEqual(['enqueue', 'update']);

    readiness = { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } };
    const beforeHandoff = [...mutations];
    await expect(core.mergeGithubPrs(handle, updated.prs, { mode: 'observe', authority: 'auto' }))
      .resolves.toMatchObject({
        status: 'waiting', landingOwner: 'karmax',
        detail: expect.stringMatching(/no longer reports an active landing entry.*fallback admission/is),
      });
    expect(mutations).toEqual(beforeHandoff);

    readiness = { mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
      statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{
        __typename: 'StatusContext', context: 'test', state: 'FAILURE', description: 'assertion failed',
      }] } } };
    const failed = await core.mergeGithubPrs(handle, updated.prs, { mode: 'submit', authority: 'auto' });
    expect(failed).toMatchObject({
      status: 'needs-revision', repair: { kind: 'ci', preserveAuthorization: true },
    });
    expect(failed).not.toHaveProperty('landingOwner');

    const enqueuedAt = Date.now();
    (await core.store.appendEvent({ taskId: task.id, type: 'github.pr.queued', ts: enqueuedAt, payload: {
      slug: SLUG, number: 40, headSha: 'mechanically-updated-head',
    } }));
    readiness = { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } },
      timelineItems: { nodes: [{ createdAt: new Date(enqueuedAt + 1_000).toISOString(),
        reason: 'Required status check failed', beforeCommit: { oid: 'merge-group-failure' } }] } };
    const ejected = await core.mergeGithubPrs(handle, updated.prs, { mode: 'observe', authority: 'auto' });
    expect(ejected).toMatchObject({
      status: 'needs-revision', repair: { kind: 'ci', preserveAuthorization: true },
      detail: expect.stringMatching(/Required status check failed.*merge-group-failure.*speculative CI.*A \+ B is incompatible.*src\/prefix\.ts:7/is),
    });
    expect(ejected).not.toHaveProperty('landingOwner');

    readiness = { ...readiness, timelineItems: { nodes: [{ createdAt: new Date(enqueuedAt + 2_000).toISOString(),
      reason: 'Canceling since a higher priority waiting request for CI-refs/pull/40/merge exists.',
      beforeCommit: { oid: 'merge-group-failure' } }] } };
    const superseded = await core.mergeGithubPrs(handle, updated.prs, { mode: 'observe', authority: 'auto' });
    expect(superseded).toMatchObject({
      status: 'needs-revision',
      detail: expect.stringMatching(/higher priority waiting request.*prefix assertion failed/is),
    });
    expect(superseded).not.toHaveProperty('releaseAdmission');
    speculativeConclusion = 'action_required';
    await expect(core.mergeGithubPrs(handle, updated.prs, { mode: 'observe', authority: 'auto' }))
      .resolves.toMatchObject({ status: 'needs-human', waitReason: 'GitHub Actions action required', releaseAdmission: true });
    speculativeConclusion = 'startup_failure';
    await expect(core.mergeGithubPrs(handle, updated.prs, { mode: 'observe', authority: 'auto' }))
      .resolves.toMatchObject({ status: 'needs-human', waitReason: 'GitHub Actions failure needs inspection', releaseAdmission: true });
    speculativeConclusion = 'cancelled';
    await expect(core.mergeGithubPrs(handle, updated.prs, { mode: 'observe', authority: 'auto' }))
      .resolves.toMatchObject({ status: 'retryable-error', releaseAdmission: true });
  });

  it('v1.20 observes an explicitly external landing authority without shadow mutations', async () => {
    const mutations: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith('/update-branch') || url.pathname.endsWith('/merge')
        || String(body.query).includes('enqueuePullRequest') || String(body.query).includes('enablePullRequestAutoMerge'))
        mutations.push(`${method} ${url.pathname}`);
      if (method === 'GET') return Response.json({ number: 41, node_id: 'PR_external',
        html_url: 'https://github.test/acme/widgets/pull/41', state: 'open', merged: false,
        head: { ref: 'tavya/task_external', sha: 'external-head' }, base: { ref: 'main' } });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_external', url: 'https://github.test/acme/widgets/pull/41', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'external-head', mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND',
          statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } },
          viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
        } } } });
      if (url.pathname.endsWith('/reviews')) return Response.json({ id: 1 });
      return Response.json({ message: 'unexpected mutation' }, { status: 500 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('External landing', { landingAuthority: 'external' }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Observe me', workflow: 'software-dev',
      workflowVersion: '1.20.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const ref = { repo: 'widgets', slug: SLUG, number: 41, nodeId: 'PR_external',
      url: 'https://github.test/acme/widgets/pull/41', state: 'open', headSha: 'external-head' } as TaskPullRequest;

    await expect(core.mergeGithubPrs({ id: task.id } as any, [ref], { mode: 'submit', authority: 'external' }))
      .resolves.toMatchObject({ status: 'queued', landingOwner: 'external' });
    expect(mutations).toEqual([]);
  });

  // Landing steps the workflow calls without an authority (the Review CI check,
  // the exact-candidate check and its submit) once read the project's config
  // copy of landingAuthority, which Task defaults never showed. They read Task
  // defaults now, like every other step (task #1323): here a project whose
  // Task defaults say external, with nothing in its config.
  it('reads the landing authority the task started with, else Task defaults, when the workflow names none', async () => {
    const mutations: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith('/update-branch') || url.pathname.endsWith('/merge') || url.pathname.includes('/git/refs/')
        || String(body.query).includes('enqueuePullRequest') || String(body.query).includes('enablePullRequestAutoMerge'))
        mutations.push(`${method} ${url.pathname}`);
      if (url.pathname.endsWith('/reviews')) return Response.json({ id: 1 });
      if (method === 'GET') return Response.json({ number: 42, node_id: 'PR_td', html_url: 'https://github.test/acme/widgets/pull/42',
        state: 'open', merged: false, head: { ref: 'tavya/task_td', sha: 'td-head' }, base: { ref: 'main' } });
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: {
          id: 'PR_td', url: 'https://github.test/acme/widgets/pull/42', state: 'OPEN', isDraft: false,
          merged: false, headRefOid: 'td-head', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
          statusCheckRollup: { state: 'PENDING', contexts: { nodes: [] } },
          viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
        } } } });
      return Response.json({ message: 'unexpected mutation' }, { status: 500 });
    }) as typeof fetch;
    // The creator may read the pull request but not merge it: only an external
    // landing authority (which merges on its own) lets landing go on.
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'read', canMerge: false }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Task defaults landing'));
    (await core.store.setSettings(project.id, '__common__', { landingAuthority: 'external' }));
    expect(project.config).not.toHaveProperty('landingAuthority');
    const task = (await core.store.createTask({ projectId: project.id, title: 'Land by Task defaults', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 3, payload: {
      userId: 'owner', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 42, headSha: 'td-head' }],
    } }));
    const ref = { repo: 'widgets', slug: SLUG, number: 42, nodeId: 'PR_td',
      url: 'https://github.test/acme/widgets/pull/42', state: 'open', headSha: 'td-head' } as TaskPullRequest;
    const modes = ['review-ci', 'inspect-exact', 'submit-exact'] as const;
    const decide = async (taskId = task.id) => Object.fromEntries(await Promise.all(modes.map(async (mode) =>
      [mode, (await core.mergeGithubPrs({ id: taskId } as any, [ref], { mode })).status] as const)));

    const external = await decide();
    // External: tavya observes the pending checks, with nobody needing merge rights.
    expect(external).toEqual({ 'review-ci': 'waiting', 'inspect-exact': 'waiting', 'submit-exact': 'waiting' });
    expect(mutations).toEqual([]);

    // Task defaults back to inheriting (auto): the same steps need someone who can merge.
    (await core.store.setSettings(project.id, '__common__', {}));
    expect(await decide()).toEqual({ 'review-ci': 'needs-authorizer', 'inspect-exact': 'needs-authorizer', 'submit-exact': 'needs-authorizer' });
    // The organization's Task defaults are inherited the same way.
    (await core.store.setSettings('organization:org_personal', '__common__', { landingAuthority: 'external' }));
    expect(await decide()).toEqual(external);

    // That task has no start record (it predates them, and this test has no
    // Temporal to read its first run from): it reads Task defaults now. A task
    // that started under external keeps it when the defaults change after
    // (task #1351), as the run's own preflight and claim do.
    const started = (await core.store.createTask({ projectId: project.id, title: 'Started under external', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    (await core.store.claimTaskStart(started.id, { landingAuthority: 'external' }, 'start'));
    (await core.store.appendEvent({ taskId: started.id, type: 'task.confirmation-voted', ts: 3, payload: {
      userId: 'owner', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number: 42, headSha: 'td-head' }],
    } }));
    (await core.store.setSettings('organization:org_personal', '__common__', {}));
    expect(await decide()).toEqual({ 'review-ci': 'needs-authorizer', 'inspect-exact': 'needs-authorizer', 'submit-exact': 'needs-authorizer' });
    expect(await decide(started.id)).toEqual(external);
    expect(mutations).toEqual([]);
  });

  it('v1.21 preflights every PR before claiming any provider and assigns canonical owners per target', async () => {
    const mutations: string[] = [];
    let secondFails = true;
    let checksPending = false;
    const headFor = (number: number) => number === 51 ? 'head-a' : 'head-b';
    const slugFor = (number: number) => number === 51 ? 'acme/service-a' : 'acme/service-b';
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const pull = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
      if (method === 'GET' && pull) {
        const number = Number(pull[2]);
        return Response.json({ number, node_id: `PR_${number}`, html_url: `https://github.test/${pull[1]}/pull/${number}`,
          state: 'open', merged: false, head: { ref: `tavya/task-${number}`, sha: headFor(number) }, base: { ref: 'main' } });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness')) {
        const number = Number(body.variables?.number);
        const failing = secondFails && number === 52;
        return Response.json({ data: { repository: { pullRequest: {
          id: `PR_${number}`, url: `https://github.test/${slugFor(number)}/pull/${number}`, state: 'OPEN', isDraft: false,
          merged: false, headRefOid: headFor(number), mergeable: 'MERGEABLE', mergeStateStatus: failing ? 'UNSTABLE' : 'CLEAN',
          statusCheckRollup: { state: failing ? 'FAILURE' : checksPending ? 'PENDING' : 'SUCCESS', contexts: { nodes: [] } },
          viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
        } } } });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('enqueuePullRequest')) {
        const id = body.variables?.input?.pullRequestId;
        mutations.push(`enqueue:${id}`);
        return id === 'PR_51'
          ? Response.json({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQ_51' } } } })
          : Response.json({ data: { enqueuePullRequest: { mergeQueueEntry: null } } });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('enablePullRequestAutoMerge')) {
        mutations.push(`auto:${body.variables?.input?.pullRequestId}`);
        return Response.json({ errors: [{ message: 'Auto-merge unavailable' }] });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('dequeuePullRequest')) {
        mutations.push(`dequeue:${body.variables?.input?.pullRequestId}`);
        return Response.json({ data: { dequeuePullRequest: { mergeQueueEntry: null } } });
      }
      if (url.pathname === '/graphql' && String(body.query).includes('disablePullRequestAutoMerge')) {
        mutations.push(`disable:${body.variables?.input?.pullRequestId}`);
        return Response.json({ errors: [{ message: 'Auto-merge was not enabled' }] });
      }
      if (url.pathname.endsWith('/reviews')) return Response.json({ id: 1 });
      return Response.json({ message: `unexpected ${method} ${url.pathname}` }, { status: 500 });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async (_user: string, slug: string) => ({ slug, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Participant landing', { landingAuthority: 'auto' }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Land both', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const refs: TaskPullRequest[] = [51, 52].map((number) => ({ repo: `service-${number}`, slug: slugFor(number), number,
      nodeId: `PR_${number}`, url: `https://github.test/${slugFor(number)}/pull/${number}`,
      state: 'open', headSha: headFor(number) }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1, payload: {
      userId: 'owner', satisfied: true, githubMergeIntentAuthorized: true,
      githubPrHeads: refs.map(({ slug, number, headSha }) => ({ slug, number, headSha })),
    } }));

    const failed = await core.mergeGithubPrs({ id: task.id } as any, refs, { mode: 'preflight', authority: 'auto' });
    expect(failed).toMatchObject({ status: 'needs-revision', repair: { kind: 'ci' } });
    expect(mutations).toEqual([]);

    secondFails = false;
    const planned = await core.mergeGithubPrs({ id: task.id } as any, refs, { mode: 'preflight', authority: 'auto' });
    expect(planned).toMatchObject({
      status: 'planned',
      participants: [
        { key: 'acme/service-a#51', owner: 'unowned', domain: 'github:acme/service-a:main' },
        { key: 'acme/service-b#52', owner: 'unowned', domain: 'github:acme/service-b:main' },
      ],
    });
    expect(planned.observationKey).toEqual(expect.any(String));
    checksPending = true;
    const waiting = await core.mergeGithubPrs({ id: task.id } as any, refs, { mode: 'preflight', authority: 'auto' });
    expect(waiting.status).toBe('planned');
    expect(waiting.observationKey).not.toBe(planned.observationKey);
    checksPending = false;
    const claimedA = await core.mergeGithubPrs({ id: task.id } as any, [refs[0]!], { mode: 'claim-provider', authority: 'auto' });
    const claimedB = await core.mergeGithubPrs({ id: task.id } as any, [refs[1]!], { mode: 'claim-provider', authority: 'auto' });
    expect(claimedA).toMatchObject({ status: 'queued', landingOwner: 'provider', participants: [{ owner: 'provider' }] });
    expect(claimedB).toMatchObject({ status: 'waiting', landingOwner: 'karmax',
      participants: [{ owner: 'karmax', domain: 'github:acme/service-b:main' }] });
    expect(mutations).toEqual(['enqueue:PR_51', 'enqueue:PR_52', 'auto:PR_52']);

    const withdrawn = await core.withdrawGithubPrs({ id: task.id } as any, [refs[0]!], 'owner');
    expect(withdrawn).toMatchObject({ withdrawn: ['acme/service-a#51'], failed: {}, reconciled: [refs[0]] });
    expect(mutations.slice(-2)).toEqual(['dequeue:PR_51', 'disable:PR_51']);
  });

  it('v1.21 fails closed before publication when a changed PR-policy checkout has no GitHub target', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh, {
      activeUserAccountId: () => 'owner-account',
      status: () => ({ userAuthorized: true, oauthConfigured: true }),
      userAccessToken: async () => 'owner-token',
    });
    const githubRepo = await repoWithGithubOrigin('hybrid-github', 'acme/hybrid');
    const localRepo = path.join(tmp, 'hybrid-local');
    fs.mkdirSync(localRepo, { recursive: true });
    await gitOrThrow(localRepo, ['init', '-q', '-b', 'main']);
    await ensureIdentity(localRepo);
    fs.writeFileSync(path.join(localRepo, 'base.txt'), 'base\n');
    await git(localRepo, ['add', '-A']);
    await git(localRepo, ['commit', '-q', '-m', 'init']);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Hybrid fail closed', { repos: [githubRepo, localRepo], remote: 'pr' }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: 'hybrid-installation', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: 'hybrid-repo', owner: 'acme', name: 'hybrid', sshUrl: 'git@github.com:acme/hybrid.git',
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Hybrid', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repos: [githubRepo, localRepo],
      base: 'main', target: 'main', kind: 'worktree' });
    for (const repo of handle.repos!.filter((candidate: any) => candidate.role !== 'project-wiki')) {
      fs.writeFileSync(path.join(repo.root, 'change.txt'), `${repo.name}\n`);
      await git(repo.root, ['add', '-A']);
      await git(repo.root, ['commit', '-q', '-m', 'change']);
    }

    await expect(core.openPr(handle, 'main', { title: 'Hybrid' })).rejects.toThrow(/changed checkout.*no GitHub PR target/i);
    expect(gh.prs).toHaveLength(0);
    await core.destroyWorld(handle);
  });

  it('separates transient GitHub outages from authorization failures', async () => {
    let status = 503;
    let message = 'Service unavailable';
    const fetcher = (async () => Response.json({ message }, { status })) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('GitHub error classification'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Retry me', workflow: 'software-dev',
      workflowVersion: '1.14.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const ref = { repo: 'widgets', slug: SLUG, number: 22, url: 'https://github.test/acme/widgets/pull/22',
      state: 'open', headSha: 'reviewed-head' } as TaskPullRequest;
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_error', base: 'main', repo: tmp, root: tmp } as any;

    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({ status: 'retryable-error', detail: expect.stringMatching(/503/) });
    status = 401;
    message = 'Bad credentials';
    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({ status: 'needs-authorizer', detail: expect.stringMatching(/reconnect GitHub/i) });
    status = 403;
    message = 'API rate limit exceeded';
    await expect(core.mergeGithubPrs(handle, [ref])).resolves.toMatchObject({ status: 'retryable-error', detail: expect.stringMatching(/rate limit/i) });
  });

  it('binds merge-queue and auto-merge fallback to the reviewed head', async () => {
    const graphqlInputs: any[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      if (method === 'GET') return Response.json({
        number: 8, node_id: 'PR_auto', html_url: 'https://github.test/acme/widgets/pull/8', state: 'open',
        merged: false, head: { ref: 'tavya/task_auto', sha: 'exact-head' }, base: { ref: 'main' },
      });
      if (method === 'PUT') return Response.json({ merged: false, message: 'Required checks are pending' }, { status: 409 });
      const body = JSON.parse(String(init.body));
      if (body.variables?.input) graphqlInputs.push(body.variables.input);
      if (String(body.query).includes('enqueuePullRequest'))
        return Response.json({ errors: [{ message: 'This branch has no merge queue' }] });
      return Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: {
        id: 'PR_auto', autoMergeRequest: { enabledAt: '2026-08-03T00:00:00Z', mergeMethod: 'SQUASH' },
      } } } });
    }) as typeof fetch;
    const app = {
      activeUserAccountId: () => 'owner-account',
      repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true, mergeMethod: 'squash' }),
      userAccessToken: async () => 'owner-token',
    };
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Auto merge'));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Auto merge me', workflow: 'software-dev',
      workflowVersion: '1.12.0', params: { prompt: 'x', _githubAccountId: 'owner-account' },
      createdBy: { kind: 'user', userId: 'owner' } }));
    await expect(core.mergeGithubPrs({ id: task.id, kind: 'worktree', branch: 'tavya/task_auto',
      base: 'main', repo: tmp, root: tmp } as any, [{ repo: 'widgets', slug: SLUG, number: 8,
      url: 'https://github.test/acme/widgets/pull/8', state: 'open', headSha: 'exact-head' }]))
      .resolves.toMatchObject({ status: 'queued', detail: expect.stringMatching(/auto-merge/) });
    expect(graphqlInputs).toEqual([
      { pullRequestId: 'PR_auto', expectedHeadOid: 'exact-head' },
      { pullRequestId: 'PR_auto', expectedHeadOid: 'exact-head', mergeMethod: 'SQUASH' },
    ]);
  });
});

/** A repository where freshness is observable: every commit knows its
 *  ancestors, and merges and branch updates create real descendants. No branch
 *  has strict protection, so GitHub never reports BEHIND (GH-26). */
function freshnessGithub(branches: Record<string, string>) {
  const ancestry = new Map<string, Set<string>>(Object.values(branches).map((sha) => [sha, new Set([sha])]));
  const prs = new Map<number, { head: string; ref: string; base: string; merged?: string }>();
  const checks = new Map<string, string>();
  const calls: string[] = [];
  const outage = { readiness: undefined as string | undefined, diff: false };
  const commit = (sha: string, ...parents: string[]) => {
    ancestry.set(sha, new Set([sha, ...parents.flatMap((parent) => [...ancestry.get(parent)!])]));
    return sha;
  };
  const contains = (head: string, sha: string) => ancestry.get(head)!.has(sha);
  const behindBy = (head: string, base: string) => [...ancestry.get(base)!].filter((sha) => !contains(head, sha)).length;
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${method} ${decodeURIComponent(url.pathname)}`);
    const compare = decodeURIComponent(url.pathname).match(/\/compare\/(.+)\.\.\.(.+)$/);
    if (compare && outage.diff) return Response.json({ message: 'Server Error: Sorry, this diff is taking too long to generate.',
      errors: [{ resource: 'Comparison', field: 'diff', code: 'not_available' }], status: '422' }, { status: 422 });
    if (url.pathname === '/graphql' && String(body.query).includes('compare(headRef')) {
      const base = branches[body.variables.base];
      return Response.json({ data: { repository: { ref: base ? { target: { oid: base }, compare: {
        aheadBy: behindBy(base, body.variables.head), behindBy: behindBy(body.variables.head, base) } } : null } } });
    }
    if (compare) {
      const base = branches[compare[1]!] ?? compare[1]!;
      return Response.json({ status: 'diverged', base_commit: { sha: base },
        ahead_by: behindBy(base, compare[2]!), behind_by: behindBy(compare[2]!, base) });
    }
    const number = Number(url.pathname.match(/\/pulls\/(\d+)/)?.[1] ?? body.variables?.number);
    const pr = prs.get(number)!;
    const view = () => ({ number, node_id: `PR_${number}`, html_url: `https://github.test/${SLUG}/pull/${number}`,
      state: pr.merged ? 'closed' : 'open', merged: Boolean(pr.merged), ...(pr.merged ? { merge_commit_sha: pr.merged } : {}),
      head: { ref: pr.ref, sha: pr.head }, base: { ref: pr.base } });
    if (method === 'GET' && url.pathname.endsWith(`/pulls/${number}`)) return Response.json(view());
    if (url.pathname === '/graphql' && String(body.query).includes('PullRequestReadiness')) {
      if (outage.readiness) return Response.json({ errors: [{ message: outage.readiness }] });
      const state = checks.get(pr.head) ?? 'PENDING';
      return Response.json({ data: { repository: { pullRequest: {
        id: `PR_${number}`, url: view().html_url, state: pr.merged ? 'MERGED' : 'OPEN', isDraft: false,
        merged: Boolean(pr.merged), headRefOid: pr.head, baseRefOid: branches[pr.base], mergeable: 'MERGEABLE',
        mergeStateStatus: state === 'SUCCESS' ? 'CLEAN' : 'UNSTABLE',
        statusCheckRollup: { state, contexts: { nodes: [] } },
        viewerCanEnableAutoMerge: false, viewerCanMergeAsAdmin: false,
      } } } });
    }
    if (method === 'PUT' && url.pathname.endsWith('/update-branch')) {
      expect(body).toEqual({ expected_head_sha: pr.head });
      pr.head = commit(`${pr.head}+${branches[pr.base]}`, pr.head, branches[pr.base]!);
      return Response.json({ message: 'Updating pull request branch.' }, { status: 202 });
    }
    if (method === 'PUT' && url.pathname.endsWith('/merge')) {
      expect(body.sha).toBe(pr.head);
      pr.merged = branches[pr.base] = commit(`merge-${number}`, branches[pr.base]!, pr.head);
      return Response.json({ merged: true, sha: pr.merged, message: 'Pull Request successfully merged' });
    }
    return Response.json({ message: `unrouted ${method} ${url.pathname}` }, { status: 404 });
  }) as typeof fetch;
  return { fetcher, branches, prs, checks, calls, commit, outage,
    options: { apiBase: 'https://api.github.test', fetch: fetcher } };
}

async function freshnessCore(github: ReturnType<typeof freshnessGithub>) {
  const core = await coreFor(github, {
    activeUserAccountId: () => 'reviewer-account',
    repositoryPermission: async () => ({ slug: SLUG, permission: 'write', canMerge: true }),
    userAccessToken: async () => 'reviewer-token',
  });
  (await core.store.claimPersonalOrganization('owner'));
  const project = (await core.store.createProject('Sub-task landing', { landingAuthority: 'auto' }));
  (await core.store.setOrganizationMembership(project.organizationId!, 'reviewer', 'member'));
  (await core.store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'reviewer'));
  const parent = (await core.store.createTask({ projectId: project.id, title: 'Parent', workflow: 'software-dev',
    workflowVersion: '1.24.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
  (await core.store.registerWorld({ id: parent.id, kind: 'worktree', branch: 'karmax/task_parent',
    base: 'main', repo: tmp, root: tmp } as any, project.id));
  /** A confirmed task with one open PR, landed the way fallback admission does. */
  const confirmed = async (number: number, head: string, base: string, parentTaskId?: string) => {
    const task = (await core.store.createTask({ projectId: project.id, title: `PR ${number}`, workflow: 'software-dev',
      workflowVersion: '1.24.0', params: { prompt: 'x', base, target: base },
      createdBy: { kind: 'user', userId: 'owner' }, ...(parentTaskId ? { parentTaskId } : {}) }));
    (await core.store.appendEvent({ taskId: task.id, type: 'task.confirmation-voted', ts: 1, payload: {
      userId: 'reviewer', satisfied: true, githubMergeAuthorized: true, githubMergeIntentAuthorized: true,
      githubPrHeads: [{ slug: SLUG, number, headSha: head }],
    } }));
    github.prs.set(number, { head, ref: `karmax/${task.id}`, base });
    const handle = { id: task.id, kind: 'worktree', branch: `karmax/${task.id}`, base, repo: tmp, root: tmp } as any;
    let prs: TaskPullRequest[] = [{ repo: 'widgets', slug: SLUG, number, nodeId: `PR_${number}`,
      url: `https://github.test/${SLUG}/pull/${number}`, state: 'open', headSha: head }];
    return {
      task,
      land: async () => {
        const result = await core.mergeGithubPrs(handle, prs, { mode: 'submit-fallback', authority: 'karmax' });
        prs = result.prs;
        return result;
      },
    };
  };
  return { core, parent, confirmed };
}

describe('Fallback landing readiness (task 450)', () => {
  it('reports a failed readiness read as a GitHub error, not as GitHub still computing', async () => {
    const github = freshnessGithub({ main: 'main-0' });
    github.checks.set(github.commit('reviewed-head', 'main-0'), 'SUCCESS');
    const { confirmed } = await freshnessCore(github);
    const proposal = await confirmed(1, 'reviewed-head', 'main');

    github.outage.readiness = 'Something went wrong while executing your query';
    const failed = await proposal.land();
    expect(failed).toMatchObject({ status: 'retryable-error',
      detail: expect.stringMatching(/could not be inspected.*Something went wrong/) });
    expect(failed.detail).not.toMatch(/still computing/);
    expect(github.calls).not.toContain('PUT /repos/acme/widgets/pulls/1/merge');

    github.outage.readiness = undefined;
    await expect(proposal.land()).resolves.toMatchObject({ status: 'merged' });
  });
});

describe('Sub-task landing freshness (GH-26)', () => {
  it('updates a green sibling that lacks the parent branch head and waits for its fresh checks', async () => {
    const github = freshnessGithub({ 'karmax/task_parent': 'parent-0' });
    github.checks.set(github.commit('first-head', 'parent-0'), 'SUCCESS');
    github.checks.set(github.commit('second-head', 'parent-0'), 'SUCCESS');
    const { core, parent, confirmed } = await freshnessCore(github);
    const first = await confirmed(1, 'first-head', 'karmax/task_parent', parent.id);
    const second = await confirmed(2, 'second-head', 'karmax/task_parent', parent.id);

    await expect(first.land()).resolves.toMatchObject({ status: 'merged' });
    expect(github.branches['karmax/task_parent']).toBe('merge-1');

    // GitHub still calls the second PR CLEAN: its green CI never saw merge-1.
    await expect(second.land()).resolves.toMatchObject({
      status: 'waiting', landingOwner: 'karmax',
      prs: [expect.objectContaining({ headSha: 'second-head+merge-1' })],
      detail: expect.stringMatching(/mechanically updated/),
    });
    expect(github.calls).not.toContain('PUT /repos/acme/widgets/pulls/2/merge');
    await expect(second.land()).resolves.toMatchObject({
      status: 'waiting', detail: expect.stringMatching(/waiting for required checks/),
    });
    expect(github.prs.get(2)?.merged).toBeUndefined();

    github.checks.set('second-head+merge-1', 'SUCCESS');
    await expect(second.land()).resolves.toMatchObject({ status: 'merged' });
    expect(github.calls.filter((call) => call.endsWith('/update-branch'))).toEqual(['PUT /repos/acme/widgets/pulls/2/update-branch']);
    expect((await core.store.eventsOfTypes(second.task.id, ['github.pr.merged'])).map((event) => event.payload))
      .toEqual([expect.objectContaining({ number: 2, sha: 'merge-2', strategy: 'provider-policy' })]);
    expect(github.branches['karmax/task_parent']).toBe('merge-2');
  });

  it('merges a sibling whose head already contains the parent branch head without updating it', async () => {
    const github = freshnessGithub({ 'karmax/task_parent': 'parent-0' });
    github.branches['karmax/task_parent'] = github.commit('parent-1', 'parent-0');
    github.checks.set(github.commit('fresh-head', 'parent-1'), 'SUCCESS');
    const { parent, confirmed } = await freshnessCore(github);
    const sibling = await confirmed(1, 'fresh-head', 'karmax/task_parent', parent.id);

    await expect(sibling.land()).resolves.toMatchObject({ status: 'merged' });
    expect(github.calls).toContain('GET /repos/acme/widgets/compare/karmax/task_parent...fresh-head');
    expect(github.calls.some((call) => call.endsWith('/update-branch'))).toBe(false);
    expect(github.branches['karmax/task_parent']).toBe('merge-1');
  });

  it('checks freshness without the diff GitHub cannot build in time, instead of asking a person (pramana#149)', async () => {
    const github = freshnessGithub({ 'karmax/task_parent': 'parent-0' });
    github.branches['karmax/task_parent'] = github.commit('parent-1', 'parent-0');
    github.checks.set(github.commit('stale-head', 'parent-0'), 'SUCCESS');
    github.checks.set(github.commit('fresh-head', 'parent-1'), 'SUCCESS');
    github.outage.diff = true;
    const { parent, confirmed } = await freshnessCore(github);
    const stale = await confirmed(1, 'stale-head', 'karmax/task_parent', parent.id);
    await expect(stale.land()).resolves.toMatchObject({ status: 'waiting', detail: expect.stringMatching(/mechanically updated/) });
    const fresh = await confirmed(2, 'fresh-head', 'karmax/task_parent', parent.id);
    await expect(fresh.land()).resolves.toMatchObject({ status: 'merged' });
  });

  it("keeps GitHub's policy authoritative for a target that is not the parent's task branch", async () => {
    const github = freshnessGithub({ main: 'main-0', 'karmax/task_parent': 'parent-0' });
    github.branches.main = github.commit('main-1', 'main-0');
    github.checks.set(github.commit('stale-head', 'main-0'), 'SUCCESS');
    github.checks.set(github.commit('stale-child-head', 'main-0'), 'SUCCESS');
    const { parent, confirmed } = await freshnessCore(github);
    // A top-level task, and a sub-task whose PR targets another branch than its parent's.
    const topLevel = await confirmed(1, 'stale-head', 'main');
    const elsewhere = await confirmed(2, 'stale-child-head', 'main', parent.id);

    await expect(topLevel.land()).resolves.toMatchObject({ status: 'merged' });
    await expect(elsewhere.land()).resolves.toMatchObject({ status: 'merged' });
    expect(github.calls.some((call) => call.includes('/compare/') || call.endsWith('/update-branch'))).toBe(false);
  });
});

describe('PR stage (remote policy "pr")', () => {
  // Decision C (wiki features/pr-descriptions): the agent's report, written for
  // the task's conversation, is published only where that conversation's readers
  // are; anywhere else only what it wrote for the pull request.
  const report = 'Built the greeter. Trade-off: no i18n. A customer\'s bill was $451.54.';
  async function committedWorld(gh: ReturnType<typeof fakeGithub>, taskId: string) {
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin(taskId);
    const handle = await core.createWorld({ taskId, repo, base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.root, 'feature.txt'), 'x');
    await git(handle.root, ['add', '-A']);
    await git(handle.root, ['commit', '-q', '-m', 'work']);
    return { core, handle };
  }

  it('describes a private repository\'s pull request with the agent\'s report, refreshed from the newer one', async () => {
    const gh = fakeGithub({ private: true });
    const { core, handle } = await committedWorld(gh, 'task_desc_private');
    await core.openPr(handle, 'main', { title: 'Greeter', report, summary: '1 file(s) changed.', changedFileCount: 1 });
    expect(gh.prs[0].body).toContain(`\n${report}\n\n---\n`);
    expect(gh.prs[0].body).toContain('task_desc_private');
    await core.openPr(handle, 'main', { title: 'Greeter', report: 'Newer report: fixed the review comments.', changedFileCount: 1 });
    expect(gh.prs).toHaveLength(1);
    expect(gh.prs[0].body).toContain('Newer report: fixed the review comments.');
    expect(gh.prs[0].body).not.toContain(report);
    await core.destroyWorld(handle);
  });

  it('never publishes the report in a public repository: its description, else the count of files', async () => {
    const gh = fakeGithub({ private: false });
    const { core, handle } = await committedWorld(gh, 'task_desc_public');
    await core.openPr(handle, 'main', { title: 'Greeter', report, summary: 'Signalled: the bill was $451.54.', changedFileCount: 1 });
    expect(gh.prs[0].body).not.toContain('451.54');
    expect(gh.prs[0].body).toMatch(/^<!-- tavya:description [0-9a-f]{32} -->\n1 file\(s\) changed\.\n\n---\ntavya task/);
    await core.openPr(handle, 'main', { title: 'Greeter', report, description: 'Adds a greeter. Trade-off: English only.', changedFileCount: 1 });
    expect(gh.prs[0].body).toContain('\nAdds a greeter. Trade-off: English only.\n\n---\n');
    expect(gh.prs[0].body).not.toContain('451.54');
    // Visibility nobody could read counts as public.
    const unknown = fakeGithub();
    const other = await committedWorld(unknown, 'task_desc_unknown');
    await other.core.openPr(other.handle, 'main', { title: 'Greeter', report, changedFileCount: 1 });
    expect(unknown.prs[0].body).not.toContain('451.54');
    await core.destroyWorld(handle);
    await other.core.destroyWorld(other.handle);
  });

  it('keeps a description someone wrote over a refresh, and the notes added around its own', async () => {
    const gh = fakeGithub({ private: true });
    const { core, handle } = await committedWorld(gh, 'task_desc_edited');
    await core.openPr(handle, 'main', { title: 'Greeter', report });
    // A reviewer adds a note below tavya's section: tavya keeps it and still refreshes its own.
    gh.prs[0].body = `${gh.prs[0].body}\n\nReviewer: please also check the docs.`;
    await core.openPr(handle, 'main', { title: 'Greeter', report: 'Second report.' });
    expect(gh.prs[0].body).toContain('Second report.');
    expect(gh.prs[0].body.endsWith('\n\nReviewer: please also check the docs.')).toBe(true);
    // Someone rewrites the description (#1507's agent PATCHed it through the github tool).
    const written = '## What\'s built\n- A greeter\n\n## Trade-offs\n- English only';
    gh.prs[0].body = written;
    await core.openPr(handle, 'main', { title: 'Greeter v2', report: 'Third report.' });
    expect(gh.prs[0].body).toBe(written);
    expect(gh.prs[0].title).toBe('Greeter v2');
    const events = (await core.store.eventsSince('task_desc_edited', 0)).filter((event: any) => event.type === 'pr.updated');
    expect(events.at(-1)?.payload).toMatchObject({ descriptionKept: true });
    await core.destroyWorld(handle);
  });

  it('takes over the old file-count body it wrote before, and only that', async () => {
    const gh = fakeGithub({ private: true });
    const { core, handle } = await committedWorld(gh, 'task_desc_legacy');
    await core.openPr(handle, 'main', { title: 'Greeter', report });
    gh.prs[0].body = `1 file(s) changed.\n\n---\ntavya task \`task_desc_legacy\` · branch \`${handle.branch}\``;
    await core.openPr(handle, 'main', { title: 'Greeter', report: 'Report.' });
    expect(gh.prs[0].body).toMatch(/^<!-- tavya:description [0-9a-f]{32} -->\nReport\.\n/);
    await core.destroyWorld(handle);
  });

  it('cuts a report too long for GitHub, keeping the footer that names the task', async () => {
    const gh = fakeGithub({ private: true });
    const { core, handle } = await committedWorld(gh, 'task_desc_long');
    await core.openPr(handle, 'main', { title: 'Greeter', report: 'Line of the report 😀\n'.repeat(5_000) });
    expect(Buffer.byteLength(gh.prs[0].body)).toBeLessThanOrEqual(65_536);
    expect(gh.prs[0].body).toMatch(/… \(truncated\)\n\n---\ntavya task `task_desc_long`/);
    await core.destroyWorld(handle);
  });

  it('pushes the task branch and opens a PR carrying the task summary', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('svc');
    const handle = await core.createWorld({ taskId: 'task_pr1', repo, base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.root, 'feature.txt'), 'x');
    await git(handle.root, ['add', '-A']);
    await git(handle.root, ['commit', '-q', '-m', 'work']);

    const opened = await core.openPr(handle, 'main', { title: 'Add a feature', description: 'Adds feature.txt.' });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ repo: 'svc', slug: SLUG, number: 1, state: 'open' });
    expect(gh.prs[0].title).toBe('Add a feature');
    expect(gh.prs[0].body).toContain('Adds feature.txt.');
    expect(gh.prs[0].body).toContain('task_pr1'); // provenance back to karmax
    expect(gh.prs[0].head.ref).toBe(handle.branch);
    expect(gh.prs[0].base.ref).toBe('main');
    // The branch really reached origin — a PR that references nothing is useless.
    const origin = path.join(tmp, 'svc-origin.git');
    expect((await git(origin, ['rev-parse', '--verify', handle.branch])).code).toBe(0);

    // Re-running the stage (retry, or a follow-up that reopened Do) updates it.
    const again = await core.openPr(handle, 'main', { title: 'Add a feature v2', description: 'More.' });
    expect(again[0]!.number).toBe(1);
    expect(gh.prs).toHaveLength(1);
    expect(gh.prs[0].title).toBe('Add a feature v2');
    expect(gh.prs[0].body).toContain('More.');
    await core.openPr(handle, 'main', { description: '😀'.repeat(70_000) });
    expect(Buffer.byteLength(gh.prs[0].body, 'utf8')).toBeLessThanOrEqual(65_536);
    expect(gh.prs[0].body).toContain('task_pr1');
    expect(gh.prs[0].body).not.toContain('\uFFFD');
    await core.destroyWorld(handle);
  });

  it('compares against origin when a restored checkout lacks a local PR target branch', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('restored-target');
    const handle = await core.createWorld({
      taskId: 'task_pr_restored_target', repo, base: 'main', target: 'main', kind: 'worktree',
    });
    const checkout = handle.repos![0]!;
    await gitOrThrow(checkout.root, ['update-ref', 'refs/remotes/origin/release', 'main']);
    expect((await git(checkout.root, ['rev-parse', '--verify', 'release'])).code).not.toBe(0);
    expect((await git(checkout.root, ['rev-parse', '--verify', 'refs/remotes/origin/release'])).code).toBe(0);

    await expect(core.openPr(handle, 'release', { title: 'Unchanged restored target' })).resolves.toEqual([]);
    expect(gh.prs).toHaveLength(0);

    await fs.promises.writeFile(path.join(checkout.root, 'restored.txt'), 'changed');
    await git(checkout.root, ['add', '-A']);
    await git(checkout.root, ['commit', '-q', '-m', 'restored world work']);

    await expect(core.openPr(handle, 'release', { title: 'Restored target' })).resolves.toHaveLength(1);
    expect(gh.prs[0].base.ref).toBe('release');
    await core.destroyWorld(handle);
  });

  // Tasks 368–376 (2026-09-26): a sub-task's CI repair merged origin/<parent>,
  // fast-forwarding an untouched checkout to the parent's newer tip. The stale
  // local parent ref still counted those commits as "ahead", so krmax asked
  // GitHub for a PR with no commits and escalated on its 422.
  it('skips a checkout that only caught up with a newer remote target', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('caught-up');
    const handle = await core.createWorld({ taskId: 'task_pr_caught_up', repo, base: 'main', target: 'main', kind: 'worktree' });
    const checkout = handle.repos![0]!;
    // The target moves on origin after the world was created (another task landed).
    const upstream = path.join(tmp, 'caught-up-upstream');
    await gitOrThrow(tmp, ['clone', '-q', path.join(tmp, 'caught-up-origin.git'), upstream]);
    await ensureIdentity(upstream);
    fs.writeFileSync(path.join(upstream, 'landed.txt'), 'landed');
    await gitOrThrow(upstream, ['add', '-A']);
    await gitOrThrow(upstream, ['commit', '-q', '-m', 'landed elsewhere']);
    await gitOrThrow(upstream, ['push', '-q', 'origin', 'main']);
    // refresh_upstream + merge: the task branch now equals origin/main, while the
    // local `main` ref is still the old tip.
    await gitOrThrow(checkout.root, ['fetch', '-q', 'origin', 'main:refs/remotes/origin/main']);
    await gitOrThrow(checkout.root, ['merge', '-q', '--ff-only', 'refs/remotes/origin/main']);
    expect((await git(checkout.root, ['rev-list', '--count', `main..${checkout.branch}`])).stdout.trim()).toBe('1');

    await expect(core.openPr(handle, 'main', { title: 'Nothing of its own' })).resolves.toEqual([]);
    expect(gh.prs).toHaveLength(0);

    fs.writeFileSync(path.join(checkout.root, 'own.txt'), 'own');
    await git(checkout.root, ['add', '-A']);
    await git(checkout.root, ['commit', '-q', '-m', 'own work']);
    await expect(core.openPr(handle, 'main', { title: 'Own work' })).resolves.toHaveLength(1);
    await core.destroyWorld(handle);
  });

  it('does not propose commits the fetched target already has when the local target is stale', async () => {
    // refresh_upstream advances only origin/<target>; the world's local target
    // stays at its provisioning commit. A task that merged the refreshed target
    // has nothing of its own, and GitHub refuses that PR with 422 "No commits
    // between" — which escalated tasks 368, 369, 372 and 373.
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('stale-local-target');
    const handle = await core.createWorld({
      taskId: 'task_pr_stale_target', repo, base: 'main', target: 'main', kind: 'worktree',
    });
    const checkout = handle.repos![0]!;
    const staleMain = (await gitOrThrow(checkout.root, ['rev-parse', 'main'])).trim();
    fs.writeFileSync(path.join(checkout.root, 'landed-elsewhere.txt'), 'already on the target');
    await gitOrThrow(checkout.root, ['add', '-A']);
    await gitOrThrow(checkout.root, ['commit', '-q', '-m', 'landed on the target by someone else']);
    await gitOrThrow(checkout.root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    expect((await gitOrThrow(checkout.root, ['rev-parse', 'main'])).trim()).toBe(staleMain);

    await expect(core.openPr(handle, 'main', { title: 'Nothing new' })).resolves.toEqual([]);
    expect(gh.prs).toHaveLength(0);

    fs.writeFileSync(path.join(checkout.root, 'own.txt'), 'the task\'s own change');
    await gitOrThrow(checkout.root, ['add', '-A']);
    await gitOrThrow(checkout.root, ['commit', '-q', '-m', 'task work']);
    await expect(core.openPr(handle, 'main', { title: 'Own change' })).resolves.toHaveLength(1);
    await core.destroyWorld(handle);
  });

  it('skips a checkout GitHub reports has no commits between its branch and the target', async () => {
    const gh = fakeGithub();
    const fetcher = gh.options.fetch;
    gh.options.fetch = (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'POST' && /\/pulls$/.test(new URL(String(url)).pathname))
        return Response.json({ message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom',
          message: 'No commits between main and karmax/task_pr_github_empty' }] }, { status: 422 });
      return fetcher(url, init);
    }) as typeof fetch;
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('github-empty');
    const handle = await core.createWorld({
      taskId: 'task_pr_github_empty', repo, base: 'main', target: 'main', kind: 'worktree',
    });
    const checkout = handle.repos![0]!;
    fs.writeFileSync(path.join(checkout.root, 'work.txt'), 'already landed upstream');
    await gitOrThrow(checkout.root, ['add', '-A']);
    await gitOrThrow(checkout.root, ['commit', '-q', '-m', 'work GitHub already has']);

    await expect(core.openPr(handle, 'main', { title: 'Empty on GitHub' })).resolves.toEqual([]);
    expect((await core.store.eventsSince(handle.id, 0)).filter((event) => event.type === 'pr.skipped'))
      .toEqual([expect.objectContaining({ payload: expect.objectContaining({ repo: checkout.name }) })]);
    await core.destroyWorld(handle);
  });

  it('compares against the recorded base when a dynamically enrolled checkout has no target refs', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('bundle-only-target');
    const handle = await core.createWorld({
      taskId: 'task_pr_bundle_only_target', repo, base: 'main', target: 'main', kind: 'worktree',
    });
    const checkout = handle.repos![0]!;
    checkout.baseSha = (await gitOrThrow(checkout.root, ['rev-parse', 'main'])).trim();
    expect((await git(checkout.root, ['rev-parse', '--verify', 'release'])).code).not.toBe(0);
    expect((await git(checkout.root, ['rev-parse', '--verify', 'refs/remotes/origin/release'])).code).not.toBe(0);

    await expect(core.openPr(handle, 'release', { title: 'Unchanged bundle checkout' })).resolves.toEqual([]);
    expect(gh.prs).toHaveLength(0);

    await fs.promises.writeFile(path.join(checkout.root, 'bundle.txt'), 'changed');
    await git(checkout.root, ['add', '-A']);
    await git(checkout.root, ['commit', '-q', '-m', 'bundle-only world work']);

    await expect(core.openPr(handle, 'release', { title: 'Bundle-only target' })).resolves.toHaveLength(1);
    expect(gh.prs[0].base.ref).toBe('release');
    await core.destroyWorld(handle);
  });

  it('uses one connected GitHub account for user-attributed PRs and App-authenticated pushes', async () => {
    const gh = fakeGithub();
    const repo = await repoWithGithubOrigin('connected');
    const userTokenCalls: Array<boolean | undefined> = [];
    const transport: string[] = [];
    const core = await coreFor(gh, {
      status(userId: string) {
        expect(userId).toBe('jane');
        return { configured: true, oauthConfigured: true, userAuthorized: true };
      },
      async userAccessToken(userId: string, options?: { forceRefresh?: boolean }) {
        expect(userId).toBe('jane');
        userTokenCalls.push(options?.forceRefresh);
        return 'connected-user-token';
      },
      async brokerCredentials(repository: { name: string }) {
        transport.push(repository.name);
        return { httpsToken: 'installation-token', env: { GH_TOKEN: 'installation-token' } };
      },
      async repositoryCloneToken() { return 'clone-token'; },
    });
    (await core.store.claimPersonalOrganization('jane'));
    const project = (await core.store.createProject('Connected', { repos: [repo] }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: '77', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Connected PR', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'jane' } }));

    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repo,
      base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.workdir ?? handle.root, 'connected.txt'), 'x');
    await git(handle.workdir ?? handle.root, ['add', '-A']);
    await git(handle.workdir ?? handle.root, ['commit', '-q', '-m', 'connected work']);

    await expect(core.openPr(handle, 'main', { title: 'Connected PR' })).resolves.toHaveLength(1);
    expect(gh.tokens).toContain('Bearer connected-user-token');
    expect(userTokenCalls).toContain(undefined);
    expect(transport).toContain('widgets');
    expect((await git(path.join(tmp, 'connected-origin.git'), ['rev-parse', '--verify', handle.branch])).code).toBe(0);
    await expect(core.finalizeMergeActivity(handle, 'main')).resolves.toMatchObject({ merged: true });
    const targetPush = await core.pushTarget(handle, 'main');
    expect(targetPush.pushed).toContain('connected');
    expect(transport.filter((name) => name === 'widgets')).toHaveLength(2);
    expect((await git(path.join(tmp, 'connected-origin.git'), ['show', 'main:connected.txt'])).stdout).toBe('x');
    await core.destroyWorld(handle);
  });

  it('stops for the project\'s maintainers with how to grant write access when GitHub refuses the push', async () => {
    // tavya-error 40d814688b2054c8: GitHub's answer to a credential without
    // Contents: write reached people as raw git output.
    const http = await import('node:http');
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Write access to repository not granted.\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const gh = fakeGithub();
      const repo = await repoWithGithubOrigin('refused');
      await gitOrThrow(repo, ['config', 'remote.origin.pushurl', `http://127.0.0.1:${port}/acme/widgets.git`]);
      const guidance = vi.fn(async () => 'Approve the updated App permission at https://github.com/settings/installations/42, then retry the task.');
      const core = await coreFor(gh, {
        status() { return { configured: true, oauthConfigured: true, userAuthorized: true }; },
        async userAccessToken() { return 'connected-user-token'; },
        async brokerCredentials() { return { env: { GIT_ALLOW_PROTOCOL: 'file:http' } }; },
        async repositoryCloneToken() { return 'clone-token'; },
        writePermissionGuidance: guidance,
      });
      (await core.store.claimPersonalOrganization('jane'));
      const project = (await core.store.createProject('Refused', { repos: [repo] }));
      const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
        installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
      const enrolled = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
        providerId: '77', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main', private: true,
        gitConnectionId: connection.id }));
      (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
      const task = (await core.store.createTask({ projectId: project.id, title: 'Refused PR', workflow: 'software-dev',
        workflowVersion: '1.0.0', params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'jane' } }));
      const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repo,
        base: 'main', target: 'main', kind: 'worktree' });
      await fs.promises.writeFile(path.join(handle.workdir ?? handle.root, 'refused.txt'), 'x');
      await git(handle.workdir ?? handle.root, ['add', '-A']);
      await git(handle.workdir ?? handle.root, ['commit', '-q', '-m', 'refused work']);

      const failure = await core.openPr(handle, 'main', { title: 'Refused PR' }).then(() => undefined, (error) => error);
      expect(failure).toMatchObject({ type: 'repository-access', nonRetryable: true });
      expect(failure.message).toMatch(/^GitHub refused to let tavya write to acme\/widgets\. Approve the updated App permission at https:\/\/github\.com\/settings\/installations\/42/);
      expect(failure.message).toContain('GitHub said: Write access to repository not granted.');
      expect(guidance).toHaveBeenCalledWith(expect.objectContaining({ name: 'widgets' }));
      await core.destroyWorld(handle);
    } finally { server.close(); }
  });

  it('identifies a genuinely missing human GitHub PR connection before transport', async () => {
    const gh = fakeGithub();
    const repo = await repoWithGithubOrigin('missing-human');
    const transport = vi.fn(async () => ({ env: {} }));
    const core = await coreFor(gh, {
      status: () => ({ configured: true, oauthConfigured: true, userAuthorized: false,
        lastAuthorizationFailure: {
          code: 'refresh_rejected',
          summary: 'GitHub rejected the refresh token (bad_refresh_token). Reconnect GitHub.',
          occurredAt: Date.parse('2026-08-17T06:30:00.000Z'),
          disconnected: true,
          providerError: 'bad_refresh_token',
        } }),
      activeUserAccountId: () => undefined,
      repositoryCloneToken: async () => 'clone-token',
      brokerCredentials: transport,
    });
    (await core.store.claimPersonalOrganization('jane'));
    const project = (await core.store.createProject('Missing human identity', { repos: [repo] }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const enrolled = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: '77', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: enrolled.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Missing identity', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'jane' } }));
    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repo,
      base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.workdir ?? handle.root, 'change.txt'), 'x');
    await git(handle.workdir ?? handle.root, ['add', '-A']);
    await git(handle.workdir ?? handle.root, ['commit', '-q', '-m', 'change']);

    await expect(core.openPr(handle, 'main', {})).rejects.toThrow(
      /^Your GitHub connection needs to be renewed\. Reconnect GitHub on your profile, then press Retry\. .*bad_refresh_token.*2026-08-17T06:30:00\.000Z.*not a branch-history conflict/i,
    );
    expect(transport).not.toHaveBeenCalled();
    await core.destroyWorld(handle);
  });

  it('uses the connected account for a configured local origin without a project attachment', async () => {
    const gh = fakeGithub();
    const repo = await repoWithGithubOrigin('connected-local');
    const core = await coreFor(gh, {
      status() { return { configured: true, oauthConfigured: true, userAuthorized: true }; },
      activeUserAccountId() { return '77'; },
      async userAccessToken(userId: string, options?: { accountId?: string }) {
        expect(userId).toBe('jane');
        expect(options?.accountId).toBe('77');
        return 'connected-local-user-token';
      },
      async brokerCredentials() {
        return { httpsToken: 'installation-token', env: { GH_TOKEN: 'installation-token' } };
      },
    });
    (await core.store.claimPersonalOrganization('jane'));
    const project = (await core.store.createProject('Connected local', { repos: [repo] }));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: '77', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));
    expect((await core.store.listProjectRepositories(project.id))).toHaveLength(0);
    const task = (await core.store.createTask({ projectId: project.id, title: 'Connected local PR', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'jane' } }));

    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repo,
      base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.workdir ?? handle.root, 'connected-local.txt'), 'x');
    await git(handle.workdir ?? handle.root, ['add', '-A']);
    await git(handle.workdir ?? handle.root, ['commit', '-q', '-m', 'connected local work']);

    await expect(core.openPr(handle, 'main', { title: 'Connected local PR' })).resolves.toHaveLength(1);
    expect(gh.tokens).toContain('Bearer connected-local-user-token');
    await core.destroyWorld(handle);
  });

  it('opens PRs only for changed checkouts and skips an unchanged companion wiki', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const app = await repoWithGithubOrigin('changed-app');
    const wiki = await repoWithGithubOrigin('unchanged-wiki', 'acme/project-wiki');
    const handle = await core.createWorld({
      taskId: 'task_pr_changed_only',
      repos: [app, wiki],
      base: 'main',
      target: 'main',
      kind: 'worktree',
    });
    const appCheckout = handle.repos![0]!;
    const wikiCheckout = handle.repos![1]!;
    await fs.promises.writeFile(path.join(appCheckout.root, 'feature.txt'), 'changed');
    await git(appCheckout.root, ['add', '-A']);
    await git(appCheckout.root, ['commit', '-q', '-m', 'change app only']);

    const opened = await core.openPr(handle, 'main', { title: 'App-only change' });

    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ repo: appCheckout.name, slug: SLUG });
    expect(gh.prs).toHaveLength(1);
    expect(gh.prs[0].repo).toBe(SLUG);
    expect(gh.prs[0].title).toBe('App-only change');
    expect((await git(path.join(tmp, 'changed-app-origin.git'), ['rev-parse', '--verify', appCheckout.branch])).code).toBe(0);
    // The unchanged companion branch is not published merely because it shares
    // the task world; it has no proposal and therefore no PR.
    expect((await git(path.join(tmp, 'unchanged-wiki-origin.git'), ['rev-parse', '--verify', wikiCheckout.branch])).code).not.toBe(0);
    await core.destroyWorld(handle);
  });

  /** legibench3#27: a task attached a companion repository it had created to
   * its project for a moment, then detached it. Its world kept the checkout
   * (with no commits of the task's own), and landing asked GitHub for an
   * identity on it before noticing there was nothing to propose. */
  async function companionWorld(name: string, catalogued = true) {
    const gh = fakeGithub();
    const app = await repoWithGithubOrigin(`${name}-app`);
    const companion = await repoWithGithubOrigin(`${name}-companion`, 'acme/companion');
    const core = await coreFor(gh, {
      status() { return { configured: true, oauthConfigured: true, userAuthorized: true }; },
      activeUserAccountId() { return '77'; },
      async userAccessToken() { return 'connected-user-token'; },
      async brokerCredentials() { return { httpsToken: 'installation-token', env: { GH_TOKEN: 'installation-token' } }; },
      async repositoryCloneToken() { return 'clone-token'; },
    });
    // An organization of its own never borrows the host's GitHub login, so a
    // repository the project does not have has no identity at all.
    const organization = (await core.store.createOrganization({ name: `Acme ${name}` }));
    (await core.store.setOrganizationMembership(organization.id, 'jane', 'owner'));
    const project = (await core.store.createProject(`Companion ${name}`, { repos: [app] }, organization.id));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const widgets = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: '77', owner: 'acme', name: 'widgets', sshUrl: REMOTE, defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));
    const companionRepository = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      providerId: '78', owner: 'acme', name: 'companion', sshUrl: 'git@github.com:acme/companion.git', defaultBranch: 'main',
      private: true, gitConnectionId: connection.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: companionRepository.id }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: widgets.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Companion', workflow: 'software-dev',
      workflowVersion: '1.26.0', params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'jane' } }));
    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repos: [app, companion],
      base: 'main', target: 'main', kind: 'worktree' });
    // The companion was enrolled from its network source while attached …
    handle.repos![1]!.source = companionRepository.sshUrl;
    const durable = (await core.store.updateWorldCheckouts((await core.store.currentWorld(task.id))!, () => handle.repos!)) as typeof handle;
    // … and detached again before the task landed (or, uncatalogued, it is a
    // repository tavya has no identity for at all).
    (await core.store.detachProjectRepository(project.id, companionRepository.id));
    if (!catalogued) (await core.store.db.prepare('DELETE FROM repositories WHERE id=?').run(companionRepository.id));
    const appCheckout = durable.repos![0]!;
    await fs.promises.writeFile(path.join(appCheckout.root, 'paper.txt'), 'authors');
    await git(appCheckout.root, ['add', '-A']);
    await git(appCheckout.root, ['commit', '-q', '-m', 'paper change']);
    return { gh, core, task, handle: durable, appCheckout, companionCheckout: durable.repos![1]! };
  }

  it('opens the changed checkout\'s PR without an identity for a checkout with nothing to propose (legibench3#27)', async () => {
    const { gh, core, task, handle, companionCheckout } = await companionWorld('identity', false);
    const opened = await core.openPr(handle, 'main', { title: 'Paper' });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ slug: SLUG });
    expect(gh.prs.map((pr) => pr.repo)).toEqual([SLUG]);
    expect((await git(path.join(tmp, 'identity-companion-origin.git'), ['rev-parse', '--verify', companionCheckout.branch])).code).not.toBe(0);
    expect((await core.store.eventsOfType(task.id, 'pr.skipped')).map((event: any) => event.payload.repo))
      .toContain(companionCheckout.name);
    await core.destroyWorld(handle);
  });

  it('stops counting a checkout whose repository was removed from the project\'s sources', async () => {
    const { core, task, handle, companionCheckout } = await companionWorld('retired');
    await fs.promises.writeFile(path.join(companionCheckout.root, 'stray.txt'), 'x');
    await git(companionCheckout.root, ['add', '-A']);
    await git(companionCheckout.root, ['commit', '-q', '-m', 'unpublished companion work']);

    await expect(core.openPr(handle, 'main', { title: 'Paper' })).resolves.toHaveLength(1);
    const current = (await core.store.currentWorld(task.id))!;
    expect(current.repos!.filter((repo) => repo.role !== 'project-wiki').map((repo) => repo.name)).toEqual([handle.repos![0]!.name]);
    // Its files stay in the world; it is only no longer a task repository.
    expect(fs.existsSync(path.join(companionCheckout.root, 'stray.txt'))).toBe(true);
    const retired = (await core.store.eventsOfType(task.id, 'world.repository-retired'));
    expect(retired).toHaveLength(1);
    expect(retired[0]!.payload).toMatchObject({ repo: companionCheckout.name, source: 'git@github.com:acme/companion.git', commits: 1 });
    expect((await core.store.eventsOfType(task.id, 'pr.opened'))).toHaveLength(1);
    await core.destroyWorld(handle);
  });

  it('pushes a cloud PR for a configured local checkout when only its companion wiki is App-enrolled', async () => {
    const gh = fakeGithub();
    const app = await repoWithGithubOrigin('local-app');
    await gitOrThrow(app, ['config', '--unset-all', `url.${path.join(tmp, 'local-app-origin.git')}.insteadOf`]);
    const content = path.join(tmp, 'content');
    const wikiRemote = 'git@github.com:acme/project-wiki.git';
    const wikiOrigin = path.join(tmp, 'wiki-origin.git');
    const credentialRequests: string[] = [];
    const core = await remoteCoreFor(gh, {
      async repositoryCloneToken() { return 'clone-token'; },
      async brokerCredentials(repository: { name: string }) {
        credentialRequests.push(repository.name);
        return { env: {} };
      },
    }, content);
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Local source', { repos: [app], worldProvider: 'fake-remote' }));
    const wikiRoot = ensureProjectWikiRepository(content, project.id);
    await gitOrThrow(tmp, ['init', '-q', '--bare', '-b', 'main', wikiOrigin]);
    await gitOrThrow(wikiRoot, ['remote', 'add', 'origin', wikiRemote]);
    await gitOrThrow(wikiRoot, ['config', `url.${wikiOrigin}.insteadOf`, wikiRemote]);
    await gitOrThrow(wikiRoot, ['push', '-q', 'origin', 'main']);
    await gitOrThrow(wikiRoot, ['config', '--unset-all', `url.${wikiOrigin}.insteadOf`]);
    const wiki = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      owner: 'acme', name: 'project-wiki', sshUrl: wikiRemote, defaultBranch: 'main', private: true }));
    (await core.store.setProjectWikiRepository(project.id, wiki.id));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Cloud PR', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'work' } }));
    const handle = await core.createWorld({ taskId: task.id, repo: app, base: 'main', target: 'main', kind: 'fake-remote' });
    for (const [index, repo] of handle.repos!.entries()) {
      await fs.promises.writeFile(path.join(repo.root, `change-${index}.txt`), 'x');
      await git(repo.root, ['add', '-A']);
      await git(repo.root, ['commit', '-q', '-m', 'work']);
    }

    const prior = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GIT_CONFIG_')));
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${path.join(tmp, 'local-app-origin.git')}.insteadOf`, GIT_CONFIG_VALUE_0: REMOTE,
      GIT_CONFIG_KEY_1: `url.${wikiOrigin}.insteadOf`, GIT_CONFIG_VALUE_1: wikiRemote,
    });
    try {
      await expect(core.openPr(handle, 'main', { title: 'Cloud PR' })).resolves.toHaveLength(2);
      expect((await git(path.join(tmp, 'local-app-origin.git'), ['rev-parse', '--verify', handle.branch])).code).toBe(0);
      expect((await git(wikiOrigin, ['rev-parse', '--verify', handle.branch])).code).toBe(0);
      expect(credentialRequests).toEqual(['project-wiki']);
    } finally {
      for (const key of Object.keys(process.env).filter((key) => key.startsWith('GIT_CONFIG_'))) delete process.env[key];
      Object.assign(process.env, prior);
      await core.destroyWorld(handle);
    }
  });

  it('syncs a fork with its upstream before a world branches off it', async () => {
    const gh = fakeGithub();
    const app = await repoWithGithubOrigin('fork-sync', 'jane/widgets');
    await gitOrThrow(app, ['config', '--unset-all', `url.${path.join(tmp, 'fork-sync-origin.git')}.insteadOf`]);
    const syncs: Array<{ repository: string; branch: string }> = [];
    const core = await remoteCoreFor(gh, {
      async repositoryCloneToken() { return 'clone-token'; },
      async brokerCredentials() { return { env: {} }; },
      async syncFork(repository: { owner: string; name: string }, branch: string) {
        syncs.push({ repository: `${repository.owner}/${repository.name}`, branch });
        return { synced: false, detail: 'GitHub API 409: There are merge conflicts' };
      },
    }, path.join(tmp, 'content'));
    (await core.store.claimPersonalOrganization('jane'));
    const project = (await core.store.createProject('Fork', { repos: [app], worldProvider: 'fake-remote' }));
    const wikiRoot = ensureProjectWikiRepository(path.join(tmp, 'content'), project.id);
    const wikiRemote = 'git@github.com:jane/project-wiki.git';
    await gitOrThrow(wikiRoot, ['remote', 'add', 'origin', wikiRemote]);
    const wiki = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      owner: 'jane', name: 'project-wiki', sshUrl: wikiRemote, defaultBranch: 'main', private: true }));
    (await core.store.setProjectWikiRepository(project.id, wiki.id));
    const fork = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '7',
      owner: 'jane', name: 'widgets', sshUrl: 'git@github.com:jane/widgets.git', defaultBranch: 'main', private: false,
      upstream: { owner: 'acme', name: 'widgets', defaultBranch: 'main', private: false } }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: fork.id }));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Fork work', workflow: 'software-dev',
      workflowVersion: '1.28.0', params: { prompt: 'work' } }));
    const handle = await core.createWorld({ taskId: task.id, projectId: project.id, repo: app, base: 'main', target: 'main', kind: 'fake-remote' });
    try {
      expect(syncs).toEqual([{ repository: 'jane/widgets', branch: 'main' }]);
      // A fork that cannot be synced keeps its branch; the world still starts.
      expect((await core.store.eventsOfTypes(task.id, ['repository.fork-synced']))[0]?.payload)
        .toMatchObject({ repository: 'jane/widgets', upstream: 'acme/widgets', branch: 'main', synced: false });
    } finally {
      await core.destroyWorld(handle);
    }
  });

  it('stops a fork of a private repository at Setup with how to fix it, unless the person saved a token', async () => {
    const gh = fakeGithub();
    const app = await repoWithGithubOrigin('private-fork', 'jane/secret');
    await gitOrThrow(app, ['config', '--unset-all', `url.${path.join(tmp, 'private-fork-origin.git')}.insteadOf`]);
    const syncs: string[] = [];
    const content = path.join(tmp, 'private-content');
    const core = await remoteCoreFor(gh, {
      async repositoryCloneToken() { return 'clone-token'; },
      async brokerCredentials() { return { env: {} }; },
      async activeUserAccountId() { return '7'; },
      async syncFork(repository: { name: string }) { syncs.push(repository.name); return { synced: true, detail: 'ok' }; },
    }, content);
    (await core.store.claimPersonalOrganization('jane'));
    const project = (await core.store.createProject('Private fork', { repos: [app], worldProvider: 'fake-remote' }));
    const wikiRoot = ensureProjectWikiRepository(content, project.id);
    const wikiRemote = 'git@github.com:jane/private-wiki.git';
    await gitOrThrow(wikiRoot, ['remote', 'add', 'origin', wikiRemote]);
    const wiki = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github',
      owner: 'jane', name: 'private-wiki', sshUrl: wikiRemote, defaultBranch: 'main', private: true }));
    (await core.store.setProjectWikiRepository(project.id, wiki.id));
    const fork = (await core.store.upsertRepository({ organizationId: project.organizationId!, provider: 'github', providerId: '9',
      owner: 'jane', name: 'secret', sshUrl: 'git@github.com:jane/secret.git', defaultBranch: 'main', private: true,
      upstream: { owner: 'acme', name: 'secret', defaultBranch: 'main', private: true } }));
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: fork.id }));
    const start = async () => {
      const task = (await core.store.createTask({ projectId: project.id, title: 'Private fork work', workflow: 'software-dev',
        workflowVersion: '1.28.0', params: { prompt: 'work' }, createdBy: { kind: 'user', userId: 'jane' } }));
      return core.createWorld({ taskId: task.id, projectId: project.id, repo: app, base: 'main', target: 'main', kind: 'fake-remote' });
    };
    const refused = await start().then(() => undefined, (error) => error);
    expect(refused).toMatchObject({ type: 'repository-access', nonRetryable: true });
    expect(refused.message).toMatch(/acme\/secret is private/);
    expect(refused.message).toMatch(/install the tavya GitHub App on acme\/secret/);
    expect(refused.message).toMatch(/token with the repo scope on your profile \(GitHub → Token\)/);
    expect(syncs).toEqual([]);

    const profiles = new GitProfiles(core.store, broker, path.join(tmp, 'state'), userGitScope('jane'));
    (await profiles.saveGithubIdentity({ id: '7', login: 'jane' }));
    (await profiles.saveGithubToken('7', 'ghp_personal'));
    const handle = await start();
    try {
      expect(syncs).toEqual(['secret']);
    } finally {
      await core.destroyWorld(handle);
    }
  });

  it('fails loudly when the policy asks for a PR and no repo has a GitHub origin', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = path.join(tmp, 'local');
    fs.mkdirSync(repo, { recursive: true });
    await gitOrThrow(repo, ['init', '-q', '-b', 'main']);
    await ensureIdentity(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'init']);
    const handle = await core.createWorld({ taskId: 'task_pr2', repo, base: 'main', target: 'main', kind: 'worktree' });
    // It says what to change, and where: Remote policy in Project settings → Task defaults.
    await expect(core.openPr(handle, 'main', {})).rejects.toThrow(
      /none of this task's repositories is on GitHub\. In Project settings → Task defaults, set Remote policy to "Push after merging".*press Retry/);
    await core.destroyWorld(handle);
  });

  /** Historical workflow pins can reach PR before their Merge agent has prepared
   *  a dirty branch. An empty proposal is not a PR-stage failure: skipping it lets
   *  that already-recorded workflow continue to Merge, whose dirty-worktree guard
   *  sends the work to the Merge agent instead of losing it. */
  it('skips an empty proposal so a historical workflow can continue to Merge', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('empty');
    const handle = await core.createWorld({ taskId: 'task_pr4', repo, base: 'main', target: 'main', kind: 'worktree' });
    // The agent wrote a file but never committed it — exactly the dirty-worktree case.
    await fs.promises.writeFile(path.join(handle.root, 'uncommitted.txt'), 'x');

    await expect(core.openPr(handle, 'main', {})).resolves.toEqual([]);
    expect(gh.prs).toHaveLength(0);
    // Neither a pointless GitHub request nor an empty remote branch is created.
    expect(gh.calls.filter((c) => c.startsWith('POST'))).toHaveLength(0);
    expect((await git(path.join(tmp, 'empty-origin.git'), ['rev-parse', '--verify', handle.branch])).code).not.toBe(0);
    // openPr is read-only in this case; Merge still sees the work it must classify.
    expect(fs.readFileSync(path.join(handle.root, 'uncommitted.txt'), 'utf8')).toBe('x');
    await core.destroyWorld(handle);
  });

  it('fails with an actionable message when no GitHub credential can act', async () => {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    // An organization other than the migrated personal one never borrows the
    // host's login (PLAN-git-config §2.3), so with no profile there is no token.
    const org = (await core.store.createOrganization({ name: 'Acme' }));
    const project = (await core.store.createProject('Org project', {}, org.id));
    const repo = await repoWithGithubOrigin('nocred');
    const handle = await core.createWorld({ taskId: 'task_pr3', projectId: project.id, repo,
      base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.workdir ?? handle.root, 'change.txt'), 'x');
    await git(handle.workdir ?? handle.root, ['add', '-A']);
    await git(handle.workdir ?? handle.root, ['commit', '-q', '-m', 'change']);
    await expect(core.openPr(handle, 'main', {})).rejects.toThrow(/GitHub identity\/authorization is missing for acme\/widgets.*not a branch-history conflict/i);
    await core.destroyWorld(handle);
  });
});

describe('PR lifecycle after the merge', () => {
  const ref = (over: Partial<TaskPullRequest> = {}): TaskPullRequest =>
    ({ repo: 'svc', slug: SLUG, number: 1, url: `https://github.com/${SLUG}/pull/1`, state: 'open', ...over });

  async function withOpenPr() {
    const gh = fakeGithub();
    const core = await coreFor(gh);
    const repo = await repoWithGithubOrigin('svc');
    const handle = await core.createWorld({ taskId: 'task_fin', repo, base: 'main', target: 'main', kind: 'worktree' });
    await fs.promises.writeFile(path.join(handle.root, 'f.txt'), 'x');
    await git(handle.root, ['add', '-A']);
    await git(handle.root, ['commit', '-q', '-m', 'work']);
    const prs = await core.openPr(handle, 'main', { title: 'T', summary: 'S' });
    return { gh, core, handle, prs };
  }

  it('RT-20 does not repeat finalization comments when the activity retries', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    try {
      const outcome = { target: 'main', sha: 'abc1234', pushed: ['svc'] };
      await core.finalizePrs(handle, prs, outcome);
      await core.finalizePrs(handle, prs, outcome);
      expect(gh.comments).toHaveLength(1);
    } finally { await core.destroyWorld(handle); }
  });

  it('RT-20 finds the accepted cancellation comment after its acknowledgement is lost', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    const original = GithubPrApi.prototype.comment;
    const comment = vi.spyOn(GithubPrApi.prototype, 'comment').mockImplementationOnce(async function(this: GithubPrApi, slug, number, body) {
      await original.call(this, slug, number, body);
      throw new Error('connection lost after comment');
    });
    try {
      await core.closePrs(handle, prs, 'cancelled');
      expect(gh.prs[0].state).toBe('open');
      await core.closePrs(handle, prs, 'cancelled');
      expect(gh.prs[0].state).toBe('closed');
      expect(gh.comments).toHaveLength(1);
    } finally { comment.mockRestore(); await core.destroyWorld(handle); }
  });

  it('records a PR GitHub already merged, and comments the tavya outcome', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    gh.prs[0].state = 'closed';
    gh.prs[0].merged_at = '2026-01-01T00:00:00Z';
    const settled = await core.finalizePrs(handle, prs, { target: 'main', sha: 'abc1234', pushed: ['svc'] });
    expect(settled[0]).toMatchObject({ number: 1, state: 'closed', merged: true });
    expect(gh.comments[0]!.body).toContain('Merged into `main` by tavya');
    expect(gh.comments[0]!.body).toContain('abc1234');
    await core.destroyWorld(handle);
  });

  it('closes a PR left open although the target was pushed', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    const settled = await core.finalizePrs(handle, prs, { target: 'main', sha: 'def5678', pushed: ['svc'] });
    expect(gh.prs[0].state).toBe('closed');
    expect(settled[0]!.state).toBe('closed');
    expect(gh.comments[0]!.body).toContain('Closing');
    await core.destroyWorld(handle);
  });

  /** Observed against real GitHub: the merge commit reaches the base branch, but
   *  GitHub has not finished marking the PR `merged` when karmax first reads it —
   *  and it does so moments later. The audit comment must describe the state the
   *  PR actually settled in, not the one karmax raced past. */
  it('reports the merge GitHub records only after the outcome is decided', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    let reads = 0;
    const lagging = await coreFor({ ...gh, options: { apiBase: 'https://api.github.test',
      fetch: (async (url: string, init: RequestInit = {}) => {
        const isRead = (init.method ?? 'GET') === 'GET' && /\/pulls\/\d+$/.test(new URL(String(url)).pathname);
        // GitHub notices the merge right after karmax's first look.
        if (isRead && reads++ === 1) { gh.prs[0].state = 'closed'; gh.prs[0].merged_at = '2026-01-01T00:00:00Z'; }
        return gh.fetcher(url as any, init);
      }) as unknown as typeof fetch } });
    const settled = await lagging.finalizePrs(handle, prs, { target: 'main', sha: 'cafe123', pushed: ['svc'] });
    expect(settled[0]).toMatchObject({ state: 'closed', merged: true });
    expect(gh.comments[0]!.body).toContain('Merged into `main` by tavya');
    expect(gh.comments[0]!.body).toContain('cafe123');
    expect(gh.comments[0]!.body).not.toContain('Closing');
    await core.destroyWorld(handle);
  });

  it('leaves the PR open, and says why, when the target never reached origin', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    const settled = await core.finalizePrs(handle, prs, { target: 'main', sha: 'aaa', pushed: [] });
    expect(gh.prs[0].state).toBe('open');
    expect(settled[0]!.state).toBe('open');
    expect(gh.comments[0]!.body).toContain('could not push');
    await core.destroyWorld(handle);
  });

  it('never fails the task when GitHub is unreachable', async () => {
    const gh = fakeGithub();
    const core = await coreFor({ ...gh, options: { apiBase: 'https://api.github.test',
      fetch: (async () => { throw new Error('network down'); }) as unknown as typeof fetch } });
    const handle = await core.createWorld({ taskId: 'task_down', repo: await repoWithGithubOrigin('svc'),
      base: 'main', target: 'main', kind: 'worktree' });
    await expect(core.finalizePrs(handle, [ref()], { target: 'main', pushed: ['svc'] })).resolves.toEqual([ref()]);
    await expect(core.closePrs(handle, [ref()], 'cancelled')).resolves.toEqual([ref()]);
    await core.destroyWorld(handle);
  });

  it('closes the still-open PR when the task is cancelled', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    const settled = await core.closePrs(handle, prs, 'The tavya task for this branch was cancelled; closing the pull request.');
    expect(gh.prs[0].state).toBe('closed');
    expect(settled[0]).toMatchObject({ state: 'closed', merged: false });
    expect(gh.comments[0]!.body).toContain('cancelled');
    // A second cancel pass is a no-op: the PR is already closed.
    await core.closePrs(handle, prs, 'again');
    expect(gh.comments).toHaveLength(1);
    await core.destroyWorld(handle);
  });

  it('reports a manually merged PR as merged instead of merely closed during cancellation', async () => {
    const { gh, core, handle, prs } = await withOpenPr();
    gh.prs[0].state = 'closed';
    gh.prs[0].merged_at = '2026-08-10T00:00:00Z';

    const settled = await core.closePrs(handle, prs, 'cancelled');

    expect(settled[0]).toMatchObject({ state: 'closed', merged: true });
    expect(gh.comments).toHaveLength(0);
    await core.destroyWorld(handle);
  });
});

describe('GitHub PR state → task view', () => {
  const pr = { repo: 'app', slug: SLUG, number: 85, url: `https://github.com/${SLUG}/pull/85`,
    state: 'open' as const };
  const view = { taskId: 'task_24', title: 'Work', workflow: 'software-dev', stage: 'review' as const,
    status: 'waiting' as const, messages: [], actions: [], state: {}, updatedAt: 1,
    pr, prs: [pr], checkouts: [{ name: 'app', branch: 'tavya/task_24', base: 'main', pr }] };

  it('reconciles every PR projection and never regresses an observed merge', () => {
    const merged = reconcilePullRequestView(view, { repo: SLUG, number: 85, state: 'closed', merged: true });
    expect(merged.pr).toMatchObject({ state: 'closed', merged: true });
    expect(merged.prs?.[0]).toMatchObject({ state: 'closed', merged: true });
    expect(merged.checkouts?.[0]?.pr).toMatchObject({ state: 'closed', merged: true });

    const delayed = reconcilePullRequestView(merged, { repo: SLUG, number: 85, state: 'open', merged: false });
    expect(delayed.pr).toMatchObject({ state: 'closed', merged: true });
  });
});

describe('PR webhooks → karmax events', () => {
  const delivery = (action: string, over: Record<string, unknown> = {}) => ({
    action,
    repository: { id: 99, full_name: SLUG },
    pull_request: { number: 7, html_url: `https://github.com/${SLUG}/pull/7`, state: 'open',
      title: 'Work', head: { ref: 'tavya/task_abc', repo: { id: 99 } }, base: { ref: 'main' }, ...over },
  });

  it('rejects fork PRs, fork checks and untrusted reviews naming a task branch', () => {
    expect(pullRequestWebhookEvent('pull_request', delivery('closed', {
      merged: true, head: { ref: 'tavya/task_abc', repo: { id: 100 } },
    }))).toBeUndefined();
    expect(pullRequestWebhookEvent('check_run', { action: 'completed', repository: { id: 99 },
      check_run: { check_suite: { head_branch: 'tavya/task_abc' },
        pull_requests: [{ head: { ref: 'tavya/task_abc', repo: { id: 100 } } }] },
    })).toBeUndefined();
    for (const association of ['NONE', 'FIRST_TIMER', 'CONTRIBUTOR', undefined]) {
      expect(pullRequestWebhookEvent('pull_request_review', { ...delivery('submitted'),
        review: { state: 'approved', author_association: association },
      })).toBeUndefined();
    }
  });

  it('maps a merged PR to github.pr.merged, correlated to its task', () => {
    const event = pullRequestWebhookEvent('pull_request',
      delivery('closed', { state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' }));
    expect(event).toMatchObject({ taskId: 'task_abc', type: 'github.pr.merged' });
    expect(event!.payload).toMatchObject({ number: 7, repo: SLUG, branch: 'tavya/task_abc', target: 'main',
      merged: true, state: 'closed', action: 'merged' });
  });

  it('distinguishes a closed-unmerged PR, reviews, and foreign branches', () => {
    expect(pullRequestWebhookEvent('pull_request', delivery('closed', { state: 'closed' }))?.type).toBe('github.pr.closed');
    expect(pullRequestWebhookEvent('pull_request', delivery('opened'))?.type).toBe('github.pr.opened');
    const review = pullRequestWebhookEvent('pull_request_review',
      { ...delivery('submitted'), review: { author_association: 'COLLABORATOR', state: 'approved', user: { login: 'ada' } } });
    expect(review).toMatchObject({ type: 'github.pr.review' });
    expect(review!.payload).toMatchObject({ review: 'approved', reviewer: 'ada' });
    // A human's own PR is not a karmax task's PR.
    expect(pullRequestWebhookEvent('pull_request',
      delivery('opened', { head: { ref: 'feature/manual' } }))).toBeUndefined();
    expect(pullRequestWebhookEvent('push', delivery('opened'))).toBeUndefined();
  });

  it('correlates a completed check run to the task branch for prompt reconciliation', () => {
    const event = pullRequestWebhookEvent('check_run', {
      action: 'completed', repository: { id: 99, full_name: SLUG }, check_run: {
        name: 'CI', status: 'completed', conclusion: 'failure', details_url: 'https://ci.test/run/1',
        check_suite: { head_branch: 'tavya/task_abc' },
        pull_requests: [{ head: { ref: 'tavya/task_abc', repo: { id: 99 } } }],
      },
    });
    expect(event).toMatchObject({ taskId: 'task_abc', type: 'github.check.completed', payload: {
      name: 'CI', conclusion: 'failure', branch: 'tavya/task_abc', repo: SLUG,
    } });
    expect(pullRequestWebhookEvent('check_run', {
      action: 'created', check_run: { check_suite: { head_branch: 'tavya/task_abc' } },
    })).toBeUndefined();
  });

  it('an event trigger matches the merged event', async () => {
    const { eventMatchesEventTrigger } = await import('../src/domain/triggers.js');
    const event = pullRequestWebhookEvent('pull_request',
      delivery('closed', { state: 'closed', merged: true }))!;
    const karmaxEvent = { taskId: event.taskId, type: event.type, ts: 1, payload: event.payload, seq: 1 };
    expect(eventMatchesEventTrigger({ kind: 'event', type: 'github.pr.merged', where: { target: 'main' } }, karmaxEvent)).toBe(true);
    expect(eventMatchesEventTrigger({ kind: 'event', type: 'github.pr.merged', where: { target: 'release' } }, karmaxEvent)).toBe(false);
  });

  /** A trigger can only be built on an event the picker offers, so the catalog
   *  is part of the feature — and a payload key it doesn't declare is a filter
   *  nobody can write. */
  it('declares every emitted PR event, and every key of its payload, in the event catalog', async () => {
    const { eventCatalog } = await import('../src/contrib/manifests.js');
    const byType = new Map(eventCatalog().map((e) => [e.type, e]));
    const emitted = [
      pullRequestWebhookEvent('pull_request', delivery('opened'))!,
      pullRequestWebhookEvent('pull_request', delivery('closed', { state: 'closed' }))!,
      pullRequestWebhookEvent('pull_request', delivery('closed', { state: 'closed', merged: true }))!,
      pullRequestWebhookEvent('pull_request_review',
        { ...delivery('submitted'), review: { author_association: 'COLLABORATOR', state: 'approved', user: { login: 'ada' } } })!,
      pullRequestWebhookEvent('check_run', {
        action: 'completed', repository: { id: 99, full_name: SLUG }, check_run: {
          name: 'CI', status: 'completed', conclusion: 'success', details_url: 'https://ci.test/run/1',
          check_suite: { head_branch: 'tavya/task_abc' },
        pull_requests: [{ head: { ref: 'tavya/task_abc', repo: { id: 99 } } }],
        },
      })!,
    ];
    for (const event of emitted) {
      const declared = byType.get(event.type);
      expect(declared, `${event.type} is not in the event catalog`).toBeDefined();
      expect(declared!.source).toBe('platform');
      for (const key of Object.keys(event.payload))
        expect(Object.keys(declared!.fields), `${event.type}.${key} is undeclared`).toContain(key);
    }
  });
});

/** Pull requests are opened as the task's creator. GitHub answers a person who
 *  cannot see a private repository with 404 (andhbhakt.com #8, video-explainers
 *  #4: `GitHub API 404 … list-pull-requests`). */
describe('Pull requests opened as a person who cannot see the repository', () => {
  const WIKI_SLUG = 'srajma/project-wiki';

  /** `manage`: the App may add collaborators to the code repository too (it
   * always may on the wiki). `github`: what the creator linked on GitHub. */
  async function setup(options: { acceptable?: boolean; invitedTo?: string; adminInOrganization?: boolean; manage?: boolean;
    github?: 'linked' | 'none' | 'broken';
    /** The creator's other GitHub account, @octo-admin, administers the code repository; no tavya role mirrors it, no wiki. */
    creatorAdmin?: boolean } = {}) {
    const gh = fakeGithub();
    const visible = new Set<string>([SLUG]);
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const slug = new URL(String(url)).pathname.match(/^\/repos\/([^/]+\/[^/]+)/)?.[1];
      // The App's installation sees every repository it is installed on.
      const app = new Headers(init.headers).get('authorization') === 'Bearer installation-token';
      if (slug && !app && !visible.has(slug)) return Response.json({ message: 'Not Found' }, { status: 404 });
      return gh.fetcher(url, init);
    }) as typeof fetch;
    const accepted: unknown[][] = [];
    const added: unknown[][] = [];
    const linked = (options.github ?? 'linked') === 'linked';
    const app = {
      status: () => ({ userAuthorized: linked, oauthConfigured: true,
        ...(options.github === 'broken' ? { lastAuthorizationFailure: { code: 'refresh_rejected',
          summary: 'GitHub rejected the refresh token (bad_refresh_token). Reconnect GitHub.',
          occurredAt: Date.parse('2026-08-17T06:30:00.000Z'), disconnected: true, providerError: 'bad_refresh_token' } } : {}) }),
      activeUserAccountId: () => linked ? 'member-account' : undefined,
      hasLinkedUserAccount: async (userId: string) => userId === 'member' ? options.github !== 'none' : true,
      listUserAccounts: async (userId: string) => userId === 'member' ? linked ? [{ id: 'member-account', login: 'octo-member', active: true },
        ...(options.creatorAdmin ? [{ id: 'member-admin', login: 'octo-admin', active: false }] : [])] : []
        : userId === 'owner' && options.adminInOrganization ? [{ id: 'owner-account', login: 'srajma', active: true }] : [],
      userAccessToken: async () => {
        if (!linked) throw new Error('GitHub is not connected');
        return 'member-token';
      },
      installationToken: async () => 'installation-token',
      brokerCredentials: async () => ({ env: {} }),
      repositoryCollaborators: async (repository: { name: string }) => repository.name !== 'project-wiki'
        ? [{ login: 'srajma', role: 'admin' }, ...(options.creatorAdmin ? [{ login: 'octo-admin', role: 'admin' }] : []),
          ...((options.manage || options.creatorAdmin) && visible.has(SLUG) ? [{ login: 'octo-member', role: 'push' }] : [])]
        : [...visible].includes(WIKI_SLUG) ? [{ login: 'octo-member', role: 'push' }] : [],
      repositoryInvitations: async () => [],
      addRepositoryCollaborator: async (...args: [{ name: string }, string, string]) => {
        const [repository] = args;
        if (repository.name === 'project-wiki') return { invitationId: 5 };
        if (!options.manage && !options.creatorAdmin) throw new Error('GitHub API 403: Resource not accessible by integration');
        added.push(args);
        return { invitationId: 6 };
      },
      acceptRepositoryInvitation: async (...args: unknown[]) => {
        accepted.push(args);
        if (options.acceptable === false) throw new Error('GitHub API 404: invitation not found');
        visible.add(args[2] === 6 ? SLUG : WIKI_SLUG);
      },
      removeRepositoryCollaborator: async () => undefined,
      acceptPendingRepositoryInvitation: async (userId: string, accountId: string, repository: { owner: string; name: string }, login: string) => {
        const slug = `${repository.owner}/${repository.name}`;
        accepted.push([userId, accountId, slug, login]);
        if (slug !== options.invitedTo) return false;
        visible.add(slug);
        return true;
      },
    };
    // No tavya role gives @octo-member the code repository: only its admins can.
    const core = await coreFor({ options: { apiBase: 'https://api.github.test', fetch: fetcher } }, app, ':memory:',
      options.creatorAdmin ? { authorization: async () => ({ capabilitiesAsync: async () => [] }) } : {});
    (await core.store.claimPersonalOrganization('owner'));
    const project = (await core.store.createProject('Wiki access'));
    (await core.store.setOrganizationMembership(project.organizationId!, 'member', 'member'));
    const connection = (await core.store.upsertGitConnection({ organizationId: project.organizationId!, provider: 'github',
      installationId: '42', accountLogin: 'srajma', accountType: 'User' }));
    const enroll = async (slug: string, providerId: string) => core.store.upsertRepository({
      organizationId: project.organizationId!, provider: 'github', providerId, owner: slug.split('/')[0]!,
      name: slug.split('/')[1]!, sshUrl: `git@github.com:${slug}.git`, defaultBranch: 'main', private: true,
      gitConnectionId: connection.id });
    (await core.store.attachProjectRepository({ projectId: project.id, repositoryId: (await enroll(SLUG, '1')).id }));
    (await core.store.setProjectWikiRepository(project.id, (await enroll(WIKI_SLUG, '2')).id));
    const task = (await core.store.createTask({ projectId: project.id, title: 'Member task', workflow: 'software-dev',
      workflowVersion: '1.21.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'member' } }));
    const branch = `tavya/${task.id}`;
    const checkout = async (name: string, slug: string, role?: string) => {
      const repo = await repoWithGithubOrigin(name, slug);
      await gitOrThrow(repo, ['checkout', '-q', '-b', branch]);
      fs.writeFileSync(path.join(repo, 'change.md'), `${name}\n`);
      await gitOrThrow(repo, ['add', '-A']);
      await gitOrThrow(repo, ['commit', '-q', '-m', 'change']);
      return { name, repo, root: repo, branch, base: 'main', target: 'main', localPath: repo, sourceAuthority: 'origin',
        ...(role ? { role } : {}) };
    };
    const repos = [await checkout('widgets', SLUG), ...(options.creatorAdmin ? [] : [await checkout('project-wiki', WIKI_SLUG, 'project-wiki')])];
    const handle = { id: task.id, kind: 'worktree', root: repos[0]!.root, workdir: repos[0]!.root, branch, base: 'main',
      repo: repos[0]!.repo, meta: { projectId: project.id }, repos } as any;
    return { core, gh, visible, accepted, added, handle, task, organizationId: project.organizationId! };
  }

  it('gives the task\'s creator access to the project wiki, then opens its pull request', async () => {
    const { core, gh, accepted, handle } = await setup();
    const opened = await core.openPr(handle, 'main', { title: 'Member task' });
    expect(opened.map((pr: TaskPullRequest) => pr.slug)).toEqual([SLUG, WIKI_SLUG]);
    expect(accepted).toEqual([['member', 'member-account', 5]]);
    expect(gh.prs.map((pr) => pr.repo)).toEqual([SLUG, WIKI_SLUG]);
  });

  it('gives the task\'s creator access to the project\'s code repository before acting as them', async () => {
    const { core, gh, visible, accepted, handle } = await setup({ manage: true });
    // Never invited by hand: GitHub would answer the pull request with 404.
    visible.delete(SLUG);
    const opened = await core.openPr(handle, 'main', { title: 'Member task' });
    expect(opened.map((pr: TaskPullRequest) => pr.slug)).toEqual([SLUG, WIKI_SLUG]);
    expect(accepted).toEqual([['member', 'member-account', 6], ['member', 'member-account', 5]]);
    expect(gh.prs.map((pr) => pr.repo)).toEqual([SLUG, WIKI_SLUG]);
    expect(gh.tokens.filter((token) => token === 'Bearer installation-token')).toEqual([]);
  });

  it('opens the pull request as the App for a creator with no GitHub account, naming them', async () => {
    const { core, gh, handle, task } = await setup({ github: 'none' });
    core.store.connectUserNames(() => [{ id: 'member', name: 'Mira Member', email: 'mira@example.com' }]);
    const opened = await core.openPr(handle, 'main', { title: 'Member task', description: 'Changed the intro.' });
    expect(opened.map((pr: TaskPullRequest) => pr.slug)).toEqual([SLUG, WIKI_SLUG]);
    expect(gh.prs.map((pr) => pr.body)).toEqual([
      expect.stringContaining('Requested in tavya by Mira Member'),
      expect.stringContaining('Requested in tavya by Mira Member'),
    ]);
    expect(gh.prs[0].body).toMatch(/^<!-- tavya:description [0-9a-f]{32} -->\nChanged the intro\./);
    expect(gh.tokens).toContain('Bearer installation-token');
    expect(gh.tokens).not.toContain('Bearer member-token');
    const events = (await core.store.eventsSince(task.id, 0)).filter((event: any) => event.type === 'pr.opened-by-app');
    expect(events.map((event: any) => event.payload)).toEqual([
      expect.objectContaining({ slug: SLUG, requestedBy: 'Mira Member', reason: expect.stringMatching(/no GitHub account/) }),
      expect.objectContaining({ slug: WIKI_SLUG, requestedBy: 'Mira Member' }),
    ]);
  });

  it('names a creator without a display name by e-mail when the App opens their pull request', async () => {
    const { core, gh, handle } = await setup({ github: 'none' });
    core.store.connectUserNames(() => [{ id: 'member', name: '', email: 'mira@example.com' }]);
    await core.openPr(handle, 'main', { title: 'Member task' });
    expect(gh.prs[0].body).toContain('Requested in tavya by mira@example.com');
  });

  it('asks a creator whose GitHub connection broke to reconnect, in plain words', async () => {
    const { core, gh, handle } = await setup({ github: 'broken' });
    await expect(core.openPr(handle, 'main', { title: 'Member task' })).rejects.toThrow(
      /^Your GitHub connection needs to be renewed\. Reconnect GitHub on your profile, then press Retry\./);
    expect(gh.prs).toEqual([]);
  });

  it('accepts the invitation a creator has not accepted yet, then opens the pull request', async () => {
    const { core, gh, visible, accepted, handle } = await setup({ invitedTo: SLUG });
    visible.delete(SLUG);
    const opened = await core.openPr(handle, 'main', { title: 'Member task' });
    expect(opened.map((pr: TaskPullRequest) => pr.slug)).toEqual([SLUG, WIKI_SLUG]);
    expect(accepted).toContainEqual(['member', 'member-account', SLUG, 'octo-member']);
    expect(gh.prs.map((pr) => pr.repo)).toEqual([SLUG, WIKI_SLUG]);
  });

  it('names the account and what to do when it cannot see a repository', async () => {
    const { core, visible, handle } = await setup({ acceptable: false });
    await expect(core.openPr(handle, 'main', { title: 'Member task' })).rejects.toMatchObject({
      type: 'github-repository-access', nonRetryable: true,
      message: `octo-member was invited to ${WIKI_SLUG} but hasn't accepted yet. Accept at https://github.com/${WIKI_SLUG}/invitations, then Retry.`,
    });

    visible.delete(SLUG);
    await expect(core.openPr(handle, 'main', { title: 'Member task' })).rejects.toMatchObject({
      type: 'github-repository-access', nonRetryable: true,
      message: `GitHub account octo-member can't see ${SLUG}. Ask an admin of ${SLUG} to add octo-member as a collaborator, then Retry.`,
    });
  });

  it('asks the repository\'s GitHub admin in the organization to give access', async () => {
    const { core, visible, handle, task } = await setup({ adminInOrganization: true });
    visible.delete(SLUG);
    await expect(core.openPr(handle, 'main', { title: 'Member task' })).rejects.toMatchObject({
      type: 'github-repository-access', nonRetryable: true,
      message: `GitHub account octo-member can't see ${SLUG}. Asked srajma to give octo-member access; the task continues once they approve.`,
    });
    const events = (await core.store.eventsSince(task.id, 0)).filter((event: any) => event.type === 'repository-access.approval-requested');
    expect(events.map((event: any) => event.payload)).toEqual([expect.objectContaining({ slug: SLUG, login: 'octo-member', recipients: ['owner'] })]);
  });

  it('opens the pull request at once when its Authorizer\'s "Approve all I hold" gives access to a repository they administer', async () => {
    const { core, gh, visible, accepted, added, handle, task, organizationId } = await setup({ creatorAdmin: true });
    visible.delete(SLUG);
    // Its creator is its Authorizer (the default), opted in; their other account administers the repository.
    await core.store.claimTaskStart(task.id, { authorizer: ['@creator'] }, 'start');
    await setPersonAutoApprove(core.store, 'member', organizationId, true);
    const opened = await core.openPr(handle, 'main', { title: 'Member task' });
    expect(opened.map((pr: TaskPullRequest) => pr.slug)).toEqual([SLUG]);
    expect(gh.prs.map((pr) => pr.repo)).toEqual([SLUG]);
    // Write access for the task's account, no more, accepted as them.
    expect(added).toEqual([[expect.objectContaining({ name: 'widgets' }), 'octo-member', 'push']]);
    expect(accepted).toContainEqual(['member', 'member-account', 6]);
    const types = (await core.store.eventsSince(task.id, 0)).map((event: any) => event.type);
    expect(types).not.toContain('repository-access.approval-requested');
    expect((await core.store.eventsSince(task.id, 0)).filter((event: any) => event.type === 'repository-access.approval-resolved')
      .map((event: any) => event.payload)).toEqual([expect.objectContaining({ action: 'approve', by: 'member', automatic: true })]);
  });

  it('without the opt-in, the same request waits for a person', async () => {
    const { core, visible, added, handle, task } = await setup({ creatorAdmin: true, adminInOrganization: true });
    visible.delete(SLUG);
    await core.store.claimTaskStart(task.id, { authorizer: ['@creator'] }, 'start');
    await expect(core.openPr(handle, 'main', { title: 'Member task' })).rejects.toMatchObject({
      type: 'github-repository-access', message: `GitHub account octo-member can't see ${SLUG}. Asked srajma to give octo-member access; the task continues once they approve.` });
    expect(added).toEqual([]);
  });

  it('withdraws what it asked the admins once the creator can see the repository', async () => {
    const { core, visible, handle, task } = await setup({ adminInOrganization: true });
    visible.delete(SLUG);
    await expect(core.openPr(handle, 'main', { title: 'Member task' })).rejects.toMatchObject({ type: 'github-repository-access' });
    expect((await core.store.listInbox('owner', (await core.store.getProject(task.projectId))!.organizationId!))
      .filter((item: any) => item.actionable)).toHaveLength(1);

    // Their invitation accepted, or access given on GitHub by hand: Retry opens the PR.
    visible.add(SLUG);
    const opened = await core.openPr(handle, 'main', { title: 'Member task' });
    expect(opened.map((pr: TaskPullRequest) => pr.slug)).toEqual([SLUG, WIKI_SLUG]);
    const resolved = (await core.store.eventsSince(task.id, 0)).filter((event: any) => event.type === 'repository-access.approval-resolved');
    expect(resolved.map((event: any) => event.payload)).toEqual([expect.objectContaining({ action: 'withdraw', reason: `octo-member can see ${SLUG} now` })]);
    expect((await core.store.listInbox('owner', (await core.store.getProject(task.projectId))!.organizationId!))
      .filter((item: any) => item.actionable)).toEqual([]);
  });
});
