import { describe, expect, it } from 'vitest';
import { TokenAuthority } from '../src/platform/tokens.js';
import { storeBackends } from './helpers/store-backends.js';
import { GithubGitAccess, recordRepositoryCreator } from '../src/platform/github-git-access.js';
import { PermissionRequests, exactCapability } from '../src/platform/permission-requests.js';
import { capabilityPhrase, withoutCapabilities } from '../src/platform/capabilities.js';
import { refBytes, type GatewayDecision, type GatewayGrant } from '../src/gateway/github-git-gateway.js';

const ZERO = '0'.repeat(40), A = 'a'.repeat(40), B = 'b'.repeat(40);
const update = (ref: string) => ({ ref, old: A, new: B });
const allowed = (decision: GatewayDecision): GatewayGrant => {
  if ('refuse' in decision) throw new Error(`refused: ${decision.refuse.message}`);
  return decision.allow;
};

describe.each(storeBackends)('who reaches which GitHub repository through tavya ($name)', ({ open }) => {
  async function firm() {
    const store = await open();
    const tokens = new TokenAuthority(store);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Application', {}, organization.id);
    const other = await store.createProject('Elsewhere', {}, organization.id);
    const connection = await store.upsertGitConnection({ organizationId: organization.id, provider: 'github',
      installationId: '9', accountLogin: 'acme', accountType: 'Organization' });
    const repo = (name: string, id: string, isPrivate = true, defaultBranch = 'main') => store.upsertRepository({
      organizationId: organization.id, provider: 'github', providerId: id, owner: 'acme', name, sshUrl: `git@github.com:acme/${name}.git`,
      defaultBranch, private: isPrivate, gitConnectionId: connection.id });
    const app = await repo('app', '11');
    const outside = await repo('outside', '12');
    const open_ = await repo('open-source', '13', false);
    await store.attachProjectRepository({ projectId: project.id, repositoryId: app.id, targetBranch: 'release' });
    await store.attachProjectRepository({ projectId: other.id, repositoryId: outside.id });
    const task = await store.createTask({ projectId: project.id, title: 'Work', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
    const developer = ['project:read', 'task:git:publish', 'repository:read'];
    const token = async (caps = developer) => (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: 'user:owner',
      projectId: project.id, ceiling: caps, grantorCaps: caps })).token;
    const minted: string[] = [];
    const access = new GithubGitAccess({ store,
      caller: async (bearer) => { const record = await tokens.verify(bearer); return record ? { record, apiToken: bearer } : undefined; },
      check: async (bearer, capability, scope) => (await tokens.check(bearer, capability, scope)).ok,
      githubToken: async (repository, level) => { minted.push(`${repository.name}:${level}`); return `ghs_${repository.name}_${level}`; } });
    return { store, tokens, organization, project, task, app, outside, open: open_, token, access, minted, repo };
  }

  it('reads its project\'s repository, and pushes there only its own branches: never main or the target, which land through Review', async () => {
    const { access, token, task, minted } = await firm();
    const bearer = await token();
    const read = allowed(await access.decide(bearer, 'acme', 'app', 'git-upload-pack'));
    expect(read.slug).toBe('acme/app');
    expect(await read.upstreamToken!()).toBe('ghs_app_read');
    const push = allowed(await access.decide(bearer, 'ACME', 'App', 'git-receive-pack'));
    expect(push.refusal!(update(`refs/heads/tavya/${task.id}`))).toBeUndefined();
    expect(push.refusal!(update(`refs/heads/tavya/${task.id}/part-2`))).toBeUndefined();
    expect(push.refusal!(update('refs/heads/main'))).toBe('main of acme/app changes only through tavya\'s landing: finish with open_pr');
    expect(push.refusal!(update('refs/heads/release'))).toContain('changes only through tavya\'s landing');
    expect(push.refusal!(update('refs/heads/tavya/task_someone_else'))).toBe('tavya/task_someone_else is another task\'s branch');
    expect(push.refusal!(update('refs/heads/feature'))).toBe('pushing refs/heads/feature needs repository:write:acme/app: '
      + 'ask with request_permission(capabilities: ["repository:write:acme/app"])');
    expect(push.refusal!(update('refs/tags/v1'))).toContain('repository:write:acme/app');
    expect(await push.upstreamToken!()).toBe('ghs_app_write');
    expect(minted).toEqual(['app:read', 'app:write']);
  });

  it('refuses another project\'s private repository, naming what to ask for, until it is granted', async () => {
    const { access, token, store, organization, task, project } = await firm();
    const bearer = await token();
    expect(await access.decide(bearer, 'acme', 'outside', 'git-upload-pack')).toEqual({ refuse: { status: 403,
      message: 'Reading acme/outside needs repository:read:acme/outside: ask with request_permission(capabilities: ["repository:read:acme/outside"]).' } });
    expect(await access.decide(bearer, 'acme', 'outside', 'git-receive-pack')).toMatchObject({ refuse: { status: 403,
      message: expect.stringContaining('request_permission(capabilities: ["repository:write:acme/outside"])') } });
    // A public one reads as GitHub serves it to anyone, with no token of tavya's.
    expect(allowed(await access.decide(bearer, 'acme', 'open-source', 'git-upload-pack')).upstreamToken).toBeUndefined();
    // Approved while the turn runs: it holds at once.
    await new PermissionRequests(store, organization.id).grant({ taskId: task.id, projectId: project.id, role: 'do',
      capabilities: [exactCapability('repository:write:Acme/Outside')], by: 'user:owner' });
    expect(allowed(await access.decide(bearer, 'acme', 'outside', 'git-upload-pack')).slug).toBe('acme/outside');
    const push = allowed(await access.decide(bearer, 'acme', 'outside', 'git-receive-pack'));
    expect(push.refusal!(update('refs/heads/feature'))).toBeUndefined();
    expect(push.refusal!(update('refs/tags/v2'))).toBeUndefined();
    expect(push.refusal!(update('refs/heads/main'))).toContain('changes only through tavya\'s landing');
    // A grant minted into the token does the same.
    const granted = await token(['project:read', 'repository:read:acme/outside']);
    expect(allowed(await access.decide(granted, 'acme', 'outside', 'git-upload-pack')).slug).toBe('acme/outside');
  });

  it('gives a task every ref of a repository it created, and no other task', async () => {
    const { access, token, store, outside, task, tokens, project } = await firm();
    await recordRepositoryCreator(store, outside, task.id, `task:${task.id}`);
    const push = allowed(await access.decide(await token(['project:read']), 'acme', 'outside', 'git-receive-pack'));
    expect(push.refusal!(update('refs/heads/main'))).toBeUndefined();
    expect(push.refusal!({ ref: 'refs/heads/main', old: ZERO, new: B })).toBeUndefined();
    const another = await store.createTask({ projectId: project.id, title: 'Other', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'y' } });
    const theirs = (await tokens.mint({ taskId: another.id, profileId: 'do', principal: 'user:owner', projectId: project.id,
      ceiling: ['project:read'], grantorCaps: ['project:read'] })).token;
    expect(await access.decide(theirs, 'acme', 'outside', 'git-receive-pack')).toMatchObject({ refuse: { status: 403 } });
  });

  it('fails closed when tavya has not recorded a repository\'s default branch: GitHub\'s advertised HEAD is protected, and with none only the task\'s own branches pass', async () => {
    const { access, token, repo, store, task, project, organization } = await firm();
    // The catalog records an unknown default branch as ''.
    await repo('unknown', '14', true, '');
    await new PermissionRequests(store, organization.id).grant({ taskId: task.id, projectId: project.id, role: 'do',
      capabilities: [exactCapability('repository:write:acme/unknown')], by: 'user:owner' });
    const push = allowed(await access.decide(await token(), 'acme', 'unknown', 'git-receive-pack'));
    expect(push.needsDefaultBranch).toBe(true);
    // GitHub named none (or could not be read): no branch but the task's own.
    expect(push.refusal!(update('refs/heads/trunk'), {})).toContain('could not learn acme/unknown\'s default branch');
    expect(push.refusal!(update('refs/heads/feature'))).toContain('could not learn');
    expect(push.refusal!(update(`refs/heads/tavya/${task.id}`), {})).toBeUndefined();
    expect(push.refusal!(update('refs/tags/v1'), {})).toBeUndefined();
    // GitHub advertised HEAD → trunk: trunk lands only through Review, the rest is granted.
    expect(push.refusal!(update('refs/heads/trunk'), { defaultBranch: 'trunk' })).toContain('changes only through tavya\'s landing');
    expect(push.refusal!(update('refs/heads/feature'), { defaultBranch: 'trunk' })).toBeUndefined();
    // A recorded default branch needs no advertisement.
    expect(allowed(await access.decide(await token(), 'acme', 'app', 'git-receive-pack')).needsDefaultBranch).toBe(false);
  });

  it('compares a pushed ref byte for byte with the branches it protects, whatever their characters', async () => {
    const { access, token, repo, store, task, project, organization } = await firm();
    await repo('accents', '15', true, 'développement');
    await new PermissionRequests(store, organization.id).grant({ taskId: task.id, projectId: project.id, role: 'do',
      capabilities: [exactCapability('repository:write:acme/accents')], by: 'user:owner' });
    const push = allowed(await access.decide(await token(), 'acme', 'accents', 'git-receive-pack'));
    // The gateway hands refs over as their bytes (latin1), as Git sent them.
    expect(push.refusal!(update(refBytes('refs/heads/développement')))).toBe('développement of acme/accents changes only through tavya\'s landing: finish with open_pr');
    expect(push.refusal!(update(refBytes('refs/heads/développement-2')))).toBeUndefined();
    // Another normalization of the same letters is another ref to Git, and to tavya.
    expect(push.refusal!(update(refBytes('refs/heads/de\u0301veloppement')))).toBeUndefined();
  });

  it('reads a repository outside the catalog anonymously, pushes to none, and takes no unknown token', async () => {
    const { access, token } = await firm();
    const bearer = await token();
    expect(allowed(await access.decide(bearer, 'acme', 'somewhere-public', 'git-upload-pack'))).toMatchObject({ slug: 'acme/somewhere-public' });
    expect(allowed(await access.decide(bearer, 'acme', 'somewhere-public', 'git-upload-pack')).upstreamToken).toBeUndefined();
    expect(await access.decide(bearer, 'acme', 'somewhere-public', 'git-receive-pack')).toMatchObject({ refuse: { status: 404,
      message: expect.stringContaining('acme/somewhere-public is not reachable through tavya') } });
    expect(await access.decide('not-a-token', 'acme', 'app', 'git-upload-pack')).toMatchObject({ refuse: { status: 401 } });
  });

  it('audits each push with every ref\'s old and new commit, and gives the task its bytes as events', async () => {
    const { access, token, store, task, app } = await firm();
    const push = allowed(await access.decide(await token(), 'acme', 'app', 'git-receive-pack'));
    await push.done!({ service: 'git-receive-pack', bytesIn: 157_000_000, bytesOut: 120, ms: 4000, status: 200,
      refs: [{ ref: `refs/heads/tavya/${task.id}`, old: A, new: B, result: 'ok' }] });
    const read = allowed(await access.decide(await token(), 'acme', 'app', 'git-upload-pack'));
    await read.done!({ service: 'git-upload-pack', bytesIn: 900, bytesOut: 2_000_000, ms: 300, status: 200 });
    const [audit] = await store.auditRecentByActionPrefix('github.git.', 10);
    expect(audit).toMatchObject({ principalId: `task:${task.id}`, action: 'github.git.push', scopeKey: `repository:${app.id}` });
    expect(JSON.stringify(audit)).toContain(B);
    const events = (await store.eventsSince(task.id, 0)).filter((event) => event.type.startsWith('github.git.'));
    expect(events.map((event) => [event.type, (event.payload as { bytesIn: number }).bytesIn])).toEqual([
      ['github.git.pushed', 157_000_000], ['github.git.fetched', 900]]);
    expect(JSON.stringify(events)).not.toContain('ghs_');
  });

  it('names per-repository grants exactly, in words a person reads, and keeps them through attenuation', () => {
    expect(exactCapability('repository:write:Acme/App')).toBe('repository:write:acme/app');
    expect(() => exactCapability('repository:write:acme')).toThrow('names no GitHub repository');
    expect(() => exactCapability('repository:read:acme/..')).toThrow('names no GitHub repository');
    expect(() => exactCapability('repository:write:acme/app:main')).toThrow('names no GitHub repository');
    expect(capabilityPhrase('repository:write:acme/app')).toBe('push to the GitHub repository acme/app');
    expect(capabilityPhrase('repository:read:acme/app')).toBe('read the GitHub repository acme/app');
    expect(withoutCapabilities(['repository:write:acme/app', 'task:delete'], ['task:delete'])).toEqual(['repository:write:acme/app']);
  });
});
