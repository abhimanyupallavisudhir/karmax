import { afterEach, describe, expect, it } from 'vitest';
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
import { JUDGE_KEY, JUDGE_TEMPLATE_ID, JUDGE_TITLE } from '../src/domain/judge.js';
import { VaultItems } from '../src/autonomy/vault-items.js';

/**
 * The project's Avatār from the Task store (wiki features/avatars § The judge):
 * one per project, saved and never run; it approves requests, answers the
 * project's questions and reviews its work, each a switch, and taking it away
 * — a switch off, or deleting it — puts the project's routes back exactly.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-judge-'));
  dirs.push(contentDir);
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  for (const userId of ['dev', 'lead']) await store.setOrganizationMembership('org_personal', userId, 'member');
  const project = await store.createProject('Shop');
  for (const userId of ['dev', 'lead']) await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  // A Project maintainer, but without the vault: can't grant `use-credential:*` by themself.
  await authorization.grant('system:test', { principalId: 'user:lead', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (userId: string, projectId: string | null = project.id) => (await tokens.mintPrincipal(
    `user:${userId}`, await authorization.capabilities(`user:${userId}`, projectId ?? undefined, 'org_personal'),
    projectId ?? undefined, undefined, 'org_personal',
  )).token;
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ status: { name: 'TERMINATED' } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  return { store, project, authorization, tokens, tokenFor, api, owner: await tokenFor('owner', null) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function agentToken(f: Fixture, taskId: string, userId: string) {
  const caps = await f.authorization.capabilities(`user:${userId}`, f.project.id, 'org_personal');
  return (await f.tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: f.project.id,
    organizationId: 'org_personal', ceiling: caps, grantorCaps: caps })).token;
}

const entry = async (f: Fixture, projectId = f.project.id) =>
  (await f.api.listTaskStore(f.owner, projectId)).find((item) => item.id === JUDGE_TEMPLATE_ID)!;
const common = async (f: Fixture, projectId = f.project.id) => (await f.store.getSettings(projectId, '__common__')) ?? {};
const fork = (taskId: string) => ({ resumeFrom: { taskId, role: 'do' } });

/** Where a developer's task's permission request goes. */
async function permissionAudience(f: Fixture) {
  const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Merge the release', draft: true });
  await f.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
    messages: [], actions: [], state: {} } as any);
  const asked = await f.api.requestPermission(await agentToken(f, task.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve my release' });
  return asked.audience;
}

describe('the Avatār from the Task store', () => {
  it('installs in a plain project: it approves requests, answers questions and reviews work, and a second install opens it', async () => {
    const f = await fixture();
    const offered = await entry(f);
    expect(offered).toMatchObject({ name: 'Approve agent requests on your behalf (risky)', repeatable: false, installed: [], scope: 'project',
      can: 'Everything a Project maintainer can do in this project, with every vault credential',
      task: { title: 'Approve agent requests on your behalf (risky)', authorization: { level: 'maintainer' }, credentialGrants: ['use-credential:*'],
        params: { avatar: { callableBy: ['@project'], roles: ['responder', 'confirm'] }, judge: { approves: true, answers: true, reviews: true } } } });
    await f.store.setSettings(f.project.id, '__common__', { responder: { kind: 'human', audience: ['@maintainers'] }, otherAttempts: 'keep' });

    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID);
    const stored = (await f.store.getTask(avatar.id))!;
    expect(stored).toMatchObject({ title: JUDGE_TITLE, params: { draft: true, template: JUDGE_TEMPLATE_ID,
      judge: { approves: true, answers: true, reviews: true }, avatar: { callableBy: ['@project'], roles: ['responder', 'confirm'] } } });
    expect(stored.params._authorization).toMatchObject({ level: 'maintainer', scope: 'projects', projectIds: [f.project.id] });
    expect((stored.params._authorization as any).capabilities).toContain('use-credential:*');
    expect(String(stored.params.prompt)).toMatch(/Judge every request on its merits/);

    // Questions and reviews: the project's Task defaults fork it.
    const routes = await common(f);
    expect(routes).toMatchObject({ otherAttempts: 'keep', responder: { kind: 'agent', ...fork(avatar.id), prompt: expect.stringMatching(/You answer for the people of this project/) },
      confirm: { layers: [{ kind: 'agent', ...fork(avatar.id), prompt: expect.stringMatching(/review this project's work/) }] } });
    const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Ship it', draft: true });
    const agents = { responder: routes.responder as any, confirm: (routes.confirm as any).layers[0] };
    for (const role of ['responder', 'confirm'])
      expect((await avatarForRole(f.store, { taskId: task.id, projectId: f.project.id, agents }, role))?.id).toBe(avatar.id);
    // Requests: a developer's permission request goes to it, not to people.
    expect(await permissionAudience(f)).toEqual([`avatar:${avatar.id}`]);

    // Installed, once: installing again opens it; nothing makes a second.
    expect((await entry(f)).installed).toEqual([avatar.id]);
    expect((await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID)).id).toBe(avatar.id);
    await expect(f.api.createTask(f.owner, { projectId: f.project.id, draft: true, prompt: 'Another judge',
      params: { avatar: { callableBy: ['@project'] }, judge: true } })).rejects.toMatchObject({ status: 409, taskId: avatar.id });
    // It is never run: its forks are what work.
    await expect(f.api.queueTask(f.owner, avatar.id)).rejects.toThrow(/never run/);
  });

  it('does only what its switches say, and switching one off — or deleting it — puts the route back exactly', async () => {
    const f = await fixture();
    const before = { responder: { kind: 'human', audience: ['@maintainers'] }, confirm: { layers: [{ kind: 'human', audience: ['@creator'] }] }, otherAttempts: 'keep' };
    await f.store.setSettings(f.project.id, '__common__', before);
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID,
      { params: { judge: { approves: false, answers: true, reviews: false } } });
    expect((await common(f)).responder).toMatchObject(fork(avatar.id));
    expect((await common(f)).confirm).toEqual(before.confirm);
    // Not approving: requests go to people as before.
    expect(await permissionAudience(f)).not.toContain(`avatar:${avatar.id}`);

    const toggle = (judge: Record<string, boolean>) => f.api.updateArmedParams(f.owner, avatar.id, { judge }, { keepArmed: false });
    await toggle({ approves: true, answers: true, reviews: true });
    expect((await common(f)).confirm).toEqual({ layers: [expect.objectContaining(fork(avatar.id))] });
    expect(await permissionAudience(f)).toEqual([`avatar:${avatar.id}`]);
    await toggle({ approves: true, answers: false, reviews: true });
    expect((await common(f)).responder).toEqual(before.responder);
    // A full-form save that does not mention it changes nothing it does.
    const { judge: _judge, ...form } = (await f.store.getTask(avatar.id))!.params;
    await f.api.updateArmedParams(f.owner, avatar.id, { ...form, prompt: 'Be strict.' }, { replace: true, keepArmed: false });
    expect((await f.store.getTask(avatar.id))!.params.judge).toEqual({ approves: true, answers: false, reviews: true });

    // Deleting it: everything as it was before it came.
    await f.api.deleteTask(f.owner, avatar.id);
    expect(await common(f)).toEqual(before);
    expect(await f.store.kvGet(JUDGE_KEY(f.project.id))).toBeUndefined();
    expect((await entry(f)).installed).toEqual([]);
    expect(await permissionAudience(f)).not.toContain(`avatar:${avatar.id}`);
  });

  it('a route someone changed since stays theirs; a route that was unset is unset again', async () => {
    const f = await fixture();
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID);
    const ours = { kind: 'human', audience: ['@creator'] };
    await f.store.setSettings(f.project.id, '__common__', { ...(await common(f)), responder: ours });
    await f.api.deleteTask(f.owner, avatar.id);
    expect(await common(f)).toEqual({ responder: ours });
  });

  it('is installed only by someone who holds what it grants and may set the project’s routes; anyone else asks, and approval makes it decide', async () => {
    const f = await fixture();
    for (const who of ['dev', 'lead']) {
      await expect(f.api.runStoreTask(await f.tokenFor(who), f.project.id, JUDGE_TEMPLATE_ID))
        .rejects.toMatchObject({ code: 'authorization_grant_denied' });
    }
    expect(await f.store.listAvatars(f.project.id)).toEqual([]);
    expect(await common(f)).toEqual({});

    // The store form's "ask whom to ask": saved, holding only what they could
    // give, deciding nothing until someone who holds it approves.
    const dev = await f.tokenFor('dev');
    const pending = await f.api.runStoreTask(dev, f.project.id, JUDGE_TEMPLATE_ID, { allowAttenuation: true });
    expect((await entry(f)).installed).toEqual([pending.id]);
    expect(await common(f)).toEqual({});
    expect(await permissionAudience(f)).not.toContain(`avatar:${pending.id}`);
    // Saving it again changes nothing: it still decides nothing.
    await f.api.updateArmedParams(dev, pending.id, { judge: { approves: true, answers: true, reviews: true } }, { keepArmed: false });
    expect(await common(f)).toEqual({});
    // As the refusal says to (`queueAfterApproval`, for any task): approving it grants it, and never runs it.
    const request = await f.api.requestAuthorization(dev, { projectId: f.project.id, target: { kind: 'task', taskId: pending.id, queueAfterApproval: true },
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] }, credentialGrants: ['use-credential:*'],
      audience: ['user:owner'], reason: 'Let it decide for us' });
    const approved = await f.api.resolveAuthorizationRequest(f.owner, { organizationId: 'org_personal', requestId: request.id, action: 'approve' });
    expect(approved.queued).toBeFalsy();
    const avatar = (await f.store.getTask(pending.id))!;
    expect(avatar.params.draft).toBe(true);
    expect((avatar.params._authorization as any)).toMatchObject({ principal: 'user:owner', level: 'maintainer' });
    expect((await common(f)).responder).toMatchObject(fork(pending.id));
    expect(await permissionAudience(f)).toEqual([`avatar:${pending.id}`]);
    // Now that it decides, what it does is for whoever may set the routes.
    await expect(f.api.updateArmedParams(dev, pending.id, { judge: { approves: false, answers: true, reviews: true } }, { keepArmed: false }))
      .rejects.toThrow(/project:settings:write/);
  });

  it('on the organization’s CEO project it is the organization’s: Super-administrator across the organization', async () => {
    const f = await fixture();
    const { project: ceo } = await f.store.ensureOrganizationCoordinatorProject('org_personal');
    expect(await entry(f, ceo.id)).toMatchObject({ installed: [], scope: 'organization', can: 'Everything a Super-administrator can do in this organization, with every vault credential',
      task: { title: JUDGE_TITLE, authorization: { level: 'superadmin', scope: 'organization' } } });
    await expect(f.api.runStoreTask(await f.tokenFor('lead', ceo.id), ceo.id, JUDGE_TEMPLATE_ID)).rejects.toThrow();
    const avatar = await f.api.runStoreTask(f.owner, ceo.id, JUDGE_TEMPLATE_ID);
    const stored = (await f.store.getTask(avatar.id))!;
    expect(stored.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization' });
    expect(String(stored.params.prompt)).toMatch(/this organization/);
    expect((await common(f, ceo.id)).responder).toMatchObject({ ...fork(avatar.id), prompt: expect.stringMatching(/people of this organization/) });
    // An organization's Avatār decides vault requests for every item.
    const vault = new VaultItems(f.store, undefined, undefined, 'org_personal');
    const item = await vault.save({ type: 'note', label: 'Stripe', domains: ['stripe.com'], policy: { use: 'ask', reveal: 'never' } });
    const task = await f.api.createTask(f.owner, { projectId: ceo.id, prompt: 'Refund', draft: true });
    await f.api.routeCredentialRequest(f.owner, { id: 'vreq_1', taskId: task.id, itemId: item.id, mode: 'use', status: 'pending', createdAt: Date.now() });
    expect((await f.store.listTasks(ceo.id)).some((t) => t.title.endsWith('decide credential request'))).toBe(true);
    // The other projects are their own: nothing changed there.
    expect((await entry(f)).installed).toEqual([]);
  });

  it('takes scope=organization|project: the whole organization installs in its CEO project from any project, a project in that one', async () => {
    const f = await fixture();
    // No CEO project yet: only a project can be meant.
    await expect(f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { scope: 'organization' })).rejects.toThrow(/no CEO project/);
    const { project: ceo } = await f.store.ensureOrganizationCoordinatorProject('org_personal');
    await expect(f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { scope: 'everywhere' })).rejects.toThrow(/scope must be organization or project/);
    await expect(f.api.runStoreTask(f.owner, ceo.id, JUDGE_TEMPLATE_ID, { scope: 'project' })).rejects.toThrow(/CEO project/);
    await expect(f.api.runStoreTask(f.owner, f.project.id, 'tag-tasks', { scope: 'organization' })).rejects.toThrow(/Avatār only/);
    // Someone who may not create tasks in the CEO project cannot put it there from theirs.
    await expect(f.api.runStoreTask(await f.tokenFor('lead'), f.project.id, JUDGE_TEMPLATE_ID, { scope: 'organization' })).rejects.toThrow();

    const organization = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { scope: 'organization' });
    expect(organization).toMatchObject({ projectId: ceo.id, title: JUDGE_TITLE });
    expect((await f.store.getTask(organization.id))!.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization' });
    expect((await entry(f, ceo.id)).installed).toEqual([organization.id]);
    expect((await entry(f)).installed).toEqual([]);
    // Asked again, from anywhere, it is the one it has.
    expect((await f.api.runStoreTask(f.owner, ceo.id, JUDGE_TEMPLATE_ID, { scope: 'organization' })).id).toBe(organization.id);

    const project = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { scope: 'project' });
    expect(project).toMatchObject({ projectId: f.project.id, title: JUDGE_TITLE });
    expect((await f.store.getTask(project.id))!.params._authorization).toMatchObject({ level: 'maintainer', scope: 'projects', projectIds: [f.project.id] });
  });
});

/**
 * Task defaults offer the Avatār as the Responder and the Reviewer in one
 * click (wiki features/avatars § Task defaults): `GET|PATCH
 * /api/projects/:id/avatar` reads which one a project would use and switches
 * its duties — the same edit as its form's switches, so off restores exactly.
 */
describe('the Avatār in Task defaults', () => {
  it('says which Avatār a project would use, and where the store would install one', async () => {
    const f = await fixture();
    expect(await f.api.projectAvatar(f.owner, f.project.id)).toEqual({ projectId: f.project.id, scope: 'project', canChange: true });
    expect((await f.api.projectAvatar(await f.tokenFor('dev'), f.project.id)).canChange).toBe(false);
    const { project: ceo } = await f.store.ensureOrganizationCoordinatorProject('org_personal');
    expect(await f.api.projectAvatar(f.owner, ceo.id)).toMatchObject({ scope: 'organization' });
    const organization = await f.api.runStoreTask(f.owner, ceo.id, JUDGE_TEMPLATE_ID, { params: { judge: { approves: true, answers: false, reviews: false } } });
    // The organization's answers and reviews in its CEO project only: another project is told it is there, not given it.
    expect(await f.api.projectAvatar(f.owner, f.project.id)).toEqual({ projectId: f.project.id, scope: 'project', canChange: true,
      organization: { taskId: organization.id, num: organization.num, title: JUDGE_TITLE, projectId: ceo.id } });
    expect(await f.api.projectAvatar(f.owner, ceo.id)).toMatchObject({ scope: 'organization',
      avatar: { taskId: organization.id, scope: 'organization', active: true, duties: { approves: true, answers: false, reviews: false },
        routes: { responder: false, confirm: false }, restores: {} } });
  });

  it('choosing it as Responder or Reviewer switches that duty on; switching back restores the route exactly', async () => {
    const f = await fixture();
    const before = { responder: { kind: 'human', audience: ['@maintainers'] } };
    await f.store.setSettings(f.project.id, '__common__', before);
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { params: { judge: { approves: true, answers: false, reviews: false } } });
    expect((await common(f)).responder).toEqual(before.responder);

    const on = await f.api.setProjectAvatarDuties(f.owner, f.project.id, { answers: true });
    expect(on.avatar).toMatchObject({ duties: { approves: true, answers: true, reviews: false }, routes: { responder: true, confirm: false },
      restores: { responder: before.responder } });
    expect((await common(f)).responder).toMatchObject(fork(avatar.id));
    // The same switch as its form's.
    expect((await f.store.getTask(avatar.id))!.params.judge).toEqual({ approves: true, answers: true, reviews: false });

    const reviews = await f.api.setProjectAvatarDuties(f.owner, f.project.id, { reviews: true });
    expect(reviews.avatar).toMatchObject({ routes: { responder: true, confirm: true }, restores: { responder: before.responder, confirm: null } });
    await f.api.setProjectAvatarDuties(f.owner, f.project.id, { answers: false, reviews: false });
    expect(await common(f)).toEqual(before);
  });

  it('chosen again after someone changed the route, it is the route again, and theirs is what switching off restores', async () => {
    const f = await fixture();
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID);
    const theirs = { kind: 'human', audience: ['user:lead'] };
    await f.store.setSettings(f.project.id, '__common__', { ...(await common(f)), responder: theirs });
    expect((await f.api.projectAvatar(f.owner, f.project.id)).avatar).toMatchObject({ duties: { answers: true }, routes: { responder: false } });
    const again = await f.api.setProjectAvatarDuties(f.owner, f.project.id, { answers: true });
    expect(again.avatar).toMatchObject({ routes: { responder: true }, restores: { responder: theirs } });
    expect((await common(f)).responder).toMatchObject(fork(avatar.id));
    await f.api.setProjectAvatarDuties(f.owner, f.project.id, { answers: false });
    expect((await common(f)).responder).toEqual(theirs);
  });

  it('needs what changing the routes needs, and an Avatār to switch', async () => {
    const f = await fixture();
    await expect(f.api.setProjectAvatarDuties(f.owner, f.project.id, { answers: true })).rejects.toThrow(/no Avatār/);
    await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID);
    await expect(f.api.setProjectAvatarDuties(f.owner, f.project.id, { answers: 'yes' })).rejects.toThrow(/true or false/);
    await expect(f.api.setProjectAvatarDuties(f.owner, f.project.id, { decides: true })).rejects.toThrow(/unknown decides/);
    // A developer may neither edit it nor change the routes.
    await expect(f.api.setProjectAvatarDuties(await f.tokenFor('dev'), f.project.id, { answers: false })).rejects.toThrow();
    expect((await common(f)).responder).toMatchObject({ kind: 'agent' });
  });
});

/**
 * Each "Does" switch does exactly its job, and only it: its route forks the
 * Avatār, the fork acts with the Avatār's authority, and nothing else may fork
 * it. Requests here (the decision is an API call); answering and reviewing in
 * real workflows: tests/judge-workflow.test.ts.
 */
describe('each switch alone', () => {
  /** A developer's agent asks for what only a maintainer holds. */
  async function askPermission(f: Fixture, audience?: string[]) {
    const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Merge the release', draft: true });
    await f.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {} } as any);
    return f.api.requestPermission(await agentToken(f, task.id, 'dev'), { capabilities: ['review:approve'], reason: 'Approve my release',
      ...(audience ? { audience } : {}) });
  }
  const forkAs = async (f: Fixture, avatarId: string, role: 'responder' | 'confirm') => f.api.createTask(await f.tokenFor('dev'), {
    projectId: f.project.id, prompt: 'Ship it', draft: true, params: role === 'responder'
      ? { responder: { kind: 'agent', provider: 'mock', ...fork(avatarId) } }
      : { confirm: { layers: [{ kind: 'agent', provider: 'mock', ...fork(avatarId) }] } } });

  it('Approves requests alone: a request routed to it is decided by its fork, with its authority; nobody may fork it to answer or review', async () => {
    const f = await fixture();
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID,
      { params: { judge: { approves: true, answers: false, reviews: false } } });
    expect(await common(f)).toEqual({});
    const asked = await askPermission(f);
    expect(asked.audience).toEqual([`avatar:${avatar.id}`]);
    // It is called in: a task forking it, there to decide this request.
    const decider = (await f.store.listTasks(f.project.id)).find((task) => task.params._avatarRole === 'decide')!;
    expect(decider.params['agent:do']).toMatchObject(fork(avatar.id));
    // Its agent acts with the Avatār's authority, as its turn's token does, and decides.
    const authority = await taskAuthorityNow(f.store, f.authorization, decider);
    expect(authority.capabilities).toContain('review:approve');
    const token = (await f.tokens.mint({ taskId: decider.id, profileId: 'do', role: 'do', principal: `avatar:${avatar.id}`,
      projectId: f.project.id, organizationId: 'org_personal', ceiling: authority.capabilities, grantorCaps: authority.capabilities })).token;
    expect(await f.api.resolvePermissionRequest(token, { organizationId: 'org_personal', requestId: asked.requestId!, action: 'approve' }))
      .toMatchObject({ status: 'granted' });
    // Answering and reviewing are not its: no task may fork it for them.
    for (const role of ['responder', 'confirm'] as const)
      await expect(forkAs(f, avatar.id, role)).rejects.toThrow(/can't be forked as a (Responder|Reviewer)/);
    expect((await f.store.getAvatar(avatar.id))!.duties).toEqual({ approves: true, answers: false, reviews: false });

    // Switched off: a decision under way loses its authority at once, and no request may be sent to it.
    await f.api.updateArmedParams(f.owner, avatar.id, { judge: { approves: false, answers: false, reviews: false } }, { keepArmed: false });
    expect((await taskAuthorityNow(f.store, f.authorization, decider)).capabilities).toEqual([]);
    expect((await askPermission(f)).audience).not.toContain(`avatar:${avatar.id}`);
    await expect(askPermission(f, [`avatar:${avatar.id}`])).rejects.toThrow(/can't be called in as the one who decides requests/);
    // A decision task made before `decide` (called in as a Reviewer) is judged the same way.
    await f.store.patchTaskParams(decider.id, { _avatarRole: 'confirm' });
    expect((await taskAuthorityNow(f.store, f.authorization, decider)).capabilities).toEqual([]);
    await f.api.updateArmedParams(f.owner, avatar.id, { judge: { approves: true, answers: false, reviews: false } }, { keepArmed: false });
    expect((await taskAuthorityNow(f.store, f.authorization, decider)).capabilities).toContain('review:approve');
  });

  it('Approves requests: an app\'s question whose account lets the Avatār decide is called in to it — as for any request', async () => {
    const f = await fixture();
    const task = await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Archive old mail', draft: true });
    const card = { id: 'el_1', taskId: task.id, tool: 'archive_thread', source: { kind: 'account', connectionId: 'conn_1', label: 'Gmail', server: 'mail.example' },
      request: { mode: 'form', message: 'Archive the thread?', requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } } } as any;
    const token = await agentToken(f, task.id, 'dev');
    // No Avatār yet, or one that does not approve requests: nobody to route it to.
    expect(await f.api.elicitationAvatar(token, task.id, { ownerId: 'dev', label: 'Gmail' }).judge()).toBeUndefined();
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { params: { judge: { approves: false, answers: true, reviews: false } } });
    expect(await f.api.elicitationAvatar(token, task.id, { ownerId: 'dev', label: 'Gmail' }).judge()).toBeUndefined();
    await f.api.updateArmedParams(f.owner, avatar.id, { judge: { approves: true, answers: false, reviews: false } }, { keepArmed: false });
    // A person's own account (they delegated by choosing it) and the project's own account (its maintainer's authority) alike.
    expect(await f.api.elicitationAvatar(token, task.id, { ownerProjectId: f.project.id, label: 'Shop mail' }).judge()).toBe(avatar.id);
    const route = f.api.elicitationAvatar(token, task.id, { ownerId: 'dev', label: 'Gmail' });
    expect(await route.judge()).toBe(avatar.id);
    expect(await route.call(card)).toBe(true);
    // Its fork decides it, through the card's own route.
    const decider = (await f.store.listTasks(f.project.id)).find((t) => t.title.endsWith('decide Gmail\'s question'))!;
    expect(decider.params).toMatchObject({ _avatarRole: 'decide', 'agent:do': fork(avatar.id) });
    expect(String(decider.params.prompt)).toContain(`POST /api/tasks/${task.id}/elicitations/el_1`);
    expect(String(decider.params.prompt)).toContain('"action":"defer"');
  });

  it('Answers questions alone, Reviews work alone: forked for that role only — never to decide requests or as a directed agent', async () => {
    for (const [duty, role, other] of [['answers', 'responder', 'confirm'], ['reviews', 'confirm', 'responder']] as const) {
      const f = await fixture();
      const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID,
        { params: { judge: { approves: false, answers: false, reviews: false, [duty]: true } } });
      const task = await forkAs(f, avatar.id, role);
      const agents = role === 'responder' ? { responder: task.params.responder as any } : { confirm: (task.params.confirm as any).layers[0] };
      expect((await avatarForRole(f.store, { taskId: task.id, projectId: f.project.id, agents }, role))?.id).toBe(avatar.id);
      await expect(forkAs(f, avatar.id, other)).rejects.toThrow(/can't be forked as/);
      expect(await permissionAudience(f)).not.toContain(`avatar:${avatar.id}`);
      await expect(f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'x', draft: true,
        params: { 'agent:do': { provider: 'mock', ...fork(avatar.id) } } })).rejects.toThrow(/can't be forked as a task’s agent/);
    }
  });

  it('its Avatār setting is fixed but for who may call it: the form cannot give it roles or Avatār forks its switches do not', async () => {
    const f = await fixture();
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { params: {
      avatar: { callableBy: ['@maintainers'], roles: ['do', 'agent'], forksMayBeAvatars: true } } });
    expect((await f.store.getTask(avatar.id))!.params.avatar).toEqual({ callableBy: ['@maintainers'], roles: ['responder', 'confirm'] });
    await f.api.updateArmedParams(f.owner, avatar.id, { avatar: { callableBy: ['@project'] } }, { keepArmed: false });
    expect((await f.store.getTask(avatar.id))!.params.avatar).toEqual({ callableBy: ['@project'], roles: ['responder', 'confirm'] });
  });
});

describe('autonomy installs the same Avatār', () => {
  it('an autonomous project shows it installed and behaves as before, also one set up before the store', async () => {
    const f = await fixture();
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id);
    expect((await entry(f)).installed).toEqual([autonomy.avatarTaskId]);
    expect((await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID)).id).toBe(autonomy.avatarTaskId);
    const routes = await common(f);
    expect(routes.responder).toMatchObject({ ...fork(autonomy.avatarTaskId), prompt: expect.stringMatching(/No human works on this project/) });

    // One made before the store: no record, no `judge` — still the judge, doing everything.
    await f.store.kvDelete(JUDGE_KEY(f.project.id));
    const { judge: _j, template: _t, ...legacy } = (await f.store.getTask(autonomy.avatarTaskId))!.params;
    await f.store.updateTaskParams(autonomy.avatarTaskId, legacy);
    expect((await entry(f)).installed).toEqual([autonomy.avatarTaskId]);
    expect(await permissionAudience(f)).toEqual([`avatar:${autonomy.avatarTaskId}`]);
    // Its form, saved without the switches, keeps it so.
    const { draft: _d, ...form } = legacy;
    await f.api.updateArmedParams(f.owner, autonomy.avatarTaskId, form, { replace: true, keepArmed: false });
    expect(await common(f)).toEqual(routes);
    expect(await permissionAudience(f)).toEqual([`avatar:${autonomy.avatarTaskId}`]);
    // Switching answers off puts the project's own default (none) back.
    await f.api.updateArmedParams(f.owner, autonomy.avatarTaskId, { judge: { approves: true, answers: false, reviews: true } }, { keepArmed: false });
    expect((await common(f)).responder).toBeUndefined();
    expect((await common(f)).confirm).toEqual(routes.confirm);
  });

  it('a project that took it from the store first keeps that one, doing everything, in autonomous words', async () => {
    const f = await fixture();
    const avatar = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID, { params: { judge: { approves: false, answers: true, reviews: false } } });
    const autonomy = await f.api.makeAutonomous(f.owner, f.project.id);
    expect(autonomy.avatarTaskId).toBe(avatar.id);
    expect(await f.store.listAvatars(f.project.id)).toHaveLength(1);
    const stored = (await f.store.getTask(avatar.id))!;
    expect(stored.params.judge).toEqual({ approves: true, answers: true, reviews: true });
    expect(String(stored.params.prompt)).toMatch(/judge of this autonomous project/);
    expect((await common(f)).responder).toMatchObject({ prompt: expect.stringMatching(/No human works on this project/) });
    expect((await common(f)).confirm).toMatchObject({ layers: [{ prompt: expect.stringMatching(/No human reviews this project/) }] });
  });
});
