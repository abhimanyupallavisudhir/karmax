import './helpers/isolated-home.js';
import crypto from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { stubGateway } from './helpers/stub-gateway.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';
import { WorldRegistry } from '../src/world/registry.js';
import { CEO_KEY, ceoTitle, coordinatorRolePrompt } from '../src/domain/coordinator.js';
import { CEO_TEMPLATE_ID } from '../src/domain/task-store.js';
import { parsePending, pendingMessagesKey } from '../src/platform/pending-messages.js';
import { CEO_DRAFTS_REMOVAL_FLAG, CEO_DRAFTS_REMOVED_KEY, CEO_DRAFTS_REPORT_KEY, ensureCeo, ensureEveryCeo, projectCeo,
  removeUntouchedProjectCeoDrafts } from '../src/platform/ceo.js';
import type { TaskView } from '../src/domain/types.js';

/**
 * A project's CEO comes from the Task store (wiki features/coordinator § CEOs,
 * #1520): installing it starts it at once and records it as the project's CEO,
 * one per project; nothing makes CEO drafts in projects any more, and the ones
 * the platform made before, untouched, are removed once the organization's CEO
 * allows it. The organization's CEO, in its CEO project, is unchanged.
 */
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

type Backend = { name: string; store: () => Promise<Store> };
const backends: Backend[] = [{ name: 'SQLite', store: () => Store.create(':memory:') }];
const postgresUrl = process.env.KARMAX_TEST_POSTGRES_URL;
if (postgresUrl) backends.push({ name: 'PostgreSQL', store: async () => {
  const schema = `karmax_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  closers.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return Store.create(url.toString());
} });

async function fixture(backend: Backend) {
  const store = await backend.store();
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const started: string[] = [];
  const client = { workflow: { getHandle: (taskId: string) => ({ executeUpdate: async () => ({}),
    query: async (name: string) => (name === 'view' ? (await store.getTask(taskId))?.lastView : []),
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), signal: async () => undefined }),
    start: async (_type: unknown, options: { workflowId: string }) => { started.push(options.workflowId); return { firstExecutionRunId: 'run' }; } } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, worlds: new WorldRegistry() });
  const h = await stubGateway({ store, tokens, api, authorization, client });
  closers.unshift(async () => { await h.close(); await store.close(); });
  const organization = await store.createOrganization({ name: 'Firm', ownerUserId: 'ana' });
  await authorization.grant('system:test', { principalId: 'user:ana', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
  const site = await store.createProject('Site', { repos: ['/tmp'], defaultBase: 'main', defaultTarget: 'main' }, organization.id);
  // Cy develops across the organization (cannot grant Project maintainer); Dee only reads it.
  for (const [user, profileId] of [['cy', 'developer'], ['dee', 'viewer']] as const) {
    await store.setOrganizationMembership(organization.id, user, 'member');
    await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: organizationScope(organization.id), profileId });
  }
  for (const user of ['ana', 'cy', 'dee']) {
    const caps = await authorization.capabilitiesAsync(`user:${user}`, undefined, organization.id);
    const { token } = await tokens.mintPrincipal(`user:${user}`, user === 'ana' ? ['*'] : caps, undefined, 60 * 60 * 1000,
      user === 'ana' ? undefined : organization.id);
    (h.gateway as any).sessions.set(`session-${user}`, { user, userId: user, apiToken: token });
  }
  const call = async (user: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${h.base}${path}`, { method,
      headers: { authorization: `Bearer session-${user}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, json: await response.json() as any };
  };
  const install = (user: string, projectId = site.id) => call(user, 'POST', `/api/projects/${projectId}/task-store/${CEO_TEMPLATE_ID}`, {});
  const listed = async (user: string, projectId = site.id) =>
    (await call(user, 'GET', `/api/projects/${projectId}/task-store`)).json.tasks.find((item: any) => item.id === CEO_TEMPLATE_ID);
  const coordinators = async (projectId = site.id) => (await store.listTasks(projectId)).filter((task) => task.params?.coordinator);
  const deps = { api, store, tokens };
  return { store, api, deps, organization, site, call, install, listed, coordinators, started };
}

for (const backend of backends) describe(`the project's CEO, from the Task store (${backend.name})`, () => {
  it('is in the store for whoever may see the project: one item, nothing installed yet', async () => {
    const f = await fixture(backend);
    for (const user of ['ana', 'cy', 'dee']) {
      const item = await f.listed(user);
      expect(item, user).toMatchObject({ name: 'CEO', installed: [], repeatable: false,
        task: { title: ceoTitle('project'), authorization: { level: 'maintainer' }, credentialGrants: ['use-credential:*'] } });
      // Its listing copy is a tooltip's sentence.
      expect(item.summary.length).toBeLessThan(160);
    }
    expect(await f.coordinators()).toEqual([]);
  });

  it('installing starts it at once with its fixed authority and records it as the project\'s CEO; installing again opens it', async () => {
    const f = await fixture(backend);
    const installed = await f.install('ana');
    expect(installed.status, JSON.stringify(installed.json)).toBe(201);
    const ceo = (await f.store.getTask(installed.json.id))!;
    expect(ceo).toMatchObject({ title: ceoTitle('project'), projectId: f.site.id, createdBy: { kind: 'user', userId: 'ana' } });
    expect(ceo.params).toMatchObject({ draft: false, prompt: coordinatorRolePrompt('project'), coordinator: { wakeHours: 24 } });
    // Granted by Ana, who holds it: Project maintainer of Site, every credential.
    expect(ceo.params._authorization).toMatchObject({ level: 'maintainer', scope: 'projects', projectIds: [f.site.id], principal: 'user:ana' });
    expect((ceo.params._authorization as { capabilities: string[] }).capabilities).toEqual(expect.arrayContaining(['use-credential:*']));
    expect(f.started).toContain(ceo.id);
    expect(await f.store.kvGet(CEO_KEY(f.site.id))).toBe(ceo.id);
    expect((await projectCeo(f.store, f.site.id))!.id).toBe(ceo.id);
    expect((await f.listed('ana')).installed).toEqual([ceo.id]);

    // Never a second one: installing again (by anyone) opens it.
    const again = await f.install('cy');
    expect(again.status).toBe(201);
    expect(again.json.id).toBe(ceo.id);
    expect(again.json.awaitingApproval).toBeUndefined();
    expect((await f.coordinators()).map((task) => task.id)).toEqual([ceo.id]);
    expect(f.started.filter((id) => id === ceo.id)).toHaveLength(1);
  });

  it('two installs at once make exactly one CEO, and the other opens it', async () => {
    const f = await fixture(backend);
    const both = await Promise.all([f.install('ana'), f.install('ana')]);
    expect(both.map((answer) => answer.status)).toEqual([201, 201]);
    expect(both[0]!.json.id).toBe(both[1]!.json.id);
    expect((await f.coordinators()).map((task) => task.id)).toEqual([both[0]!.json.id]);
    expect((await f.store.getTask(both[0]!.json.id))!.params.draft).toBe(false);
    expect(await f.store.kvGet(CEO_KEY(f.site.id))).toBe(both[0]!.json.id);
  });

  it('someone who cannot grant its authority has it sent for approval to someone who can; approval starts it', async () => {
    const f = await fixture(backend);
    const asked = await f.install('cy');
    expect(asked.status, JSON.stringify(asked.json)).toBe(201);
    expect(asked.json.params).toMatchObject({ draft: true, prompt: coordinatorRolePrompt('project') });
    expect(asked.json.awaitingApproval.audience.length).toBeGreaterThan(0);
    expect(f.started).not.toContain(asked.json.id);
    // It is the project's CEO already: installed, opening the one waiting.
    expect((await f.listed('cy')).installed).toEqual([asked.json.id]);
    expect((await f.install('cy')).json.id).toBe(asked.json.id);
    expect(await f.coordinators()).toHaveLength(1);

    const approved = await f.call('ana', 'POST', `/api/authorization-requests/${asked.json.awaitingApproval.requestId}/resolve?organizationId=${f.organization.id}`,
      { action: 'approve' });
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    const ceo = (await f.store.getTask(asked.json.id))!;
    expect(ceo.params.draft).toBe(false);
    expect(ceo.params._authorization).toMatchObject({ level: 'maintainer', scope: 'projects', projectIds: [f.site.id] });
    expect(f.started).toContain(ceo.id);
  });

  it('who may not start tasks in the project may not install it', async () => {
    const f = await fixture(backend);
    expect((await f.install('dee')).status).toBe(403);
    expect(await f.coordinators()).toEqual([]);
    expect(await f.store.kvGet(CEO_KEY(f.site.id))).toBeUndefined();
  });

  it('in the CEO project it is the organization\'s CEO, always there: installing starts that one', async () => {
    const f = await fixture(backend);
    await ensureEveryCeo(f.deps);
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    const organizationCeo = (await projectCeo(f.store, project.id))!;
    expect((await f.listed('ana', project.id)).installed).toEqual([organizationCeo.id]);
    const installed = await f.install('ana', project.id);
    expect(installed.json.id).toBe(organizationCeo.id);
    expect((await f.store.getTask(organizationCeo.id))!.params).toMatchObject({ draft: false, prompt: coordinatorRolePrompt('organization') });
    expect((await f.store.getTask(organizationCeo.id))!.params._authorization).toMatchObject({ level: 'superadmin', scope: 'organization' });
  });

  it('no project gets a CEO draft: not when made, not at boot, not after its CEO retires', async () => {
    const f = await fixture(backend);
    const made = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/projects`, { name: 'Shop', config: {} });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    await ensureEveryCeo(f.deps);
    for (const projectId of [f.site.id, made.json.id]) {
      expect(await f.coordinators(projectId)).toEqual([]);
      expect(await projectCeo(f.store, projectId)).toBeUndefined();
    }
    // Retired, the project is left with none, and the store offers it again.
    const ceo = (await f.install('ana')).json;
    await f.store.saveView(ceo.id, { taskId: ceo.id, title: ceo.title, workflow: 'software-dev', stage: 'do', status: 'waiting', messages: [], state: {},
      prs: [], actions: [{ kind: 'signal', name: 'followUp', label: 'Send', enabled: true }], updatedAt: Date.now() } as unknown as TaskView);
    expect((await f.call('ana', 'POST', `/api/tasks/${ceo.id}/stage`, { target: 'cancelled' })).status).toBe(200);
    expect(await projectCeo(f.store, f.site.id)).toBeUndefined();
    expect((await f.listed('ana')).installed).toEqual([]);
    expect((await f.coordinators()).map((task) => task.id)).toEqual([ceo.id]);
    // Installing again makes a new one.
    const next = await f.install('ana');
    expect(next.json.id).not.toBe(ceo.id);
    expect(next.json.params.draft).toBe(false);
  });
});

for (const backend of backends) describe(`removing the CEO drafts projects used to get (${backend.name})`, () => {
  /** What the platform made before #1520: a CEO draft in every project. */
  async function oldDrafts(f: Awaited<ReturnType<typeof fixture>>) {
    const other = await f.store.createOrganization({ name: 'Other', ownerUserId: 'bo' });
    const projects = {
      untouched: f.site,
      edited: await f.store.createProject('Edited', {}, f.organization.id),
      message: await f.store.createProject('Message', {}, f.organization.id),
      awaiting: await f.store.createProject('Awaiting', {}, f.organization.id),
      elsewhere: await f.store.createProject('Elsewhere', {}, other.id),
    };
    const drafts: Record<string, string> = {};
    for (const [name, project] of Object.entries(projects)) drafts[name] = (await ensureCeo(f.deps, project.id)).id;
    await f.store.patchTaskParams(drafts.edited!, { prompt: 'Run the site frugally.' });
    await f.store.kvSet(pendingMessagesKey(drafts.message!), JSON.stringify([{ role: 'do', by: 'user:ana',
      message: { id: 'm1', role: 'user', text: 'Start with the docs', author: 'user:ana', ts: 1 } }]));
    expect(parsePending(await f.store.kvGet(pendingMessagesKey(drafts.message!)))).toHaveLength(1);
    await f.store.patchTaskParams(drafts.awaiting!, { _awaitingApproval: 'areq_1' });
    // The organizations' own CEOs, in their CEO projects, are not projects' CEOs.
    await ensureEveryCeo(f.deps);
    return { other, projects, drafts };
  }

  it('only counts until the organization\'s CEO allows it; then removes the untouched ones, keeps the rest as their projects\' CEOs, and does it once', async () => {
    const f = await fixture(backend);
    const { other, projects, drafts } = await oldDrafts(f);

    const counted = await removeUntouchedProjectCeoDrafts(f.store, { log: () => undefined });
    expect(counted.applied).toBe(false);
    expect(counted.organizations).toEqual({
      [f.organization.id]: { removed: 1, kept: 3, keptReasons: { edited: 1, message: 1, 'awaiting-approval': 1 } },
      [other.id]: { removed: 1, kept: 0, keptReasons: {} },
    });
    expect(counted.removed.map((row) => row.taskId).sort()).toEqual([drafts.untouched, drafts.elsewhere].sort());
    expect(Object.fromEntries(counted.kept.map((row) => [row.taskId, row.reasons]))).toEqual({
      [drafts.edited!]: ['edited'], [drafts.message!]: ['message'], [drafts.awaiting!]: ['awaiting-approval'] });
    // Nothing was deleted; the count is there for whoever decides.
    expect(await f.store.getTask(drafts.untouched!)).toBeDefined();
    expect(JSON.parse((await f.store.kvGet(CEO_DRAFTS_REPORT_KEY))!).organizations).toEqual(counted.organizations);
    expect(await f.store.kvGet(CEO_DRAFTS_REMOVED_KEY)).toBeUndefined();

    await f.store.kvSet(CEO_DRAFTS_REMOVAL_FLAG, '1');
    const applied = await removeUntouchedProjectCeoDrafts(f.store, { log: () => undefined });
    expect(applied.applied).toBe(true);
    expect(applied.organizations).toEqual(counted.organizations);
    for (const name of ['untouched', 'elsewhere'] as const) {
      expect(await f.store.getTask(drafts[name]!)).toBeUndefined();
      expect(await projectCeo(f.store, projects[name].id)).toBeUndefined();
      expect(await f.store.kvGet(CEO_KEY(projects[name].id))).toBeUndefined();
    }
    for (const name of ['edited', 'message', 'awaiting'] as const)
      expect((await projectCeo(f.store, projects[name].id))!.id).toBe(drafts[name]);
    // The organizations' CEOs stay.
    for (const organizationId of [f.organization.id, other.id]) {
      const { project } = await f.store.ensureOrganizationCoordinatorProject(organizationId);
      expect((await projectCeo(f.store, project.id))!.params.draft).toBe(true);
    }
    expect(await f.store.kvGet(CEO_DRAFTS_REMOVED_KEY)).toBeTruthy();

    // Idempotent: a second run removes nothing more and keeps the same.
    const again = await removeUntouchedProjectCeoDrafts(f.store, { log: () => undefined });
    expect(again.removed).toEqual([]);
    expect(again.kept.map((row) => row.taskId).sort()).toEqual([drafts.edited, drafts.message, drafts.awaiting].sort());
    // A project left without one installs it from the store.
    expect((await f.install('ana')).json.params.draft).toBe(false);
  });

  it('leaves a project CEO someone started alone', async () => {
    const f = await fixture(backend);
    const ceo = (await f.install('ana')).json;
    await f.store.kvSet(CEO_DRAFTS_REMOVAL_FLAG, '1');
    const report = await removeUntouchedProjectCeoDrafts(f.store, { log: () => undefined });
    expect(report.removed).toEqual([]);
    expect((await projectCeo(f.store, f.site.id))!.id).toBe(ceo.id);
  });
});

describe('Ask, with no project CEOs', () => {
  it('goes to the organization\'s CEO, made at once when it has none (retired), and starts it; no project gets one', async () => {
    const f = await fixture(backends[0]!);
    await ensureEveryCeo(f.deps);
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    const first = (await projectCeo(f.store, project.id))!;
    // Its CEO retired and its replacement deleted: the CEO project has none.
    await f.store.saveView(first.id, { taskId: first.id, title: first.title, stage: 'cancelled', status: 'cancelled', messages: [], state: {}, actions: [], prs: [] } as never);
    const replacement = await projectCeo(f.store, project.id);
    expect(replacement).toBeUndefined();
    const asked = await f.call('ana', 'POST', `/api/organizations/${f.organization.id}/ask`, { prompt: 'Plan the launch' });
    expect(asked.status, JSON.stringify(asked.json)).toBe(200);
    expect(asked.json).toMatchObject({ ceo: true, title: ceoTitle('organization'), projectId: project.id, params: { draft: false } });
    expect(asked.json.id).not.toBe(first.id);
    expect(f.started).toContain(asked.json.id);
    expect(await f.coordinators()).toEqual([]);
  });
});
