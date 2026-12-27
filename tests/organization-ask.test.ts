import './helpers/isolated-home.js';
import { afterEach, describe, expect, it } from 'vitest';
import { stubGateway } from './helpers/stub-gateway.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { ProjectTransfers } from '../src/platform/project-transfer.js';
import { WorldRegistry } from '../src/world/registry.js';
import { AUTONOMY_KEY } from '../src/domain/autonomous-projects.js';
import { CEO_KEY, CEO_PROJECT_NAME as ORGANIZATION_COORDINATOR_PROJECT, LEGACY_CEO_PROJECT_NAME, ceoTitle, coordinatorRolePrompt,
  rolePromptMarkerFor, ROLE_PROMPT_PARAM } from '../src/domain/coordinator.js';
import { parsePending, pendingMessagesKey } from '../src/platform/pending-messages.js';
import { ensureCeo, ensureEveryCeo, projectCeo, retiredCeoKey } from '../src/platform/ceo.js';

/**
 * Every organization's co-ordinator project (wiki features/computerless-tasks,
 * "Ask"): made with the organization, never deleted, renamed or moved, its name
 * reserved; and Ask, which puts a question there instead of asking which project.
 */
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

async function fixture() {
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  // What reached a workflow: started, and signalled.
  const started: string[] = [], signals: Array<{ taskId: string; name: string; payload: any }> = [];
  const client = { workflow: { getHandle: (taskId: string) => ({ executeUpdate: async () => ({}), query: async () => [],
    signal: async (name: string, payload: unknown) => { signals.push({ taskId, name, payload }); } }),
    start: async (_type: unknown, options: { workflowId: string }) => { started.push(options.workflowId); return {}; } } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, worlds: new WorldRegistry() });
  const h = await stubGateway({ store, tokens, api, authorization, client });
  closers.push(h.close);
  // An organization from before co-ordinator projects: it has none yet.
  const organization = await store.createOrganization({ name: 'Firm', ownerUserId: 'ana' });
  await authorization.grant('system:test', { principalId: 'user:ana', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
  const site = await store.createProject('Site', {}, organization.id);
  // Bo develops across the whole organization (no project:create); Cy only on Site.
  await store.setOrganizationMembership(organization.id, 'bo', 'member');
  await authorization.grant('system:test', { principalId: 'user:bo', scopeKey: organizationScope(organization.id), profileId: 'developer' });
  await store.setOrganizationMembership(organization.id, 'cy', 'member');
  await authorization.grant('system:test', { principalId: 'user:cy', scopeKey: projectScope(site.id), profileId: 'developer' });
  // Each signed in, holding what their grants give them in this organization (as
  // the gateway mints a person's token for an organization's routes).
  for (const user of ['ana', 'bo', 'cy']) {
    const caps = await authorization.capabilitiesAsync(`user:${user}`, undefined, organization.id);
    const { token: apiToken } = await tokens.mintPrincipal(`user:${user}`, user === 'ana' ? ['*'] : caps, undefined, 60 * 60 * 1000,
      user === 'ana' ? undefined : organization.id);
    (h.gateway as any).sessions.set(`session-${user}`, { user, userId: user, apiToken });
  }
  const call = async (user: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${h.base}${path}`, { method,
      headers: { authorization: `Bearer session-${user}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, json: await response.json() as any };
  };
  const ask = (user: string, prompt: string, organizationId = organization.id) =>
    call(user, 'POST', `/api/organizations/${organizationId}/ask`, { prompt });
  const coordinators = async (organizationId = organization.id) =>
    (await store.listOrganizationProjects(organizationId)).filter((project) => project.coordinator);
  const deps = { api, store, tokens };
  return { store, organization, site, call, ask, coordinators, deps, started, signals };
}

describe('the organization’s co-ordinator project', () => {
  it('comes with every new organization, autonomous or not', async () => {
    const f = await fixture();
    const plain = await f.call('ana', 'POST', '/api/organizations', { name: 'Side' });
    expect(plain.status, JSON.stringify(plain.json)).toBe(200);
    expect((await f.store.listOrganizationProjects(plain.json.id)).map(({ name, coordinator }) => ({ name, coordinator })))
      .toEqual([{ name: ORGANIZATION_COORDINATOR_PROJECT, coordinator: true }]);

    const autonomous = await f.call('ana', 'POST', '/api/organizations', { name: 'Holdings', autonomous: true });
    expect(autonomous.status, JSON.stringify(autonomous.json)).toBe(200);
    expect(autonomous.json.project).toMatchObject({ name: ORGANIZATION_COORDINATOR_PROJECT, coordinator: true });
    expect((await f.store.getTask(autonomous.json.autonomy.coordinatorTaskId))!.projectId).toBe(autonomous.json.project.id);
    expect(await f.coordinators(autonomous.json.id)).toHaveLength(1);
  });

  it('is one per organization, however many ask for it at once', async () => {
    const f = await fixture();
    const made = await Promise.all([1, 2, 3, 4].map(() => f.store.ensureOrganizationCoordinatorProject(f.organization.id)));
    expect(new Set(made.map(({ project }) => project.id)).size).toBe(1);
    expect(made.filter(({ created }) => created)).toHaveLength(1);
    expect(await f.coordinators()).toHaveLength(1);
  });

  it('cannot be deleted, renamed or moved to another organization', async () => {
    const f = await fixture();
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    const deleted = await f.call('ana', 'DELETE', `/api/projects/${project.id}`, { confirmName: project.name });
    expect(deleted.status).toBe(400);
    expect(deleted.json.error).toMatch(/cannot be deleted/);
    await expect(f.store.deleteProject(project.id)).rejects.toThrow(/cannot be deleted/);
    await expect(f.store.renameProject(project.id, 'HQ')).rejects.toThrow(/keeps its name/);
    // A folder is only where it shows in the sidebar.
    expect((await f.store.renameProject(project.id, `Admin/${ORGANIZATION_COORDINATOR_PROJECT}`)).folder).toBe('Admin');
    const other = await f.store.createOrganization({ name: 'Other', ownerUserId: 'ana' });
    const transfers = new ProjectTransfers(f.store, { principal: 'user:ana', authorize: () => undefined, workflowClosed: async () => true });
    await expect(transfers.preview(project.id, other.id)).rejects.toThrow(/cannot be moved/);
    expect((await f.store.getProject(project.id))).toMatchObject({ organizationId: f.organization.id, coordinator: true });
    // Deleting the organization still deletes it.
    const theirs = (await f.store.ensureOrganizationCoordinatorProject(other.id)).project;
    await f.store.deleteOrganization(other.id);
    expect(await f.store.getProject(theirs.id)).toBeUndefined();
  });

  it('its name is reserved: no other project may take it, with or without the hyphen', async () => {
    const f = await fixture();
    for (const name of [ORGANIZATION_COORDINATOR_PROJECT, 'ceo', LEGACY_CEO_PROJECT_NAME, 'coordinator', 'Work/Co ordinator']) {
      await expect(f.store.createProject(name, {}, f.organization.id)).rejects.toThrow(/reserved/);
      await expect(f.store.renameProject(f.site.id, name)).rejects.toThrow(/reserved/);
    }
    const refused = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/projects`, { name: 'Coordinator', config: {} });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/reserved/);
    expect((await f.store.createProject('Co-ordination', {}, f.organization.id)).name).toBe('Co-ordination');
  });

  it('an organization from before takes the project its autonomy runs from, or one already called Co-ordinator, rather than a second', async () => {
    const f = await fixture();
    // As an autonomous organization's project was made before it was marked.
    const runs = await f.store.createProject('Head office', {}, f.organization.id);
    await f.store.kvSet(AUTONOMY_KEY(runs.id), JSON.stringify({ scope: 'organization', avatarTaskId: 'a', coordinatorTaskId: 'c', wikiPage: { scope: 'organization', path: 'autonomy' }, at: 1 }));
    expect(await f.store.ensureOrganizationCoordinatorProject(f.organization.id)).toEqual({ project: { ...runs, coordinator: true }, created: false });

    const other = await f.store.createOrganization({ name: 'Older', ownerUserId: 'ana' });
    // Written as it was before the name was reserved.
    await f.store.createProject(ORGANIZATION_COORDINATOR_PROJECT, {}, other.id, { coordinator: true });
    await (f.store as any).db.prepare('UPDATE projects SET coordinator=0 WHERE organizationId=?').run(other.id);
    const adopted = await f.store.ensureOrganizationCoordinatorProject(other.id);
    expect(adopted).toMatchObject({ project: { name: ORGANIZATION_COORDINATOR_PROJECT, coordinator: true }, created: false });
    expect(await f.store.listOrganizationProjects(other.id)).toHaveLength(1);
  });
});

describe('Ask, set to a quick task', () => {
  it('puts every question, anyone’s, in the co-ordinator project — one an older organization gets then', async () => {
    const f = await fixture();
    await f.call('ana', 'PUT', `/api/organizations/${f.organization.id}/ask-settings`, { target: 'task' });
    expect(await f.coordinators()).toEqual([]);
    const first = await f.ask('ana', 'What waits on me?');
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.project).toMatchObject({ name: ORGANIZATION_COORDINATOR_PROJECT, organizationId: f.organization.id, coordinator: true });
    expect(first.json.projectId).toBe(first.json.project.id);
    const task = (await f.store.getTask(first.json.id))!;
    expect(task.params).toMatchObject({ prompt: 'What waits on me?', computer: { provider: 'none' }, draft: false });
    // With the asker's own authority, minus what a task without a computer holds back.
    expect(task.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization' });
    expect((task.params._authorization as { heldBack?: string[] }).heldBack).toContain('organization:delete');

    // Bo acts across the organization without being able to make projects: he asks there too.
    const second = await f.ask('bo', 'Summarise this week');
    expect(second.status, JSON.stringify(second.json)).toBe(200);
    expect(second.json.projectId).toBe(first.json.project.id);
    expect((await f.store.getTask(second.json.id))!.params._authorization).toMatchObject({ level: 'developer', scope: 'organization' });
    const listed = await f.call('bo', 'GET', `/api/organizations/${f.organization.id}/projects`);
    expect(listed.json.map((project: { id: string }) => project.id)).toContain(first.json.project.id);
    expect(await f.coordinators()).toHaveLength(1);
  });

  it('someone whose authority covers only some projects cannot ask the organization (the console asks in their project)', async () => {
    const f = await fixture();
    expect((await f.ask('cy', 'Hello')).status).toBe(403);
    expect(await f.coordinators()).toEqual([]);
  });

  it('waits a few seconds for the reply when asked to (Siri speaks it), and answers without one when it is slower', async () => {
    const f = await fixture();
    await f.call('ana', 'PUT', `/api/organizations/${f.organization.id}/ask-settings`, { target: 'task' });
    // The reply lands while the request waits: the turn's output comes back with the task.
    const replying = setInterval(async () => {
      const ceoProject = (await f.coordinators())[0];
      const asked = ceoProject && (await f.store.listTasks(ceoProject.id)).find((task) => task.params?.prompt === 'How many tasks are open?');
      if (!asked) return;
      clearInterval(replying);
      await f.store.appendEvent({ taskId: asked.id, type: 'turn.result', ts: Date.now(), payload: { completed: true, output: 'Four are open.' } });
    }, 50);
    const quick = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/ask`, { prompt: 'How many tasks are open?', waitMs: 5_000 });
    clearInterval(replying);
    expect(quick.status, JSON.stringify(quick.json)).toBe(200);
    expect(quick.json.reply).toBe('Four are open.');
    // Nothing within the wait: the task, no reply, after about waitMs.
    const started = Date.now();
    const slow = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/ask`, { prompt: 'Something slow', waitMs: 700 });
    expect(slow.status).toBe(200);
    expect(slow.json.reply).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(650);
    expect(Date.now() - started).toBeLessThan(4_000);
    // A wait is bounded (10 s) and must be a number.
    expect((await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/ask`, { prompt: 'x', waitMs: 'soon' })).status).toBe(400);
  });

  it('never takes a CEO turn as the answer: not one from before, nor one ending while it waits (it may answer someone else)', async () => {
    const f = await fixture();
    const first = await f.ask('ana', 'Start');
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    await f.store.appendEvent({ taskId: first.json.id, type: 'turn.result', ts: Date.now(), payload: { completed: true, output: 'Old answer' } });
    // The CEO finishes a turn (another person's question) while this Ask is being sent.
    const busy = setTimeout(() => void f.store.appendEvent({ taskId: first.json.id, type: 'turn.result', ts: Date.now(),
      payload: { completed: true, output: 'An answer to someone else' } }), 50);
    const started = Date.now();
    const again = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/ask`, { prompt: 'And now?', waitMs: 3_000 });
    clearTimeout(busy);
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect(again.json.id).toBe(first.json.id);
    expect(again.json.reply).toBeUndefined();
    // It does not wait for a reply it would not take.
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('an empty question, or an organization that does not exist, is refused', async () => {
    const f = await fixture();
    expect((await f.ask('ana', '   ')).status).toBe(400);
    expect((await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/ask`, {})).status).toBe(400);
    expect((await f.ask('ana', 'Hi', 'org_nope')).status).toBe(404);
  });
});

describe('CEOs: the organization’s in its CEO project; a project’s only once installed from the Task store', () => {
  const ceoOf = async (f: Awaited<ReturnType<typeof fixture>>, projectId: string) => (await projectCeo(f.store, projectId))!;

  it('every new organization has one: a draft named for what it is, its role as its prompt; a new project has none', async () => {
    const f = await fixture();
    const organization = await f.call('ana', 'POST', '/api/organizations', { name: 'Side' });
    expect(organization.status, JSON.stringify(organization.json)).toBe(200);
    const [ceoProject] = await f.coordinators(organization.json.id);
    expect(ceoProject!.name).toBe('CEO');
    const ceo = await ceoOf(f, ceoProject!.id);
    expect(ceo).toMatchObject({ title: 'CEO', workflow: 'software-dev', projectId: ceoProject!.id });
    const organizationRole = coordinatorRolePrompt('organization');
    expect(ceo.params).toMatchObject({ draft: true, prompt: organizationRole, coordinator: { wakeHours: 24 },
      [ROLE_PROMPT_PARAM]: rolePromptMarkerFor(organizationRole) });
    expect(ceo.createdBy).toEqual({ kind: 'user', userId: 'ana' });
    // It asks for its fixed authority, as an autonomous organization's, and holds none of it until someone starts it.
    expect(ceo.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization', principal: 'system:ceo',
      profileAttenuated: true, attenuationAccepted: false, missingCredentialGrants: ['use-credential:*'] });
    expect((ceo.params._authorization as { capabilities: string[] }).capabilities).not.toContain('payment:write');

    // A project's CEO comes from the Task store, when someone wants one (#1520).
    const shop = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/projects`, { name: 'Shop', config: {} });
    expect(shop.status, JSON.stringify(shop.json)).toBe(200);
    expect(await projectCeo(f.store, shop.json.id)).toBeUndefined();
    expect((await f.store.listTasks(shop.json.id)).filter((task) => task.params?.coordinator)).toEqual([]);
  });

  it('boot gives every organization from before its CEO project and CEO, once, and no project a CEO; a cancelled one is replaced', async () => {
    const f = await fixture();
    await ensureEveryCeo(f.deps);
    await ensureEveryCeo(f.deps);
    const [ceoProject] = await f.coordinators();
    const tasks = (await f.store.listTasks(ceoProject!.id)).filter((task) => task.params?.coordinator);
    expect(tasks.map((task) => task.title)).toEqual([ceoTitle('organization')]);
    // For the organization's owner, who hears when it fails.
    expect(tasks[0]!.createdBy).toEqual({ kind: 'user', userId: 'ana' });
    expect((await f.store.listTasks(f.site.id)).filter((task) => task.params?.coordinator)).toEqual([]);
    expect(await projectCeo(f.store, f.site.id)).toBeUndefined();
    const first = await ceoOf(f, ceoProject!.id);
    await f.store.saveView(first.id, { taskId: first.id, title: first.title, stage: 'cancelled', status: 'cancelled', messages: [], state: {}, actions: [], prs: [] } as never);
    await ensureEveryCeo(f.deps);
    const second = await ceoOf(f, ceoProject!.id);
    expect(second.id).not.toBe(first.id);
    expect(second.params).toMatchObject({ draft: true, coordinator: { wakeHours: 24 } });
    // Made at once from two places, it is still one.
    const other = await f.store.createProject('Docs', {}, f.organization.id);
    const both = await Promise.all([ensureCeo(f.deps, other.id), ensureCeo(f.deps, other.id)]);
    expect(both[0].id).toBe(both[1].id);
  });

  it('the organization’s lists lead with its CEO alone, and For me always has it, started or not; a project’s, with its own', async () => {
    const f = await fixture();
    await ensureEveryCeo(f.deps);
    // Site installs its CEO from the Task store.
    expect((await f.call('ana', 'POST', `/api/projects/${f.site.id}/task-store/ceo`, {})).status).toBe(201);
    const search = (scope: string, query: string) =>
      f.call('ana', 'GET', `/api/${scope}/search?q=${encodeURIComponent(query)}`);
    const titles = (listed: { json: { tasks: Array<{ title: string }> } }) => listed.json.tasks.map((task) => task.title);
    const organization = `organizations/${f.organization.id}`;

    // For me across the organization: its CEO first, and no project's CEO.
    const forMe = await search(organization, 'for:me -is:archived');
    expect(forMe.status, JSON.stringify(forMe.json)).toBe(200);
    expect(titles(forMe)).toEqual([ceoTitle('organization')]);

    // Started (no longer a draft, nothing in it waiting on anyone), it is still there.
    const started = await f.ask('ana', 'Run the firm');
    expect(started.json.params.draft).toBe(false);
    expect(titles(await search(organization, 'for:me -is:archived'))).toEqual([ceoTitle('organization')]);

    // A project's own list leads with its CEO, which is for me there.
    expect(titles(await search(`projects/${f.site.id}`, 'for:me -is:archived'))).toEqual([ceoTitle('project')]);

    // The organization's Active list does not put the projects' CEOs first.
    await f.store.createTask({ projectId: f.site.id, title: 'Fix the footer', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'ana' } });
    const active = titles(await search(organization, '-is:archived sort:created-desc'));
    expect(active[0]).toBe(ceoTitle('organization'));
    expect(active.indexOf('Fix the footer')).toBeLessThan(active.indexOf(ceoTitle('project')));

    // The sidebar's numbers count only what came to wait.
    const counted = await f.call('ana', 'GET', `/api/${organization}/search?q=${encodeURIComponent('for:me -is:archived')}&countBy=project`);
    expect(counted.json).toEqual({ total: 0, counts: {}, organizations: {} });
  });

  it('the projects list carries the organization’s CEO on its CEO project, so the sidebar opens it; none once it is retired', async () => {
    const f = await fixture();
    await ensureEveryCeo(f.deps);
    const [ceoProject] = await f.coordinators();
    const ceo = await ceoOf(f, ceoProject!.id);
    const listed = async (user: string) => {
      const { status, json } = await f.call(user, 'GET', '/api/projects');
      expect(status, JSON.stringify(json)).toBe(200);
      return new Map((json as Array<{ id: string; ceo?: unknown }>).map((project) => [project.id, project]));
    };
    // A draft has no number yet: it is named by its id.
    expect((await listed('ana')).get(ceoProject!.id)?.ceo).toEqual({ id: ceo.id });
    expect((await listed('bo')).get(ceoProject!.id)?.ceo).toEqual({ id: ceo.id });
    expect((await listed('ana')).get(f.site.id)).not.toHaveProperty('ceo');
    // A started one by its number, as the console addresses it.
    const started = await f.store.createTask({ projectId: ceoProject!.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Run the firm', coordinator: { wakeHours: 24 } } });
    expect(started.num).toEqual(expect.any(Number));
    await f.store.kvSet(CEO_KEY(ceoProject!.id), started.id);
    expect((await listed('ana')).get(ceoProject!.id)?.ceo).toEqual({ id: started.id, num: started.num });
    // Retired: no CEO to open, so the sidebar opens the project's list; the read writes nothing.
    await f.store.kvSet(retiredCeoKey(started.id), '1');
    expect((await listed('ana')).get(ceoProject!.id)).not.toHaveProperty('ceo');
    expect(await f.store.kvGet(CEO_KEY(ceoProject!.id))).toBe(started.id);
  });

  it('a CEO project still called Co-ordinator is renamed, and an autonomy’s co-ordinator becomes its CEO', async () => {
    const f = await fixture();
    const legacy = await f.store.createProject(LEGACY_CEO_PROJECT_NAME, {}, f.organization.id, { coordinator: true });
    expect((await f.store.ensureOrganizationCoordinatorProject(f.organization.id)).project).toMatchObject({ id: legacy.id, name: 'CEO' });
    expect((await f.store.getProject(legacy.id))!.name).toBe('CEO');

    const coordinator = await f.store.createTask({ projectId: f.site.id, title: LEGACY_CEO_PROJECT_NAME, workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: '', draft: true, coordinator: { wakeHours: 24 } } });
    await f.store.kvSet(AUTONOMY_KEY(f.site.id), JSON.stringify({ scope: 'project', avatarTaskId: 'a', coordinatorTaskId: coordinator.id,
      wikiPage: { scope: 'project', path: 'autonomy' }, at: 1 }));
    const ceo = await ensureCeo(f.deps, f.site.id);
    expect(ceo).toMatchObject({ id: coordinator.id, title: 'Project CEO' });
    expect(await f.store.kvGet(CEO_KEY(f.site.id))).toBe(coordinator.id);
  });
});

describe('Ask to the CEO', () => {
  const settings = (f: Awaited<ReturnType<typeof fixture>>, user: string, body?: unknown) =>
    f.call(user, body ? 'PUT' : 'GET', `/api/organizations/${f.organization.id}/ask-settings`, body);

  it('is the organization’s choice: its CEO unless someone who may edit the organization picks a quick task', async () => {
    const f = await fixture();
    // Where an Ask lands, and whether they may ask there (POST …/ask), told before
    // it is sent: the composer uploads attachments there. Reading never makes the CEO project.
    expect(await settings(f, 'ana')).toEqual({ status: 200, json: { target: 'ceo', canManage: true, projectId: null, canAsk: true } });
    expect(await f.coordinators()).toEqual([]);
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    expect((await settings(f, 'bo')).json).toEqual({ target: 'ceo', canManage: false, projectId: project.id, canAsk: true });
    // Cy, only on Site, cannot read the organization's: their Asks go to Site (the console's askRoute).
    expect((await settings(f, 'cy')).status).toBe(403);
    expect((await settings(f, 'bo', { target: 'task' })).status).toBe(403);
    expect((await settings(f, 'ana', { target: 'boss' })).status).toBe(400);
    expect(await settings(f, 'ana', { target: 'task' })).toEqual({ status: 200, json: { target: 'task', canManage: true, projectId: project.id, canAsk: true } });
    expect((await settings(f, 'bo')).json.target).toBe('task');
    expect((await settings(f, 'ana', { target: 'ceo' })).json.target).toBe('ceo');
    // Nothing else the organization set changed: its tasks' target branch is still its own.
    expect((await f.store.getSettings(`organization:${f.organization.id}`, '__common__'))?.target).toBeUndefined();
  });

  it('the first Ask by someone who holds the CEO’s authority starts it with its role; that Ask and every later one are their messages to it', async () => {
    const f = await fixture();
    // The default: nobody chose anything.
    const first = await f.ask('ana', 'Plan the launch');
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json).toMatchObject({ ceo: true, title: 'CEO', project: { name: 'CEO', coordinator: true } });
    expect(first.json.awaitingApproval).toBeUndefined();
    const ceo = (await f.store.getTask(first.json.id))!;
    // Its prompt is its role, untouched: the Ask is never written into it.
    const role = coordinatorRolePrompt('organization');
    expect(ceo.params).toMatchObject({ prompt: role, draft: false, coordinator: { wakeHours: 24 }, [ROLE_PROMPT_PARAM]: rolePromptMarkerFor(role) });
    // The CEO's own authority, granted by Ana, who holds it; no computerless ceiling.
    expect(ceo.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization', principal: 'user:ana' });
    expect((ceo.params._authorization as { missingCredentialGrants?: string[] }).missingCredentialGrants ?? []).toEqual([]);
    expect((ceo.params._authorization as { capabilities: string[] }).capabilities).toEqual(expect.arrayContaining(['use-credential:*']));
    expect((ceo.params._authorization as { heldBack?: string[] }).heldBack).toBeUndefined();
    expect(f.started).toContain(ceo.id);
    // No quick task was made.
    expect((await f.store.listTasks(first.json.projectId)).map((task) => task.id)).toEqual([ceo.id]);
    // The Ask waits as its first message, Ana's, until the CEO can take one.
    const kept = parsePending(await f.store.kvGet(pendingMessagesKey(ceo.id)));
    expect(kept.map(({ message, by }) => ({ text: message.text, author: message.author, by })))
      .toEqual([{ text: 'Plan the launch', author: 'user:ana', by: 'user:ana' }]);

    // Running, it takes it — and every later Ask, signed with who asked.
    await f.store.saveView(ceo.id, { taskId: ceo.id, title: ceo.title, stage: 'do', status: 'active', messages: [], state: {}, prs: [],
      actions: [{ kind: 'signal', name: 'followUp', label: 'Send', enabled: true }] } as never);
    await f.deps.api.flushPendingMessages(ceo.id);
    const followUps = () => f.signals.filter((signal) => signal.taskId === ceo.id && signal.name === 'followUp').map((signal) => signal.payload);
    expect(followUps()).toEqual([expect.objectContaining({ text: 'Plan the launch', author: 'user:ana' })]);
    expect(parsePending(await f.store.kvGet(pendingMessagesKey(ceo.id)))).toEqual([]);
    const second = await f.ask('ana', 'Also hire a designer');
    expect(second.status, JSON.stringify(second.json)).toBe(200);
    expect(second.json.id).toBe(ceo.id);
    expect(followUps()[1]).toMatchObject({ text: 'Also hire a designer', author: 'user:ana' });
    expect((await f.store.getTask(ceo.id))!.params.prompt).toBe(role);
    expect((await f.store.listTasks(first.json.projectId)).length).toBe(1);
  });

  it('someone without its authority who asks first has it sent for approval, the Ask kept as theirs; approval starts it', async () => {
    const f = await fixture();
    const first = await f.ask('bo', 'Plan the launch');
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json).toMatchObject({ ceo: true, params: { draft: true, prompt: coordinatorRolePrompt('organization') } });
    expect(first.json.awaitingApproval.audience.length).toBeGreaterThan(0);
    expect(f.started).not.toContain(first.json.id);
    expect(parsePending(await f.store.kvGet(pendingMessagesKey(first.json.id))).map(({ message, by }) => [message.text, message.author, by]))
      .toEqual([['Plan the launch', 'user:bo', 'user:bo']]);
    // The draft's form shows it under the prompt, as the asker's.
    const shown = await f.call('ana', 'GET', `/api/tasks/${first.json.id}/pending-messages`);
    expect(shown.status, JSON.stringify(shown.json)).toBe(200);
    expect(shown.json.pendingMessages).toEqual([expect.objectContaining({ role: 'do', message: expect.objectContaining({ text: 'Plan the launch', author: 'user:bo' }) })]);
    expect(shown.json.pendingMessages[0].mine).toBeUndefined();
    // What it holds meanwhile is still nothing of what it asks for.
    expect(((await f.store.getTask(first.json.id))!.params._authorization as { capabilities: string[] }).capabilities).not.toContain('payment:write');

    const approved = await f.call('ana', 'POST', `/api/authorization-requests/${first.json.awaitingApproval.requestId}/resolve?organizationId=${f.organization.id}`,
      { action: 'approve' });
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    const ceo = (await f.store.getTask(first.json.id))!;
    expect(ceo.params.draft).toBe(false);
    expect(ceo.params.prompt).toBe(coordinatorRolePrompt('organization'));
    expect(ceo.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization' });
    expect(f.started).toContain(ceo.id);
  });

  it('nobody steers a CEO that holds more than they do: their Ask is a quick task with their own authority instead', async () => {
    const f = await fixture();
    // Ana, the owner, asks first: the CEO acts with her whole authority.
    const first = await f.ask('ana', 'Run the firm');
    const ceo = (await f.store.getTask(first.json.id))!;
    expect(ceo.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization' });
    await f.store.saveView(ceo.id, { taskId: ceo.id, title: ceo.title, stage: 'do', status: 'active', messages: [], state: {}, prs: [],
      actions: [{ kind: 'signal', name: 'followUp', label: 'Send', enabled: true }] } as never);
    // Bo, a developer, cannot have it act for him with Ana's authority.
    const asked = await f.ask('bo', 'Delete the old projects');
    expect(asked.status, JSON.stringify(asked.json)).toBe(200);
    expect(asked.json.ceo).toBeUndefined();
    expect(asked.json.id).not.toBe(ceo.id);
    const quick = (await f.store.getTask(asked.json.id))!;
    expect(quick.params).toMatchObject({ prompt: 'Delete the old projects', computer: { provider: 'none' } });
    expect(quick.params._authorization).toMatchObject({ level: 'developer', scope: 'organization' });
    expect(f.signals.some((signal) => signal.taskId === ceo.id && JSON.stringify(signal.payload).includes('Delete the old projects'))).toBe(false);
    // Ana still talks to it.
    expect((await f.ask('ana', 'And the budget?')).json.id).toBe(ceo.id);
    // Nor may someone who holds as much, but may not write to a task that is not theirs: a quick task too.
    await f.store.patchTaskParams(ceo.id, { _authorization: { ...(ceo.params._authorization as object), capabilities: ['task:read'] } });
    const third = await f.ask('bo', 'What is planned?');
    expect(third.status, JSON.stringify(third.json)).toBe(200);
    expect(third.json.id).not.toBe(ceo.id);
  });

  it('a CEO someone already wrote to keeps what they wrote, untouched; the Ask is its first message, and it starts with its own authority', async () => {
    const f = await fixture();
    await settings(f, 'ana', { target: 'ceo' });
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    const ceo = await ensureCeo(f.deps, project.id);
    await f.store.patchTaskParams(ceo.id, { prompt: 'Run the firm frugally.' });
    const asked = await f.ask('ana', 'Start with the website');
    expect(asked.status, JSON.stringify(asked.json)).toBe(200);
    const after = (await f.store.getTask(ceo.id))!;
    expect(after.params.prompt).toBe('Run the firm frugally.');
    expect(after.params).toMatchObject({ draft: false, _authorization: { level: 'superadmin', scope: 'organization' } });
    expect(parsePending(await f.store.kvGet(pendingMessagesKey(ceo.id))).map(({ message }) => message.text)).toEqual(['Start with the website']);
  });

  it('a CEO draft from before the role was its prompt starts with its role', async () => {
    const f = await fixture();
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    const ceo = await ensureCeo(f.deps, project.id);
    await f.store.patchTaskParams(ceo.id, { prompt: '' });
    expect((await f.ask('ana', 'Hello')).status).toBe(200);
    expect((await f.store.getTask(ceo.id))!.params).toMatchObject({ draft: false, prompt: coordinatorRolePrompt('organization') });
  });
});
