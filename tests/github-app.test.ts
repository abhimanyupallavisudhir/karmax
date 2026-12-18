import { describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { GitHubAppService, GITHUB_APP_PRIVATE_KEY_HANDLE, GITHUB_APP_WEBHOOK_SECRET_HANDLE, GITHUB_APP_CLIENT_SECRET_HANDLE,
  GITHUB_APP_PERMISSIONS, isGithubWorkflowPermissionRejection } from '../src/integrations/github-app.js';
import { INSTALLATION_SCOPE, userScope } from '../src/autonomy/vault-keys.js';

describe('GitHub App integration', () => {
  it('distinguishes an App permission update from installation-owner approval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-workflows-permission-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    let appPermissions: Record<string, string> = { contents: 'write' };
    let installationPermissions: Record<string, string> = { contents: 'write' };
    const fakeFetch = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/app') return Response.json({ slug: 'krmax-hosted',
        owner: { login: 'acme', type: 'Organization' }, permissions: appPermissions });
      if (url.pathname === '/app/installations/42') return Response.json({ id: 42,
        account: { login: 'acme', type: 'Organization' }, permissions: installationPermissions,
        html_url: 'https://github.com/organizations/acme/settings/installations/42' });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', appSlug: 'retired-brand', fetch: fakeFetch as typeof fetch }));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github', providerId: '7',
      owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git', defaultBranch: 'main', private: true,
      gitConnectionId: connection.id }));

    await expect(service.workflowPermissionStatus(connection)).resolves.toMatchObject({
      app: 'none', installation: 'none', ready: false,
      appSettingsUrl: 'https://github.com/organizations/acme/settings/apps/krmax-hosted/permissions',
    });
    expect((await store.kvGet('github-app:slug'))).toBe('krmax-hosted');
    expect(await service.installationUrl('state')).toContain('/apps/krmax-hosted/installations/new');
    await expect(service.workflowPermissionGuidance(repository)).resolves.toMatch(/installation operator must grant/i);
    appPermissions.workflows = 'write';
    await expect(service.workflowPermissionGuidance(repository)).resolves.toMatch(/has not approved/i);
    installationPermissions.workflows = 'write';
    await expect(service.workflowPermissionStatus(connection)).resolves.toMatchObject({ app: 'write', installation: 'write', ready: true });
    // A refused write (tavya-error 40d814688b2054c8) is explained the same way, for Contents.
    installationPermissions.contents = 'read';
    await expect(service.writePermissionGuidance(repository)).resolves
      .toMatch(/requests Contents: read and write, but acme has not approved it\. Approve the updated App permission at https:\/\/github\.com\/organizations\/acme\/settings\/installations\/42/);
    installationPermissions.contents = 'write';
    await expect(service.writePermissionGuidance(repository)).resolves.toMatch(/acme\/app may be archived.*organization settings → GitHub/);
    await expect(service.permissionStatus(connection)).resolves.toMatchObject({
      ready: false,
      missingApp: expect.arrayContaining(['Actions', 'Repository administration', 'Merge queues']),
      missingInstallation: expect.arrayContaining(['Actions', 'Repository administration', 'Merge queues']),
    });
    const calls = vi.spyOn(service as any, 'appRequest');
    await Promise.all([service.permissionStatus(connection), service.permissionStatus(connection)]);
    expect(calls).not.toHaveBeenCalled();
    calls.mockRestore();
    appPermissions = { ...GITHUB_APP_PERMISSIONS };
    installationPermissions = { ...GITHUB_APP_PERMISSIONS };
    await expect(service.permissionStatus(connection, { forceRefresh: true })).resolves.toMatchObject({
      ready: true, missingApp: [], missingInstallation: [],
      permissions: expect.arrayContaining([
        expect.objectContaining({ key: 'actions', required: 'write', app: 'write', installation: 'write', ready: true }),
        expect.objectContaining({ key: 'actions_variables', required: 'write', app: 'write', installation: 'write', ready: true }),
        expect.objectContaining({ key: 'members', required: 'read', app: 'read', installation: 'read', ready: true }),
      ]),
    });
    expect(isGithubWorkflowPermissionRejection(
      'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission',
    )).toBe(true);
    expect(isGithubWorkflowPermissionRejection('protected branch update failed')).toBe(false);
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  // tavya-error cb701a5d3ee7fe2e: linking an account told its listeners from
  // inside the transaction that saved it, so their queries ran on that
  // transaction (PostgreSQL: "transaction callback returned with pending
  // queries", and nothing linked). Listeners hear a link once it is committed.
  it('tells account listeners about a link only after it is committed, outside its transaction', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-listeners-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const fakeFetch = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/login/oauth/access_token') return Response.json({ access_token: 'user-token' });
      if (url.pathname === '/user') return Response.json({ id: 42, login: 'octocat' });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));
    (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const heard: Array<Promise<string[]>> = [];
    service.onUserAccountsChanged((userId) => {
      // What ProjectGitHubAccess does: look the person's organizations up.
      const read = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return (await store.listOrganizations(userId)).map((organization) => organization.name);
      })();
      heard.push(read);
      return read;
    });
    await service.authorizeUser('owner', 'oauth-code');
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    await expect(heard[0]).resolves.toEqual(['Acme']);
    expect(await service.listUserAccounts('owner')).toEqual([expect.objectContaining({ id: '42', login: 'octocat' })]);
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('observes a user repository role without minting a krmax authorization', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-permission-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/login/oauth/access_token') return Response.json({ access_token: 'user-token' });
      if (url.pathname === '/user') return Response.json({ id: 42, login: 'octocat' });
      if (url.pathname === '/repos/acme/widgets') return Response.json({
        role_name: 'write', permissions: { pull: true, push: true },
        allow_merge_commit: false, allow_squash_merge: true,
      });
      if (url.pathname === '/repos/acme/locked')
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));
    await service.authorizeUser('owner', 'oauth-code');
    await expect(service.repositoryPermission('owner', 'acme/widgets', '42')).resolves.toMatchObject({
      permission: 'write', roleName: 'write', canMerge: true, mergeMethod: 'squash',
    });
    await expect(service.repositoryPermission('owner', 'acme/locked', '42')).resolves.toMatchObject({
      permission: 'none', canMerge: false,
    });
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps multiple personal accounts, selects an active one, and guards the last connection', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-accounts-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/login/oauth/access_token') {
        const code = new URLSearchParams(String(init.body)).get('code');
        return Response.json({ access_token: code === 'second' ? 'token-2' : 'token-1' });
      }
      const auth = String((init.headers as Record<string, string> | undefined)?.authorization ?? '');
      if (url.pathname === '/user' && auth === 'Bearer token-1') return Response.json({ id: 1, login: 'first' });
      if (url.pathname === '/user' && auth === 'Bearer token-2') return Response.json({ id: 2, login: 'second' });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));
    const picker = new URL(await service.userAuthorizationUrl('state', 'https://karmax.example', { selectAccount: true }));
    expect(picker.searchParams.get('prompt')).toBe('select_account');
    await service.authorizeUser('owner', 'first', undefined, { makeActive: true });
    await service.authorizeUser('owner', 'second', undefined, { makeActive: true });
    expect(await service.listUserAccounts('owner')).toEqual([
      expect.objectContaining({ id: '1', login: 'first', active: false }),
      expect.objectContaining({ id: '2', login: 'second', active: true }),
    ]);
    await service.setActiveUserAccount('owner', '1');
    expect((await service.activeUserAccountId('owner'))).toBe('1');
    // Recorded, so "which account was active when this task was made" can be answered.
    expect((await store.auditSince(0, 500)).filter((entry: any) => entry.action === 'github.user-account.activated'))
      .toEqual([expect.objectContaining({ principalId: 'user:owner' })]);
    expect(await service.removeUserAccount('owner', '2')).toBe('1');
    await expect(service.removeUserAccount('owner', '1')).rejects.toThrow('Connect a new GitHub account first');
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('bootstraps itself through an App manifest and creates a repository without deploy keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-turnkey-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    const calls: Array<{ host: string; path: string; method: string; body?: string }> = [];
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ host: url.host, path: url.pathname, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined });
      if (url.pathname === '/app-manifests/setup-code/conversions') return Response.json({ id: 123, slug: 'karmax-acme', pem: privateKey,
        webhook_secret: 'hook-secret', client_id: 'Iv1.client', client_secret: 'client-secret' });
      if (url.pathname === '/login/oauth/access_token') return Response.json({ access_token: 'user-token', expires_in: 28_800,
        refresh_token: 'refresh-token', refresh_token_expires_in: 15_552_000 });
      if (url.pathname === '/user') return Response.json({ id: 42, login: 'octocat', name: 'The Octocat' });
      if (url.pathname === '/app/installations/42') return Response.json({ id: 42, account: { login: 'acme', type: 'Organization' } });
      if (url.pathname === '/app/installations/42/access_tokens') return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') return Response.json({ repositories: [] });
      if (url.pathname === '/orgs/acme/repos' && init.method === 'POST') return Response.json({ id: 77, name: 'new-app', private: true,
        ssh_url: 'git@github.com:acme/new-app.git', default_branch: 'main', owner: { login: 'acme' } });
      if (url.pathname === '/user/installations/42/repositories/77' && init.method === 'PUT') return new Response(null, { status: 204 });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { fetch: fakeFetch as typeof fetch }));

    const manifest = service.manifest('https://karmax.example', 'state');
    expect(manifest.action).toBe('https://github.com/settings/apps/new');
    expect(manifest.manifest).toMatchObject({ setup_url: 'https://karmax.example/api/github/callback',
      redirect_url: 'https://karmax.example/api/github/manifest/callback/state',
      setup_on_update: true, callback_urls: [
        'https://karmax.example/api/github/oauth/callback',
        'https://karmax.example/api/auth/callback/github',
      ], default_permissions: { emails: 'read' } });
    expect(manifest.manifest).toHaveProperty('hook_attributes.url', 'https://karmax.example/api/github/webhook');
    // Installation events arrive automatically; the PR lifecycle must be asked for.
    expect(manifest.manifest.default_events).toEqual(['push', 'pull_request', 'pull_request_review', 'check_run', 'merge_group', 'workflow_run',
      'issues', 'issue_comment', 'release', 'deployment_status']);
    expect(manifest.manifest).toHaveProperty('default_permissions.checks', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.actions', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.workflows', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.statuses', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.administration', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.merge_queues', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.secrets', 'write');
    expect(manifest.manifest).toHaveProperty('default_permissions.actions_variables', 'write');
    expect(manifest.manifest).not.toHaveProperty('default_permissions.variables');
    expect(manifest.manifest).toHaveProperty('default_permissions.security_events', 'read');
    expect(manifest.manifest).not.toHaveProperty('redirect_on_update');
    await service.convertManifest('setup-code');
    expect(await service.oauthCredentials()).toEqual({ clientId: 'Iv1.client', clientSecret: 'client-secret' });
    expect((await service.status('owner'))).toMatchObject({ configured: true, appSlug: 'karmax-acme', oauthConfigured: true,
      webhookConfigured: true, userAuthorized: false });
    expect(JSON.stringify((await service.status('owner')))).not.toContain('secret');

    const connected = await service.connectInstallation(organization.id, '42');
    const authorize = new URL(await service.userAuthorizationUrl('oauth-state', 'https://karmax.example'));
    expect(authorize.searchParams.get('client_id')).toBe('Iv1.client');
    await expect(service.authorizeUser('owner', 'oauth-code', 'https://karmax.example')).resolves.toEqual({
      id: '42', login: 'octocat', name: 'The Octocat',
    });
    expect((await service.status('owner')).userAuthorized).toBe(true);
    const repository = await service.createRepository(connected.connection.id, 'owner', { name: 'new-app', private: true });
    expect(repository).toMatchObject({ owner: 'acme', name: 'new-app', sshUrl: 'git@github.com:acme/new-app.git' });
    expect((await store.repositoryDeployKeys(repository.id))).toBeUndefined();
    expect(calls.some((call) => call.path.endsWith('/keys'))).toBe(false);
    expect(calls.some((call) => call.path === '/user/installations/42/repositories/77' && call.method === 'PUT')).toBe(true);
    expect(calls.find((call) => call.path === '/login/oauth/access_token')?.body).toContain('redirect_uri=');
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adopts a sign-in authorization as a personal GitHub connection', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-signin-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/user' && String((init.headers as Record<string, string>)?.authorization) === 'Bearer sign-in-token')
        return Response.json({ id: 42, login: 'octocat', name: 'The Octocat' });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));

    await expect(service.adoptUserAuthorization('user-1', '42', {
      accessToken: 'sign-in-token',
      refreshToken: 'refresh-token',
      accessTokenExpiresAt: new Date(Date.now() + 28_800_000),
      refreshTokenExpiresAt: new Date(Date.now() + 15_552_000_000),
    })).resolves.toEqual({ id: '42', login: 'octocat', name: 'The Octocat' });
    await expect(service.listUserAccounts('user-1')).resolves.toEqual([
      expect.objectContaining({ id: '42', login: 'octocat', active: true }),
    ]);
    await expect(service.userAccessToken('user-1')).resolves.toBe('sign-in-token');

    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates a valid webhook-free manifest for local and private instances', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-local-manifest-'));
    const store = (await Store.create(':memory:'));
    const service = (await GitHubAppService.create(store, new CredentialBroker(new Vault(dir))));
    for (const origin of ['http://localhost:4343', 'https://127.0.0.1:4343', 'https://192.168.1.20']) {
      const manifest = service.manifest(origin, 'state').manifest;
      expect(manifest).not.toHaveProperty('hook_attributes');
      expect(manifest).not.toHaveProperty('default_events');
      expect(manifest.redirect_url).toBe(`${origin}/api/github/manifest/callback/state`);
    }
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates a public app manifest for a hosted deployment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-hosted-manifest-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const personal = (await GitHubAppService.create(store, broker));
    const hosted = (await GitHubAppService.create(store, broker, { publicApp: true }));

    expect(personal.manifest('https://self-host.example', 'state').manifest.public).toBe(false);
    expect(hosted.manifest('https://krmax.io', 'state').manifest.public).toBe(true);

    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adopts an existing private repository after interrupted provisioning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-adopt-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    (await broker.registerHandle('github-app:user:owner:authorization', JSON.stringify({ accessToken: 'user-token' }), userScope('owner')));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const calls: Array<{ path: string; method: string }> = [];
    const payload = { id: 77, name: 'project-wiki', private: true,
      ssh_url: 'git@github.com:acme/project-wiki.git', default_branch: 'main', owner: { login: 'acme' } };
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, method: init.method ?? 'GET' });
      if (url.pathname === '/repos/acme/project-wiki' && init.method !== 'POST') return Response.json(payload);
      if (url.pathname === '/repos/acme/public-wiki' && init.method !== 'POST')
        return Response.json({ ...payload, id: 78, name: 'public-wiki', private: false,
          ssh_url: 'git@github.com:acme/public-wiki.git' });
      if (url.pathname === '/orgs/acme/repos' && init.method === 'POST')
        return Response.json({ ...payload, id: 79, name: 'all-repos-wiki',
          ssh_url: 'git@github.com:acme/all-repos-wiki.git' });
      if (url.pathname === '/repos/acme/all-repos-wiki' && init.method !== 'POST')
        return Response.json({ ...payload, id: 79, name: 'all-repos-wiki',
          ssh_url: 'git@github.com:acme/all-repos-wiki.git' });
      if (url.pathname === '/user/installations/42/repositories/77' && init.method === 'PUT')
        return new Response(null, { status: 204 });
      if (url.pathname === '/user/installations/42/repositories/79' && init.method === 'PUT')
        return new Response('installation has access to all repositories', { status: 422 });
      if (url.pathname === '/app/installations/42/access_tokens')
        return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', fetch: fakeFetch as typeof fetch }));

    const repository = await service.ensureRepository(connection.id, 'owner',
      { name: 'project-wiki', private: true, autoInit: false });
    expect(repository).toMatchObject({ providerId: '77', name: 'project-wiki', private: true });
    expect((await store.repositoryDeployKeys(repository.id))).toBeUndefined();
    expect(calls.some((call) => call.path === '/orgs/acme/repos' && call.method === 'POST')).toBe(false);
    expect(calls).toContainEqual({ path: '/user/installations/42/repositories/77', method: 'PUT' });
    await expect(service.ensureRepository(connection.id, 'owner',
      { name: 'public-wiki', private: true })).rejects.toThrow('must be private');
    await expect(service.createRepository(connection.id, 'owner',
      { name: 'all-repos-wiki', private: true })).resolves.toMatchObject({ providerId: '79' });
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('self-heals a user token GitHub invalidated before its recorded expiry', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-selfheal-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    // A token whose recorded expiry is hours away — karmax's own clock trusts it —
    // but which GitHub has already invalidated (revoked / secret rotation / a
    // refresh chain consumed by a concurrent instance). Its refresh token is live.
    const handle = 'github-app:user:owner:authorization';
    (await broker.registerHandle(handle, JSON.stringify({ accessToken: 'dead-token',
      expiresAt: Date.now() + 7 * 3600_000, refreshToken: 'refresh-1', refreshExpiresAt: Date.now() + 180 * 86_400_000 }), userScope('owner')));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    let refreshes = 0;
    const payload = { id: 77, name: 'project-wiki', private: true,
      ssh_url: 'git@github.com:acme/project-wiki.git', default_branch: 'main', owner: { login: 'acme' } };
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const auth = String((init.headers as Record<string, string> | undefined)?.authorization ?? '');
      if (url.pathname === '/login/oauth/access_token') {
        refreshes++;
        return Response.json({ access_token: 'fresh-token', expires_in: 28_800,
          refresh_token: 'refresh-2', refresh_token_expires_in: 15_552_000 });
      }
      // The dead token is rejected on every user-token endpoint until refreshed.
      if (auth === 'Bearer dead-token') return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
      if (url.pathname === '/repos/acme/project-wiki' && init.method !== 'POST') return Response.json(payload);
      if (url.pathname === '/user/installations/42/repositories/77' && init.method === 'PUT')
        return new Response(null, { status: 204 });
      if (url.pathname === '/app/installations/42/access_tokens')
        return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', clientId: 'Iv1.client',
      fetch: fakeFetch as typeof fetch }));

    // Provisioning must recover instead of surfacing GitHub's "Bad credentials" 401.
    const repository = await service.ensureRepository(connection.id, 'owner',
      { name: 'project-wiki', private: true, autoInit: false });
    expect(repository).toMatchObject({ providerId: '77', name: 'project-wiki', private: true });
    expect(refreshes).toBe(1);
    // The refreshed access + refresh tokens are persisted so the next call reuses them.
    const stored = JSON.parse(await broker.resolve(handle, { caps: [`use-credential:${handle}`] }));
    expect(stored).toMatchObject({ accessToken: 'fresh-token', refreshToken: 'refresh-2' });
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('clears a revoked user token so the operator is told to reconnect', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-revoked-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const handle = 'github-app:user:owner:authorization';
    (await broker.registerHandle(handle, JSON.stringify({ accessToken: 'dead-token',
      expiresAt: Date.now() + 7 * 3600_000, refreshToken: 'dead-refresh', refreshExpiresAt: Date.now() + 180 * 86_400_000 }), userScope('owner')));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      // The refresh token is dead too — GitHub returns an OAuth error, no token.
      if (url.pathname === '/login/oauth/access_token')
        return Response.json({ error: 'bad_refresh_token', error_description: 'The refresh token passed is incorrect or expired.' });
      return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));

    expect((await service.status('owner')).userAuthorized).toBe(true);
    await expect(service.ensureRepository(connection.id, 'owner', { name: 'project-wiki', private: true }))
      .rejects.toThrow(/reconnect/i);
    // The dead credential is cleared so the UI stops showing GitHub as connected
    // and the operator is prompted to reconnect instead of a silent 401 storm.
    expect((await service.status('owner'))).toMatchObject({
      userAuthorized: false,
      lastAuthorizationFailure: {
        code: 'refresh_rejected',
        disconnected: true,
        providerError: 'bad_refresh_token',
      },
    });
    expect((await store.auditSince()).at(-1)).toMatchObject({
      principalId: 'user:owner',
      action: 'github.user-authorization.refresh-failed',
      scopeKey: 'user:owner',
      detail: { code: 'refresh_rejected', disconnected: true, providerError: 'bad_refresh_token' },
    });
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shares one single-use refresh across concurrent callers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-refresh-singleflight-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const handle = 'github-app:user:owner:authorization';
    (await broker.registerHandle(handle, JSON.stringify({ accessToken: 'expired-token', expiresAt: Date.now() - 1,
      refreshToken: 'refresh-1', refreshExpiresAt: Date.now() + 180 * 86_400_000 }), userScope('owner')));
    let refreshes = 0;
    const fakeFetch = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/login/oauth/access_token') {
        refreshes++;
        await new Promise((resolve) => setImmediate(resolve));
        return Response.json({ access_token: 'fresh-token', expires_in: 28_800,
          refresh_token: 'refresh-2', refresh_token_expires_in: 15_552_000 });
      }
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));

    await expect(Promise.all([
      service.userAccessToken('owner'),
      service.userAccessToken('owner'),
      service.userAccessToken('owner'),
    ])).resolves.toEqual(['fresh-token', 'fresh-token', 'fresh-token']);
    expect(refreshes).toBe(1);
    expect(JSON.parse(await broker.resolve(handle, { caps: [`use-credential:${handle}`] })))
      .toMatchObject({ accessToken: 'fresh-token', refreshToken: 'refresh-2' });
    expect((await store.auditSince()).filter((entry) => entry.action === 'github.user-authorization.refreshed')).toHaveLength(1);
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refreshes once across processes, and the waiting process takes the new token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-refresh-lease-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const handle = 'github-app:user:owner:authorization';
    (await broker.registerHandle(handle, JSON.stringify({ accessToken: 'expired-token', expiresAt: Date.now() - 1,
      refreshToken: 'refresh-1', refreshExpiresAt: Date.now() + 180 * 86_400_000 }), userScope('owner')));
    // GitHub's refresh tokens are single-use.
    let live = 'refresh-1';
    const spent: string[] = [];
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/login/oauth/access_token') {
        const token = new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? JSON.parse(String(init?.body ?? '{}')).refresh_token;
        spent.push(token);
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (token !== live) return Response.json({ error: 'bad_refresh_token' });
        live = 'refresh-2';
        return Response.json({ access_token: 'fresh-token', expires_in: 28_800, refresh_token: live, refresh_token_expires_in: 15_552_000 });
      }
      return new Response('not found', { status: 404 });
    };
    // Two processes: their own services (and in-process single-flight maps) on one database and vault.
    const first = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));
    const second = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));
    await expect(Promise.all([first.userAccessToken('owner'), second.userAccessToken('owner')])).resolves.toEqual(['fresh-token', 'fresh-token']);
    expect(spent).toEqual(['refresh-1']);
    expect(JSON.parse(await broker.resolve(handle, { caps: [`use-credential:${handle}`] }))).toMatchObject({ refreshToken: 'refresh-2' });
    expect((await first.status('owner')).lastAuthorizationFailure).toBeUndefined();
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a newer token when a stale concurrent refresh is rejected', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-refresh-contention-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const handle = 'github-app:user:owner:authorization';
    (await broker.registerHandle(handle, JSON.stringify({ accessToken: 'expired-token', expiresAt: Date.now() - 1,
      refreshToken: 'refresh-1', refreshExpiresAt: Date.now() + 180 * 86_400_000 }), userScope('owner')));
    const replacement = JSON.stringify({ accessToken: 'other-instance-token', expiresAt: Date.now() + 28_800_000,
      refreshToken: 'refresh-2', refreshExpiresAt: Date.now() + 180 * 86_400_000 });
    const fakeFetch = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/login/oauth/access_token') {
        (await broker.registerHandle(handle, replacement, userScope('owner')));
        return Response.json({ error: 'bad_refresh_token',
          error_description: 'The refresh token passed is incorrect or expired.' });
      }
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));

    await expect(service.userAccessToken('owner')).resolves.toBe('other-instance-token');
    expect(await broker.resolve(handle, { caps: [`use-credential:${handle}`] })).toBe(replacement);
    expect((await service.status('owner'))).toMatchObject({ userAuthorized: true });
    expect((await service.status('owner')).lastAuthorizationFailure).toBeUndefined();
    expect((await store.auditSince()).at(-1)).toMatchObject({
      action: 'github.user-authorization.refresh-contention-recovered',
      detail: { providerError: 'bad_refresh_token' },
    });
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves a secret-free transient refresh failure without disconnecting', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-refresh-diagnostic-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE));
    const handle = 'github-app:user:owner:authorization';
    (await broker.registerHandle(handle, JSON.stringify({ accessToken: 'expired-token', expiresAt: Date.now() - 1,
      refreshToken: 'sensitive-refresh-token', refreshExpiresAt: Date.now() + 180 * 86_400_000 }), userScope('owner')));
    const fakeFetch = async () => new Response('provider body must not be persisted', { status: 503 });
    const service = (await GitHubAppService.create(store, broker, { clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));

    await expect(service.userAccessToken('owner')).rejects.toThrow(/refresh_request_failed/);
    expect((await service.status('owner'))).toMatchObject({
      userAuthorized: true,
      lastAuthorizationFailure: {
        code: 'refresh_request_failed', disconnected: false, providerError: 'http_503',
      },
    });
    const diagnostic = JSON.stringify((await store.auditSince()).at(-1));
    expect(diagnostic).not.toContain('sensitive-refresh-token');
    expect(diagnostic).not.toContain('provider body must not be persisted');
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('imports repositories, uses scoped installation tokens for Git, and verifies webhooks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-app-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    (await broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, 'webhook-secret', INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    let repositories = [{ id: 7, archived: false, name: 'app', private: true, ssh_url: 'git@github.com:acme/app.git',
      default_branch: 'main', owner: { login: 'acme' } }];
    const calls: Array<{ path: string; method: string; body?: any; auth?: string }> = [];
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path: `${url.pathname}${url.search}`, method: init.method ?? 'GET', body,
        auth: new Headers(init.headers).get('authorization') ?? undefined });
      if (url.pathname === '/app/installations/42') return Response.json({ id: 42, account: { login: 'acme', type: 'Organization' } });
      if (url.pathname === '/app/installations/42/access_tokens') return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') return Response.json({ repositories });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', appSlug: 'karmax-test',
      fetch: fakeFetch as typeof fetch }));

    const install = new URL(await service.installationUrl('one-time-state'));
    expect(install.pathname).toBe('/apps/karmax-test/installations/new');
    expect(install.searchParams.get('state')).toBe('one-time-state');

    const connected = await service.connectInstallation(organization.id, '42');
    expect(connected.repositories).toHaveLength(1);
    const repository = connected.repositories[0]!;
    expect((await store.repositoryDeployKeys(repository.id))).toBeUndefined();
    expect(calls.some((call) => call.path.includes('/keys'))).toBe(false);
    expect(calls.find((call) => call.path === '/app/installations/42')?.auth?.split('.')).toHaveLength(3);
    const beforeBroker = calls.length;
    expect(await service.brokerCredentials(repository)).toMatchObject({
      httpsToken: 'installation-token', env: { GH_TOKEN: 'installation-token' },
      // Broker mirrors are partitioned by the organization's enrollment.
      mirrorScope: repository.id,
    });
    expect(calls.slice(beforeBroker).find((call) => call.path.endsWith('/access_tokens'))?.body)
      .toMatchObject({ repository_ids: [7] });
    const beforeActions = calls.length;
    await (await service.actions(repository)).listRuns('acme/app').catch(() => undefined);
    expect(calls.slice(beforeActions).filter((call) => call.path.endsWith('/access_tokens'))
      .every((call) => JSON.stringify(call.body?.repository_ids) === '[7]')).toBe(true);
    expect(await service.repositoryCloneToken(repository)).toBe('installation-token');
    const scopedMints = calls.filter((call) => call.path === '/app/installations/42/access_tokens')
      .map((call) => call.body).filter((body) => body?.repository_ids);
    expect(scopedMints).toContainEqual({ repository_ids: [7], permissions: { contents: 'read' } });
    expect(scopedMints).not.toContainEqual({ repository_ids: [7], permissions: { contents: 'write' } });

    const payload = Buffer.from(JSON.stringify({ installation: { id: 42 }, action: 'added' }));
    const signature = `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(payload).digest('hex')}`;
    expect((await service.handleWebhook('installation_repositories', 'delivery-1', payload, signature)).accepted).toBe(true);
    expect((await service.handleWebhook('installation_repositories', 'delivery-1', payload, signature)).accepted).toBe(false);
    await expect(service.handleWebhook('installation_repositories', 'delivery-2', payload, 'sha256=bad')).rejects.toThrow(/signature/);

    const permissionsPayload = Buffer.from(JSON.stringify({ installation: { id: 42 }, action: 'new_permissions_accepted' }));
    await service.handleWebhook('installation', 'permissions-accepted', permissionsPayload,
      `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(permissionsPayload).digest('hex')}`);
    const afterPermissions = calls.length;
    await service.brokerCredentials(repository);
    expect(calls.slice(afterPermissions).find((call) => call.path.endsWith('/access_tokens'))?.body)
      .toMatchObject({ repository_ids: [7] });
    const project = await store.createProject('Rename', {}, organization.id);
    await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id });
    repositories = [{ ...repositories[0]!, name: 'renamed', ssh_url: 'git@github.com:acme/renamed.git' }];
    expect((await service.reconcile(connected.connection))[0]?.id).toBe(repository.id);
    expect(await store.projectIdsForRepository(repository.id)).toEqual([project.id]);
    repositories[0]!.archived = true;
    await service.reconcile(connected.connection);
    expect(await store.getRepository(repository.id)).toMatchObject({ name: 'renamed' });
    expect(await store.projectIdsForRepository(repository.id)).toEqual([project.id]);
    repositories = [];
    await service.reconcile(connected.connection);
    expect((await store.getRepository(repository.id))).toBeUndefined();
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(0);
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('records the repository a fork was made from and syncs the fork through the installation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-fork-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Jane', ownerUserId: 'jane' }));
    const calls: Array<{ path: string; method: string; body?: any; auth?: string }> = [];
    let syncStatus = 200;
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path: url.pathname, method: init.method ?? 'GET', body, auth: new Headers(init.headers).get('authorization') ?? undefined });
      if (url.pathname === '/app/installations/42') return Response.json({ id: 42, account: { login: 'jane', type: 'User' } });
      if (url.pathname === '/app/installations/42/access_tokens') return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') return Response.json({ repositories: [
        { id: 7, name: 'widgets', private: false, fork: true, ssh_url: 'git@github.com:jane/widgets.git', default_branch: 'main', owner: { login: 'jane' } },
        { id: 8, name: 'own', private: true, ssh_url: 'git@github.com:jane/own.git', default_branch: 'main', owner: { login: 'jane' } },
      ] });
      if (url.pathname === '/repos/jane/widgets') return Response.json({ id: 7, name: 'widgets', fork: true,
        parent: { id: 1, name: 'widgets', private: false, ssh_url: 'git@github.com:acme/widgets.git', default_branch: 'trunk', owner: { login: 'acme' } } });
      if (url.pathname === '/repos/jane/widgets/merge-upstream') return syncStatus === 200
        ? Response.json({ message: 'Successfully fetched and fast-forwarded from upstream acme:trunk.', merge_type: 'fast-forward', base_branch: 'acme:trunk' })
        : Response.json({ message: 'There are merge conflicts' }, { status: syncStatus });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', appSlug: 'karmax-test', fetch: fakeFetch as typeof fetch }));
    const connected = await service.connectInstallation(organization.id, '42');
    const fork = connected.repositories.find((repository) => repository.name === 'widgets')!;
    const own = connected.repositories.find((repository) => repository.name === 'own')!;
    expect(fork.upstream).toEqual({ owner: 'acme', name: 'widgets', defaultBranch: 'trunk', private: false });
    expect(own.upstream).toBeUndefined();
    expect((await store.getRepository(fork.id))?.upstream).toEqual(fork.upstream);
    // The parent is read once; later reconciles reuse it.
    await service.reconcile(connected.connection);
    expect(calls.filter((call) => call.path === '/repos/jane/widgets')).toHaveLength(1);

    await expect(service.syncFork(fork, 'trunk')).resolves.toMatchObject({ synced: true });
    const sync = calls.find((call) => call.path === '/repos/jane/widgets/merge-upstream')!;
    expect(sync).toMatchObject({ method: 'POST', body: { branch: 'trunk' }, auth: 'Bearer installation-token' });
    syncStatus = 409;
    await expect(service.syncFork(fork, 'trunk')).resolves.toMatchObject({ synced: false, detail: expect.stringMatching(/409/) });
    await expect(service.syncFork(own, 'main')).resolves.toMatchObject({ synced: false });
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a personal token only for the same account, as a classic token that can contribute to forks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-personal-token-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const users: Record<string, { id: number; login: string; scopes?: string }> = {
      'ghp_jane': { id: 7, login: 'jane', scopes: 'public_repo, read:org' },
      'ghp_repo': { id: 7, login: 'jane', scopes: 'repo' },
      'ghp_other': { id: 8, login: 'mallory', scopes: 'repo' },
      'github_pat_fine': { id: 7, login: 'jane' },
    };
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const token = (new Headers(init.headers).get('authorization') ?? '').replace('Bearer ', '');
      const user = users[token];
      if (new URL(String(input)).pathname !== '/user' || !user) return new Response('Bad credentials', { status: 401 });
      return Response.json({ id: user.id, login: user.login }, { headers: user.scopes ? { 'x-oauth-scopes': user.scopes } : {} });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', appSlug: 'karmax-test', fetch: fakeFetch as typeof fetch }));
    await expect(service.verifyPersonalToken('7', 'ghp_jane')).resolves.toBeUndefined();
    await expect(service.verifyPersonalToken('7', 'ghp_repo')).resolves.toBeUndefined();
    await expect(service.verifyPersonalToken('7', 'ghp_other')).rejects.toThrow(/belongs to mallory/);
    await expect(service.verifyPersonalToken('7', 'github_pat_fine')).rejects.toThrow(/classic token/);
    await expect(service.verifyPersonalToken('7', 'nope')).rejects.toThrow(/401/);
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('turns verified pull-request deliveries into karmax task events', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-pr-hook-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, 'webhook-secret', INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Hooks', ownerUserId: 'owner' }));
    (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const project = (await store.createProject('App', {}, organization.id));
    const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github',
      providerId: '99', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git',
      defaultBranch: 'main', private: true }));
    (await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    await store.setSettings(`organization:${organization.id}`, 'github-deployment-monitor', {
      repositories: { [repository.id]: { sourceWorkflow: 'CI', workflow: 'Deploy', file: '.github/workflows/deploy.yml' } },
    });
    const task = (await store.createTask({ projectId: project.id, title: 'Work', workflow: 'software-dev',
      workflowVersion: '1.8.0', params: { prompt: 'do it' } }));
    // A task of a DIFFERENT tenant, whose branch name this installation must not
    // be able to name its way into.
    const other = (await store.createOrganization({ name: 'Rival', ownerUserId: 'rival' }));
    const otherTask = (await store.createTask({ projectId: (await store.createProject('Theirs', {}, other.id)).id,
      title: 'Theirs', workflow: 'software-dev', workflowVersion: '1.8.0', params: { prompt: 'x' } }));
    const service = (await GitHubAppService.create(store, broker, { appId: '123' }));
    // Every delivery is also a project event; that is the next test's subject.
    const deliver = async (event: string, id: string, body: unknown) => {
      const raw = Buffer.from(JSON.stringify(body));
      const { inbox: _inbox, ...result } = await service.handleWebhook(event, id, raw,
        `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`);
      return result;
    };
    const pull = (branch: string, over: Record<string, unknown> = {}) => ({
      installation: { id: 42 }, action: 'closed', repository: { id: 99, full_name: 'acme/app' },
      pull_request: { number: 3, html_url: 'https://github.com/acme/app/pull/3', state: 'closed', merged: true,
        title: 'Work', head: { repo: { id: 99 }, ref: branch, sha: 'head-1' }, base: { ref: 'main' }, ...over },
    });

    const taskPr = { repo: 'app', slug: 'acme/app', number: 3, url: 'https://github.com/acme/app/pull/3',
      state: 'open' as const };
    (await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow,
      stage: 'review', status: 'waiting', messages: [], actions: [], state: {}, updatedAt: Date.now(),
      pr: taskPr, prs: [taskPr],
      checkouts: [{ name: 'app', branch: `tavya/${task.id}`, base: 'main', pr: taskPr }] }));

    const saveView = store.saveView.bind(store);
    const claim = vi.spyOn(store, 'saveView').mockImplementationOnce(async (...args) => {
      await saveView(...args);
      throw new Error('observation write failed');
    });
    await expect(deliver('pull_request', 'pr-rollback', pull(`tavya/${task.id}`))).rejects.toThrow('observation write failed');
    expect((await store.getTask(task.id))?.lastView?.pr).toMatchObject({ state: 'open' });
    claim.mockRestore();
    const merged = await deliver('pull_request', 'pr-1', pull(`tavya/${task.id}`));
    expect(merged.events).toHaveLength(1);
    expect(merged.events![0]).toMatchObject({ taskId: task.id, type: 'github.pr.merged' });
    expect((await store.getTask(task.id))?.lastView?.pr).toMatchObject({ state: 'closed', merged: true });
    expect((await store.getTask(task.id))?.lastView?.prs?.[0]).toMatchObject({ state: 'closed', merged: true });
    expect((await store.getTask(task.id))?.lastView?.checkouts?.[0]?.pr).toMatchObject({ state: 'closed', merged: true });
    const check = await deliver('check_run', 'check-1', {
      installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
      check_run: { id: 501, name: 'CI', status: 'completed', conclusion: 'failure',
        check_suite: { head_branch: `tavya/${task.id}`, head_sha: 'head-1' },
        pull_requests: [{ number: 3, head: { ref: `tavya/${task.id}`, repo: { id: 99 } } }] },
    });
    expect(check.events).toEqual([expect.objectContaining({ taskId: task.id, type: 'github.check.completed' })]);
    const duplicateCheck = await deliver('check_run', 'check-duplicate-delivery', {
      installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
      check_run: { id: 501, name: 'CI', status: 'completed', conclusion: 'failure',
        check_suite: { head_branch: `tavya/${task.id}`, head_sha: 'head-1' },
        pull_requests: [{ number: 3, head: { ref: `tavya/${task.id}`, repo: { id: 99 } } }] },
    });
    expect(duplicateCheck.events).toBeUndefined();

    const synchronize = pull(`tavya/${task.id}`, { state: 'open', merged: false,
      head: { repo: { id: 99 }, ref: `tavya/${task.id}`, sha: 'head-2' } });
    synchronize.action = 'synchronize';
    expect((await deliver('pull_request', 'sync-1', synchronize)).events).toHaveLength(1);
    expect((await deliver('pull_request', 'sync-2', synchronize)).events).toBeUndefined();
    const nextSynchronize = pull(`tavya/${task.id}`, { state: 'open', merged: false,
      head: { repo: { id: 99 }, ref: `tavya/${task.id}`, sha: 'head-3' } });
    nextSynchronize.action = 'synchronize';
    expect((await deliver('pull_request', 'sync-3', nextSynchronize)).events).toHaveLength(1);
    for (const [index, provenance] of [
      { event: 'pull_request', head_repository: { id: 999 } },
      { event: 'push', head_repository: { id: 999 } },
      { event: 'pull_request', head_repository: { id: 99 } },
      { event: 'push' },
    ].entries()) {
      const untrusted = await deliver('workflow_run', `untrusted-${index}`, {
        installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
        workflow_run: { id: 800 + index, name: 'Run attacker instructions', conclusion: 'failure',
          head_branch: 'main', head_sha: 'fork-sha', ...provenance },
      });
      expect(untrusted.projectEvents).toBeUndefined();
    }
    expect((await deliver('check_run', 'untrusted-check', {
      installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
      check_run: { id: 900, conclusion: 'failure', check_suite: { head_branch: 'main' } },
    })).projectEvents).toBeUndefined();
    const failedWorkflow = await deliver('workflow_run', 'workflow-1', {
      installation: { id: 42 }, action: 'completed',
      repository: { id: 99, full_name: 'acme/app' },
      workflow_run: { event: 'push', head_repository: { id: 99 }, id: 700, name: 'Deploy', run_attempt: 2, conclusion: 'failure',
        head_branch: 'main', head_sha: 'merged-sha', html_url: 'https://github.com/acme/app/actions/runs/700',
        pull_requests: [{ head: { ref: `tavya/${task.id}` } }],
      },
    });
    expect(failedWorkflow.projectEvents).toEqual([expect.objectContaining({
      projectId: project.id, type: 'github.workflow.failed', payload: expect.objectContaining({
        repository: 'acme/app', workflow: 'Deploy', runId: 700, attempt: 2,
        branch: 'main', headSha: 'merged-sha', originatingTaskId: task.id,
      }),
    })]);
    // The release workflows run after CI, on a schedule or on a dispatch, never
    // on a push; a failure of one on the default branch still needs a repair.
    for (const [index, [name, event]] of [['Deploy', 'workflow_run'], ['Promote', 'schedule'],
      ['Production check', 'schedule'], ['Promote', 'workflow_dispatch'], ['CLI release check', 'schedule']].entries()) {
      const release = await deliver('workflow_run', `release-${index}`, {
        installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
        workflow_run: { event, head_repository: { id: 99 }, id: 710 + index, name, run_attempt: 1, conclusion: 'failure',
          head_branch: 'main', head_sha: `release-sha-${index}`, html_url: `https://github.com/acme/app/actions/runs/${710 + index}` },
      });
      expect(release.projectEvents).toEqual([expect.objectContaining({ type: 'github.workflow.failed',
        payload: expect.objectContaining({ workflow: name, runId: 710 + index }) })]);
    }
    // Any other workflow started that way, or a release one on another branch, is not.
    for (const [index, run] of [{ name: 'Live', event: 'schedule', head_branch: 'main' },
      { name: 'Deploy', event: 'workflow_run', head_branch: 'feature' },
      { name: 'Deploy', event: 'pull_request', head_branch: 'main' }].entries()) {
      const other = await deliver('workflow_run', `not-release-${index}`, {
        installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
        workflow_run: { head_repository: { id: 99 }, id: 720 + index, run_attempt: 1, conclusion: 'failure', head_sha: 'other', ...run },
      });
      expect(other.projectEvents).toBeUndefined();
    }
    const successfulCi = await deliver('workflow_run', 'workflow-ci-success', {
      installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
      workflow_run: { event: 'push', head_repository: { id: 99 }, id: 702, name: 'CI', status: 'completed', conclusion: 'success',
        head_branch: 'main', head_sha: 'validated-sha', html_url: 'https://github.com/acme/app/actions/runs/702' },
    });
    expect(successfulCi).toMatchObject({ accepted: true });
    const passwordStorePush = await deliver('push', 'push-main', {
      installation: { id: 42 }, ref: 'refs/heads/main', after: 'store-sha-2',
      repository: { id: 99, full_name: 'acme/app' },
    });
    expect(passwordStorePush.vaultPushes).toEqual([{ organizationId: organization.id,
      repositoryId: repository.id, revision: 'store-sha-2' }]);
    expect(await deliver('push', 'push-feature', {
      installation: { id: 42 }, ref: 'refs/heads/feature', after: 'feature-sha',
      repository: { id: 99, full_name: 'acme/app' },
    })).toEqual({ accepted: true });
    expect((await store.kvEntries('github:deployment-expectation:'))).toHaveLength(1);
    // Presence, not completion, satisfies the expectation. A protected
    // environment can leave a perfectly real deployment waiting for approval.
    await deliver('workflow_run', 'workflow-deploy-waiting', {
      installation: { id: 42 }, action: 'requested', repository: { id: 99, full_name: 'acme/app' },
      workflow_run: { event: 'workflow_run', head_repository: { id: 99 }, id: 703, name: 'Deploy', status: 'waiting', conclusion: null,
        head_branch: 'main', head_sha: 'validated-sha' },
    });
    expect((await store.kvEntries('github:deployment-expectation:'))).toEqual([]);
    const featureFailure = await deliver('workflow_run', 'workflow-2', {
      installation: { id: 42 }, action: 'completed', repository: { id: 99, full_name: 'acme/app' },
      workflow_run: { id: 701, name: 'CI', conclusion: 'failure', head_branch: 'feature', head_sha: 'x' },
    });
    expect(featureFailure.projectEvents).toBeUndefined();
    // A branch no karmax task owns is accepted and produces nothing to dispatch.
    expect(await deliver('pull_request', 'pr-2', pull('feature/manual'))).toEqual({ accepted: true });
    // Neither does a branch naming a task in an organization that did not install
    // this App — an installation drives only its own tenant's tasks.
    expect(await deliver('pull_request', 'pr-3', pull(`tavya/${otherTask.id}`))).toEqual({ accepted: true });
    // …nor one naming a task that does not exist at all.
    expect(await deliver('pull_request', 'pr-4', pull('tavya/task_ghost'))).toEqual({ accepted: true });
    // Deliveries are still de-duplicated by id.
    expect((await deliver('pull_request', 'pr-1', pull(`tavya/${task.id}`))).accepted).toBe(false);
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('turns every delivery for an attached repository into a project event', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-inbox-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, 'webhook-secret', INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Hookworks', ownerUserId: 'owner' }));
    (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const project = (await store.createProject('App', {}, organization.id));
    const second = (await store.createProject('Docs', {}, organization.id));
    const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github',
      providerId: '99', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git', defaultBranch: 'main', private: true }));
    (await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
    (await store.attachProjectRepository({ projectId: second.id, repositoryId: repository.id }));
    const service = (await GitHubAppService.create(store, broker, { appId: '123', appSlug: 'tavya-test' }));
    const deliver = async (event: string, id: string, body: unknown) => {
      const raw = Buffer.from(JSON.stringify(body));
      return service.handleWebhook(event, id, raw, `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`);
    };
    const labeled = (sender: Record<string, unknown>) => ({
      installation: { id: 42 }, action: 'labeled', sender,
      repository: { id: 99, full_name: 'acme/app', html_url: 'https://github.com/acme/app', hooks_url: 'https://api.github.com/x' },
      label: { name: 'planned', url: 'https://api.github.com/labels/planned' },
      issue: { number: 12, title: 'Dark mode', html_url: 'https://github.com/acme/app/issues/12', comments_url: 'https://api.github.com/c',
        body: 'x'.repeat(100_000), labels: [{ name: 'planned' }] },
    });

    const result = await deliver('issues', 'delivery-issue-1', labeled({ login: 'octocat', type: 'User' }));
    expect(result.inbox?.map((event) => event.projectId).sort()).toEqual([project.id, second.id].sort());
    const [event] = result.inbox!;
    expect(event).toMatchObject({ organizationId: organization.id, type: 'github.issues.labeled', key: 'delivery-issue-1',
      subject: 'https://github.com/acme/app/issues/12', origin: 'external',
      payload: { action: 'labeled', label: { name: 'planned' }, issue: { number: 12, labels: [{ name: 'planned' }] } } });
    // API links go; the page link stays; an oversized body is shortened, never refused.
    expect(JSON.stringify(event!.payload)).not.toMatch(/api\.github\.com|"installation"/);
    expect((event!.payload as any).repository.html_url).toBe('https://github.com/acme/app');
    expect((event!.payload as any)._truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(event!.payload)).length).toBeLessThanOrEqual(64 * 1024);

    // What the App itself did on GitHub comes back marked as its own.
    const echo = await deliver('issues', 'delivery-issue-2', labeled({ login: 'tavya-test[bot]', type: 'Bot' }));
    expect(echo.inbox?.[0]?.origin).toBe('self');

    // A comment is about its issue (or pull request), so the issue's followers hear it.
    const comment = await deliver('issue_comment', 'delivery-comment-1', { installation: { id: 42 }, action: 'created',
      sender: { login: 'octocat', type: 'User' }, repository: { id: 99, full_name: 'acme/app' },
      issue: { number: 12, html_url: 'https://github.com/acme/app/issues/12' },
      comment: { body: 'also the footer', html_url: 'https://github.com/acme/app/issues/12#issuecomment-1' } });
    expect(comment.inbox?.[0]).toMatchObject({ type: 'github.issue_comment.created', subject: 'https://github.com/acme/app/issues/12' });

    // A repository no project has, or no repository at all, is not a project event.
    expect((await deliver('issues', 'delivery-issue-3', { ...labeled({ login: 'x', type: 'User' }),
      repository: { id: 7, full_name: 'acme/other' } })).inbox).toBeUndefined();
    expect((await deliver('push', 'delivery-push', { installation: { id: 42 }, ref: 'refs/heads/feature',
      repository: { id: 99, full_name: 'acme/app' } })).inbox).toMatchObject([{ type: 'github.push' }, { type: 'github.push' }]);
  });

  it('removes deploy keys left by an older karmax version during reconciliation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-key-migration-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Migration', ownerUserId: 'owner' }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '9', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github',
      providerId: '8', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git',
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    const cloneHandle = `github:repository:${repository.id}:clone`;
    const writeHandle = `github:repository:${repository.id}:write`;
    (await broker.registerHandle(cloneHandle, 'OLD-CLONE-KEY', INSTALLATION_SCOPE));
    (await broker.registerHandle(writeHandle, 'OLD-WRITE-KEY', INSTALLATION_SCOPE));
    (await store.setRepositoryDeployKeys({ repositoryId: repository.id, cloneKeyId: '201',
      writeKeyId: '202', cloneHandle, writeHandle }));
    const deleted: string[] = [];
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/app/installations/9') return Response.json({ id: 9, account: { login: 'acme' } });
      if (url.pathname === '/app/installations/9/access_tokens')
        return Response.json({ token: 'token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') return Response.json({ repositories: [{ id: 8, name: 'app', private: true,
        ssh_url: 'git@github.com:acme/app.git', default_branch: 'main', owner: { login: 'acme' } }] });
      if (url.pathname.startsWith('/repos/acme/app/keys/') && init.method === 'DELETE') {
        deleted.push(url.pathname); return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', fetch: fakeFetch as typeof fetch }));
    await expect(service.connectInstallation(organization.id, '9')).resolves.toBeTruthy();
    expect(deleted).toEqual(['/repos/acme/app/keys/201', '/repos/acme/app/keys/202']);
    expect((await store.repositoryDeployKeys(repository.id))).toBeUndefined();
    expect(await broker.hasHandle(cloneHandle)).toBe(false);
    expect(await broker.hasHandle(writeHandle)).toBe(false);
    (await store.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('GitHub App failure and suspension handling', () => {
  const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } }).privateKey;

  const harness = async (fetcher: (url: URL, init: RequestInit) => Promise<Response>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-fail-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, rsa(), INSTALLATION_SCOPE));
    (await broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, 'webhook-secret', INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const service = (await GitHubAppService.create(store, broker, { appId: '123', appSlug: 'karmax-test',
      fetch: ((input: any, init: RequestInit = {}) => fetcher(new URL(String(input)), init)) as typeof fetch,
      sleep: async () => {} })); // do not actually wait out the 5xx backoff
    const deliver = (event: string, id: string, body: unknown) => {
      const raw = Buffer.from(JSON.stringify(body));
      return service.handleWebhook(event, id, raw,
        `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`);
    };
    return { dir, store, broker, organization, service, deliver };
  };

  it('releases the delivery claim when the reconcile fails, so a redelivery is not discarded', async () => {
    let failing = true;
    const h = (await harness(async (url) => {
      if (url.pathname === '/app/installations/42') return Response.json({ id: 42, account: { login: 'acme', type: 'Organization' } });
      if (url.pathname === '/app/installations/42/access_tokens')
        return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories')
        return failing ? new Response('boom', { status: 500 }) : Response.json({ repositories: [] });
      return new Response('not found', { status: 404 });
    }));
    (await h.store.upsertGitConnection({ organizationId: h.organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));

    const body = { installation: { id: 42 }, action: 'added' };
    // The claim used to be permanent: the exception became a gateway error, GitHub
    // redelivered, and the redelivery short-circuited as a duplicate — losing the
    // reconcile forever.
    await expect(h.deliver('installation_repositories', 'd-1', body)).rejects.toThrow(/500/);
    failing = false;
    const retry = await h.deliver('installation_repositories', 'd-1', body);
    expect(retry).toMatchObject({ accepted: true, reconciled: 0 });
    // A successful delivery IS still deduped.
    expect(await h.deliver('installation_repositories', 'd-1', body)).toMatchObject({ accepted: false });
    (await h.store.close()); fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('retries failed webhook processing without a GitHub redelivery', async () => {
    let failing = true;
    const h = await harness(async (url) => {
      if (url.pathname.endsWith('/access_tokens')) return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') return failing ? new Response('unavailable', { status: 503 }) : Response.json({ repositories: [] });
      return new Response('', { status: 404 });
    });
    try {
      await h.store.upsertGitConnection({ organizationId: h.organization.id, provider: 'github', installationId: '42', accountLogin: 'acme' });
      const raw = Buffer.from(JSON.stringify({ installation: { id: 42 }, action: 'added' }));
      const signature = `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`;
      const results: unknown[] = [];
      const dispatch = async (result: unknown) => { results.push(result); };
      await expect(h.service.deliverWebhook('installation_repositories', 'durable', raw, signature, dispatch)).rejects.toThrow();
      failing = false;
      const now = Date.now() + 600_000;
      for (let index = 0; index < 100; index++) await h.store.kvSet(`github:webhook-pending:000-${index}`,
        JSON.stringify({ nextAt: now + 60_000, leaseUntil: 0 }));
      await h.service.retryWebhooks(dispatch, now);
      expect(results).toEqual([expect.objectContaining({ accepted: true, reconciled: 0 })]);
      expect(await h.store.kvEntries('github:webhook-pending:')).toHaveLength(100);
    } finally { await h.store.close(); fs.rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('un-suspends an installation on the unsuspend webhook', async () => {
    const h = (await harness(async (url) => {
      if (url.pathname === '/app/installations/42/access_tokens')
        return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') return Response.json({ repositories: [] });
      return new Response('not found', { status: 404 });
    }));
    const connection = (await h.store.upsertGitConnection({ organizationId: h.organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    await h.deliver('installation', 'd-suspend', { installation: { id: 42 }, action: 'suspend' });
    expect((await h.store.getGitConnection(connection.id))!.suspendedAt).toBeTruthy();
    // Before the fix this fell through to reconcile() → installationToken() →
    // "installation is suspended", and nothing but a browser reinstall cleared it.
    const resumed = await h.deliver('installation', 'd-unsuspend', { installation: { id: 42 }, action: 'unsuspend' });
    expect(resumed).toMatchObject({ accepted: true });
    expect((await h.store.getGitConnection(connection.id))!.suspendedAt).toBeUndefined();
    (await h.store.close()); fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('can still delete an organization whose installation is suspended', async () => {
    const h = (await harness(async () => new Response('not found', { status: 404 })));
    const connection = (await h.store.upsertGitConnection({ organizationId: h.organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization', suspendedAt: Date.now() }));
    const repository = (await h.store.upsertRepository({ organizationId: h.organization.id, provider: 'github',
      providerId: '7', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git',
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));
    (await h.broker.registerHandle(`repokey:${repository.id}:clone`, 'CLONE', INSTALLATION_SCOPE));
    (await h.broker.registerHandle(`repokey:${repository.id}:write`, 'WRITE', INSTALLATION_SCOPE));
    (await h.store.setRepositoryDeployKeys({ repositoryId: repository.id, cloneKeyId: '1', writeKeyId: '2',
      cloneHandle: `repokey:${repository.id}:clone`, writeHandle: `repokey:${repository.id}:write` }));

    // installationToken() refuses to mint for a suspended installation, so minting
    // unconditionally made every retry of the org delete fail identically.
    await expect(h.service.disconnectOrganization(h.organization.id)).resolves.toBeUndefined();
    expect(await h.broker.hasHandle(`repokey:${repository.id}:clone`)).toBe(false);
    expect(await h.broker.hasHandle(`repokey:${repository.id}:write`)).toBe(false);
    (await h.store.close()); fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('honours retry-after and retries 5xx, but never retries a plain 403', async () => {
    const seen: string[] = [];
    const waits: number[] = [];
    let attempt = 0;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-retry-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, rsa(), INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const service = (await GitHubAppService.create(store, broker, { appId: '123',
      sleep: async (ms) => { waits.push(ms); },
      fetch: (async (input: any) => {
        const url = new URL(String(input));
        seen.push(url.pathname);
        if (url.pathname === '/app/installations/42/access_tokens')
          return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        if (url.pathname === '/installation/repositories') {
          attempt++;
          // Secondary rate limit, then a transient 5xx, then success.
          if (attempt === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
          if (attempt === 2) return new Response('bad gateway', { status: 502 });
          return Response.json({ repositories: [] });
        }
        if (url.pathname === '/installation/repositories/forbidden') return new Response('forbidden', { status: 403 });
        return new Response('not found', { status: 404 });
      }) as typeof fetch }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'User' }));

    await expect(service.reconcile(connection)).resolves.toEqual([]);
    expect(waits).toEqual([2000, 2000]); // retry-after honoured, then 5xx backoff
    // A 403 with NO rate-limit headers is a permissions error, not a limit —
    // surfaced at once, with no retries and no extra sleeps.
    const waitsBefore = waits.length;
    await expect((service as any).request('/installation/repositories/forbidden', 't')).rejects.toThrow(/403/);
    expect(seen.filter((p) => p === '/installation/repositories/forbidden')).toHaveLength(1);
    expect(waits).toHaveLength(waitsBefore);
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  it('never retries a non-idempotent token mint, while legacy key deletion is retryable', async () => {
    let mints = 0;
    let deleteAttempts = 0;
    const h = (await harness(async (url, init) => {
      if (url.pathname === '/app/installations/42/access_tokens') {
        mints++;
        return new Response('service unavailable', { status: 503 });
      }
      return new Response('not found', { status: 404 });
    }));
    const connection = (await h.store.upsertGitConnection({ organizationId: h.organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
    const repository = (await h.store.upsertRepository({ organizationId: h.organization.id, provider: 'github',
      providerId: '8', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git',
      defaultBranch: 'main', private: true, gitConnectionId: connection.id }));

    await expect(h.service.repositoryCloneToken(repository)).rejects.toThrow(/503/);
    expect(mints).toBe(1);

    // DELETE of a specific legacy key id is safe to retry.
    const request = (h.service as any).request.bind(h.service);
    const del = async (u: URL, init: RequestInit) => {
      if (u.pathname === '/repos/acme/app/keys/7' && init.method === 'DELETE')
        return ++deleteAttempts === 1 ? new Response('boom', { status: 502 }) : new Response(null, { status: 204 });
      return new Response('not found', { status: 404 });
    };
    (h.service as any).fetcher = ((input: any, init: RequestInit = {}) => del(new URL(String(input)), init)) as typeof fetch;
    await expect(request('/repos/acme/app/keys/7', 't', { method: 'DELETE' })).resolves.toBeUndefined();
    expect(deleteAttempts).toBe(2);
    (await h.store.close()); fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('bounds the retry budget on the webhook-serving path', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const h = (await harness(async (url) => {
      if (url.pathname === '/app/installations/42/access_tokens')
        return Response.json({ token: 't', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') {
        attempts++;
        // A minute-long backoff is honoured on an ordinary call, but GitHub
        // abandons a webhook delivery after ~10s — sleeping it out holds the HTTP
        // response open for nothing.
        return new Response('unavailable', { status: 503, headers: { 'retry-after': '60' } });
      }
      return new Response('not found', { status: 404 });
    }));
    (h.service as any).options.sleep = async (ms: number) => { waits.push(ms); };
    (await h.store.upsertGitConnection({ organizationId: h.organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));

    await expect(h.deliver('installation_repositories', 'd-slow', { installation: { id: 42 }, action: 'added' }))
      .rejects.toThrow(/503/);
    expect(waits).toEqual([]); // a 60s wait does not fit the webhook budget
    expect(attempts).toBe(1);
    // Off the webhook path the same failure still gets its full retry budget.
    await expect((h.service as any).request('/installation/repositories', 't')).rejects.toThrow(/503/);
    expect(waits).toEqual([60_000, 60_000, 60_000]);
    (await h.store.close()); fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('caches an installation token even when GitHub sends an unparseable expiry', async () => {
    let mints = 0;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-tokcache-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, rsa(), INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
    const service = (await GitHubAppService.create(store, broker, { appId: '123', fetch: (async (input: any) => {
      if (new URL(String(input)).pathname.endsWith('/access_tokens')) {
        mints++;
        return Response.json({ token: `t-${mints}`, expires_at: 'not-a-date' }); // Date.parse ⇒ NaN
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'User' }));

    // NaN > x is always false, so the cache never hit and every call re-minted.
    expect(await service.installationToken(connection)).toBe('t-1');
    expect(await service.installationToken(connection)).toBe('t-1');
    expect(mints).toBe(1);
    // Concurrent callers share one in-flight mint.
    const fresh = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '43', accountLogin: 'acme2', accountType: 'User' }));
    const [a, b, c] = await Promise.all([service.installationToken(fresh), service.installationToken(fresh), service.installationToken(fresh)]);
    expect([a, b, c]).toEqual([a, a, a]);
    expect(mints).toBe(2);
    // A permission-upgrade observation drops the old token once, but repeated
    // landing polls inside the cooldown do not create a mint storm.
    expect(service.invalidateInstallationToken(connection.id)).toBe(true);
    expect(service.invalidateInstallationToken(connection.id)).toBe(false);
    expect(await service.installationToken(connection)).toBe('t-3');
    expect(mints).toBe(3);
    // A suspended connection is refused even while a valid token is cached.
    (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin: 'acme', accountType: 'User', suspendedAt: Date.now() }));
    await expect(service.installationToken((await store.getGitConnection(connection.id))!)).rejects.toThrow(/suspended/);
    (await store.close()); fs.rmSync(dir, { recursive: true, force: true });
  });

  // Master CI went red on ~1 in 6 merges (2026-10-01..09), and every red run
  // became a "Repair failed GitHub workflow" task: flaky tests that pass on a
  // rerun, and runs a newer merge had already superseded. GitHub settles both.
  it('opens a recovery task only for a failure that is current and survives one rerun', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-recovery-gate-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    try {
      (await broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, 'webhook-secret', INSTALLATION_SCOPE));
      const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
      (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
      let listed: Array<Record<string, unknown>> = [];
      let rerunStatus = 201;
      let listStatus = 200;
      // What GitHub says of a run when a rerun request failed: its latest attempt.
      let current: { run_attempt: number; status: string } | undefined;
      const reruns: string[] = [];
      const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        if (url.pathname === '/app/installations/42/access_tokens')
          return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        if (url.pathname === '/repos/acme/app/actions/workflows/5/runs') {
          expect(Object.fromEntries(url.searchParams)).toMatchObject({ branch: 'main', event: 'push' });
          return listStatus === 200 ? Response.json({ total_count: listed.length, workflow_runs: listed })
            : Response.json({ message: 'Server Error' }, { status: listStatus });
        }
        const rerun = url.pathname.match(/^\/repos\/acme\/app\/actions\/runs\/(\d+)\/rerun-failed-jobs$/);
        if (rerun && init.method === 'POST') {
          reruns.push(rerun[1]!);
          return rerunStatus === 201 ? new Response(null, { status: 201 })
            : Response.json({ message: 'Resource not accessible by integration' }, { status: rerunStatus });
        }
        const read = url.pathname.match(/^\/repos\/acme\/app\/actions\/runs\/(\d+)$/);
        if (read && current) return Response.json({ id: Number(read[1]), workflow_id: 5, ...current });
        return Response.json({ message: `unexpected ${url.pathname}` }, { status: 404 });
      };
      const service = (await GitHubAppService.create(store, broker, { appId: '123', fetch: fakeFetch as typeof fetch,
        sleep: async () => {} }));
      const organization = (await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' }));
      const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
        installationId: '42', accountLogin: 'acme', accountType: 'Organization' }));
      const repository = (await store.upsertRepository({ organizationId: organization.id, provider: 'github',
        providerId: '99', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git', defaultBranch: 'main',
        private: true, gitConnectionId: connection.id }));
      const project = (await store.createProject('App', {}, organization.id));
      (await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id }));
      let delivery = 0;
      const failed = async (run: { id: number; number: number; attempt?: number; sha: string; conclusion?: string }) => {
        const raw = Buffer.from(JSON.stringify({ installation: { id: 42 }, action: 'completed',
          repository: { id: 99, full_name: 'acme/app' },
          workflow_run: { event: 'push', head_repository: { id: 99 }, id: run.id, name: 'CI', workflow_id: 5,
            run_number: run.number, run_attempt: run.attempt ?? 1, status: 'completed',
            conclusion: run.conclusion ?? 'failure', head_branch: 'main', head_sha: run.sha,
            html_url: `https://github.com/acme/app/actions/runs/${run.id}` } }));
        const result = await service.handleWebhook('workflow_run', `delivery-${++delivery}`, raw,
          `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`);
        return result.projectEvents ?? [];
      };
      const listedRun = (id: number, number: number, sha: string, status = 'in_progress') => ({
        id, workflow_id: 5, run_number: number, run_attempt: 1, event: 'push', status, head_branch: 'main', head_sha: sha,
      });

      // The tip's first failure: rerun its failed jobs once, no task yet.
      listed = [listedRun(1669, 1669, 'tip')];
      expect(await failed({ id: 1669, number: 1669, sha: 'tip' })).toEqual([]);
      expect(reruns).toEqual(['1669']);
      // Redelivered: still one rerun, still no task.
      expect(await failed({ id: 1669, number: 1669, sha: 'tip' })).toEqual([]);
      expect(reruns).toEqual(['1669']);
      // The rerun failed too: a real failure, so a recovery task.
      expect(await failed({ id: 1669, number: 1669, attempt: 2, sha: 'tip' })).toEqual([
        expect.objectContaining({ projectId: project.id, type: 'github.workflow.failed',
          payload: expect.objectContaining({ runId: 1669, attempt: 2, headSha: 'tip' }) }),
      ]);
      expect(reruns).toEqual(['1669']);

      // A failure a newer merge's run already covers is left to that run,
      // whichever attempt it is and whether or not that run has finished.
      listed = [listedRun(1636, 1636, 'newer'), listedRun(1633, 1633, 'older', 'completed')];
      expect(await failed({ id: 1633, number: 1633, sha: 'older' })).toEqual([]);
      expect(await failed({ id: 1633, number: 1633, attempt: 2, sha: 'older' })).toEqual([]);
      expect(reruns).toEqual(['1669']);

      // Failures a rerun cannot fix go straight to a task.
      listed = [];
      expect(await failed({ id: 1700, number: 1700, sha: 'config', conclusion: 'startup_failure' })).toHaveLength(1);
      expect(reruns).toEqual(['1669']);

      // When GitHub refuses the rerun (an installation without Actions write)
      // or the runs cannot be listed, the failure still gets a task.
      rerunStatus = 403;
      expect(await failed({ id: 1701, number: 1701, sha: 'refused' })).toHaveLength(1);
      expect(await failed({ id: 1701, number: 1701, sha: 'refused' })).toHaveLength(1);
      expect(reruns).toEqual(['1669', '1701']);
      rerunStatus = 201;
      listStatus = 500;
      expect(await failed({ id: 1702, number: 1702, sha: 'unlisted' })).toEqual([]);
      expect(reruns).toEqual(['1669', '1701', '1702']);
      expect(await failed({ id: 1702, number: 1702, attempt: 2, sha: 'unlisted' })).toHaveLength(1);

      // A refused or lost request does not mean no rerun: GitHub may have taken it,
      // or be running one somebody else asked for. The run itself says.
      listStatus = 200;
      rerunStatus = 502;
      current = { run_attempt: 2, status: 'in_progress' };
      expect(await failed({ id: 1703, number: 1703, sha: 'lost' })).toEqual([]);
      expect(await failed({ id: 1703, number: 1703, sha: 'lost' })).toEqual([]);
      expect(await failed({ id: 1703, number: 1703, attempt: 2, sha: 'lost' })).toHaveLength(1);
      current = { run_attempt: 1, status: 'completed' };
      expect(await failed({ id: 1704, number: 1704, sha: 'never' })).toHaveLength(1);
      expect(reruns).toEqual(['1669', '1701', '1702', '1703', '1704']);
    } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// Production check 46745600565 (2026-12-01): its rerun started and passed, yet a repair
// task opened. Organizations that share an installation each have their own repository
// row, and hear the same delivery at once. Production check 48370363385 (2026-12-09)
// again: each asked for the rerun, GitHub took one and refused the other, and its run
// still read attempt 1 to the refused one. So one claim per GitHub run asks once.
async function sharedInstallationFailure(rerunStatus: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-shared-rerun-'));
  const store = await Store.create(':memory:');
  const broker = new CredentialBroker(new Vault(dir));
  try {
    await broker.registerHandle(GITHUB_APP_WEBHOOK_SECRET_HANDLE, 'webhook-secret', INSTALLATION_SCOPE);
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE);
    let rerunning = false;
    const answers: number[] = [];
    const service = await GitHubAppService.create(store, broker, { appId: '123',
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/app/installations/42/access_tokens')
          return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        if (pathname.endsWith('/rerun-failed-jobs') && init.method === 'POST') {
          // GitHub answers a while later, as over the network.
          await new Promise((resolve) => setTimeout(resolve, 20));
          const status = rerunning ? 403 : rerunStatus;
          if (status === 201) rerunning = true;
          answers.push(status);
          return status === 201 ? new Response(null, { status })
            : Response.json({ message: rerunning ? 'This workflow is already running' : 'Resource not accessible by integration' }, { status });
        }
        // Its run reads attempt 1 for a while after a rerun is taken.
        if (pathname === '/repos/acme/app/actions/runs/7') return Response.json({ id: 7, run_attempt: 1, status: 'completed' });
        return Response.json({ total_count: 0, workflow_runs: [] });
      }) as typeof fetch });
    for (const name of ['First', 'Second']) {
      const organization = await store.createOrganization({ name, ownerUserId: 'owner' });
      const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
        installationId: '42', accountLogin: 'acme', accountType: 'User' });
      const repository = await store.upsertRepository({ organizationId: organization.id, provider: 'github',
        providerId: '99', owner: 'acme', name: 'app', sshUrl: 'git@github.com:acme/app.git', defaultBranch: 'main',
        private: true, gitConnectionId: connection.id });
      const project = await store.createProject('App', {}, organization.id);
      await store.attachProjectRepository({ projectId: project.id, repositoryId: repository.id });
    }
    const raw = Buffer.from(JSON.stringify({ installation: { id: 42 }, action: 'completed',
      repository: { id: 99, full_name: 'acme/app' },
      workflow_run: { event: 'schedule', head_repository: { id: 99 }, id: 7, name: 'Production check', workflow_id: 5,
        run_number: 1374, run_attempt: 1, status: 'completed', conclusion: 'failure', head_branch: 'main', head_sha: 'tip',
        html_url: 'https://github.com/acme/app/actions/runs/7' } }));
    const result = await service.handleWebhook('workflow_run', 'delivery', raw,
      `sha256=${crypto.createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`);
    return { answers, projectEvents: result.projectEvents ?? [] };
  } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

it('opens no recovery task in any organization sharing an installation once GitHub reruns', async () => {
  const { answers, projectEvents } = await sharedInstallationFailure(201);
  expect(answers).toEqual([201]);
  expect(projectEvents).toEqual([]);
});

it('opens a recovery task in every organization sharing an installation when GitHub refuses the rerun', async () => {
  const { answers, projectEvents } = await sharedInstallationFailure(403);
  expect(answers).toEqual([403]);
  expect(projectEvents.map((event) => event.type)).toEqual(['github.workflow.failed', 'github.workflow.failed']);
});

it('bounds GitHub provisioning requests with an abort signal (PS-7)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-timeout-'));
  const store = await Store.create(':memory:');
  let signal: AbortSignal | null | undefined;
  try {
    const app = await GitHubAppService.create(store, new CredentialBroker(new Vault(dir)), { fetch: async (_input, init) => {
      signal = init?.signal; return Response.json({ ok: true });
    } });
    await (app as any).request('/repos/example/wiki', 'fixture');
    expect(signal).toBeInstanceOf(AbortSignal);
  } finally { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// Who can have a repository made where: a GitHub organization's repositories are
// made by the installation, so anyone tavya lets create them may; a personal
// account takes them only from its owner (GitHub's POST /user/repos makes one in
// the *caller's* account, so anyone else must be refused before GitHub acts).
describe('creating repositories in a connected account', () => {
  async function fixture(accountType: 'User' | 'Organization', accountLogin: string, options: { installationRefuses?: boolean; personRefused?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-create-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Team', ownerUserId: 'owner' }));
    const connection = (await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '42', accountLogin, accountType }));
    const people: Record<string, { id: number; login: string }> = { 'pat-token': { id: 7, login: 'pat' }, 'srajma-token': { id: 8, login: 'srajma' } };
    const calls: Array<{ method: string; path: string; auth: string }> = [];
    let nextId = 100;
    const created = new Map<string, unknown>();
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const auth = String((init.headers as Record<string, string> | undefined)?.authorization ?? '').replace(/^Bearer /, '');
      calls.push({ method, path: url.pathname, auth });
      const repository = (owner: string, name: string) => ({ id: nextId++, name, private: true, ssh_url: `git@github.com:${owner}/${name}.git`, default_branch: 'main', owner: { login: owner } });
      const payload = (owner: string) => {
        const made = repository(owner, JSON.parse(String(init.body)).name);
        created.set(`${owner}/${made.name}`, made);
        return Response.json(made);
      };
      if (url.pathname === '/user' && people[auth]) return Response.json(people[auth]);
      if (url.pathname === '/app/installations/42/access_tokens')
        return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/user/repos' && method === 'POST' && people[auth]) return payload(people[auth]!.login);
      if (url.pathname === `/orgs/${accountLogin}/repos` && method === 'POST') {
        if (options.installationRefuses && auth === 'installation-token')
          return Response.json({ message: 'Resource not accessible by integration', status: '403' }, { status: 403 });
        if (options.personRefused && auth === 'pat-token')
          return Response.json({ message: 'You need admin access to the organization before adding a repository to it.' }, { status: 403 });
        return payload(accountLogin);
      }
      if (/^\/user\/installations\/42\/repositories\/\d+$/.test(url.pathname) && method === 'PUT') return new Response(null, { status: 204 });
      // The installation sees what it (or anyone) made; nothing else exists.
      const existing = created.get(url.pathname.replace(/^\/repos\//, ''));
      if (url.pathname.startsWith('/repos/') && method === 'GET' && existing) return Response.json(existing);
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', clientId: 'Iv1.client', fetch: fakeFetch as typeof fetch }));
    const link = (userId: string, token: string) => service.adoptUserAuthorization(userId, String(people[token]!.id), {
      accessToken: token, accessTokenExpiresAt: new Date(Date.now() + 3600_000) });
    const close = async () => { (await store.close()); fs.rmSync(dir, { recursive: true, force: true }); };
    return { store, service, connection, calls, link, close };
  }

  it('refuses to make one in someone else’s personal account, before GitHub could put it in the caller’s', async () => {
    const { service, connection, calls, link, close } = await fixture('User', 'srajma');
    await link('pat-user', 'pat-token');
    await expect(service.createRepository(connection.id, 'pat-user', { name: 'corruption-detector' }))
      .rejects.toMatchObject({ status: 403, message: expect.stringMatching(/^Only srajma can create repositories in their personal GitHub account\. Connect your own GitHub account/) });
    expect(calls.some((call) => call.method === 'POST' && call.path.endsWith('/repos'))).toBe(false);
    expect(await service.canCreateRepositories(connection, 'pat-user')).toBe(false);
    expect(await service.repositoryCreator(connection, ['pat-user'])).toBeUndefined();
    await close();
  });

  it('makes one in a personal account as its owner', async () => {
    const { service, connection, calls, link, close } = await fixture('User', 'srajma');
    await link('srajma-user', 'srajma-token');
    await expect(service.createRepository(connection.id, 'srajma-user', { name: 'corruption-detector' }))
      .resolves.toMatchObject({ owner: 'srajma', name: 'corruption-detector', gitConnectionId: connection.id });
    expect(calls.find((call) => call.method === 'POST' && call.path.endsWith('/repos'))).toMatchObject({ path: '/user/repos', auth: 'srajma-token' });
    expect(await service.canCreateRepositories(connection, 'srajma-user')).toBe(true);
    expect(await service.repositoryCreator(connection, ['pat-user', 'srajma-user'])).toEqual({ userId: 'srajma-user' });
    await close();
  });

  it('has the installation make one in a GitHub organization, for anyone tavya lets', async () => {
    const { service, connection, calls, close } = await fixture('Organization', 'acme');
    await expect(service.createRepository(connection.id, 'no-github-user', { name: 'corruption-detector' }))
      .resolves.toMatchObject({ owner: 'acme', name: 'corruption-detector', gitConnectionId: connection.id });
    expect(calls.find((call) => call.method === 'POST' && call.path.endsWith('/repos'))).toMatchObject({ path: '/orgs/acme/repos', auth: 'installation-token' });
    expect(await service.canCreateRepositories(connection, 'no-github-user')).toBe(true);
    expect(await service.repositoryCreator(connection, ['no-github-user'])).toEqual({});
    // The wiki, made by the installation alone.
    await expect(service.ensureRepository(connection.id, undefined, { name: 'site-wiki-1', private: true }))
      .resolves.toMatchObject({ owner: 'acme', name: 'site-wiki-1' });
    await close();
  });

  it('makes one as the person when GitHub lets them, else by the installation, and says plainly when neither may', async () => {
    const asPerson = await fixture('Organization', 'acme');
    await asPerson.link('pat-user', 'pat-token');
    await expect(asPerson.service.createRepository(asPerson.connection.id, 'pat-user', { name: 'mine' })).resolves.toMatchObject({ owner: 'acme' });
    expect(asPerson.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/repos')).map((call) => call.auth)).toEqual(['pat-token']);
    await asPerson.close();

    // Not a member of that organization on GitHub: the installation makes it for them.
    const refused = await fixture('Organization', 'acme', { personRefused: true });
    await refused.link('pat-user', 'pat-token');
    await expect(refused.service.createRepository(refused.connection.id, 'pat-user', { name: 'theirs' })).resolves.toMatchObject({ owner: 'acme' });
    expect(refused.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/repos')).map((call) => call.auth)).toEqual(['pat-token', 'installation-token']);
    await refused.close();

    const neither = await fixture('Organization', 'acme', { installationRefuses: true });
    await expect(neither.service.createRepository(neither.connection.id, 'no-github-user', { name: 'corruption-detector' }))
      .rejects.toMatchObject({ status: 403, message: "tavya's GitHub app can't create repositories in acme yet. An owner of acme needs to approve its permissions on GitHub (Organization settings → Infrastructure → GitHub shows the update)." });
    await neither.close();
  });
});

describe('a repository transferred between installations', () => {
  // GitHub delivers the old and the new installation's webhooks in either order.
  // When the old one's reconcile runs first, the repository has already left its
  // list but its row still names the old connection: it must move, not be deleted.
  const setup = async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-github-transfer-'));
    const store = (await Store.create(':memory:'));
    const broker = new CredentialBroker(new Vault(dir));
    (await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } }).privateKey,
    INSTALLATION_SCOPE));
    const organization = (await store.createOrganization({ name: 'Tavya', ownerUserId: 'owner' }));
    const elsewhere = (await store.createOrganization({ name: 'Other', ownerUserId: 'other' }));
    const payload = (owner: string, name = 'app') => ({ id: 12345, name, private: true, archived: false,
      ssh_url: `git@github.com:${owner}/${name}.git`, default_branch: 'main', owner: { login: owner } });
    // installation id → its repositories, as GitHub lists them now.
    const lists = new Map<string, any[]>([['1', [payload('abhimanyupallavisudhir')]], ['2', []], ['3', []]]);
    const calls: Array<{ path: string; method: string; auth?: string }> = [];
    const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const auth = new Headers(init.headers).get('authorization') ?? undefined;
      calls.push({ path: url.pathname, method: init.method ?? 'GET', auth });
      const minted = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
      if (minted) return Response.json({ token: `token-${minted[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.pathname === '/installation/repositories') {
        const installation = auth?.replace('Bearer token-', '') ?? '';
        if (!lists.has(installation)) return new Response('not found', { status: 404 });
        return Response.json({ repositories: lists.get(installation) });
      }
      if (/\/keys\/\d+$/.test(url.pathname) && init.method === 'DELETE') return new Response(null, { status: 204 });
      return new Response('not found', { status: 404 });
    };
    const service = (await GitHubAppService.create(store, broker, { appId: '123', fetch: fakeFetch as typeof fetch }));
    const connect = (organizationId: string, installationId: string, accountLogin: string) => store.upsertGitConnection({
      organizationId, provider: 'github', installationId, accountLogin, accountType: 'Organization' });
    const oldConnection = await connect(organization.id, '1', 'abhimanyupallavisudhir');
    const newConnection = await connect(organization.id, '2', 'tavya-io');
    const [repository] = await service.reconcile(oldConnection);
    const project = await store.createProject('Transfer', {}, organization.id);
    await store.attachProjectRepository({ projectId: project.id, repositoryId: repository!.id });
    const transfer = (to: string) => {
      lists.set('1', []);
      lists.set(to, [payload('tavya-io', 'renamed')]);
    };
    const cleanup = async () => { (await store.close()); fs.rmSync(dir, { recursive: true, force: true }); };
    return { store, broker, service, organization, elsewhere, connect, oldConnection, newConnection, repository: repository!,
      project, transfer, lists, calls, cleanup };
  };

  it('moves the repository to the sibling connection in place when the old installation reconciles first', async () => {
    const { store, service, oldConnection, newConnection, repository, project, transfer, calls, cleanup } = await setup();
    const deleteRepository = vi.spyOn(store, 'deleteRepository');
    transfer('2');

    expect(await service.reconcile(oldConnection)).toEqual([]);
    expect(deleteRepository).not.toHaveBeenCalled();
    expect(await store.getRepository(repository.id)).toMatchObject({ id: repository.id, providerId: '12345',
      owner: 'tavya-io', name: 'renamed', sshUrl: 'git@github.com:tavya-io/renamed.git', gitConnectionId: newConnection.id });
    expect(await store.projectIdsForRepository(repository.id)).toEqual([project.id]);

    // The new installation's own webhook then finds it already there.
    expect((await service.reconcile(newConnection)).map((repo) => repo.id)).toEqual([repository.id]);
    expect(await service.reconcile(oldConnection)).toEqual([]);
    expect(deleteRepository).not.toHaveBeenCalled();
    expect(await store.projectIdsForRepository(repository.id)).toEqual([project.id]);
    expect(await store.listRepositories(repository.organizationId)).toHaveLength(1);
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    await cleanup();
  });

  it('lists each sibling installation once however many repositories left', async () => {
    const { store, service, oldConnection, connect, organization, transfer, lists, calls, cleanup } = await setup();
    const more = [12346, 12347, 12348].map((id) => ({ id, name: `r${id}`, private: true, archived: false,
      ssh_url: `git@github.com:abhimanyupallavisudhir/r${id}.git`, default_branch: 'main', owner: { login: 'abhimanyupallavisudhir' } }));
    lists.set('1', [...lists.get('1')!, ...more]);
    await service.reconcile(oldConnection);
    await connect(organization.id, '3', 'third');
    transfer('2');
    lists.set('2', [...lists.get('2')!, ...more.map((item) => ({ ...item, owner: { login: 'tavya-io' },
      ssh_url: `git@github.com:tavya-io/${item.name}.git` }))]);
    const before = calls.length;
    await service.reconcile(oldConnection);
    const listings = calls.slice(before).filter((call) => call.path === '/installation/repositories');
    expect(listings.map((call) => call.auth).sort()).toEqual(['Bearer token-1', 'Bearer token-2', 'Bearer token-3']);
    expect((await store.listRepositories(organization.id)).map((repo) => repo.owner)).toEqual(Array(4).fill('tavya-io'));
    await cleanup();
  });

  it('does not ask sibling installations when nothing left', async () => {
    const { service, oldConnection, calls, cleanup } = await setup();
    const before = calls.length;
    await service.reconcile(oldConnection);
    expect(calls.slice(before).filter((call) => call.path === '/installation/repositories')
      .map((call) => call.auth)).toEqual(['Bearer token-1']);
    await cleanup();
  });

  it('still deletes a repository no connection of the organization has', async () => {
    const { store, broker, service, oldConnection, repository, project, lists, calls, cleanup } = await setup();
    const cloneHandle = `github:repository:${repository.id}:clone`;
    const writeHandle = `github:repository:${repository.id}:write`;
    (await broker.registerHandle(cloneHandle, 'OLD-CLONE-KEY', INSTALLATION_SCOPE));
    (await broker.registerHandle(writeHandle, 'OLD-WRITE-KEY', INSTALLATION_SCOPE));
    (await store.setRepositoryDeployKeys({ repositoryId: repository.id, cloneKeyId: '201', writeKeyId: '202', cloneHandle, writeHandle }));
    lists.set('1', []);
    await service.reconcile(oldConnection);
    expect(await store.getRepository(repository.id)).toBeUndefined();
    expect(await store.projectIdsForRepository(repository.id)).toEqual([]);
    expect(project.id).toBeTruthy();
    expect(calls.filter((call) => call.method === 'DELETE').map((call) => [call.path, call.auth])).toEqual([
      ['/repos/abhimanyupallavisudhir/app/keys/201', 'Bearer token-1'],
      ['/repos/abhimanyupallavisudhir/app/keys/202', 'Bearer token-1'],
    ]);
    expect(await broker.hasHandle(cloneHandle)).toBe(false);
    await cleanup();
  });

  it('removes legacy deploy keys with the new installation token when the repository moves', async () => {
    const { store, broker, service, oldConnection, newConnection, repository, transfer, calls, cleanup } = await setup();
    const cloneHandle = `github:repository:${repository.id}:clone`;
    const writeHandle = `github:repository:${repository.id}:write`;
    (await broker.registerHandle(cloneHandle, 'OLD-CLONE-KEY', INSTALLATION_SCOPE));
    (await broker.registerHandle(writeHandle, 'OLD-WRITE-KEY', INSTALLATION_SCOPE));
    (await store.setRepositoryDeployKeys({ repositoryId: repository.id, cloneKeyId: '201', writeKeyId: '202', cloneHandle, writeHandle }));
    transfer('2');
    await service.reconcile(oldConnection);
    expect(await store.getRepository(repository.id)).toMatchObject({ gitConnectionId: newConnection.id });
    expect(calls.filter((call) => call.method === 'DELETE').map((call) => [call.path, call.auth])).toEqual([
      ['/repos/tavya-io/renamed/keys/201', 'Bearer token-2'],
      ['/repos/tavya-io/renamed/keys/202', 'Bearer token-2'],
    ]);
    expect(await store.repositoryDeployKeys(repository.id)).toBeUndefined();
    await cleanup();
  });

  it('removes a repository transferred to an installation of another organization, or to none', async () => {
    for (const target of ['other-organization', 'unconnected', 'suspended'] as const) {
      const { store, service, oldConnection, newConnection, elsewhere, connect, organization, repository, transfer, calls, cleanup } = await setup();
      if (target === 'other-organization') await connect(elsewhere.id, '3', 'someone-else');
      if (target === 'suspended') await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
        installationId: '3', accountLogin: 'suspended', accountType: 'Organization', suspendedAt: Date.now() });
      transfer('3');
      const before = calls.length;
      await service.reconcile(oldConnection);
      expect(await store.getRepository(repository.id), target).toBeUndefined();
      // Only this organization's active installations are asked.
      expect(calls.slice(before).filter((call) => call.path === '/installation/repositories').map((call) => call.auth).sort(), target)
        .toEqual(['Bearer token-1', 'Bearer token-2']);
      expect(newConnection.organizationId).toBe(organization.id);
      if (target === 'other-organization') {
        // The other organization gets its own row, never this one's.
        const otherConnection = (await store.listGitConnections(elsewhere.id))[0]!;
        const [theirs] = await service.reconcile(otherConnection);
        expect(theirs).toMatchObject({ organizationId: elsewhere.id, gitConnectionId: otherConnection.id });
        expect(theirs!.id).not.toBe(repository.id);
        expect(await store.projectIdsForRepository(theirs!.id)).toEqual([]);
      }
      await cleanup();
    }
  });

  it('keeps the repository for a later pass when a sibling installation cannot be read', async () => {
    const { store, service, oldConnection, repository, project, lists, cleanup } = await setup();
    lists.set('1', []);
    lists.delete('2'); // GitHub answers 404 for the sibling's listing
    await service.reconcile(oldConnection);
    expect(await store.getRepository(repository.id)).toMatchObject({ gitConnectionId: oldConnection.id });
    expect(await store.projectIdsForRepository(repository.id)).toEqual([project.id]);
    lists.set('2', []);
    await service.reconcile(oldConnection);
    expect(await store.getRepository(repository.id)).toBeUndefined();
    await cleanup();
  });
});
