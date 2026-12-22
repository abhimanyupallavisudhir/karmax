import { afterEach, describe, expect, it } from 'vitest';
import { projectCeo } from '../src/platform/ceo.js';
import { coordinatorRolePrompt } from '../src/domain/coordinator.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { avatarForRole } from '../src/platform/avatars.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import { AUTONOMY_WIKI_PATH, autonomyWikiPage } from '../src/domain/autonomous-projects.js';
import { BRAND } from '../src/domain/brand.js';
import { VaultItems } from '../src/autonomy/vault-items.js';

/**
 * An autonomous project (wiki features/autonomous-projects): nobody is asked anything.
 * One Authorizer holding the project's full authority approves requests, the
 * Responder and the Reviewer are plain agents, a `default` wiki page says
 * there is no human, and a permanent co-ordinator draft — holding the same
 * authority — waits to be run.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-autonomy-'));
  dirs.push(contentDir);
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  await store.setOrganizationMembership('org_personal', 'dev', 'member');
  const project = await store.createProject('Firm');
  await store.setProjectMembership(project.id, { kind: 'user', userId: 'dev' }, 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (userId: string, projectId: string | null = project.id) => (await tokens.mintPrincipal(
    `user:${userId}`, await authorization.capabilities(`user:${userId}`, projectId ?? undefined, 'org_personal'),
    projectId ?? undefined, undefined, 'org_personal',
  )).token;
  const client = { workflow: {
    // A running task's workflow answers with its published view.
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ status: { name: "TERMINATED" } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  return { store, project, authorization, tokens, tokenFor, api, owner: await tokenFor('owner', null) };
}

/** A task's agent, with what its creator holds in the project. */
async function agentToken(f: Awaited<ReturnType<typeof fixture>>, taskId: string, userId: string) {
  const caps = await f.authorization.capabilities(`user:${userId}`, f.project.id, 'org_personal');
  return (await f.tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: f.project.id,
    organizationId: 'org_personal', ceiling: caps, grantorCaps: caps })).token;
}

const stored = (params: Record<string, unknown>) => params._authorization as { principal?: string; level?: string; scope?: string; projectIds?: string[]; capabilities?: string[] };

describe('autonomous project', () => {
  it('sets up an Authorizer with the project’s full authority that approves requests, plain agent Responder and Reviewer, a $50 budget, and installs its CEO as a co-ordinator draft', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    expect(autonomy).toMatchObject({ scope: 'project', wikiPage: { scope: 'project', path: AUTONOMY_WIKI_PATH } });

    // The Authorizer: the most a project grant reaches — Project maintainer here — and every vault credential.
    const avatar = (await f.store.getTask(autonomy.avatarTaskId))!;
    // Every task may call it — tavya's own too: nobody else is there to ask — but only to decide requests.
    expect(avatar.params.avatar).toEqual({ callableBy: ['@everyone'], roles: ['confirm'] });
    expect(avatar.params.judge).toEqual({ approves: true });
    expect(String(avatar.params.prompt)).not.toMatch(/answer questions|review work/);
    expect(String(avatar.params.prompt)).toMatch(/Judge every request on its merits/);
    expect(avatar.params.draft).toBe(true);
    expect(stored(avatar.params)).toMatchObject({ level: 'maintainer', scope: 'projects', projectIds: [f.project.id] });
    expect(stored(avatar.params).capabilities).toEqual(expect.arrayContaining(['use-credential:*', 'review:approve', 'task:create']));
    expect(stored(avatar.params).capabilities).not.toContain('payment:write');
    expect((await f.store.listAvatars(f.project.id)).map((a) => a.id)).toEqual([avatar.id]);

    // Task defaults: the Responder and the Reviewer are plain agents (the default agent; the wiki page says there is no human).
    const common = (await f.store.getSettings(f.project.id, '__common__'))!;
    expect(common.responder).toEqual({ kind: 'agent' });
    expect(common.confirm).toEqual({ layers: [{ kind: 'agent', maxRevisions: 3 }] });

    // $50 by default, in the project's payment defaults, until someone changes it.
    expect(autonomy.budget).toEqual({ scope: 'project', amount: 5000, currency: 'usd' });
    expect(await f.store.getSettings(f.project.id, 'payments')).toEqual({ budget: 5000, currency: 'usd' });

    // The co-ordinator: the project's CEO, which it had none of (#1520), installed as the caller's
    // draft (they describe the goal, then run it): a permanent co-ordinator holding the same authority, and that budget.
    const coordinator = (await f.store.getTask(autonomy.coordinatorTaskId))!;
    expect(coordinator.title).toBe('Project CEO');
    expect((await projectCeo(f.store, f.project.id))!.id).toBe(coordinator.id);
    expect(coordinator.params).toMatchObject({ draft: true, coordinator: { wakeHours: 24 }, multiPr: true,
      paymentPolicy: { budget: 5000, currency: 'usd' } });
    expect(coordinator.params['agent:do']).toBeUndefined();
    expect(stored(coordinator.params)).toMatchObject({ principal: 'user:owner', level: 'maintainer', scope: 'projects', projectIds: [f.project.id] });
    expect(stored(coordinator.params).capabilities).toContain('use-credential:*');

    // The project wiki's general prompt says there is no human.
    const page = (await f.api.readWiki(f.owner, 'project', f.project.id, AUTONOMY_WIKI_PATH) as any).page;
    expect(page.labels).toEqual(['default']);
    expect(page.content).toBe(autonomyWikiPage('project', BRAND));
    for (const duty of [/sign up/i, /check_agent_mail/, /TOTP/, /CAPTCHA/, /request_spend/, /never use escalate_to_human/i])
      expect(page.content).toMatch(duty);

    // Asking again returns what it has.
    expect(await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true })).toMatchObject({ avatarTaskId: avatar.id, coordinatorTaskId: coordinator.id });
    expect(await f.api.autonomy(f.owner, f.project.id)).toMatchObject({ avatarTaskId: avatar.id, coordinatorTaskId: coordinator.id });
    expect((await f.store.listAvatars(f.project.id))).toHaveLength(1);
  });

  it('gives every task of the project — a developer’s too — a plain agent Responder and Reviewer, and nobody the Authorizer to direct, answer or review with', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    const common = (await f.store.getSettings(f.project.id, '__common__'))!;
    const agents = { responder: common.responder as any, confirm: (common.confirm as any).layers[0] };
    const actsFor = async (token: string) => {
      const task = await f.api.createTask(token, { projectId: f.project.id, prompt: 'Ship the landing page', draft: true });
      return Promise.all(['responder', 'confirm'].map(async (role) =>
        (await avatarForRole(f.store, { taskId: task.id, projectId: f.project.id, agents }, role))?.id));
    };
    expect(await actsFor(f.owner)).toEqual([undefined, undefined]);
    const dev = await f.tokenFor('dev');
    expect(await actsFor(dev)).toEqual([undefined, undefined]);
    // Nobody gets it as an agent they direct, nor as a Responder or Reviewer.
    const fork = { resumeFrom: { taskId: autonomy.avatarTaskId, role: 'do' } };
    await expect(f.api.createTask(dev, { projectId: f.project.id, prompt: 'Do as I say', draft: true,
      params: { 'agent:do': fork } })).rejects.toThrow(/can't be forked as a task’s agent/);
    await expect(f.api.createTask(dev, { projectId: f.project.id, prompt: 'Answer me', draft: true,
      params: { responder: { kind: 'agent', ...fork } } })).rejects.toThrow(/can't be forked as a Responder/);
    await expect(f.api.createTask(dev, { projectId: f.project.id, prompt: 'Review me', draft: true,
      params: { confirm: { layers: [{ kind: 'agent', ...fork }] } } })).rejects.toThrow(/can't be forked as a Reviewer/);
  });

  it('keeps a Responder and Review route that never wait for a person, and replaces one that would', async () => {
    const f = await fixture();
    const reviewer = { layers: [{ kind: 'agent', prompt: 'Check the numbers twice' }, { kind: 'agent' }] };
    await f.store.setSettings(f.project.id, '__common__', { responder: { kind: 'human', audience: ['@creator'] }, confirm: reviewer });
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    // …and its Authorizer, approving, names itself the Authorizer of new tasks (features/task-authorizer).
    expect(await f.store.getSettings(f.project.id, '__common__'))
      .toEqual({ responder: { kind: 'agent' }, confirm: reviewer, authorizer: [`avatar:${autonomy.avatarTaskId}`] });
  });

  it('lets the judge decide for the CEO’s agents’ tasks, as the person behind the CEO, and — callable by Everyone — for a task tavya made for nobody', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    // A task's agent, as a turn mints it: with its task's human delegation.
    const turnToken = async (taskId: string) => {
      const stored = (await f.store.getTask(taskId))!.params._authorization as { principal: string; delegationId?: string; capabilities: string[] };
      return (await f.tokens.mint({ taskId, profileId: 'do', role: 'do', principal: stored.principal, projectId: f.project.id,
        organizationId: 'org_personal', ceiling: stored.capabilities, grantorCaps: stored.capabilities,
        ...(stored.delegationId ? { delegationId: stored.delegationId } : {}) })).token;
    };
    const atWork = (task: { id: string; title: string; workflow: string }) => f.store.saveView(task.id, { taskId: task.id, title: task.title,
      workflow: task.workflow, stage: 'do', status: 'active', messages: [], actions: [], state: {} } as any);
    // The CEO makes a developer-level task; its agent asks for more: the judge decides, for the owner.
    const work = await f.api.createTask(await turnToken(autonomy.coordinatorTaskId), { projectId: f.project.id, draft: true,
      prompt: 'Ship the landing page', authorization: { level: 'developer', scope: 'projects', projectIds: [f.project.id] } });
    expect(await f.store.taskPersonUserId(work.id)).toBe('owner');
    await atWork(work);
    // (The CEO, at work and holding it, is asked first; the judge can decide it too.)
    expect((await f.api.permissionGrantorsFor(await turnToken(work.id), { capabilities: ['review:approve'] })).avatars.map((avatar) => avatar.id))
      .toEqual([autonomy.avatarTaskId]);
    // GitHub recovery acts for no person: in an autonomous project the judge
    // decides its asks too (Everyone); with Callable by people only, nobody does.
    const { token: system } = await f.tokens.mintPrincipal('system:github-recovery', ['*'], f.project.id, 60_000, 'org_personal');
    const repair = await f.api.createTask(system, { projectId: f.project.id, draft: true, prompt: 'Repair the workflow' });
    expect(await f.store.taskPersonUserId(repair.id)).toBeUndefined();
    await atWork(repair);
    const held = await f.authorization.capabilities('user:dev', f.project.id, 'org_personal');
    const agent = (await f.tokens.mint({ taskId: repair.id, profileId: 'do', role: 'do', principal: 'system:github-recovery',
      projectId: f.project.id, organizationId: 'org_personal', ceiling: held, grantorCaps: held })).token;
    const grantors = await f.api.permissionGrantorsFor(agent, { capabilities: ['review:approve'] });
    expect(grantors.avatars.map((avatar) => avatar.id)).toEqual([autonomy.avatarTaskId]);
    expect(grantors.default).toBe(`authorizer:${autonomy.avatarTaskId}`);
    await f.api.updateArmedParams(f.owner, autonomy.avatarTaskId, { avatar: { callableBy: ['@project'], roles: ['responder', 'confirm'] } }, { keepArmed: false });
    expect((await f.api.permissionGrantorsFor(agent, { capabilities: ['review:approve'] })).avatars).toEqual([]);
    await expect(f.api.requestPermission(agent, { capabilities: ['review:approve'], reason: 'Approve the fix',
      audience: [`avatar:${autonomy.avatarTaskId}`] })).rejects.toThrow(/no person is behind it/);
  });

  it('keeps a budget someone already chose', async () => {
    const f = await fixture();
    await f.store.setSettings(f.project.id, 'payments', { budget: 0, currency: 'eur' });
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    expect(autonomy.budget).toBeUndefined();
    expect(await f.store.getSettings(f.project.id, 'payments')).toEqual({ budget: 0, currency: 'eur' });
  });

  it('sends a permission request it can grant to the Authorizer, which decides it in a fork of its own', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Merge the release', draft: true });
    await f.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {} } as any);
    const agent = await agentToken(f, task.id, 'dev');
    const asked = await f.api.requestPermission(agent, { capabilities: ['review:approve'], reason: 'Approve my own release review' });
    expect(asked).toMatchObject({ status: 'needs_approval', audience: [`avatar:${autonomy.avatarTaskId}`] });
    const decider = (await f.store.listTasks(f.project.id)).find((candidate) => candidate.params?._avatarRole === 'decide' && candidate.title.startsWith('Authorizer: Let '))!;
    expect(decider.params).toMatchObject({ _avatarRole: 'decide', 'agent:do': { resumeFrom: { taskId: autonomy.avatarTaskId } } });
    expect(String(decider.params.prompt)).toMatch(/Approve my own release review/);
  });

  it('sends a vault request to the Authorizer when it may approve it: a project’s Authorizer for the project’s own items, an organization’s for all', async () => {
    for (const scope of ['project', 'organization'] as const) {
      const f = await fixture();
      await f.api.makeAutonomous(f.owner, f.project.id, scope, { mayLoosen: true });
      const vault = new VaultItems(f.store, undefined, undefined, 'org_personal');
      const shared = await vault.save({ type: 'note', label: 'Stripe dashboard', domains: ['stripe.com'], policy: { use: 'ask', reveal: 'never' } });
      const own = await vault.save({ type: 'note', label: 'Shop admin', domains: ['shop.example'], ownerProjectId: f.project.id, policy: { use: 'ask', reveal: 'ask' } });
      const task = await f.api.createTask(f.owner, { projectId: f.project.id, prompt: 'Refund the order', draft: true });
      const agent = await agentToken(f, task.id, 'owner');
      const deciders = async () => (await f.store.listTasks(f.project.id)).filter((candidate) => candidate.params?._avatarRole === 'decide' && /^Authorizer: (#\d+|a task) may (use|see) /.test(candidate.title));
      await f.api.routeCredentialRequest(agent, { id: 'vreq_1', taskId: task.id, itemId: shared.id, mode: 'use', status: 'pending',
        why: 'to refund order 42', createdAt: Date.now() });
      if (scope === 'project') expect(await deciders()).toEqual([]);
      else expect(String((await deciders())[0]!.params.prompt)).toMatch(/may use "Stripe dashboard" \(stripe\.com\)/);
      await f.api.routeCredentialRequest(agent, { id: 'vreq_2', taskId: task.id, itemId: own.id, mode: 'reveal', status: 'pending',
        why: 'to read the admin password', createdAt: Date.now() });
      const decider = (await deciders()).find((candidate) => String(candidate.params.prompt).includes('vreq_2'))!;
      expect(String(decider.params.prompt)).toMatch(/may see the plaintext of "Shop admin" \(shop\.example\)/);
      expect(String(decider.params.prompt)).toMatch(/POST \/api\/vault\/requests\/vreq_2\/resolve/);
    }
  });

  it('sends a task’s app connection request to a project’s Authorizer, which may connect it as the project’s own or decline it', async () => {
    const f = await fixture();
    await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true });
    const task = await f.api.createTask(f.owner, { projectId: f.project.id, prompt: 'Answer the shop’s mail', draft: true });
    const agent = await agentToken(f, task.id, 'dev');
    await f.api.routeConnectionRequest(agent, { id: 'conn_1', organizationId: 'org_personal', toolkit: 'gmail', label: 'gmail', projectIds: [],
      taskId: task.id, why: 'to answer customers', status: 'requested', createdAt: Date.now(), updatedAt: Date.now() });
    const decider = (await f.store.listTasks(f.project.id)).find((candidate) => candidate.params?._avatarRole === 'decide' && /^Authorizer: (#\d+|a task) may connect /.test(candidate.title))!;
    expect(decider.params).toMatchObject({ _avatarRole: 'decide' });
    const prompt = String(decider.params.prompt);
    expect(prompt).toMatch(/gmail/);
    expect(prompt).toMatch(/to answer customers/);
    expect(prompt).toContain(`POST /api/connections/connect?projectId=${f.project.id}`);
    expect(prompt).toContain(`"ownerProjectId":"${f.project.id}"`);
    expect(prompt).toMatch(/POST \/api\/connections\/conn_1\/disconnect/);
    // A connection someone already answered, or one of a project that is not autonomous, asks nobody.
    const before = (await f.store.listTasks(f.project.id)).length;
    await f.api.routeConnectionRequest(agent, { id: 'conn_2', organizationId: 'org_personal', toolkit: 'slack', label: 'slack', projectIds: [],
      taskId: task.id, status: 'active', ownerId: 'owner', createdAt: Date.now(), updatedAt: Date.now() });
    expect((await f.store.listTasks(f.project.id)).length).toBe(before);
  });

  it('is refused to someone who may not change the project’s settings, leaving nothing behind', async () => {
    const f = await fixture();
    await expect(f.api.makeAutonomous(await f.tokenFor('dev'), f.project.id)).rejects.toThrow(/project:settings:write/);
    expect(await f.store.listAvatars(f.project.id)).toEqual([]);
    expect(await f.api.autonomy(f.owner, f.project.id)).toBeNull();
  });

  it('removes the drafts it made when a later step fails', async () => {
    const f = await fixture();
    const original = f.api.saveWikiPageResolved.bind(f.api);
    f.api.saveWikiPageResolved = async () => { throw new Error('wiki offline'); };
    await f.store.setSettings(f.project.id, '__common__', { otherAttempts: 'keep' });
    await expect(f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true })).rejects.toThrow('wiki offline');
    // Nothing is left: no Authorizer, and no CEO (it had none).
    const left = (await f.store.listTasks(f.project.id)).filter((task) => task.params.avatar || task.params.coordinator);
    expect(left).toEqual([]);
    expect(await projectCeo(f.store, f.project.id)).toBeUndefined();
    expect(await f.store.getSettings(f.project.id, '__common__')).toEqual({ otherAttempts: 'keep' });
    f.api.saveWikiPageResolved = original;
    expect((await f.api.makeAutonomous(f.owner, f.project.id, 'project', { mayLoosen: true })).scope).toBe('project');
  });
});

describe('autonomous organization', () => {
  it('gives its co-ordinator project an organization-wide Super-administrator Authorizer and the organization wiki the page', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id, 'organization', { mayLoosen: true });
    expect(autonomy.wikiPage).toEqual({ scope: 'organization', path: AUTONOMY_WIKI_PATH });
    const avatar = (await f.store.getTask(autonomy.avatarTaskId))!;
    expect(avatar.params.avatar).toEqual({ callableBy: ['@everyone'], roles: ['confirm'] });
    expect(stored(avatar.params)).toMatchObject({ level: 'superadmin', scope: 'organization' });
    expect(stored(avatar.params).capabilities).toEqual(expect.arrayContaining(['project:create', 'payment:write', 'credential:reveal']));
    const coordinator = (await f.store.getTask(autonomy.coordinatorTaskId))!;
    // Its role runs the organization and makes projects that run themselves; untouched, it keeps up with the role text.
    expect(coordinator.params.prompt).toBe(coordinatorRolePrompt('autonomous-organization'));
    expect(coordinator.params._rolePrompt).toMatchObject({ kind: 'autonomous-organization' });
    expect(stored(coordinator.params)).toMatchObject({ principal: 'user:owner', level: 'superadmin', scope: 'organization' });
    // The organization's payment defaults carry the $50, so every project's tasks start from it.
    expect(autonomy.budget).toEqual({ scope: 'organization', amount: 5000, currency: 'usd' });
    expect(await f.store.getSettings('organization:org_personal', 'payments')).toMatchObject({ budget: 5000, currency: 'usd' });
    const now = await taskAuthorityNow(f.store, f.authorization, coordinator);
    expect(now.capabilities).toEqual(expect.arrayContaining(['project:create', 'organization:wiki:write']));
    const page = (await f.api.readWiki(f.owner, 'organization', 'org_personal', AUTONOMY_WIKI_PATH) as any).page;
    expect(page.labels).toEqual(['default']);
    expect(page.content).toMatch(/# This is an autonomous organization/);

    // A project made autonomous later in that organization relies on the organization's page.
    const other = await f.store.createProject('Shop');
    const shop = await f.api.makeAutonomous(f.owner, other.id, 'project', { mayLoosen: true });
    expect(shop.wikiPage).toEqual({ scope: 'organization', path: AUTONOMY_WIKI_PATH });
    expect((await f.api.readWiki(f.owner, 'project', other.id, AUTONOMY_WIKI_PATH) as any).page).toBeUndefined();
  });
});
