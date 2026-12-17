import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { GITHUB_APP_CLIENT_SECRET_HANDLE, GitHubAppService } from '../src/integrations/github-app.js';
import { GithubApiError } from '../src/integrations/github-pr.js';
import { GitHubUnreachableError, githubRefused, mergeCapableUsers, mergePermission } from '../src/integrations/github-merge-rights.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import type { TaskPullRequest } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';

/**
 * #1006 (2026-11-19): in one `mergeGithubPrs` call the creator check refused
 * the task's own creator, and seconds later the advisory scan in the same call
 * listed that same person as able to merge both repositories. The check read
 * any failure of `GET /repos/{slug}` as "cannot merge" (`.catch(() =>
 * undefined)`), so one dropped call put the task in front of a person for
 * 16.5 h. A permission check now says no only when GitHub said no; anything
 * else retries the landing step.
 *
 * The real GitHubAppService answers here (its own retries, its error text),
 * against a fake GitHub whose `GET /repos/acme/widgets` answers are scripted.
 */
const SLUG = 'acme/widgets';

type Answer = () => Response;
const ok = (permissions: Record<string, boolean>): Answer => () => Response.json({
  role_name: permissions.push ? 'write' : 'read', permissions, allow_merge_commit: true,
});
const status = (code: number, message: string, headers: Record<string, string> = {}): Answer =>
  () => new Response(JSON.stringify({ message }), { status: code, headers: { 'content-type': 'application/json', ...headers } });
const dropped: Answer = () => { throw new TypeError('fetch failed'); };
const WRITE = ok({ pull: true, push: true });
const READ = ok({ pull: true });

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-merge-permission-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('which failed permission checks are GitHub saying no', () => {
  it.each([
    ['a 404', new Error('GitHub API 404: {"message":"Not Found"}'), true],
    ['a 403 that is not a rate limit (SSO)', new Error('GitHub API 403: {"message":"Resource protected by organization SAML enforcement."}'), true],
    ['a 401 GitHub repeats after a forced refresh', new Error('GitHub API 401: {"message":"Bad credentials"}'), true],
    ['an upstream GithubApiError 403', new GithubApiError(403, 'GitHub API 403: Resource not accessible by integration'), true],
    ['a refresh GitHub rejected', new Error('GitHub rejected the refresh token (bad_refresh_token). Reconnect GitHub. [refresh_rejected]'), true],
    ['no connected account', new Error('Connect GitHub on your profile, then try again.'), true],
    ['a 502', new Error('GitHub API 502: Bad Gateway'), false],
    ['a 429', new Error('GitHub API 429: {"message":"Too Many Requests"}'), false],
    ['a primary rate limit', new Error('GitHub API 403: {"message":"API rate limit exceeded for user ID 42."}'), false],
    ['a secondary rate limit', new GithubApiError(403, 'GitHub API 403: You have exceeded a secondary rate limit.'), false],
    ['a dropped connection', new TypeError('fetch failed'), false],
    ['a timeout', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), false],
    ['a refresh that did not complete', new Error('GitHub token refresh could not complete (http_502). The stored connection was preserved. [refresh_request_failed]'), false],
    ['a refresh race', new Error('The GitHub connection changed while its token was being refreshed. Retry.'), false],
    ['an unknown failure', new Error('database is locked'), false],
  ])('%s', (_name, error, refused) => {
    expect(githubRefused(error)).toBe(refused);
  });

  it('turns what is not a refusal into GitHubUnreachableError, a 503', async () => {
    const github = { repositoryPermission: async () => { throw new Error('GitHub API 503: unavailable'); } } as any;
    const error = await mergePermission(github, 'owner', SLUG, '42').catch((caught) => caught);
    expect(error).toBeInstanceOf(GitHubUnreachableError);
    expect(error).toMatchObject({ status: 503, slug: SLUG });
    expect(error.message).toBe('GitHub could not be reached to check merge access for acme/widgets (GitHub API 503: unavailable).');
    await expect(mergePermission({ repositoryPermission: async () => { throw new Error('GitHub API 403: Forbidden'); } } as any,
      'owner', SLUG, '42')).resolves.toBeUndefined();
  });

  it('never returns a partial list of who can merge', async () => {
    const github = {
      activeUserAccountId: async () => '1',
      repositoryPermission: async (userId: string) => {
        if (userId === 'flaky') throw new Error('GitHub API 500: oops');
        return { slug: SLUG, permission: 'write', canMerge: true, mergeMethod: 'merge' };
      },
    } as any;
    await expect(mergeCapableUsers(github, ['able', 'flaky'], [SLUG])).rejects.toBeInstanceOf(GitHubUnreachableError);
  });
});

describe.each(storeBackends)('landing when a permission check fails ($name)', ({ open }) => {
  /** A task created by `owner` (GitHub account 42) with one open pull request,
   * and the real GitHubAppService over a GitHub whose permission answers are
   * `answers`, in order (then WRITE). */
  async function landing(answers: Answer[]) {
    const queue = [...answers];
    const repoReads: number[] = [];
    const puts: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      if (url.pathname === '/login/oauth/access_token') return Response.json({ access_token: 'user-token', expires_in: 28_800 });
      if (url.pathname === '/user') return Response.json({ id: 42, login: 'owner-login' });
      if (method === 'GET' && url.pathname === `/repos/${SLUG}`) {
        repoReads.push(Date.now());
        return (queue.shift() ?? WRITE)();
      }
      if (method === 'PUT' && url.pathname.endsWith('/merge')) {
        puts.push(new Headers(init.headers).get('authorization') ?? '');
        return Response.json({ merged: true, sha: 'merge-sha', message: 'merged' });
      }
      if (method === 'POST' && url.pathname.endsWith('/reviews')) return Response.json({ id: 1 });
      if (method === 'GET' && url.pathname === `/repos/${SLUG}/pulls/7`) return Response.json({ number: 7, node_id: 'PR_node',
        html_url: 'https://github.test/acme/widgets/pull/7', state: 'open', merged: false,
        head: { ref: 'tavya/task_flaky', sha: 'reviewed-head' }, base: { ref: 'main' } });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }) as typeof fetch;

    const store = await open();
    const broker = new CredentialBroker(new Vault(path.join(tmp, 'vault')));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    // No real waiting on GitHub's retry-after or reset: the service's own retries still run.
    const githubApp = await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fetcher, sleep: async () => {} });
    await githubApp.authorizeUser('owner', 'oauth-code');

    const { WorldRegistry } = await import('../src/world/registry.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(path.join(tmp, 'worlds')));
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'), broker,
      githubPr: { apiBase: 'https://api.github.test', fetch: fetcher }, contentDir: path.join(tmp, 'content'), githubApp });

    (await store.claimPersonalOrganization('owner'));
    const project = (await store.createProject('Flaky GitHub'));
    // Whom the scan of who could merge asks (`@project`).
    (await store.setProjectMembership(project.id, { kind: 'user', userId: 'owner' }, 'owner'));
    const task = (await store.createTask({ projectId: project.id, title: 'Land me', workflow: 'software-dev',
      workflowVersion: '1.12.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } }));
    const handle = { id: task.id, kind: 'worktree', branch: 'tavya/task_flaky', base: 'main', repo: tmp, root: tmp } as any;
    const ref: TaskPullRequest = { repo: 'widgets', slug: SLUG, number: 7,
      url: 'https://github.test/acme/widgets/pull/7', state: 'open', headSha: 'reviewed-head' };
    const land = () => core.mergeGithubPrs(handle, [ref]);
    const asks = async () => (await store.eventsOfTypes(task.id, ['github.merge.authorization-required']));
    return { land, asks, repoReads, puts };
  }

  it('retries a 5xx and then merges as the creator, asking nobody', async () => {
    // Four 502s outlast the service's own three retries of a GET.
    const fivexx = status(502, 'Bad Gateway');
    const { land, asks, repoReads, puts } = await landing([fivexx, fivexx, fivexx, fivexx]);
    const first = await land();
    expect(first).toMatchObject({ status: 'retryable-error' });
    expect(first.detail).toMatch(/^GitHub could not be reached to check merge access for acme\/widgets \(GitHub API 502/);
    expect(first.detail).not.toMatch(/cannot merge/i);
    expect(first.eligibleUserIds).toBeUndefined();
    expect(repoReads).toHaveLength(4);
    expect(await asks()).toEqual([]);

    // The workflow's next poll: GitHub answers, and the creator lands it.
    await expect(land()).resolves.toMatchObject({ status: 'merged', actorUserId: 'owner' });
    expect(puts).toEqual(['Bearer user-token']);
    expect(await asks()).toEqual([]);
  });

  it('retries a dropped connection the same way', async () => {
    const { land, asks } = await landing([dropped]);
    await expect(land()).resolves.toMatchObject({ status: 'retryable-error', detail: expect.stringContaining('fetch failed') });
    await expect(land()).resolves.toMatchObject({ status: 'merged', actorUserId: 'owner' });
    expect(await asks()).toEqual([]);
  });

  it.each([
    ['a primary rate limit', status(403, 'API rate limit exceeded for user ID 42.', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' })],
    ['a secondary rate limit', status(403, 'You have exceeded a secondary rate limit.', { 'retry-after': '1' })],
    ['a 429', status(429, 'Too Many Requests', { 'retry-after': '1' })],
  ])('treats %s as retryable, not as no access', async (_name, limited) => {
    const { land, asks, puts } = await landing([limited, limited, limited, limited]);
    await expect(land()).resolves.toMatchObject({ status: 'retryable-error', detail: expect.stringMatching(/could not be reached/) });
    expect(await asks()).toEqual([]);
    expect(puts).toEqual([]);
  });

  it.each([
    ['no push permission', READ],
    ['a 404', status(404, 'Not Found')],
    ['a 403 that is not a rate limit', status(403, 'Resource protected by organization SAML enforcement.')],
  ])('asks as before when GitHub answers %s', async (_name, refusal) => {
    // The creator check and the scan both hear GitHub's no.
    const { land, asks, puts } = await landing([refusal, refusal]);
    const result = await land();
    expect(result).toMatchObject({
      status: 'needs-authorizer', eligibleUserIds: [],
      detail: expect.stringMatching(/, who this task is for, cannot merge these pull requests on GitHub\. No connected project member currently has GitHub merge access for every pull request\.$/),
    });
    expect((await asks()).map((event) => event.payload)).toEqual([{ eligibleUserIds: [], repositories: [SLUG], taskFor: 'owner' }]);
    expect(puts).toEqual([]);
  });

  it('retries when the scan of who could merge cannot reach GitHub, rather than ask the wrong people', async () => {
    const fivexx = status(503, 'Service Unavailable');
    // The creator check hears no; the scan's look at the same person fails.
    const { land, asks } = await landing([READ, fivexx, fivexx, fivexx, fivexx]);
    await expect(land()).resolves.toMatchObject({ status: 'retryable-error', detail: expect.stringMatching(/could not be reached.*503/) });
    expect(await asks()).toEqual([]);
  });
});
