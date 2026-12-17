import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { GithubGitAccess, repositoryCreatorTask } from '../src/platform/github-git-access.js';
import { GithubRest, GithubToolError, type GithubRestApp } from '../src/platform/github-rest.js';
import { AuthorizationService, DEFAULT_AUTHORIZATION_PROFILES, organizationScope } from '../src/platform/authorization.js';
import { allows, attenuate, CAPABILITIES, DEVELOPER_WORKSPACE_CAPABILITIES } from '../src/platform/capabilities.js';
import { REPOSITORY_CREATIONS_PER_TASK_PER_DAY, requestedVisibility } from '../src/platform/repository-creation.js';
import { addRepositoryCreate, grantWithRepositoryCreate, REPOSITORY_CREATE_MIGRATION_KEY } from '../src/platform/repository-create-migration.js';
import { GitHubAppService, GitHubRepositoryCreationError } from '../src/integrations/github-app.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { Vault } from '../src/autonomy/vault.js';
import { routeCapability } from '../src/gateway/server.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * repository:create (#1455): a Developer's task creates a private GitHub
 * repository of its own without asking; anything public, more than 5 a day,
 * or anything on another repository still needs a person.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const level = (id: string) => DEFAULT_AUTHORIZATION_PROFILES.find((profile) => profile.id === id)!.capabilities;

async function firm(options: { taken?: string[] } = {}) {
  const store = await Store.create(':memory:', { hosted: true });
  cleanups.push(() => store.close());
  const tokens = new TokenAuthority(store);
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
  const project = await store.createProject('App', {}, organization.id);
  const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github', installationId: '9', accountLogin: 'acme',
    accountType: 'Organization' });
  const task = await store.createTask({ projectId: project.id, title: 'Paper', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
  const made: Array<{ name: string; visibility?: string }> = [];
  let next = 100;
  const app: GithubRestApp = {
    repositoryCall: async () => ({ status: 200, body: {} }),
    createRepository: async (_connectionId, _userId, input) => {
      if (options.taken?.includes(input.name)) throw new GitHubRepositoryCreationError(`acme/${input.name} already exists on GitHub. Choose another name, or add the existing repository.`, 409);
      // GitHub answers later than tavya decides: concurrent calls overlap here.
      await new Promise((resolve) => setTimeout(resolve, 5));
      made.push({ name: input.name, ...(input.visibility ? { visibility: input.visibility } : {}) });
      return store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: String(next++), owner: 'acme', name: input.name,
        sshUrl: `git@github.com:acme/${input.name}.git`, defaultBranch: 'main', private: input.visibility !== 'public', gitConnectionId: connection.id });
    },
    uploadReleaseAsset: async () => ({ status: 201, body: {} }),
  };
  const access = new GithubGitAccess({ store,
    caller: async (bearer) => { const record = await tokens.verify(bearer); return record ? { record, apiToken: bearer } : undefined; },
    check: async (bearer, capability, scope) => (await tokens.check(bearer, capability, scope)).ok,
    githubToken: async () => 'ghs' });
  const rest = new GithubRest({ store, access, app });
  const tokenFor = async (caps: string[], taskId = task.id) => (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner',
    projectId: project.id, organizationId: organization.id, ceiling: caps, grantorCaps: caps })).token;
  const create = async (token: string, body: Record<string, unknown>) => {
    try { return await rest.call(token, { method: 'POST', path: '/orgs/acme/repos', body }); }
    catch (error) { if (error instanceof GithubToolError) return { status: error.status, body: error.message }; throw error; }
  };
  return { store, organization, project, task, made, rest, tokenFor, create };
}

describe('repository:create', () => {
  it('is a Developer default, and every level above it holds it; a Viewer does not', () => {
    expect(CAPABILITIES).toContain('repository:create');
    expect(DEVELOPER_WORKSPACE_CAPABILITIES).toContain('repository:create');
    for (const id of ['developer', 'maintainer', 'administrator', 'superadmin', 'god']) expect(allows(level(id), 'repository:create'), id).toBe(true);
    expect(allows(level('viewer'), 'repository:create')).toBe(false);
    // It is narrow: nothing on an existing repository, nothing administrative.
    for (const capability of ['repository:write', 'repository:write:acme/app', 'github:admin', 'github:settings:write'])
      expect(allows(['repository:create'], capability), capability).toBe(false);
    // Managing repositories always included creating them, so no repository:write grant lost it.
    expect(allows(['repository:write'], 'repository:create')).toBe(true);
    expect(attenuate(['repository:create'], ['repository:write'])).toEqual(['repository:create']);
  });

  it('lets a Developer task create a private repository of its own, audited and recorded on the task', async () => {
    const { create, tokenFor, made, store, task, organization } = await firm();
    const created = await create(await tokenFor(DEVELOPER_WORKSPACE_CAPABILITIES), { name: 'paper-code', description: 'Code' });
    expect(created).toMatchObject({ status: 201, body: { full_name: 'acme/paper-code', private: true, visibility: 'private' } });
    expect(made).toEqual([{ name: 'paper-code', visibility: 'private' }]);
    const repository = (await store.githubRepositoriesNamed('acme/paper-code'))[0]!;
    // The task's own: the same rights #1428 gives a task on what it created.
    expect(await repositoryCreatorTask(store, repository.id)).toBe(task.id);
    const audit = await store.auditRecentByActionPrefix('repository.created', 10);
    expect(audit).toEqual([expect.objectContaining({ principalId: `task:${task.id}`, scopeKey: `repository:${repository.id}`,
      detail: { taskId: task.id, repository: 'acme/paper-code', organizationId: organization.id, visibility: 'private', via: 'github tool',
        principal: 'user:owner', userId: 'owner' } })]);
    const events = (await store.eventsSince(task.id, 0)).filter((event) => event.type === 'repository.created');
    expect(events.map((event) => event.payload)).toEqual([{ repository: 'acme/paper-code', repositoryId: repository.id, organizationId: organization.id,
      visibility: 'private', via: 'github tool', principal: 'user:owner', userId: 'owner' }]);
  });

  it('refuses a public or internal repository with only repository:create, naming what it needs', async () => {
    const { create, tokenFor, made } = await firm();
    const developer = await tokenFor(DEVELOPER_WORKSPACE_CAPABILITIES);
    expect(await create(developer, { name: 'site', private: false })).toEqual({ status: 403, body: 'Creating a public repository needs github:admin: '
      + 'ask with request_permission(capabilities: ["github:admin"]). A private one needs only repository:create.' });
    expect(await create(developer, { name: 'site', visibility: 'public', private: true })).toMatchObject({ status: 403, body: expect.stringContaining('needs github:admin') });
    expect(await create(developer, { name: 'site', visibility: 'internal' })).toMatchObject({ status: 403,
      body: expect.stringContaining('Creating an internal repository needs github:admin') });
    expect(await create(developer, { name: 'site', private: 'no' })).toEqual({ status: 400, body: 'private is true or false' });
    expect(made).toEqual([]);
    // With github:admin, public is what GitHub is asked for.
    expect(await create(await tokenFor([...DEVELOPER_WORKSPACE_CAPABILITIES, 'github:admin']), { name: 'site', visibility: 'public' }))
      .toMatchObject({ status: 201, body: { visibility: 'public' } });
    expect(made).toEqual([{ name: 'site', visibility: 'public' }]);
  });

  it('refuses a Viewer, naming repository:create', async () => {
    const { create, tokenFor, made, store } = await firm();
    expect(await create(await tokenFor(level('viewer')), { name: 'x' })).toEqual({ status: 403,
      body: 'Creating a repository needs repository:create: ask with request_permission(capabilities: ["repository:create"]).' });
    expect(made).toEqual([]);
    // Refused writes are audited too (the github tool's own record).
    expect((await store.auditRecentByActionPrefix('github.api-refused', 10)).map((row) => row.detail.status)).toEqual([403]);
  });

  it('surfaces GitHub\'s refusal of a name it already has', async () => {
    const { create, tokenFor } = await firm({ taken: ['app'] });
    expect(await create(await tokenFor(DEVELOPER_WORKSPACE_CAPABILITIES), { name: 'app' })).toEqual({ status: 409,
      body: 'acme/app already exists on GitHub. Choose another name, or add the existing repository.' });
  });

  it(`creates at most ${REPOSITORY_CREATIONS_PER_TASK_PER_DAY} a day per task on repository:create alone, even all at once`, async () => {
    const { create, tokenFor, made, store, task, project } = await firm();
    const developer = await tokenFor(DEVELOPER_WORKSPACE_CAPABILITIES);
    // A creation 25 hours ago is outside the window.
    await store.appendAudit({ ts: Date.now() - 25 * 3600_000, principalId: `task:${task.id}`, action: 'repository.created', scopeKey: 'repository:old' });
    const results = await Promise.all(Array.from({ length: 7 }, (_, index) => create(developer, { name: `loop-${index}` })));
    expect(results.filter((result) => result.status === 201)).toHaveLength(5);
    const refused = results.filter((result) => result.status !== 201);
    expect(refused).toHaveLength(2);
    for (const result of refused) {
      expect(result.status).toBe(429);
      expect(result.body).toMatch(/^This task has created 5 repositories in the last 24 hours, the most repository:create allows \(5\)\. Use one of them, wait until \d{4}-/);
      expect(result.body).toContain('ask with request_permission(capabilities: ["repository:write"]) to create more.');
    }
    expect(made).toHaveLength(5);
    // Another task has its own five; a task trusted with repository:write has no limit.
    const other = await store.createTask({ projectId: project.id, title: 'Other', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'y' } });
    expect(await create(await tokenFor(DEVELOPER_WORKSPACE_CAPABILITIES, other.id), { name: 'other' })).toMatchObject({ status: 201 });
    expect(await create(await tokenFor([...DEVELOPER_WORKSPACE_CAPABILITIES, 'repository:write']), { name: 'sixth' })).toMatchObject({ status: 201 });
  });

  it('reads the visibility as GitHub does', () => {
    expect(requestedVisibility({})).toBe('private');
    expect(requestedVisibility({ private: true })).toBe('private');
    expect(requestedVisibility({ private: false })).toBe('public');
    expect(requestedVisibility({ private: false, visibility: 'private' })).toBe('private');
    expect(requestedVisibility({ visibility: 'internal' })).toBe('internal');
    expect(() => requestedVisibility({ visibility: 'secret' })).toThrow('visibility is "private", "public" or "internal"');
  });

  it('takes repository:create on the API\'s create route; a repository tavya hosts or a public one asks more of the handler', () => {
    expect(routeCapability('POST', '/api/organizations/o1/repositories/create')).toBe('repository:create');
    expect(routeCapability('POST', '/api/organizations/o1/repositories')).toBe('repository:write');
    expect(routeCapability('DELETE', '/api/organizations/o1/repositories/r1')).toBe('repository:write');
    expect(routeCapability('POST', '/api/organizations/o1/repositories/r1/move-to-github')).toBe('repository:write');
  });
});

describe('the GitHub App asked to create one', () => {
  it('asks GitHub for the visibility tavya decided, and words its "already exists" as a 409', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-repository-create-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    const bodies: unknown[] = [];
    const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/app/installations/9/access_tokens')
        return Response.json({ token: 'ghs_one', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/orgs/acme/repos' && init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (body.name === 'app') return Response.json({ message: 'Repository creation failed.',
          errors: [{ resource: 'Repository', code: 'custom', field: 'name', message: 'name already exists on this account' }] }, { status: 422 });
        return Response.json({ id: 5, name: body.name, private: body.private, owner: { login: 'acme' }, ssh_url: `git@github.com:acme/${body.name}.git`,
          default_branch: 'main' }, { status: 201 });
      }
      return new Response('not found', { status: 404 });
    };
    const app = await GitHubAppService.create(store, new CredentialBroker(new Vault(dir)), { fetch: fetch as typeof globalThis.fetch });
    await app.configure({ appId: 1, appSlug: 'tavya', privateKey });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github', installationId: '9', accountLogin: 'acme',
      accountType: 'Organization' });
    const refusal = await app.createRepository(connection.id, 'owner', { name: 'app', visibility: 'private' }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(GitHubRepositoryCreationError);
    expect(refusal).toMatchObject({ status: 409, message: 'acme/app already exists on GitHub. Choose another name, or add the existing repository.' });
    await app.createRepository(connection.id, 'owner', { name: 'data', visibility: 'internal' }).catch(() => undefined);
    await app.createRepository(connection.id, 'owner', { name: 'code' }).catch(() => undefined);
    expect(bodies.map((body) => { const { name, private: isPrivate, visibility } = body as Record<string, unknown>; return { name, private: isPrivate, visibility }; }))
      .toEqual([{ name: 'app', private: true, visibility: undefined }, { name: 'data', private: false, visibility: 'internal' },
        { name: 'code', private: true, visibility: undefined }]);
  });
});

describe.each(['main', 'master'])('the default branch recorded when GitHub names it %s', (githubDefault) => {
  it('follows GitHub, except an empty repository\'s requested first branch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-repository-branch-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = await Store.create(':memory:');
    cleanups.push(() => store.close());
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    const made = new Map<string, unknown>();
    const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/app/installations/9/access_tokens')
        return Response.json({ token: 'ghs_one', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/orgs/acme/repos' && init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        const repository = { id: made.size + 5, name: body.name, private: true, owner: { login: 'acme' }, ssh_url: `git@github.com:acme/${body.name}.git`,
          default_branch: githubDefault };
        made.set(`/repos/acme/${body.name}`, repository);
        return Response.json(repository, { status: 201 });
      }
      if (made.has(url.pathname)) return Response.json(made.get(url.pathname));
      if (/^\/repos\/acme\/[^/]+\/keys$/.test(url.pathname)) return Response.json([]);
      return new Response('not found', { status: 404 });
    };
    const app = await GitHubAppService.create(store, new CredentialBroker(new Vault(dir)), { fetch: fetch as typeof globalThis.fetch });
    await app.configure({ appId: 1, appSlug: 'tavya', privateKey });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github', installationId: '9', accountLogin: 'acme',
      accountType: 'Organization' });
    const other = githubDefault === 'main' ? 'master' : 'main';
    const branch = async (name: string, input: { defaultBranch?: string; autoInit?: boolean }) =>
      (await app.createRepository(connection.id, 'owner', { name, ...input })).defaultBranch;
    // Not given: GitHub's default_branch, an empty repository's unborn HEAD.
    expect(await branch('empty', { autoInit: false })).toBe(githubDefault);
    expect(await branch('initialized', {})).toBe(githubDefault);
    // Given for an empty repository: tavya's first push makes it the default.
    expect(await branch('empty-named', { autoInit: false, defaultBranch: other })).toBe(other);
    // GitHub already initialized it on its own branch: that branch, never a name origin lacks.
    expect(await branch('initialized-named', { autoInit: true, defaultBranch: other })).toBe(githubDefault);
  });
});

describe.each(storeBackends)('giving repository:create to what already exists ($name)', ({ open }) => {
  it('adds it once to customized Developer and Maintainer levels; one an admin then removes it from stays without it; custom roles are left alone', async () => {
    const store = await open();
    const authorization = await AuthorizationService.create(store);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const scope = organizationScope(organization.id);
    const before = (id: string) => level(id).filter((capability) => capability !== 'repository:create');
    await store.setAuthorizationProfile(scope, { id: 'developer', name: 'Developer', description: 'Ours', capabilities: before('developer') });
    await store.setAuthorizationProfile('global', { id: 'maintainer', name: 'Project maintainer', description: 'Customized', builtin: true,
      capabilities: [...before('maintainer').filter((capability) => capability !== 'repository:write'), 'workflow:edit'] });
    const custom = await authorization.createOrganizationRole('user:owner', organization.id,
      { id: '', name: 'Reader', description: 'Reads', capabilities: ['task:read', 'repository:read'] }, ['*']);
    expect(await store.kvGet(REPOSITORY_CREATE_MIGRATION_KEY)).toBeUndefined();

    const report = await addRepositoryCreate(store);
    expect(report?.failures).toEqual([]);
    expect(report?.profiles).toEqual(expect.arrayContaining([{ scopeKey: scope, id: 'developer' }, { scopeKey: 'global', id: 'maintainer' }]));
    expect(report?.profiles).toHaveLength(2);
    expect((await store.getAuthorizationProfile(scope, 'developer')).capabilities).toContain('repository:create');
    expect((await store.getAuthorizationProfile('global', 'maintainer')).capabilities).toContain('repository:create');
    // The untouched built-ins already have it from seeding: unchanged, so later releases still upgrade them.
    expect((await store.getAuthorizationProfile('global', 'developer')).capabilities).toEqual(level('developer'));
    expect((await store.getAuthorizationProfile(scope, custom.id)).capabilities).toEqual(['task:read', 'repository:read']);

    // Idempotent: run again (and at every later boot), it does nothing, so an admin's removal stands.
    const removed = (await store.getAuthorizationProfile(scope, 'developer')).capabilities.filter((capability: string) => capability !== 'repository:create');
    await store.setAuthorizationProfile(scope, { id: 'developer', name: 'Developer', description: 'Ours', capabilities: removed });
    expect(await addRepositoryCreate(store)).toBeUndefined();
    await AuthorizationService.create(store);
    expect((await store.getAuthorizationProfile(scope, 'developer')).capabilities).not.toContain('repository:create');
  });

  it('adds it to unfinished tasks\' Developer and Maintainer grants, not to narrowed or finished ones', async () => {
    const store = await open();
    const project = await store.createProject('Site');
    const grant = (id: string, extra: Record<string, unknown> = {}) => ({ level: id, scope: 'projects', projectIds: [project.id],
      capabilities: level(id).filter((capability) => capability !== 'repository:create'), ...extra });
    const make = async (title: string, params: Record<string, unknown>, status = 'active') => {
      const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: title, ...params } });
      await store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: status === 'done' ? 'done' : 'do', status, messages: [], actions: [], state: {} } as any);
      return task;
    };
    const developer = await make('dev', { _authorization: grant('developer'), _agentAuthorization: { 'agent-1': grant('developer'), 'agent-2': grant('viewer'), 'agent-3': grant('maintainer') } });
    const narrowed = await make('narrow', { _authorization: grant('developer', { profileAttenuated: true }) });
    const finished = await make('old', { _authorization: grant('developer') }, 'done');
    const report = await addRepositoryCreate(store);
    expect(report?.grants).toEqual([{ taskId: developer.id, agent: 'main' }, { taskId: developer.id, agent: 'agent-1' }]);
    const params = async (id: string) => (await store.getTask(id))!.params as any;
    expect((await params(developer.id))._authorization.capabilities).toContain('repository:create');
    expect((await params(developer.id))._agentAuthorization['agent-1'].capabilities).toContain('repository:create');
    expect((await params(developer.id))._agentAuthorization['agent-2'].capabilities).not.toContain('repository:create');
    // A Maintainer's repository:write already covers it.
    expect((await params(developer.id))._agentAuthorization['agent-3']).toEqual(grant('maintainer'));
    expect((await params(narrowed.id))._authorization.capabilities).not.toContain('repository:create');
    expect((await params(finished.id))._authorization.capabilities).not.toContain('repository:create');
    expect(await addRepositoryCreate(store)).toBeUndefined();
  });

  it('grantWithRepositoryCreate adds it only where a level should have it', () => {
    expect(grantWithRepositoryCreate({ level: 'developer', capabilities: ['task:read'] })).toEqual({ level: 'developer', capabilities: ['task:read', 'repository:create'] });
    expect(grantWithRepositoryCreate({ level: 'maintainer', capabilities: ['repository:write'] })).toBeUndefined();
    expect(grantWithRepositoryCreate({ level: 'viewer', capabilities: ['task:read'] })).toBeUndefined();
    expect(grantWithRepositoryCreate({ level: 'role_x', capabilities: ['task:read'] })).toBeUndefined();
    expect(grantWithRepositoryCreate({ level: 'developer', capabilities: ['task:read'], profileAttenuated: true })).toBeUndefined();
    expect(grantWithRepositoryCreate(undefined)).toBeUndefined();
  });
});

describe.each(storeBackends)('the daily creation count ($name)', ({ open }) => {
  it('counts one principal\'s rows of one action since a time, with the oldest', async () => {
    const store = await open();
    const now = Date.now();
    expect(await store.auditCountSince('task:a', 'repository.created', now - 1000)).toEqual({ count: 0 });
    await store.appendAudit({ ts: now - 5000, principalId: 'task:a', action: 'repository.created' });
    await store.appendAudit({ ts: now - 500, principalId: 'task:a', action: 'repository.created' });
    await store.appendAudit({ ts: now - 400, principalId: 'task:a', action: 'repository.created' });
    await store.appendAudit({ ts: now - 300, principalId: 'task:b', action: 'repository.created' });
    await store.appendAudit({ ts: now - 200, principalId: 'task:a', action: 'github.api' });
    expect(await store.auditCountSince('task:a', 'repository.created', now - 1000)).toEqual({ count: 2, oldest: now - 500 });
    expect(await store.auditCountSince('task:a', 'repository.created', now - 10_000)).toEqual({ count: 3, oldest: now - 5000 });
  });
});
