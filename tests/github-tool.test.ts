import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { GithubGitAccess, recordRepositoryCreator, repositoryCreatorTask } from '../src/platform/github-git-access.js';
import { GithubRest, GithubToolError, withoutCredentials, type GithubRestApp } from '../src/platform/github-rest.js';
import { uploadPath } from '../src/agent/tools.js';
import { GitHubAppService } from '../src/integrations/github-app.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { DEVELOPER_WORKSPACE_CAPABILITIES, IRREVERSIBLE_CAPABILITIES } from '../src/platform/capabilities.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function firm(caps: string[] = ['project:read', 'task:git:publish', 'repository:read', 'github:issues:write', 'github:pulls:write', 'github:releases:write']) {
  const store = await Store.create(':memory:', { hosted: true });
  cleanups.push(() => store.close());
  const tokens = new TokenAuthority(store);
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const project = await store.createProject('App', {}, organization.id);
  const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github', installationId: '9', accountLogin: 'acme',
    accountType: 'Organization' });
  const repo = (name: string, id: string) => store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: id, owner: 'acme', name,
    sshUrl: `git@github.com:acme/${name}.git`, defaultBranch: 'main', private: true, gitConnectionId: connection.id });
  const app_ = await repo('app', '11');
  const own = await repo('own', '12');
  await store.attachProjectRepository({ projectId: project.id, repositoryId: app_.id });
  const task = await store.createTask({ projectId: project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
  await recordRepositoryCreator(store, own, task.id, `task:${task.id}`);
  const token = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:owner', projectId: project.id, ceiling: caps, grantorCaps: caps })).token;
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const made: string[] = [];
  const app: GithubRestApp = {
    repositoryCall: async (_repository, method, requestPath, body) => {
      calls.push({ method, path: requestPath, ...(body !== undefined ? { body } : {}) });
      const pull = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(requestPath);
      if (pull) {
        const heads: Record<string, { ref: string; repo: { full_name: string } | null }> = {
          8: { ref: `tavya/${task.id}`, repo: { full_name: pull[1]! } }, 9: { ref: 'tavya/task_other', repo: { full_name: pull[1]! } },
          10: { ref: 'main', repo: { full_name: pull[1]! } }, 11: { ref: 'feature', repo: { full_name: 'stranger/app' } } };
        return { status: 200, body: { number: Number(pull[2]), base: { ref: 'main', sha: 'a'.repeat(40) },
          head: { sha: 'c'.repeat(40), ...(heads[pull[2]!] ?? { ref: 'feature', repo: { full_name: pull[1]! } }) } } };
      }
      if (requestPath.endsWith('/releases/4')) return { status: 200, body: { id: 4, tag_name: 'v4' } };
      if (requestPath.endsWith('/pulls/7')) return { status: 200, body: { base: { ref: 'feature' } } };
      if (requestPath === '/repos/acme/app' && method === 'GET') return { status: 200, body: { full_name: 'acme/app', private: true,
        temp_clone_token: 'AABCDEFTEMPCLONETOKEN', parent: { full_name: 'acme/base', temp_clone_token: 'AAPARENT' } } };
      if (requestPath === '/repos/acme/app/contents/notes.txt') return { status: 200, body: { name: 'notes.txt',
        download_url: 'https://raw.githubusercontent.com/acme/app/main/notes.txt?token=AAAARAWTOKEN',
        content: `see ghs_${'x'.repeat(36)} and github_pat_${'y'.repeat(40)}` } };
      if (requestPath === '/repos/acme/app/pulls?state=all') return { status: 200, body: [{ head: { repo: { temp_clone_token: 'AAHEAD' } } }] };
      if (requestPath === '/repos/acme/trunked') return { status: 200, body: { default_branch: 'trunk' } };
      return { status: method === 'POST' ? 201 : 200, body: { ok: true, items: method === 'GET' ? [1, 2] : undefined } };
    },
    createRepository: async (connectionId, userId, input) => {
      made.push(`${connectionId}:${userId}:${input.name}:${input.visibility}`);
      return store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '99', owner: 'acme', name: input.name,
        sshUrl: `git@github.com:acme/${input.name}.git`, defaultBranch: 'main', private: input.visibility !== 'public', gitConnectionId: connection.id });
    },
    uploadReleaseAsset: async (_repository, release, name, _label, body, size) => {
      let bytes = 0;
      for await (const chunk of body as AsyncIterable<Buffer>) bytes += chunk.length;
      return { status: 201, body: { release, name, size, bytes } };
    },
  };
  const access = new GithubGitAccess({ store,
    caller: async (bearer) => { const record = await tokens.verify(bearer); return record ? { record, apiToken: bearer } : undefined; },
    check: async (bearer, capability, scope) => (await tokens.check(bearer, capability, scope)).ok,
    githubToken: async () => 'ghs' });
  const rest = new GithubRest({ store, access, app });
  const refused = async (input: { method: string; path: string; body?: unknown }, bearer = token) => {
    try { await rest.call(bearer, input); } catch (error) { if (error instanceof GithubToolError) return `${error.status} ${error.message}`; throw error; }
    return 'allowed';
  };
  return { store, tokens, organization, project, task, token, rest, calls, made, refused, own, app: app_, connection };
}

describe('the github tool', () => {
  it('reads, writes issues and pull requests of a repository the task can read, and releases of its own, with the Developer capabilities', async () => {
    const { rest, token, calls, store, task } = await firm();
    expect(await rest.call(token, { method: 'GET', path: '/repos/acme/app/issues?state=open' })).toMatchObject({ status: 200 });
    expect(await rest.call(token, { method: 'POST', path: '/repos/acme/app/issues', body: { title: 'Bug' } })).toMatchObject({ status: 201 });
    expect(await rest.call(token, { method: 'POST', path: '/repos/acme/app/pulls', body: { head: `tavya/${task.id}`, base: 'main', title: 'Fix' } }))
      .toMatchObject({ status: 201 });
    expect(await rest.call(token, { method: 'POST', path: '/repos/acme/own/releases', body: { tag_name: 'v1' } })).toMatchObject({ status: 201 });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /repos/acme/app/issues?state=open', 'POST /repos/acme/app/issues',
      'POST /repos/acme/app/pulls', 'POST /repos/acme/own/releases']);
    const audit = await store.auditRecentByActionPrefix('github.api', 10);
    expect(audit.map((row) => row.action)).toEqual(['github.api', 'github.api', 'github.api']);
    expect((await store.eventsSince(task.id, 0)).filter((event) => event.type === 'github.api')).toHaveLength(4);
    expect(DEVELOPER_WORKSPACE_CAPABILITIES).toEqual(expect.arrayContaining(['github:issues:write', 'github:pulls:write', 'github:releases:write']));
    expect(DEVELOPER_WORKSPACE_CAPABILITIES).not.toContain('github:settings:write');
    expect(DEVELOPER_WORKSPACE_CAPABILITIES).not.toContain('github:admin');
    expect(IRREVERSIBLE_CAPABILITIES).toContain('github:admin');
  });

  it('refuses what the task lacks, naming the capability to ask for', async () => {
    const { refused, token, tokens, task, project } = await firm();
    const bare = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      ceiling: ['project:read'], grantorCaps: ['project:read'] })).token;
    expect(await refused({ method: 'POST', path: '/repos/acme/app/issues', body: {} }, bare))
      .toBe('403 Writing issues of acme/app needs github:issues:write: ask with request_permission(capabilities: ["github:issues:write"]).');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/app', body: { description: 'x' } }, token)).toContain('needs github:settings:write');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/app', body: { private: false } }, token)).toContain('needs github:admin');
    expect(await refused({ method: 'DELETE', path: '/repos/acme/app' }, token)).toContain('needs github:admin');
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/collaborators/mallory', body: {} }, token)).toContain('needs github:admin');
    expect(await refused({ method: 'GET', path: '/repos/acme/outside/issues' }, token)).toContain('acme/outside is not reachable through tavya');
    expect(await refused({ method: 'POST', path: '/repos/acme/app/hooks', body: {} }, token)).toContain('POST /repos/acme/app/hooks is not one of the github tool\'s routes');
    expect(await refused({ method: 'GET', path: '/user/emails' }, token)).toContain('is not one of the github tool\'s routes');
  });

  it('never hands the task a GitHub credential from GitHub\'s answers', async () => {
    const { rest, token } = await firm();
    const repository = await rest.call(token, { method: 'GET', path: '/repos/acme/app' });
    expect(repository.body).toEqual({ full_name: 'acme/app', private: true, parent: { full_name: 'acme/base' } });
    const file = await rest.call(token, { method: 'GET', path: '/repos/acme/app/contents/notes.txt' });
    expect(file.body).toEqual({ name: 'notes.txt', download_url: 'https://raw.githubusercontent.com/acme/app/main/notes.txt',
      content: 'see withheld-by-tavya and withheld-by-tavya' });
    expect((await rest.call(token, { method: 'GET', path: '/repos/acme/app/pulls?state=all' })).body).toEqual([{ head: { repo: {} } }]);
    expect(withoutCredentials('https://example.com/x?a=1&token=abc&b=2')).toBe('https://example.com/x?a=1&b=2');
    expect(withoutCredentials('a ?token= in prose stays')).toBe('a ?token= in prose stays');
  });

  it('records every refused call as the task\'s github.api event, and a refused write in the audit', async () => {
    const { refused, token, store, task } = await firm();
    await refused({ method: 'DELETE', path: '/repos/acme/app' }, token);
    await refused({ method: 'GET', path: '/repos/acme/outside/issues' }, token);
    await refused({ method: 'PUT', path: '/repos/acme/app/pulls/5//merge' }, token);
    const events = (await store.eventsSince(task.id, 0)).filter((event) => event.type === 'github.api').map((event) => event.payload);
    expect(events).toEqual([
      expect.objectContaining({ repository: 'acme/app', method: 'DELETE', status: 403, refused: expect.stringContaining('needs github:admin') }),
      expect.objectContaining({ repository: 'acme/outside', method: 'GET', status: 404, refused: expect.stringContaining('not reachable') }),
      expect.objectContaining({ repository: 'acme/app', method: 'PUT', path: '/repos/acme/app/pulls/5//merge', status: 400 }),
    ]);
    const audit = await store.auditRecentByActionPrefix('github.api', 10);
    expect(audit.map((row) => row.action).sort()).toEqual(['github.api-refused', 'github.api-refused']);
  });

  it('takes an upload\'s file as a path in the world, relative or absolute, and names the world when it is outside', () => {
    const world = { handle: { id: 'w', root: '/home/user/acme', workdir: '/home/user/acme' } } as never;
    expect(uploadPath(world, 'out/a.bin')).toBe('out/a.bin');
    expect(uploadPath(world, '/home/user/acme/out/a.bin')).toBe('out/a.bin');
    expect(() => uploadPath(world, '/tmp/a.bin')).toThrow('upload.path /tmp/a.bin is outside your world (/home/user/acme)');
  });

  it('never merges into, commits to or moves a default branch of another repository; the task\'s own takes everything but github:admin\'s', async () => {
    const { refused, token, calls } = await firm();
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/5/merge', body: {} }))
      .toBe('403 merging into main: main of acme/app changes only through tavya\'s landing: finish with open_pr');
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/contents/README.md', body: { message: 'x', content: '' } })).toContain('changes only through tavya\'s landing');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/app/git/refs/heads/main', body: { sha: 'b'.repeat(40), force: true } })).toContain('changes only through');
    expect(await refused({ method: 'POST', path: '/repos/acme/app/git/refs', body: { ref: 'refs/heads/feature', sha: 'b'.repeat(40) } }))
      .toContain('request_permission(capabilities: ["repository:write:acme/app"])');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/app', body: { default_branch: 'dev' } })).toContain('needs github:admin');
    // Its own repository.
    expect(await refused({ method: 'PUT', path: '/repos/acme/own/pulls/5/merge', body: {} })).toBe('allowed');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/own', body: { description: 'Code and data', default_branch: 'dev' } })).toBe('allowed');
    expect(await refused({ method: 'PUT', path: '/repos/acme/own/topics', body: { names: ['ml'] } })).toBe('allowed');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/own', body: { visibility: 'public' } })).toContain('needs github:admin');
    expect(await refused({ method: 'DELETE', path: '/repos/acme/own' })).toContain('needs github:admin');
    expect(calls.filter((call) => call.method !== 'GET').map((call) => `${call.method} ${call.path}`))
      .toEqual(['PUT /repos/acme/own/pulls/5/merge', 'PATCH /repos/acme/own', 'PUT /repos/acme/own/topics']);
    void token;
  });

  it('learns a default branch tavya has not recorded from GitHub, and changes no branch but the task\'s own when GitHub cannot say', async () => {
    const { refused, store, tokens, task, project, organization, connection } = await firm();
    for (const [name, id] of [['trunked', '21'], ['unrecorded', '22']] as const)
      await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: id, owner: 'acme', name,
        sshUrl: `git@github.com:acme/${name}.git`, defaultBranch: '', private: true, gitConnectionId: connection.id });
    const caps = ['project:read', 'github:pulls:write', 'repository:write:acme/trunked', 'repository:write:acme/unrecorded'];
    const writer = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:owner', projectId: project.id, ceiling: caps, grantorCaps: caps })).token;
    const branch = (repo: string, ref: string) => refused({ method: 'POST', path: `/repos/acme/${repo}/git/refs`, body: { ref, sha: 'b'.repeat(40) } }, writer);
    expect(await branch('trunked', 'refs/heads/trunk')).toContain('trunk of acme/trunked changes only through tavya\'s landing');
    expect(await branch('trunked', 'refs/heads/feature')).toBe('allowed');
    expect(await refused({ method: 'PUT', path: '/repos/acme/trunked/contents/README.md', body: { message: 'x', content: '' } }, writer))
      .toContain('changes only through tavya\'s landing');
    expect(await branch('unrecorded', 'refs/heads/feature')).toContain('could not learn acme/unrecorded\'s default branch');
    expect(await branch('unrecorded', `refs/heads/tavya/${task.id}`)).toBe('allowed');
    expect(await refused({ method: 'PUT', path: '/repos/acme/unrecorded/contents/README.md', body: { message: 'x', content: '' } }, writer))
      .toContain('could not learn acme/unrecorded\'s default branch');
  });

  it('refuses a path that is not its own normalization, so the route decided is the route GitHub serves', async () => {
    const { refused, calls } = await firm();
    for (const path of ['/repos/acme/app/pulls/5//merge', '/repos/acme/app/pulls/5/%2E/merge', '/repos/acme/app/pulls/5/%2e%2e/5/merge',
      '/repos/acme/app/pulls/5/./merge', '/repos/acme/app/issues/../pulls/5/merge', '/repos/acme/app/pulls/5\\merge',
      '/repos/acme/app/pulls/5%2Fmerge', '/repos/acme/app/pulls/5/%252E/merge', '//repos/acme/app/pulls/5/merge', 'repos/acme/app/pulls/5/merge',
      '/repos/acme/app/pulls/5/merge%00', '/repos/acme/app/contents//README.md', '/repos/acme/app/git/refs/heads%2Fmain'])
      expect(await refused({ method: 'PUT', path, body: {} }), path).toMatch(/^400 .* is not a canonical path/);
    // Not a pull request route at all (Rails-style suffixes and the like).
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/5/merge.json', body: {} })).toContain('is not one of the github tool\'s routes');
    expect(calls).toEqual([]);
    // Canonical paths with encoded characters are fine, as is GitHub's full URL and a trailing slash.
    expect(await refused({ method: 'PUT', path: '/repos/acme/own/contents/docs/a%20b.md', body: { message: 'x', content: '' } })).toBe('allowed');
    expect(await refused({ method: 'POST', path: 'https://api.github.com/repos/acme/app/issues/', body: { title: 'x' } })).toBe('allowed');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['PUT /repos/acme/own/contents/docs/a%20b.md', 'POST /repos/acme/app/issues']);
  });

  it('publishes releases and writes git objects only where the task may push, deciding a release\'s tag as a push of it', async () => {
    const { refused, calls, tokens, task, project, organization, connection, store } = await firm();
    // Read reach (the project's repository) is not enough.
    const ask = 'needs repository:write:acme/app: ask with request_permission(capabilities: ["repository:write:acme/app"])';
    expect(await refused({ method: 'POST', path: '/repos/acme/app/releases', body: { tag_name: 'v1', target_commitish: 'main' } }))
      .toBe(`403 Publishing releases of acme/app ${ask}.`);
    expect(await refused({ method: 'PATCH', path: '/repos/acme/app/releases/4', body: { draft: false } })).toContain(ask);
    expect(await refused({ method: 'DELETE', path: '/repos/acme/app/releases/4' })).toContain(ask);
    expect(await refused({ method: 'DELETE', path: '/repos/acme/app/releases/assets/2' })).toContain(ask);
    // Objects: a repository the task neither may push to nor publishes its branches in.
    await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '31', owner: 'acme', name: 'public',
      sshUrl: 'git@github.com:acme/public.git', defaultBranch: 'main', private: false, gitConnectionId: connection.id });
    expect(await refused({ method: 'POST', path: '/repos/acme/public/git/blobs', body: { content: 'x' } }))
      .toBe('403 Writing objects to acme/public needs repository:write:acme/public: ask with request_permission(capabilities: ["repository:write:acme/public"]).');
    expect(await refused({ method: 'POST', path: '/repos/acme/public/git/commits', body: {} })).toContain('needs repository:write:acme/public');
    // Its project's repository, where it pushes its own branches, and its own repository.
    expect(await refused({ method: 'POST', path: '/repos/acme/app/git/blobs', body: { content: 'x' } })).toBe('allowed');
    expect(await refused({ method: 'POST', path: '/repos/acme/own/git/trees', body: { tree: [] } })).toBe('allowed');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['POST /repos/acme/app/git/blobs', 'POST /repos/acme/own/git/trees']);
    // With repository:write: the tag named, else the release's own tag, is decided as a push.
    const caps = ['project:read', 'github:releases:write', 'repository:write:acme/app'];
    const writer = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:owner', projectId: project.id, ceiling: caps, grantorCaps: caps })).token;
    calls.length = 0;
    expect(await refused({ method: 'POST', path: '/repos/acme/app/releases', body: { tag_name: 'v1', target_commitish: 'main' } }, writer)).toBe('allowed');
    expect(await refused({ method: 'PATCH', path: '/repos/acme/app/releases/4', body: { draft: false } }, writer)).toBe('allowed');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['POST /repos/acme/app/releases', 'GET /repos/acme/app/releases/4',
      'PATCH /repos/acme/app/releases/4']);
    const audit = await store.auditRecentByActionPrefix('github.api', 10);
    expect(audit.map((row) => (row.detail as { refs?: unknown }).refs)).toEqual(expect.arrayContaining([[{ ref: 'refs/tags/v4' }],
      [{ ref: 'refs/tags/v1', new: 'main' }]]));
  });

  it('updates a pull request\'s branch only as a push to it: never another task\'s, a landed one, or one in another repository', async () => {
    const { refused, calls } = await firm();
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/8/update-branch', body: {} })).toBe('allowed');
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/9/update-branch', body: {} })).toBe('403 updating tavya/task_other: tavya/task_other is another task\'s branch');
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/10/update-branch', body: {} })).toContain('main of acme/app changes only through tavya\'s landing');
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/12/update-branch', body: {} }))
      .toContain('needs repository:write:acme/app');
    expect(await refused({ method: 'PUT', path: '/repos/acme/app/pulls/11/update-branch', body: {} }))
      .toBe('403 updating acme/app#11: its branch is in stranger/app, not this repository; update it with git there');
    expect(calls.filter((call) => call.method !== 'GET').map((call) => `${call.method} ${call.path}`)).toEqual(['PUT /repos/acme/app/pulls/8/update-branch']);
  });

  it('creates a private repository through tavya, as the task\'s own; a public one needs github:admin', async () => {
    const { rest, token, made, store, task, connection, refused, tokens, project } = await firm(['project:read', 'repository:write', 'github:issues:write']);
    const created = await rest.call(token, { method: 'POST', path: '/orgs/acme/repos', body: { name: 'paper-code', description: 'Code' } });
    expect(created).toMatchObject({ status: 201, body: { full_name: 'acme/paper-code', private: true } });
    expect(made).toEqual([`${connection.id}:owner:paper-code:private`]);
    const repository = (await store.githubRepositoriesNamed('acme/paper-code'))[0]!;
    expect(await repositoryCreatorTask(store, repository.id)).toBe(task.id);
    expect(await refused({ method: 'POST', path: '/orgs/acme/repos', body: { name: 'open', private: false } })).toContain('needs github:admin');
    const without = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id, ceiling: ['project:read'], grantorCaps: ['project:read'] })).token;
    expect(await refused({ method: 'POST', path: '/orgs/acme/repos', body: { name: 'x' } }, without)).toContain('needs repository:create');
    expect(await refused({ method: 'POST', path: '/orgs/elsewhere/repos', body: { name: 'x' } })).toContain('elsewhere is not connected');
  });

  it('streams a release asset to GitHub, with github:releases:write', async () => {
    const { rest, token, tokens, task, project } = await firm();
    const body = Readable.from((function* () { for (let index = 0; index < 4; index++) yield Buffer.alloc(1 << 20, index); })());
    expect(await rest.uploadReleaseAsset(token, { repository: 'acme/own', release: 3, name: 'data.tar', size: 4 << 20, body }))
      .toEqual({ status: 201, body: { release: 3, name: 'data.tar', size: 4 << 20, bytes: 4 << 20 } });
    const without = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id, ceiling: ['project:read'], grantorCaps: ['project:read'] })).token;
    await expect(rest.uploadReleaseAsset(without, { repository: 'acme/own', release: 3, name: 'x', size: 1, body: Readable.from([Buffer.from('x')]) }))
      .rejects.toThrow('needs github:releases:write');
    // A repository the task can only read: no asset, whatever it holds.
    await expect(rest.uploadReleaseAsset(token, { repository: 'acme/app', release: 3, name: 'x', size: 1, body: Readable.from([Buffer.from('x')]) }))
      .rejects.toThrow('Publishing releases of acme/app needs repository:write:acme/app: ask with request_permission(capabilities: ["repository:write:acme/app"])');
    await expect(rest.uploadReleaseAsset(token, { repository: 'acme/own', release: 3, name: 'x', size: 3 * 1024 ** 3, body: Readable.from([]) }))
      .rejects.toThrow('at most 2 GiB');
  });
});

describe('the GitHub App service behind it', () => {
  async function service(handler: (url: URL, init: RequestInit) => Response | undefined) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-tool-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    const minted: unknown[] = [];
    const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/app/installations/9/access_tokens') {
        const body = JSON.parse(String(init.body ?? '{}'));
        minted.push(body.permissions);
        if (body.permissions?.workflows) return new Response('{"message":"The permissions requested are not granted to this installation."}', { status: 422 });
        return Response.json({ token: 'ghs_one', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      return handler(url, init) ?? new Response('not found', { status: 404 });
    };
    const app = await GitHubAppService.create(store, new CredentialBroker(new Vault(dir)), { fetch: fetch as typeof globalThis.fetch });
    await app.configure({ appId: 1, appSlug: 'tavya', privateKey });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github', installationId: '9', accountLogin: 'acme', accountType: 'Organization' });
    const repository = await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '11', owner: 'acme', name: 'app',
      sshUrl: 'git@github.com:acme/app.git', defaultBranch: 'main', private: true, gitConnectionId: connection.id });
    return { app, repository, minted };
  }

  it('mints the gateway\'s token for one repository, without workflows when the installation never granted it', async () => {
    const { app, repository, minted } = await service(() => undefined);
    expect((await app.gatewayToken(repository, 'write')).token).toBe('ghs_one');
    expect(minted).toEqual([{ contents: 'write', metadata: 'read', workflows: 'write' }, { contents: 'write', metadata: 'read' }]);
  });

  it('streams a release asset of 300 MB to uploads.github.com without holding it', async () => {
    let received = 0;
    let auth = '';
    const uploads = http.createServer((req, res) => {
      auth = String(req.headers.authorization);
      req.on('data', (chunk: Buffer) => { received += chunk.length; });
      req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: 'big.bin', size: received })); });
    });
    await new Promise<void>((resolve) => uploads.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => uploads.close(() => resolve())));
    process.env.KARMAX_GITHUB_UPLOADS_URL = `http://127.0.0.1:${(uploads.address() as AddressInfo).port}`;
    cleanups.push(() => { delete process.env.KARMAX_GITHUB_UPLOADS_URL; });
    const { app, repository } = await service(() => undefined);
    const size = 300 << 20;
    const chunk = crypto.randomBytes(1 << 20);
    const body = Readable.from((function* () { for (let sent = 0; sent < size; sent += chunk.length) yield chunk; })());
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
    try {
      expect(await app.uploadReleaseAsset(repository, 3, 'big.bin', undefined, body, size, 'application/octet-stream'))
        .toEqual({ status: 201, body: { name: 'big.bin', size } });
    } finally { clearInterval(sampler); }
    expect(received).toBe(size);
    expect(auth).toBe('Bearer ghs_one');
    expect(peak - before).toBeLessThan(80 << 20);
  }, 120_000);
});
