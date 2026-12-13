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
import { GithubRest, GithubToolError, type GithubRestApp } from '../src/platform/github-rest.js';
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
      if (/\/pulls\/\d+$/.test(requestPath)) return { status: 200, body: { number: 5, base: { ref: requestPath.includes('/own/') ? 'main' : 'main', sha: 'a'.repeat(40) } } };
      if (requestPath.endsWith('/pulls/7')) return { status: 200, body: { base: { ref: 'feature' } } };
      if (requestPath === '/repos/acme/trunked') return { status: 200, body: { default_branch: 'trunk' } };
      return { status: method === 'POST' ? 201 : 200, body: { ok: true, items: method === 'GET' ? [1, 2] : undefined } };
    },
    createRepository: async (connectionId, userId, input) => {
      made.push(`${connectionId}:${userId}:${input.name}:${input.private}`);
      return store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '99', owner: 'acme', name: input.name,
        sshUrl: `git@github.com:acme/${input.name}.git`, defaultBranch: 'main', private: input.private !== false, gitConnectionId: connection.id });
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
  it('reads, and writes issues, pull requests and releases of a repository the task can read, with the Developer capabilities', async () => {
    const { rest, token, calls, store, task } = await firm();
    expect(await rest.call(token, { method: 'GET', path: '/repos/acme/app/issues?state=open' })).toMatchObject({ status: 200 });
    expect(await rest.call(token, { method: 'POST', path: '/repos/acme/app/issues', body: { title: 'Bug' } })).toMatchObject({ status: 201 });
    expect(await rest.call(token, { method: 'POST', path: '/repos/acme/app/pulls', body: { head: `tavya/${task.id}`, base: 'main', title: 'Fix' } }))
      .toMatchObject({ status: 201 });
    expect(await rest.call(token, { method: 'POST', path: '/repos/acme/app/releases', body: { tag_name: 'v1' } })).toMatchObject({ status: 201 });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /repos/acme/app/issues?state=open', 'POST /repos/acme/app/issues',
      'POST /repos/acme/app/pulls', 'POST /repos/acme/app/releases']);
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

  it('creates a private repository through tavya, as the task\'s own; a public one needs github:admin', async () => {
    const { rest, token, made, store, task, connection, refused, tokens, project } = await firm(['project:read', 'repository:write', 'github:issues:write']);
    const created = await rest.call(token, { method: 'POST', path: '/orgs/acme/repos', body: { name: 'paper-code', description: 'Code' } });
    expect(created).toMatchObject({ status: 201, body: { full_name: 'acme/paper-code', private: true } });
    expect(made).toEqual([`${connection.id}:owner:paper-code:true`]);
    const repository = (await store.githubRepositoriesNamed('acme/paper-code'))[0]!;
    expect(await repositoryCreatorTask(store, repository.id)).toBe(task.id);
    expect(await refused({ method: 'POST', path: '/orgs/acme/repos', body: { name: 'open', private: false } })).toContain('needs github:admin');
    const without = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id, ceiling: ['project:read'], grantorCaps: ['project:read'] })).token;
    expect(await refused({ method: 'POST', path: '/orgs/acme/repos', body: { name: 'x' } }, without)).toContain('needs repository:write');
    expect(await refused({ method: 'POST', path: '/orgs/elsewhere/repos', body: { name: 'x' } })).toContain('elsewhere is not connected');
  });

  it('streams a release asset to GitHub, with github:releases:write', async () => {
    const { rest, token, tokens, task, project } = await firm();
    const body = Readable.from((function* () { for (let index = 0; index < 4; index++) yield Buffer.alloc(1 << 20, index); })());
    expect(await rest.uploadReleaseAsset(token, { repository: 'acme/app', release: 3, name: 'data.tar', size: 4 << 20, body }))
      .toEqual({ status: 201, body: { release: 3, name: 'data.tar', size: 4 << 20, bytes: 4 << 20 } });
    const without = (await tokens.mint({ taskId: task.id, profileId: 'do', principal: 'user:owner', projectId: project.id, ceiling: ['project:read'], grantorCaps: ['project:read'] })).token;
    await expect(rest.uploadReleaseAsset(without, { repository: 'acme/app', release: 3, name: 'x', size: 1, body: Readable.from([Buffer.from('x')]) }))
      .rejects.toThrow('needs github:releases:write');
    await expect(rest.uploadReleaseAsset(token, { repository: 'acme/app', release: 3, name: 'x', size: 3 * 1024 ** 3, body: Readable.from([]) }))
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
