import './helpers/isolated-home.js';
import { afterEach, describe, expect, it } from 'vitest';
import { stubGateway } from './helpers/stub-gateway.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { WorldRegistry } from '../src/world/registry.js';
import { ensureCeo, projectCeo } from '../src/platform/ceo.js';
import type { TaskRecord, TaskView } from '../src/domain/types.js';

/**
 * A permanent co-ordinator never finishes (wiki features/coordinator §
 * Retiring): it shows no Cancel and no Done; its stage menu's Retire stops it,
 * as Cancel would, and only a person may. A project's CEO retired leaves the
 * project without one (the Task store installs another); the organization's is
 * replaced by a new CEO draft at once. Restore undoes it. Ordinary tasks are unchanged.
 */
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

const CANCEL = { kind: 'signal' as const, name: 'cancel', label: 'Cancel', enabled: true, danger: true };
const FOLLOW_UP = { kind: 'signal' as const, name: 'followUp', label: 'Send', enabled: true };

async function fixture() {
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store);
  const authorization = await AuthorizationService.create(store);
  const signals: Array<{ taskId: string; name: string }> = [];
  const client = { workflow: {
    // Its live view is the one it last published.
    getHandle: (taskId: string) => ({ executeUpdate: async () => ({}),
      query: async (name: string) => (name === 'view' ? (await store.getTask(taskId))?.lastView : []),
      describe: async () => ({ runId: 'old-run', status: { name: 'COMPLETED' } }),
      signal: async (name: string) => { signals.push({ taskId, name }); } }),
    start: async () => ({ firstExecutionRunId: 'replacement-run' }),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, worlds: new WorldRegistry() });
  const h = await stubGateway({ store, tokens, api, authorization, client });
  closers.push(h.close);
  const organization = await store.createOrganization({ name: 'Firm', ownerUserId: 'ana' });
  await authorization.grant('system:test', { principalId: 'user:ana', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
  const site = await store.createProject('Site', { repos: ['/tmp'], defaultBase: 'main', defaultTarget: 'main' }, organization.id);
  // Cy develops on Site: may act on her own tasks only, so may cancel nobody else's.
  await store.setOrganizationMembership(organization.id, 'cy', 'member');
  await authorization.grant('system:test', { principalId: 'user:cy', scopeKey: projectScope(site.id), profileId: 'developer' });
  const people: Record<string, string> = {};
  for (const user of ['ana', 'cy']) {
    const caps = await authorization.capabilitiesAsync(`user:${user}`, undefined, organization.id);
    const { token } = await tokens.mintPrincipal(`user:${user}`, user === 'ana' ? ['*'] : caps, undefined, 60 * 60 * 1000,
      user === 'ana' ? undefined : organization.id);
    people[user] = token;
    (h.gateway as any).sessions.set(`session-${user}`, { user, userId: user, apiToken: token });
  }
  const call = async (user: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${h.base}${path}`, { method,
      headers: { authorization: `Bearer session-${user}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, json: await response.json() as any };
  };
  const deps = { api, store, tokens };
  /** A task running in Do, as its workflow publishes it: with Cancel. */
  const running = async (task: TaskRecord, view: Partial<TaskView> = {}) => {
    await store.updateTaskParams(task.id, { ...task.params, draft: false, _workflowRunId: 'old-run' });
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'timer', summary: 'Checks in', until: Date.now() + 3_600_000 }, messages: [], state: {}, prs: [],
      actions: [FOLLOW_UP, CANCEL], updatedAt: Date.now(), ...view } as TaskView);
    return (await store.getTask(task.id))!;
  };
  const ceo = await running(await ensureCeo(deps, site.id));
  const ordinary = await running(await store.createTask({ projectId: site.id, title: 'Fix the footer', workflow: 'software-dev',
    workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'ana' }, params: { prompt: 'fix it', base: 'main', target: 'main' } }));
  const coordinator = await running(await store.createTask({ projectId: site.id, title: 'Watch the queue', workflow: 'software-dev',
    workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'ana' },
    params: { prompt: 'watch', base: 'main', target: 'main', coordinator: { wakeHours: 6 } } }));
  /** A task's agent holding everything (Super-administrator), as a CEO of the organization would. */
  const agent = async (taskId: string) => (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:ana',
    projectId: site.id, organizationId: organization.id, ceiling: ['*'], grantorCaps: ['*'] })).token;
  return { store, api, deps, site, organization, call, people, signals, ceo, ordinary, coordinator, agent, running };
}

const targets = (view: { stageTransitions?: Array<{ target: string }> }) => view.stageTransitions?.map((move) => move.target);
const actionNames = (view: { actions?: Array<{ name: string }> }) => view.actions?.map((action) => action.name);

describe('retiring a permanent co-ordinator', () => {
  it('a running CEO shows no Cancel: its stage menu offers Retire CEO where Done was; an ordinary task is unchanged', async () => {
    const f = await fixture();
    const ceo = await f.call('ana', 'GET', `/api/tasks/${f.ceo.id}`);
    expect(ceo.status, JSON.stringify(ceo.json)).toBe(200);
    expect(actionNames(ceo.json)).toEqual(['followUp']);
    expect(targets(ceo.json)).toEqual(['human', 'draft', 'cancelled']);
    expect(ceo.json.stageTransitions.at(-1)).toMatchObject({ label: 'Retire CEO', danger: true });

    // Any other permanent co-ordinator is named for what it is.
    const other = await f.call('ana', 'GET', `/api/tasks/${f.coordinator.id}`);
    expect(actionNames(other.json)).toEqual(['followUp']);
    expect(other.json.stageTransitions.at(-1)).toMatchObject({ target: 'cancelled', label: 'Retire co-ordinator' });

    const ordinary = await f.call('ana', 'GET', `/api/tasks/${f.ordinary.id}`);
    expect(actionNames(ordinary.json)).toEqual(['followUp', 'cancel']);
    expect(targets(ordinary.json)).toEqual(['human', 'draft', 'done']);
  });

  it('a failed co-ordinator, waiting to be revived, has Retry and Retire, not Cancel or Done', async () => {
    const f = await fixture();
    await f.store.saveView(f.coordinator.id, { ...(f.coordinator.lastView as TaskView), status: 'failed', stage: 'failed',
      waitingFor: undefined, error: 'boom', actions: [] });
    const view = await f.call('ana', 'GET', `/api/tasks/${f.coordinator.id}`);
    expect(actionNames(view.json)).toEqual(['retry', 'followUp']);
    expect(targets(view.json)).toEqual(['do', 'draft', 'cancelled']);
    // Retired, it stays cancelled: nothing revives it.
    expect((await f.call('ana', 'POST', `/api/tasks/${f.coordinator.id}/stage`, { target: 'cancelled' })).status).toBe(200);
    expect((await f.store.getTask(f.coordinator.id))!.lastView).toMatchObject({ status: 'cancelled', stage: 'cancelled' });
  });

  it('a plain Cancel of a co-ordinator is refused, from any route; Retire cancels it exactly as Cancel would', async () => {
    const f = await fixture();
    const cancel = await f.call('ana', 'POST', `/api/tasks/${f.coordinator.id}/signal`, { signal: 'cancel' });
    expect(cancel.status).toBe(400);
    expect(cancel.json.error).toContain('has no Cancel. Retire it instead');
    expect(f.signals).toEqual([]);

    const retired = await f.call('ana', 'POST', `/api/tasks/${f.coordinator.id}/stage`, { target: 'cancelled' });
    expect(retired.status, JSON.stringify(retired.json)).toBe(200);
    expect(f.signals).toEqual([{ taskId: f.coordinator.id, name: 'cancel' }]);
    // As a Cancel: its asker is recorded, so the inbox does not tell her of her own act.
    expect((await f.store.eventsOfType(f.coordinator.id, 'task.cancel-requested')).map((event) => event.payload)).toEqual([{ by: 'ana' }]);
    // Not the project's CEO: nothing else changes.
    expect((await projectCeo(f.store, f.site.id))!.id).toBe(f.ceo.id);

    // Ordinary tasks keep their Cancel.
    expect((await f.call('ana', 'POST', `/api/tasks/${f.ordinary.id}/signal`, { signal: 'cancel' })).status).toBe(200);
    expect(f.signals.at(-1)).toEqual({ taskId: f.ordinary.id, name: 'cancel' });
  });

  it('who may cancel a task may retire one: someone who may not is refused both alike', async () => {
    const f = await fixture();
    const cancel = await f.call('cy', 'POST', `/api/tasks/${f.ordinary.id}/signal`, { signal: 'cancel' });
    const retire = await f.call('cy', 'POST', `/api/tasks/${f.ceo.id}/stage`, { target: 'cancelled' });
    expect(cancel.status).toBe(403);
    expect(retire.status).toBe(403);
    // Refused for her authority, before anything says what the task is.
    expect((await f.call('cy', 'POST', `/api/tasks/${f.ceo.id}/signal`, { signal: 'cancel' })).status).toBe(403);
    expect(f.signals).toEqual([]);
  });

  it('an agent may not retire a co-ordinator, nor stop it by Cancel or Draft, whatever it holds; it still cancels ordinary tasks', async () => {
    const f = await fixture();
    const token = await f.agent(f.ordinary.id);
    await expect(f.api.signalTask(token, f.ceo.id, 'cancel')).rejects.toThrow("a person's decision, never an agent's");
    await expect(f.api.moveTaskStage(token, f.ceo.id, 'cancelled')).rejects.toThrow("a person's decision, never an agent's");
    await expect(f.api.moveTaskStage(token, f.ceo.id, 'draft')).rejects.toThrow("a person's decision, never an agent's");
    // Even the co-ordinator itself.
    await expect(f.api.moveTaskStage(await f.agent(f.coordinator.id), f.coordinator.id, 'cancelled')).rejects.toThrow('escalate_to_human');
    expect(f.signals).toEqual([]);
    expect((await f.store.getTask(f.ceo.id))!.params.draft).toBe(false);

    await f.api.signalTask(await f.agent(f.coordinator.id), f.ordinary.id, 'cancel');
    expect(f.signals).toEqual([{ taskId: f.ordinary.id, name: 'cancel' }]);
  });

  it('a retired project CEO leaves its project without one, to install again; Restore makes it the CEO again (#1520)', async () => {
    const f = await fixture();
    const retired = await f.call('ana', 'POST', `/api/tasks/${f.ceo.id}/stage`, { target: 'cancelled' });
    expect(retired.status, JSON.stringify(retired.json)).toBe(200);
    expect(f.signals).toEqual([{ taskId: f.ceo.id, name: 'cancel' }]);
    // At once, before its run publishes the cancellation: no CEO, and no draft in its place.
    expect(await projectCeo(f.store, f.site.id)).toBeUndefined();
    expect((await f.store.listTasks(f.site.id)).filter((task) => task.params?.coordinator && task.params?.draft)).toEqual([]);
    const store = await f.call('ana', 'GET', `/api/projects/${f.site.id}/task-store`);
    expect(store.json.tasks.find((item: any) => item.id === 'ceo').installed).toEqual([]);

    // Its run settles cancelled; Restore brings it back as the CEO.
    await f.store.saveView(f.ceo.id, { ...(f.ceo.lastView as TaskView), stage: 'cancelled', status: 'cancelled',
      waitingFor: undefined, actions: [], state: { cancelled: true, cancelledFrom: 'do' } });
    const view = await f.call('ana', 'GET', `/api/tasks/${f.ceo.id}`);
    expect(targets(view.json)).toContain('do');
    const restored = await f.call('ana', 'POST', `/api/tasks/${f.ceo.id}/stage`, { target: 'do' });
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect((await projectCeo(f.store, f.site.id))!.id).toBe(f.ceo.id);
    // Nothing made a draft on the way.
    expect((await f.store.listTasks(f.site.id)).filter((task) => task.params?.coordinator).map((task) => task.id).sort())
      .toEqual([f.ceo.id, f.coordinator.id].sort());
  });

  it('Restore keeps a CEO someone installed after the retirement', async () => {
    const f = await fixture();
    expect((await f.call('ana', 'POST', `/api/tasks/${f.ceo.id}/stage`, { target: 'cancelled' })).status).toBe(200);
    const installed = await f.call('ana', 'POST', `/api/projects/${f.site.id}/task-store/ceo`, {});
    expect(installed.status, JSON.stringify(installed.json)).toBe(201);
    expect(installed.json.id).not.toBe(f.ceo.id);
    expect(installed.json.params.draft).toBe(false);
    await f.store.saveView(f.ceo.id, { ...(f.ceo.lastView as TaskView), stage: 'cancelled', status: 'cancelled',
      waitingFor: undefined, actions: [], state: { cancelled: true, cancelledFrom: 'do' } });
    expect((await f.call('ana', 'POST', `/api/tasks/${f.ceo.id}/stage`, { target: 'do' })).status).toBe(200);
    expect((await projectCeo(f.store, f.site.id))!.id).toBe(installed.json.id);
  });

  it('the organization\'s CEO retired is replaced by a new CEO draft at once; Restore makes it the CEO again while that draft is untouched', async () => {
    const f = await fixture();
    const { project } = await f.store.ensureOrganizationCoordinatorProject(f.organization.id);
    const ceo = await f.running(await ensureCeo(f.deps, project.id));
    expect((await f.call('ana', 'POST', `/api/tasks/${ceo.id}/stage`, { target: 'cancelled' })).status).toBe(200);
    const next = (await projectCeo(f.store, project.id))!;
    expect(next.id).not.toBe(ceo.id);
    expect(next).toMatchObject({ title: 'CEO (Organization Co-ordinator)', params: { draft: true, coordinator: { wakeHours: 24 } },
      createdBy: { kind: 'user', userId: 'ana' } });
    await f.store.saveView(ceo.id, { ...(ceo.lastView as TaskView), stage: 'cancelled', status: 'cancelled',
      waitingFor: undefined, actions: [], state: { cancelled: true, cancelledFrom: 'do' } });
    expect((await f.call('ana', 'POST', `/api/tasks/${ceo.id}/stage`, { target: 'do' })).status).toBe(200);
    expect((await projectCeo(f.store, project.id))!.id).toBe(ceo.id);
    expect(await f.store.getTask(next.id)).toBeUndefined();
  });
});

// pramana#276 (2026-12-16): a Cancel while the task published its data
// answered ok, and the workflow dropped it. It now waits for the step to end,
// and the answer says so.
describe('a Cancel while a landing step runs', () => {
  it('is accepted as pending (202), and says when it takes effect; otherwise as before', async () => {
    const f = await fixture();
    const landing = await f.running(f.ordinary, { stage: 'review', status: 'active', waitingFor: undefined,
      state: { lifecycleTransitionBlocked: true } });
    const pending = await f.call('ana', 'POST', `/api/tasks/${landing.id}/signal`, { signal: 'cancel' });
    expect(pending.status, JSON.stringify(pending.json)).toBe(202);
    expect(pending.json).toEqual({ ok: true, cancelPending: true,
      note: 'Cancels when the step it is running (publishing its data or merging) ends, unless that step lands it.' });
    expect(f.signals).toEqual([{ taskId: landing.id, name: 'cancel' }]);
    await f.running(f.ordinary);
    const now = await f.call('ana', 'POST', `/api/tasks/${landing.id}/signal`, { signal: 'cancel' });
    expect(now).toEqual({ status: 200, json: { ok: true } });
  });
});

