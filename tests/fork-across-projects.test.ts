import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AppGrants, sessionCapabilities } from '../src/auth/app-grants.js';
import { stubGateway } from './helpers/stub-gateway.js';
import { personGrantNow } from '../src/platform/task-authority.js';

/**
 * A person's API token is narrowed to the project of the route they called
 * (`/api/projects/<B>/tasks`). Forking an agent whose conversation lives in
 * another project A must be judged by what the person may read in A, not
 * refused because the route token names only B.
 */
async function fixture() {
  const store = (await Store.create(':memory:'));
  (await store.claimPersonalOrganization('owner'));
  (await store.setOrganizationMembership('org_personal', 'dev', 'member'));
  const source = (await store.createProject('Pramana'));
  const target = (await store.createProject('Indike'));
  const authorization = (await AuthorizationService.create(store));
  for (const project of [source, target])
    (await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' }));
  (await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(target.id), profileId: 'developer' }));
  const tokens = new TokenAuthority(store);
  // As the gateway wires it: a token minted for an app grant lives as long as the grant.
  tokens.connectIdentitySessions(async (sessionId, userId) => !sessionId.startsWith('grant_') || (await new AppGrants(store).live(sessionId, userId)));
  // What the gateway mints for a browser session on a route in `projectId`.
  // An app grant (CLI login, MCP client, personal token) mints the same token,
  // bound to the grant and attenuated by its ceiling.
  const routeToken = async (userId: string, projectId: string, grantId?: string) => {
    const grant = grantId ? (await new AppGrants(store).get(grantId)) : undefined;
    return (await tokens.mintPrincipal(`user:${userId}`, (await sessionCapabilities(authorization, userId, grant?.ceiling,
      { projectId, organizationId: 'org_personal' })), projectId, undefined, 'org_personal', grantId ?? `session-${userId}`)).token;
  };
  const client = { workflow: { getHandle: () => ({ executeUpdate: async () => undefined }), start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  const task = (await store.createTask({ projectId: source.id, title: 'Source', workflow: 'software-dev', workflowVersion: '1.26.0',
    createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'source' } }));
  (await store.kvSet(`session:${task.id}:do`, 'source-session'));
  return { store, source, target, api, routeToken, task, authorization, tokens };
}

describe('forking an agent from another project', () => {
  it('lets a person who can read the source conversation fork it into another project', async () => {
    const f = (await fixture());
    const fork = await f.api.createTask((await f.routeToken('owner', f.target.id)), { projectId: f.target.id, draft: true,
      params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: f.task.id, role: 'do' } } } });
    expect(fork.projectId).toBe(f.target.id);
    expect((fork.params['agent:do'] as any).resumeFrom).toEqual({ taskId: f.task.id, role: 'do' });
    (await f.store.close());
  });

  it("still refuses a person who cannot read the source project's conversations", async () => {
    const f = (await fixture());
    await expect(f.api.createTask((await f.routeToken('dev', f.target.id)), { projectId: f.target.id, draft: true,
      params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: f.task.id, role: 'do' } } } }))
      // dev holds nothing in Pramana, so it is not named.
      .rejects.toThrow('You can’t fork #1: you can’t read tasks’ conversations in a project you can’t see. Ask an administrator of this organization for access.');
    (await f.store.close());
  });

  it('keeps a CLI or personal token limited to its projects', async () => {
    const f = (await fixture());
    const grants = new AppGrants(f.store);
    const fork = { projectId: f.target.id, draft: true,
      params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: f.task.id, role: 'do' } } } };
    const limited = (await grants.create({ userId: 'owner', kind: 'cli', clientId: 'tavya-cli', name: 'laptop',
      ceiling: { projectIds: [f.target.id] } }));
    // The person may read Pramana; only the token is limited, and the precise reason is kept for the audit.
    const refused = f.api.createTask((await f.routeToken('owner', f.target.id, limited.id)), fork);
    await expect(refused).rejects.toThrow('You can’t fork #1: this app (laptop) can’t read tasks’ conversations in project Pramana: it was given less access than you have. Make one with that access in Apps and tokens.');
    await expect(refused).rejects.toMatchObject({ detail: expect.stringMatching(/token is scoped to|missing capability task:conversation:read/) });
    const signedIn = (await grants.create({ userId: 'owner', kind: 'cli', clientId: 'tavya-cli', name: 'desktop' }));
    expect((await f.api.createTask((await f.routeToken('owner', f.target.id, signedIn.id)), fork)).projectId).toBe(f.target.id);
    (await f.store.close());
  });

  it('keeps a person token minted without a session (a kept message, "Approve all I hold") to what it was minted with', async () => {
    const f = (await fixture());
    const minted = (await f.tokens.mintPrincipal('user:owner', await sessionCapabilities(f.authorization, 'owner', undefined,
      { projectId: f.target.id, organizationId: 'org_personal' }), f.target.id, undefined, 'org_personal')).token;
    await expect(f.api.createTask(minted, { projectId: f.target.id, draft: true,
      params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: f.task.id, role: 'do' } } } }))
      .rejects.toThrow(/token is scoped to project/);
    (await f.store.close());
  });

  it('does not reach into another organization through a person\'s grants', async () => {
    const f = (await fixture());
    const other = (await f.store.createOrganization({ name: 'Elsewhere', ownerUserId: 'owner' }));
    const outside = (await f.store.createProject('Outside', {}, other.id));
    (await f.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(outside.id), profileId: 'maintainer' }));
    const foreign = (await f.store.createTask({ projectId: outside.id, title: 'Foreign', workflow: 'software-dev', workflowVersion: '1.26.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'foreign' } }));
    await expect(f.api.createTask((await f.routeToken('owner', f.target.id)), { projectId: f.target.id, draft: true,
      params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: foreign.id, role: 'do' } } } }))
      // Another organization's project is never named to someone acting from this one.
      .rejects.toThrow('You can’t fork #1: you can’t read tasks’ conversations there from here: it belongs to another organization. Switch to that organization and try again.');
    (await f.store.close());
  });

  it("runs the fork when the task's authorization reaches the source project", async () => {
    const f = (await fixture());
    const create = async (projectIds: string[]) => f.api.createTask((await f.routeToken('owner', f.target.id)), {
      projectId: f.target.id, draft: true, authorization: { level: 'developer', scope: 'projects', projectIds },
      params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: f.task.id, role: 'do' } } } });
    // What the agent's turn mints from the stored grant, and the check it makes
    // before resuming the source conversation (activities/core.ts).
    const agentReads = async (task: Awaited<ReturnType<typeof create>>) => {
      const stored = task.params._authorization as { scope?: string; projectIds?: string[]; capabilities: string[]; delegationId?: string };
      const { token } = (await f.tokens.mint({ taskId: task.id, profileId: 'developer', role: 'do', principal: 'user:owner',
        projectIds: stored.scope === 'projects' ? stored.projectIds : undefined, organizationId: 'org_personal',
        audience: 'karmax-platform', delegationId: stored.delegationId, ceiling: stored.capabilities, grantorCaps: stored.capabilities } as any));
      return (await f.tokens.check(token, 'task:conversation:read', { taskId: f.task.id })).ok;
    };
    expect(await agentReads(await create([f.target.id]))).toBe(false);
    expect(await agentReads(await create([f.target.id, f.source.id]))).toBe(true);
    (await f.store.close());
  });
});

describe('starting a fork whose authorization does not reach its source', () => {
  const forkParams = (taskId: string) => ({ prompt: 'continue here', 'agent:do': { resumeFrom: { taskId, role: 'do' } } });
  const authorization = (...projectIds: string[]) => ({ level: 'developer', scope: 'projects' as const, projectIds });

  it('refuses Run task up front, naming the project to add, and leaves no task behind', async () => {
    const f = (await fixture());
    const token = (await f.routeToken('owner', f.target.id));
    await expect(f.api.createTask(token, { projectId: f.target.id, authorization: authorization(f.target.id), params: forkParams(f.task.id) }))
      .rejects.toThrow('Add project "Pramana" to this task’s Authorization to fork #1');
    expect((await f.store.listTasks(f.target.id))).toEqual([]);
    const started = (await f.api.createTask(token, { projectId: f.target.id,
      authorization: authorization(f.target.id, f.source.id), params: forkParams(f.task.id) }));
    expect(started.params.draft).toBe(false);
    (await f.store.close());
  });

  it('keeps such a fork a draft when it is queued, until the project is added', async () => {
    const f = (await fixture());
    const token = (await f.routeToken('owner', f.target.id));
    const draft = (await f.api.createTask(token, { projectId: f.target.id, draft: true,
      authorization: authorization(f.target.id), params: forkParams(f.task.id) }));
    await expect(f.api.queueTask(token, draft.id)).rejects.toThrow(/Add project "Pramana" to this task’s Authorization/);
    expect((await f.store.getTask(draft.id))!.params.draft).toBe(true);
    (await f.api.setTaskAuthorization(token, draft.id, authorization(f.target.id, f.source.id)));
    expect((await f.api.queueTask(token, draft.id)).params.draft).toBe(false);
    (await f.store.close());
  });

  it('judges another agent by the Authorization it names, and gives one that names none the project it forks from', async () => {
    const f = (await fixture());
    const token = (await f.routeToken('owner', f.target.id));
    const called = (own?: string[]) => ({ prompt: 'continue here',
      'agent:agent-1': { provider: 'mock', resumeFrom: { taskId: f.task.id, role: 'do' },
        ...(own ? { authority: { authorization: authorization(...own) } } : {}) } });
    await expect(f.api.createTask(token, { projectId: f.target.id, authorization: authorization(f.target.id, f.source.id),
      params: called([f.target.id]) })).rejects.toThrow('Add project "Pramana" to the Agent 1’s Authorization to fork #1, or leave it unset');
    // Named none: it gets the task's, plus the project it forks from; the task does not.
    const plain = (await f.api.createTask(token, { projectId: f.target.id, authorization: authorization(f.target.id), params: called() }));
    expect((plain.params._authorization as any).projectIds).toEqual([f.target.id]);
    expect((plain.params._agentAuthorization as any)['agent-1']).toMatchObject({ level: 'developer', scope: 'projects',
      projectIds: [f.target.id, f.source.id], principal: 'user:owner' });
    expect((await f.api.createTask(token, { projectId: f.target.id, authorization: authorization(f.target.id),
      params: called([f.target.id, f.source.id]) })).params.draft).toBe(false);
    (await f.store.close());
  });
});

/**
 * A Reviewer (or Responder, or agent called in) that forks an agent of another
 * project — the organization's CEO reviewing the tasks it makes in the
 * organization's projects — acts with an authority of its own: the task's,
 * plus the project it forks from, granted by whoever set it up and re-checked
 * every turn. The task's own agent is not given that project (#1219, #1221
 * were given Maintainer in the CEO project only so their Reviewer could fork
 * the CEO).
 */
describe('a Reviewer that forks an agent of another project', () => {
  const review = (taskId: string) => ({ layers: [{ kind: 'agent', live: true, resumeFrom: { role: 'do', taskId } }] });
  const authorization = (...projectIds: string[]) => ({ level: 'maintainer', scope: 'projects' as const, projectIds });
  /** The token a turn of `participant` mints from what the task stores (activities/core.ts turnAuthority). */
  const turnToken = async (f: Awaited<ReturnType<typeof fixture>>, taskId: string, participant: string) => {
    const params = (await f.store.getTask(taskId))!.params;
    const stored = (participant === 'do' ? params._authorization : (params._agentAuthorization as any)?.[participant]) as {
      scope?: string; projectIds?: string[]; capabilities: string[]; delegationId?: string; principal?: string };
    return (await f.tokens.mint({ taskId, profileId: 'maintainer', role: participant === 'do' ? 'do' : 'confirm', participant,
      principal: stored.principal ?? 'user:owner', projectIds: stored.scope === 'projects' ? stored.projectIds : undefined,
      organizationId: 'org_personal', audience: 'karmax-platform', delegationId: stored.delegationId,
      ceiling: stored.capabilities, grantorCaps: stored.capabilities } as any)).token;
  };
  const reads = async (f: Awaited<ReturnType<typeof fixture>>, token: string) =>
    (await f.tokens.check(token, 'task:conversation:read', { taskId: f.task.id })).ok;
  /** The CEO's own turn token: an organization-wide agent bearer acting for its person. */
  const ceoToken = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const held = (await f.authorization.capabilities('user:owner', f.source.id, 'org_personal'));
    return (await f.tokens.mint({ taskId: f.task.id, profileId: 'maintainer', role: 'do', participant: 'do', principal: 'user:owner',
      organizationId: 'org_personal', ceiling: held, grantorCaps: held } as any)).token;
  };

  it('starts a task the CEO makes with only its own project, the Reviewer holding the CEO project', async () => {
    const f = (await fixture());
    const task = (await f.api.createTask((await ceoToken(f)), { projectId: f.target.id, title: 'Work',
      authorization: authorization(f.target.id), params: { prompt: 'work', confirm: review(f.task.id) } }));
    expect(task.params.draft).toBe(false);
    expect((task.params._authorization as any)).toMatchObject({ scope: 'projects', projectIds: [f.target.id] });
    expect((task.params._agentAuthorization as any).confirm).toMatchObject({ level: 'maintainer', scope: 'projects',
      projectIds: [f.target.id, f.source.id], principal: 'user:owner' });
    // The Reviewer's turns read the CEO's conversation; the task's own agent's do not.
    expect(await reads(f, (await turnToken(f, task.id, 'confirm')))).toBe(true);
    expect(await reads(f, (await turnToken(f, task.id, 'do')))).toBe(false);
    (await f.store.close());
  });

  it('starts it for a person who may read the source too, and queues a draft of it', async () => {
    const f = (await fixture());
    const token = (await f.routeToken('owner', f.target.id));
    const started = (await f.api.createTask(token, { projectId: f.target.id, authorization: authorization(f.target.id),
      params: { prompt: 'work', confirm: review(f.task.id) } }));
    expect((started.params._agentAuthorization as any).confirm.projectIds).toEqual([f.target.id, f.source.id]);
    const draft = (await f.api.createTask(token, { projectId: f.target.id, draft: true, authorization: authorization(f.target.id),
      params: { prompt: 'work', confirm: review(f.task.id) } }));
    const queued = (await f.api.queueTask(token, draft.id));
    expect(queued.params.draft).toBe(false);
    expect(((await f.store.getTask(draft.id))!.params._agentAuthorization as any).confirm.projectIds).toEqual([f.target.id, f.source.id]);
    expect(((await f.store.getTask(draft.id))!.params._authorization as any).projectIds).toEqual([f.target.id]);
    (await f.store.close());
  });

  it('re-checks every turn: once its setter loses the source project, the Reviewer acts with nothing of it', async () => {
    const f = (await fixture());
    const task = (await f.api.createTask((await f.routeToken('owner', f.target.id)), { projectId: f.target.id,
      authorization: authorization(f.target.id), params: { prompt: 'work', confirm: review(f.task.id) } }));
    const stored = (task.params._agentAuthorization as any).confirm;
    // What turnAuthority grants a turn of the Reviewer now (activities/core.ts).
    const now = async () => personGrantNow(f.authorization, stored, f.target.id, stored.capabilities, f.store);
    expect(await now()).toContain('task:conversation:read');
    (await f.authorization.revoke('system:test', 'user:owner', projectScope(f.source.id)));
    expect(await now()).toEqual([]);
    (await f.store.close());
  });

  it('refuses someone who cannot read the source project, saying who can fix it', async () => {
    const f = (await fixture());
    const create = async () => f.api.createTask((await f.routeToken('dev', f.target.id)), { projectId: f.target.id,
      authorization: { level: 'developer', scope: 'projects', projectIds: [f.target.id] }, params: { prompt: 'work', confirm: review(f.task.id) } });
    // dev holds nothing in Pramana, so it is not named.
    await expect(create()).rejects.toThrow('You can’t fork #1: you can’t read tasks’ conversations in a project you can’t see. Ask an administrator of this organization for access.');
    expect((await f.store.listTasks(f.target.id))).toEqual([]);
    (await f.store.close());
  });

  it('refuses an agent that names an Authorization without the source project, as it chose', async () => {
    const f = (await fixture());
    const layer = { kind: 'agent', resumeFrom: { role: 'do', taskId: f.task.id },
      authority: { authorization: authorization(f.target.id) } };
    await expect(f.api.createTask((await ceoToken(f)), { projectId: f.target.id, authorization: authorization(f.target.id),
      params: { prompt: 'work', confirm: { layers: [layer] } } }))
      .rejects.toThrow('Add project "Pramana" to the Reviewer’s Authorization to fork #1, or leave it unset');
    (await f.store.close());
  });

  it('still needs the task’s own Authorization to reach the source when its main agent forks it', async () => {
    const f = (await fixture());
    await expect(f.api.createTask((await ceoToken(f)), { projectId: f.target.id, authorization: authorization(f.target.id),
      params: { prompt: 'work', 'agent:do': { resumeFrom: { taskId: f.task.id, role: 'do' } } } }))
      .rejects.toThrow('Add project "Pramana" to this task’s Authorization to fork #1');
    (await f.store.close());
  });
});

describe('forking an agent from another project over HTTP', () => {
  it('starts the fork from a signed-in browser session', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-fork-http-'));
    const previousHome = process.env.KARMAX_HOME;
    process.env.KARMAX_HOME = home;
    const store = (await Store.create(':memory:'));
    const tokens = new TokenAuthority(store);
    const authorization = (await AuthorizationService.create(store));
    (await store.claimPersonalOrganization('owner'));
    const source = (await store.createProject('Pramana'));
    const target = (await store.createProject('Indike'));
    for (const project of [source, target])
      (await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' }));
    const task = (await store.createTask({ projectId: source.id, title: 'Source', workflow: 'software-dev', workflowVersion: '1.26.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'source' } }));
    (await store.kvSet(`session:${task.id}:do`, 'source-session'));
    const identity = { connectOrganizationNames() {}, connectAccountClosure() {}, listUsers: async () => [],
      session: async () => ({ user: { id: 'owner', name: 'Owner', email: 'owner@example.com' },
        session: { id: 'browser-session', expiresAt: new Date(Date.now() + 60_000) } }),
      sessionActive: async () => true, userById: async () => undefined };
    const client = { workflow: { getHandle: () => ({ executeUpdate: async () => undefined }), start: async () => ({}) } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
    const h = await stubGateway({ store, tokens, api, authorization, identity: identity as any });
    try {
      const response = await fetch(`${h.base}/api/projects/${target.id}/tasks`, { method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'krmax_session=browser' },
        body: JSON.stringify({ draft: true, params: { prompt: 'continue here', 'agent:do': { resumeFrom: { taskId: task.id, role: 'do' } } } }) });
      const body = await response.json() as any;
      expect(body.error).toBeUndefined();
      expect(response.status).toBe(200);
      expect(body.projectId).toBe(target.id);
    } finally {
      await h.close();
      if (previousHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
