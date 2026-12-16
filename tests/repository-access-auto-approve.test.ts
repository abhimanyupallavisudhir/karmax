import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { GitHubAppService, GITHUB_APP_CLIENT_SECRET_HANDLE, GITHUB_APP_PRIVATE_KEY_HANDLE,
  type GitHubRepositoryRole } from '../src/integrations/github-app.js';
import { RepositoryAccessRequests } from '../src/integrations/repository-access.js';
import { listAutoApprovals, setOrganizationAutoApprove, setPersonAutoApprove } from '../src/platform/task-authorizer.js';
import type { TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * "Approve all I hold" covers repository access on repositories its person
 * administers on GitHub (wiki features/task-authorizer, owner 2026-12-16):
 * a task acting for Ada, whose Authorizer she is, cannot see acme/site as
 * her pinned account @ada; her other account @ada-admin administers it. The
 * request is approved at once as her click would be — GitHub asked at that
 * moment, write access and no more — audited under her and revocable. Anything
 * else leaves it to people exactly as before. It never denies.
 */
const OWNER = 'acme';
const REPO = 'site';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** GitHub for one organization repository: collaborators, invitations, accepting as the invitee. */
function fakeGithub() {
  const collaborators = new Map<string, GitHubRepositoryRole>([['ada-admin', 'admin']]);
  const invitations = new Map<number, { login: string; role: GitHubRepositoryRole }>();
  const tokenUsers: Record<string, string> = {};
  /** Paths (`METHOD /path`) GitHub answers with a 502, as when it is down. */
  const down = new Set<string>();
  const calls: string[] = [];
  let nextInvitation = 700;
  const roles = ['pull', 'triage', 'push', 'maintain', 'admin'];
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const auth = String((init.headers as Record<string, string> | undefined)?.authorization ?? '').replace(/^Bearer /, '');
    calls.push(`${method} ${url.pathname}`);
    if ([...down].some((entry) => `${method} ${url.pathname}`.startsWith(entry)))
      return Response.json({ message: 'Server Error' }, { status: 502 });
    if (url.pathname === '/login/oauth/access_token')
      return Response.json({ access_token: `token-${new URLSearchParams(String(init.body)).get('code')}` });
    if (url.pathname === '/user') {
      const login = auth.replace(/^token-/, '');
      tokenUsers[auth] = login;
      return Response.json({ id: 5000 + login.length, login });
    }
    if (url.pathname === '/app/installations/42/access_tokens')
      return Response.json({ token: 'installation-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    const repo = `/repos/${OWNER}/${REPO}`;
    if (url.pathname === `${repo}/collaborators` && method === 'GET')
      return Response.json(url.searchParams.get('page') === '1' ? [...collaborators].map(([login, role]) => ({ login,
        permissions: Object.fromEntries(roles.map((name, index) => [name, index <= roles.indexOf(role)])) })) : []);
    const collaborator = url.pathname.match(new RegExp(`^${repo}/collaborators/([^/]+)$`));
    if (collaborator && method === 'PUT') {
      const login = decodeURIComponent(collaborator[1]!);
      const role = JSON.parse(String(init.body)).permission as GitHubRepositoryRole;
      if (collaborators.has(login)) { collaborators.set(login, role); return new Response(null, { status: 204 }); }
      const id = nextInvitation++;
      invitations.set(id, { login, role });
      return Response.json({ id }, { status: 201 });
    }
    if (collaborator && method === 'DELETE') {
      collaborators.delete(decodeURIComponent(collaborator[1]!));
      return new Response(null, { status: 204 });
    }
    const invitation = url.pathname.match(new RegExp(`^${repo}/invitations/(\\d+)$`));
    if (invitation && method === 'DELETE') {
      invitations.delete(Number(invitation[1]));
      return new Response(null, { status: 204 });
    }
    const accept = url.pathname.match(/^\/user\/repository_invitations\/(\d+)$/);
    if (accept && method === 'PATCH') {
      const pending = invitations.get(Number(accept[1]));
      if (!pending || pending.login !== tokenUsers[auth]) return Response.json({ message: 'Not Found' }, { status: 404 });
      invitations.delete(Number(accept[1]));
      collaborators.set(pending.login, pending.role);
      return new Response(null, { status: 204 });
    }
    return Response.json({ message: 'Not Found' }, { status: 404 });
  }) as typeof fetch;
  return { fetcher, collaborators, invitations, down, calls };
}

describe.each(storeBackends)('"Approve all I hold" and GitHub repository access ($name)', ({ open }) => {
  async function fixture(options: { linkAdmin?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-repo-auto-'));
    dirs.push(dir);
    const store = await open();
    const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
    await broker.registerHandle(GITHUB_APP_PRIVATE_KEY_HANDLE, privateKey, INSTALLATION_SCOPE);
    await broker.registerHandle(GITHUB_APP_CLIENT_SECRET_HANDLE, 'client-secret', INSTALLATION_SCOPE);
    const github = fakeGithub();
    const app = await GitHubAppService.create(store, broker, { appId: '123', clientId: 'Iv1.client', fetch: github.fetcher });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'ada' });
    const organizationId = organization.id;
    const project = await store.createProject('Site', {}, organizationId);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'ada', organizationId);
    await authorization.grant('system:test', { principalId: 'user:ada', scopeKey: organizationScope(organizationId), profileId: 'superadmin' });
    for (const userId of ['bob', 'cy']) {
      await store.setOrganizationMembership(organizationId, userId, 'member');
      await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
      await authorization.grant('system:test', { principalId: `user:${userId}`, scopeKey: projectScope(project.id), profileId: 'developer' });
    }
    const connection = await store.upsertGitConnection({ organizationId, provider: 'github', installationId: '42',
      accountLogin: OWNER, accountType: 'Organization' });
    const repository = await store.upsertRepository({ organizationId, provider: 'github', providerId: '9001', owner: OWNER, name: REPO,
      sshUrl: `git@github.com:${OWNER}/${REPO}.git`, defaultBranch: 'main', private: true, gitConnectionId: connection.id });
    // Ada's tasks act as @ada, which cannot see the repository; her @ada-admin administers it.
    await app.authorizeUser('ada', 'ada', undefined, { makeActive: true });
    if (options.linkAdmin !== false) await app.authorizeUser('ada', 'ada-admin', undefined, { makeActive: false });
    await app.authorizeUser('bob', 'bob-gh');
    const tokens = new TokenAuthority(store);
    const api = new KarmaxApi({ store, client: {} as any, taskQueue: 'test', tokens, authorization, contentDir: dir,
      worlds: new WorldRegistry(), githubApp: app });
    const retried: string[] = [];
    const requests = new RepositoryAccessRequests({ store, githubApp: app, retry: async (id) => { retried.push(id); } });
    const human = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, project.id, organizationId), project.id, undefined, organizationId)).token;
    /** A started task created by `userId`, with the Authorizer field (`null`: started before it existed). */
    const started = async (userId: string, authorizer: string[] | null = ['@creator']) => {
      const task = await store.createTask({ projectId: project.id, title: `${userId}'s task`, workflow: 'software-dev',
        workflowVersion: '1.30.0', createdBy: { kind: 'user', userId }, params: { prompt: 'work' } });
      await store.saveView(task.id, { taskId: task.id, title: 'T', workflow: 'software-dev', stage: 'do', status: 'active',
        messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
      await store.claimTaskStart(task.id, authorizer === null ? { base: 'main' } : { authorizer }, 'start');
      return (await store.getTask(task.id))!;
    };
    /** The PR activity asking, as the task's creator's pinned account. */
    const ask = async (taskId: string, userId = 'ada', login = userId === 'ada' ? 'ada' : `${userId}-gh`) => {
      const account = (await app.listUserAccounts(userId)).find((candidate) => candidate.login === login);
      return requests.request({ taskId, repository, userId, ...(account ? { accountId: account.id } : {}), login });
    };
    const events = async (taskId: string, type: string) => (await store.eventsSince(taskId, 0)).filter((event) => event.type === type);
    const audits = async (action: string) => (await store.auditSince(0, 1000)).filter((row) => row.action === action).map((row) => ({ ...row, principalId: row.principalId ?? row.principal_id }));
    return { store, app, github, organizationId, project, repository, api, requests, retried, human, started, ask, events, audits };
  }

  it('approves at once for an Authorizer who administers the repository on GitHub, write access only, audited and revocable', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    const task = await f.started('ada');
    const request = await f.ask(task.id);
    expect(request).toMatchObject({ status: 'granted', login: 'ada', role: 'push',
      resolution: { action: 'approve', by: 'ada' }, authorizerRoute: { field: ['@creator'], asked: ['user:ada'], auto: { userId: 'ada' } } });
    // GitHub: @ada was added with the request's role, and its invitation accepted as her. Never more than asked.
    expect(f.github.collaborators.get('ada')).toBe('push');
    expect(f.github.invitations.size).toBe(0);
    // Quiet: nobody was asked; the decision is recorded as hers, marked automatic.
    expect(await f.events(task.id, 'repository-access.approval-requested')).toEqual([]);
    expect((await f.events(task.id, 'repository-access.approval-resolved')).map((event) => event.payload))
      .toEqual([expect.objectContaining({ requestId: request!.id, action: 'approve', by: 'ada', automatic: true })]);
    expect(await f.store.listInbox('ada', f.organizationId)).toEqual([]);
    expect(await f.audits('request.auto-approved')).toEqual([expect.objectContaining({ principalId: 'user:ada',
      detail: expect.objectContaining({ kind: 'repository-access', requestId: request!.id, taskId: task.id }) })]);
    expect(await listAutoApprovals(f.store, 'ada', f.organizationId)).toEqual([expect.objectContaining({
      kind: 'repository-access', requestId: request!.id, what: `GitHub write access to ${OWNER}/${REPO} for ada` })]);
    // The activity opens the pull request itself; nothing signals the workflow.
    expect(f.retried).toEqual([]);

    // Revoked the same way as any automatic approval: @ada leaves the repository.
    const revoked = await f.api.revokeAutoApproval(await f.human('ada'), request!.id);
    expect(revoked.revoked).toMatchObject({ by: 'user:ada' });
    expect(f.github.collaborators.has('ada')).toBe(false);
    expect((await f.requests.requests(f.organizationId, { taskId: task.id })).find((r) => r.id === request!.id))
      .toMatchObject({ status: 'revoked', authorizerRoute: { auto: { userId: 'ada', revoked: { by: 'user:ada' } } } });
    expect(await f.audits('request.auto-approval-revoked')).toEqual([expect.objectContaining({
      detail: expect.objectContaining({ kind: 'repository-access', requestId: request!.id }) })]);
  });

  it('keeps access a project gives on revoke, and never touches a role someone changed since', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    const first = (await f.ask((await f.started('ada')).id))!;
    // Mirroring the project's members gave @ada access too: revoking the approval leaves it.
    await f.store.kvSet(`wiki-github-access:${f.repository.id}`, JSON.stringify({ ada: { userId: 'ada', accountId: 'x', login: 'ada', role: 'push' } }));
    await f.api.revokeAutoApproval(await f.human('ada'), first.id);
    expect(f.github.collaborators.get('ada')).toBe('push');

    await f.store.kvDelete(`wiki-github-access:${f.repository.id}`);
    f.github.collaborators.delete('ada');
    const second = (await f.ask((await f.started('ada')).id))!;
    expect(second.status).toBe('granted');
    // Made a maintainer by hand since: that is not what the approval gave, so it stays.
    f.github.collaborators.set('ada', 'maintain');
    await f.api.revokeAutoApproval(await f.human('ada'), second.id);
    expect(f.github.collaborators.get('ada')).toBe('maintain');
  });

  it('leaves it to people when the Authorizer is not an admin of the repository', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    // Bob's @bob-gh administers it; Ada's accounts do not (any more).
    f.github.collaborators.set('ada-admin', 'push');
    f.github.collaborators.set('bob-gh', 'admin');
    const task = await f.started('ada');
    const request = await f.ask(task.id);
    expect(request).toMatchObject({ status: 'pending', recipients: ['bob'] });
    expect(request!.authorizerRoute).toBeUndefined();
    expect(f.github.collaborators.has('ada')).toBe(false);
    expect((await f.events(task.id, 'repository-access.approval-requested')).map((event) => event.payload))
      .toEqual([expect.objectContaining({ requestId: request!.id, recipients: ['bob'] })]);
    expect(await f.audits('request.auto-approved')).toEqual([]);

    // Nobody else administers it: exactly as without the opt-in, nobody is asked and no request is left behind.
    f.github.collaborators.set('bob-gh', 'push');
    const other = await f.started('ada');
    await expect(f.ask(other.id)).resolves.toBeUndefined();
    expect(await f.requests.requests(f.organizationId, { taskId: other.id })).toEqual([]);
  });

  it('leaves it to people when the Authorizer linked no GitHub account that administers it', async () => {
    const f = await fixture({ linkAdmin: false });
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    f.github.collaborators.set('bob-gh', 'admin');
    const task = await f.started('ada');
    await expect(f.ask(task.id)).resolves.toMatchObject({ status: 'pending', recipients: ['bob'] });
    expect(f.github.collaborators.has('ada')).toBe(false);
    expect(await f.audits('request.auto-approved')).toEqual([]);
  });

  it('leaves it to people when GitHub fails, and never denies', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    f.github.collaborators.set('bob-gh', 'admin');
    // GitHub refuses to add the collaborator: the approval did not happen; Bob is asked as before.
    f.github.down.add(`PUT /repos/${OWNER}/${REPO}/collaborators/`);
    const task = await f.started('ada');
    const request = await f.ask(task.id);
    expect(request).toMatchObject({ status: 'pending', recipients: ['bob'] });
    expect(request!.resolution).toBeUndefined();
    expect(await f.events(task.id, 'repository-access.approval-resolved')).toEqual([]);
    expect(await f.events(task.id, 'repository-access.approval-requested')).toHaveLength(1);
    expect(await f.audits('request.auto-approved')).toEqual([]);
    expect(await listAutoApprovals(f.store, 'ada', f.organizationId)).toEqual([]);

    // GitHub down altogether: as before, the request cannot be made (the task says to ask an admin).
    f.github.down.add(`GET /repos/${OWNER}/${REPO}/collaborators`);
    await expect(f.ask((await f.started('ada')).id)).rejects.toThrow();
  });

  it('leaves it to people while the organization switch is off, and approves again once it is on', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    f.github.collaborators.set('bob-gh', 'admin');
    await setOrganizationAutoApprove(f.store, f.organizationId, false, 'user:ada');
    const task = await f.started('ada');
    const waiting = await f.ask(task.id);
    expect(waiting).toMatchObject({ status: 'pending', recipients: ['bob'] });
    expect(f.github.collaborators.has('ada')).toBe(false);

    // On again: a request already waiting is not approved after the fact; a new one is.
    await setOrganizationAutoApprove(f.store, f.organizationId, true, 'user:ada');
    expect(await f.ask(task.id)).toMatchObject({ id: waiting!.id, status: 'pending' });
    expect(await f.ask((await f.started('ada')).id)).toMatchObject({ status: 'granted', authorizerRoute: { auto: { userId: 'ada' } } });
  });

  it('never approves for a task acting for someone else, one whose Authorizer is not them, or one from before the field', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, true);
    // Bob's task names Ada as its Authorizer: it acts for Bob, so her opt-in is not his to borrow. She is asked, as an admin.
    const bobs = await f.started('bob', ['user:ada']);
    const forBob = await f.ask(bobs.id, 'bob');
    expect(forBob).toMatchObject({ status: 'pending', recipients: ['ada'], login: 'bob-gh' });
    expect(f.github.collaborators.has('bob-gh')).toBe(false);

    f.github.collaborators.set('bob-gh', 'admin');
    // Ada's own task whose Authorizer is Bob: hers to approve only when she is its Authorizer.
    const named = await f.started('ada', ['user:bob']);
    expect(await f.ask(named.id)).toMatchObject({ status: 'pending', recipients: ['bob'] });
    // A task started before the field: it routes as it always did.
    const old = await f.started('ada', null);
    expect(await f.ask(old.id)).toMatchObject({ status: 'pending', recipients: ['bob'] });
    // Not opted in: as before.
    await setPersonAutoApprove(f.store, 'ada', f.organizationId, false);
    expect(await f.ask((await f.started('ada')).id)).toMatchObject({ status: 'pending', recipients: ['bob'] });
    expect(f.github.collaborators.has('ada')).toBe(false);
    expect(await f.audits('request.auto-approved')).toEqual([]);
  });
});
