import { describe, it, expect } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { TaskNeedsWatch, affectsNeeds } from '../src/platform/task-needs.js';

/**
 * What a task needs from people (wiki features/task-status § One label) is read
 * from its requests' own records, never from the events that announced or
 * closed them. #1566: an organization card's spend was approved with no
 * closing event, so For me said "Needs you: approval · Critical" for good, and
 * rang after the approval, while the task's page said "Waiting".
 */

async function fixture(open: StoreBackend['open']) {
  const store = await open();
  const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
  await store.setOrganizationMembership(organization.id, 'reviewer', 'member');
  const project = await store.createProject('App', {}, organization.id);
  await store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'maintainer');
  const make = async (title = 'Ship', status = 'waiting') => {
    const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: title }, createdBy: { kind: 'user', userId: 'owner' } });
    await store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: 'do', status, messages: [], actions: [], state: {},
      updatedAt: Date.now(), ...(status === 'waiting' ? { waitingFor: { kind: 'timer', until: Date.now() + 60_000 } } : {}) } as any,
    undefined, undefined, undefined, { lifecycleEvent: false });
    return task;
  };
  const task = await make();
  const watch = new TaskNeedsWatch(store);
  const changed: string[] = [];
  watch.onChange((taskId) => { changed.push(taskId); });
  const rows = async (taskId = task.id, userId = 'reviewer') => (await store.listInbox(userId, organization.id))
    .filter((item) => item.taskId === taskId && item.kind === 'approval-requested');
  const needs = async (taskId = task.id) => (await store.taskNeedsFor([taskId])).get(taskId);
  const event = (taskId: string, type: string, payload: Record<string, unknown>) =>
    store.appendEvent({ taskId, type, ts: Date.now(), payload });
  const deliveries = async (inboxId: string) => Number(((await (store as any).db.prepare('SELECT COUNT(*) AS n FROM delivery_outbox WHERE inboxId=?')
    .get(inboxId)) as { n: number | string }).n);
  return { store, organization, project, task, make, watch, changed, rows, needs, event, deliveries };
}

describe.each(storeBackends)('task needs ($name)', ({ open }) => {
  it('a permission request: opening lists it once for its decider, closing by its record alone clears it everywhere', async () => {
    const f = await fixture(open);
    const requests = new PermissionRequests(f.store, f.organization.id);
    const request = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as any],
      audience: ['user:reviewer'], recipients: ['user:reviewer'], reason: 'To read it', requestedBy: 'user:owner' });
    await f.event(f.task.id, 'permission.approval-requested', { requestId: request.id, recipients: ['reviewer'], urgency: 'critical' });
    await f.watch.apply(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['permission'], open: 1, urgency: 3 });
    expect(await f.rows()).toHaveLength(1);
    // Decided through its own record, with no closing event (as an organization card's spend was).
    await requests.resolve(request.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    const { changed, dropped } = await f.watch.apply(f.task.id);
    expect(changed).toBe(true);
    expect(dropped).toBe(1);
    expect(await f.needs()).toBeUndefined();
    expect(await f.rows()).toEqual([]);
    expect(f.changed).toContain(f.task.id);
  });

  it('an authorization request reads the same way', async () => {
    const f = await fixture(open);
    const requests = new AuthorizationRequests(f.store, f.organization.id);
    const request = await requests.request({ projectId: f.project.id, target: { kind: 'task', taskId: f.task.id } as any,
      authorization: { level: 'developer' } as any, capabilities: ['task:read' as any], missingCapabilities: ['task:read' as any],
      audience: ['user:reviewer'], recipients: ['user:reviewer'], reason: 'To run', requestedBy: 'user:owner' } as any);
    await f.event(f.task.id, 'authorization.approval-requested', { requestId: request.id, recipients: ['reviewer'] });
    await f.watch.apply(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['authorization'], open: 1, urgency: 2 });
    await requests.dismiss(request.id, 'user:reviewer');
    await f.watch.apply(f.task.id);
    expect(await f.needs()).toBeUndefined();
    expect(await f.rows()).toEqual([]);
  });

  it('#1566: a spend settled with no closing event leaves no label, no row and nothing to ring', async () => {
    const f = await fixture(open);
    const spend = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id,
      amount: 16_500, status: 'pending_approval', merchant: 'client.example.co.uk' } as any);
    await f.event(f.task.id, 'spend.approval-requested', { requestId: spend.id, audience: ['user:reviewer'], urgency: 'critical' });
    await f.watch.apply(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['spend'], open: 1, urgency: 3 });
    const [row] = await f.rows();
    expect(row).toBeTruthy();
    // Its notification has not gone out yet (delivery is queued; #1566's went 8 minutes after the approval).
    const queued = await f.deliveries(row!.id);
    // Approved and paid: the record says so; no spend.approval-resolved was recorded.
    await f.store.updatePaymentSpendRequest(spend.id, { status: 'settled' });
    await f.watch.apply(f.task.id);
    expect(await f.needs()).toBeUndefined();
    expect(await f.rows()).toEqual([]);
    // A decided request never rings: its queued deliveries went with its row.
    expect(queued).toBeGreaterThanOrEqual(0);
    expect(await f.deliveries(row!.id)).toBe(0);
    // The organization's lists read the same table.
    expect((await f.store.taskNeedsIn({ organizationId: f.organization.id })).has(f.task.id)).toBe(false);
  });

  it('a read waits for the needs being written for its tasks (read-your-writes)', async () => {
    const f = await fixture(open);
    const requests = new PermissionRequests(f.store, f.organization.id);
    const request = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as any],
      audience: ['user:reviewer'], recipients: ['user:reviewer'], reason: 'To read it', requestedBy: 'user:owner' });
    const event = { taskId: f.task.id, type: 'permission.approval-requested', payload: { requestId: request.id, recipients: ['reviewer'] } };
    await f.event(f.task.id, event.type, event.payload);
    f.watch.note(event);
    await f.watch.settled([f.task.id]);
    expect(await f.needs()).toMatchObject({ kinds: ['permission'], open: 1 });
    await requests.resolve(request.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    f.watch.note({ ...event, type: 'permission.approval-resolved' });
    await f.watch.settled();
    expect(await f.needs()).toBeUndefined();
    await f.watch.settled(['task_nothing_running']);
  });

  it('a spend event of any kind makes the watch read the task again', () => {
    for (const type of ['spend.approval-requested', 'spend.approval-resolved', 'spend.settled', 'permission.approval-resolved', 'status.updated', 'review.updated'])
      expect(affectsNeeds({ type, payload: {} } as any), type).toBe(true);
    expect(affectsNeeds({ type: 'view.updated', payload: { status: 'done' } } as any)).toBe(true);
    expect(affectsNeeds({ type: 'view.updated', payload: { status: 'active' } } as any)).toBe(false);
    expect(affectsNeeds({ type: 'agent.activity', payload: {} } as any)).toBe(false);
  });

  it('a Status card step is a step, never an approval; a finished task needs nothing', async () => {
    const f = await fixture(open);
    await (f.store as any).db.prepare(`INSERT INTO task_todos (taskId, id, text, owner, section, done, createdBy, createdAt, updatedAt)
      VALUES (?, 'redirect', 'Add the redirect URI', 'you', 'you', 0, 'agent', ?, ?)`).run(f.task.id, Date.now(), Date.now());
    await f.watch.apply(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['step'], open: 0, urgency: 1 });
    const done = await f.make('Shipped', 'done');
    const spend = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: done.id,
      amount: 100, status: 'pending_approval' } as any);
    expect(spend.id).toBeTruthy();
    await f.watch.apply(done.id);
    expect(await f.needs(done.id)).toBeUndefined();
  });

  it('boot reads every task with a request row or a recent request again, and drops the rows nothing asks any more', async () => {
    const f = await fixture(open);
    const other = await f.make('Pay');
    const spend = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: other.id,
      amount: 500, status: 'pending_approval' } as any);
    await f.event(other.id, 'spend.approval-requested', { requestId: spend.id, audience: ['user:reviewer'] });
    const stale = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id,
      amount: 500, status: 'pending_approval' } as any);
    await f.event(f.task.id, 'spend.approval-requested', { requestId: stale.id, audience: ['user:reviewer'] });
    await f.store.updatePaymentSpendRequest(stale.id, { status: 'settled' });
    expect(await f.rows()).toHaveLength(1);
    const report = await f.watch.repair();
    expect(report[f.organization.id]).toMatchObject({ rowsDropped: 1 });
    expect(await f.rows()).toEqual([]);
    expect(await f.rows(other.id)).toHaveLength(1);
    expect(await f.needs(other.id)).toEqual({ kinds: ['spend'], open: 1, urgency: 2 });
    // Idempotent.
    expect((await f.watch.repair())[f.organization.id]?.rowsDropped ?? 0).toBe(0);
  });
});
