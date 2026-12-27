import { describe, it, expect, onTestFinished } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { TaskNeedsWatch, affectsNeeds, coarseNeeds } from '../src/platform/task-needs.js';
import { requestAsks } from '../src/domain/task-asks.js';
import { openTaskRequests } from '../src/platform/settled-requests.js';

/**
 * What a task needs from people (wiki features/task-status § One label) is read
 * from its requests' own records, never from the events that announced or
 * closed them. #1566: an organization card's spend was approved with no
 * closing event, so For me said "Needs you: approval · Critical" for good, and
 * rang after the approval, while the task's page said "Waiting".
 */

/**
 * Make `store`'s reads by `method` fail (for keys `when` matches) until
 * `recover()`: every retry meanwhile fails too, so the retry that reads a
 * decision runs only once it is made, however slow the machine. `healthy` is
 * the same store with that read working, for the person deciding. (A single
 * failure raced the 20 ms retry against the decision: CI run 51014258906.)
 */
function failingReads<K extends 'kvGet' | 'kvEntries'>(store: Store, method: K, when: (key: string) => boolean = () => true) {
  const read = (store[method] as (key: string) => Promise<unknown>).bind(store);
  let failing = true;
  (store as any)[method] = async (key: string) => {
    if (failing && when(key)) throw new Error('connection reset');
    return read(key);
  };
  const healthy: Store = Object.assign(Object.create(store), { [method]: read });
  return { healthy, recover: () => { failing = false; } };
}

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
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['permission'], open: 1, urgency: 3 });
    expect(await f.rows()).toHaveLength(1);
    // Decided through its own record, with no closing event (as an organization card's spend was).
    await requests.resolve(request.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    const { changed, dropped } = await f.watch.refresh(f.task.id);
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
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['authorization'], open: 1, urgency: 2 });
    await requests.dismiss(request.id, 'user:reviewer');
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toBeUndefined();
    expect(await f.rows()).toEqual([]);
  });

  it('#1566: a spend settled with no closing event leaves no label, no row and nothing to ring', async () => {
    const f = await fixture(open);
    const spend = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id,
      amount: 16_500, status: 'pending_approval', merchant: 'client.example.co.uk' } as any);
    await f.event(f.task.id, 'spend.approval-requested', { requestId: spend.id, audience: ['user:reviewer'], urgency: 'critical' });
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['spend'], open: 1, urgency: 3 });
    const [row] = await f.rows();
    expect(row).toBeTruthy();
    // Its notification has not gone out yet (delivery is queued; #1566's went 8 minutes after the approval).
    const queued = await f.deliveries(row!.id);
    // Approved and paid: the record says so; no spend.approval-resolved was recorded.
    await f.store.updatePaymentSpendRequest(spend.id, { status: 'settled' });
    await f.watch.refresh(f.task.id);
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
    await f.watch.settled({ organizationId: f.organization.id });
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
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toEqual({ kinds: ['step'], open: 0, urgency: 1 });
    const done = await f.make('Shipped', 'done');
    const spend = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: done.id,
      amount: 100, status: 'pending_approval' } as any);
    expect(spend.id).toBeTruthy();
    await f.watch.refresh(done.id);
    expect(await f.needs(done.id)).toBeUndefined();
  });

  // The owner, 2026-12-27: #1693, #1601, #1573, #1496 and #1566 each had his forms open, yet read
  // "Waiting until …": their agents asked, then paused on a timer. A question open for people is a need.
  it('a question its agent asked stays a need while the task waits on a timer, until answered; a timer alone needs nobody', async () => {
    const f = await fixture(open);
    f.store.onAsksMayChange((taskId) => void f.watch.refresh(taskId).catch(() => undefined));
    const design = await f.make('Design');
    const settle = async () => { await f.watch.settled([design.id], 5_000); await f.watch.settled([design.id], 5_000); };
    await settle();
    expect(await f.needs(design.id)).toBeUndefined();
    const FORM = '```form\n' + JSON.stringify({ label: 'Which layout?', options: ['A', 'B'] }) + '\n```';
    const prompt = { id: 'm0', role: 'user', text: 'Design it.', ts: Date.now() - 60_000 };
    const asked = { id: 'a1', role: 'agent', text: `Two layouts; pick one.\n\n${FORM}`, ts: Date.now() - 30_000 };
    const save = (status: string, messages: object[], waitingFor?: object) => f.store.saveView(design.id, { taskId: design.id, title: 'Design',
      workflow: 'software-dev', stage: 'do', status, messages, actions: [], state: {}, updatedAt: Date.now(), ...(waitingFor ? { waitingFor } : {}) } as any);
    const timer = { kind: 'timer', detail: 'Waiting 10080 min', until: Date.now() + 7 * 86_400_000 };
    // A turn asks, then pauses on a timer (no needs_input): its question is people's.
    await save('active', [prompt]);
    await save('waiting', [prompt, asked], timer);
    await settle();
    expect(await f.needs(design.id)).toEqual({ kinds: ['question'], open: 0, urgency: 1 });
    // The view keeps the timer it waits on; the need is beside it.
    expect((await f.store.getTask(design.id))?.lastView?.waitingFor?.kind).toBe('timer');
    // A reader who may not act on it still learns a person is needed.
    expect(coarseNeeds({ kinds: ['question'], open: 0, urgency: 1 })).toEqual({ kinds: ['question'], open: 0, urgency: 1 });
    // Answered while it still waits (no lifecycle change): no longer a need.
    await save('waiting', [prompt, asked, { id: 'u1', role: 'user', author: 'user:owner', text: 'B', ts: Date.now() }], timer);
    await settle();
    expect(await f.needs(design.id)).toBeUndefined();
    // A timer alone, after a turn that asked nothing: nothing.
    await save('active', [prompt, asked, { id: 'u1', role: 'user', author: 'user:owner', text: 'B', ts: Date.now() }]);
    await save('waiting', [prompt, asked, { id: 'u1', role: 'user', author: 'user:owner', text: 'B', ts: Date.now() }, { id: 'a2', role: 'agent', text: 'Building B.', ts: Date.now() }], timer);
    await settle();
    expect(await f.needs(design.id)).toBeUndefined();
  });

  it('boot reads again every task with a question open for people', async () => {
    const f = await fixture(open);
    // Working, then its turn ends asking and pausing on a timer: a lifecycle change, as a real
    // turn's end is. (Made already waiting, the same view a millisecond later changed nothing.)
    const design = await f.make('Design', 'active');
    await f.store.saveView(design.id, { taskId: design.id, title: 'Design', workflow: 'software-dev', stage: 'do', status: 'waiting', actions: [], state: {},
      messages: [{ id: 'a1', role: 'agent', text: 'Pick one.\n\n```form\n{"label":"Which?","options":["A","B"]}\n```', ts: Date.now() }],
      waitingFor: { kind: 'timer', until: Date.now() + 60_000 }, updatedAt: Date.now() } as any);
    // Listed for its person (an escalation row), but never read into task_needs (an older build).
    expect((await f.store.listInbox('owner', f.organization.id)).some((row) => row.taskId === design.id && row.kind === 'escalated')).toBe(true);
    expect(await f.needs(design.id)).toBeUndefined();
    expect(await f.store.taskNeedsCandidates(Date.now())).toContain(design.id);
    await f.watch.repair();
    expect(await f.needs(design.id)).toEqual({ kinds: ['question'], open: 0, urgency: 1 });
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

  it('a request asked while a read is under way keeps its row and its queued notification', async () => {
    const f = await fixture(open);
    const requests = new PermissionRequests(f.store, f.organization.id);
    const ask = async (reason: string) => {
      const request = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as any],
        audience: ['user:reviewer'], recipients: ['user:reviewer'], reason, requestedBy: 'user:owner' });
      await f.event(f.task.id, 'permission.approval-requested', { requestId: request.id, recipients: ['reviewer'] });
      return request;
    };
    const a = await ask('A');
    await f.watch.refresh(f.task.id);
    await requests.resolve(a.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    // B is asked after this read saw no open request, and before it discharges.
    const steps = f.store.openStatusStepCount.bind(f.store);
    let b: Awaited<ReturnType<typeof ask>> | undefined;
    (f.store as any).openStatusStepCount = async (taskId: string) => { b ??= await ask('B'); return steps(taskId); };
    await f.watch.refresh(f.task.id);
    (f.store as any).openStatusStepCount = steps;
    const [row] = await f.rows();
    expect(row, "B's row").toBeTruthy();
    const queued = await f.deliveries(row!.id);
    // B's own read (its event's) lists it.
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toMatchObject({ kinds: ['permission'], open: 1 });
    expect(await f.rows()).toHaveLength(1);
    expect(await f.deliveries(row!.id)).toBe(queued);
    expect(b).toBeTruthy();
  });

  it('Postgres commit order: a row whose ask commits after the records were read is never dropped, whatever its seq', async () => {
    const f = await fixture(open);
    const requests = new PermissionRequests(f.store, f.organization.id);
    const ask = async (reason: string, userId: string) => {
      const request = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as any],
        audience: [`user:${userId}`], recipients: [`user:${userId}`], reason, requestedBy: 'user:owner' });
      await f.event(f.task.id, 'permission.approval-requested', { requestId: request.id, recipients: [userId] });
      return request;
    };
    const a = await ask('A', 'reviewer');
    await f.watch.refresh(f.task.id);
    // B (asked of the owner) takes seq n; a later event takes n+1 and commits first. Until B's
    // transaction commits, neither its record nor its row is visible: hidden here, restored below.
    const b = await ask('B', 'owner');
    await f.event(f.task.id, 'note.added', { text: 'commits before B' });
    const db = (f.store as any).db;
    const key = `permission:request:${f.organization.id}:${f.task.id}:${b.id}`;
    const record = await f.store.kvGet(key);
    const [row] = await db.prepare("SELECT * FROM inbox WHERE taskId=? AND userId='owner' AND kind='approval-requested'").all(f.task.id) as Array<Record<string, unknown>>;
    expect(record && row).toBeTruthy();
    await f.store.kvDelete(key);
    await db.prepare('DELETE FROM inbox WHERE id=?').run(row!.id);
    await requests.resolve(a.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    // B commits after the records were read (its seq is below the newest event's).
    const steps = f.store.openStatusStepCount.bind(f.store);
    (f.store as any).openStatusStepCount = async (taskId: string) => {
      (f.store as any).openStatusStepCount = steps;
      await f.store.kvSet(key, record!);
      const columns = Object.keys(row!);
      await db.prepare(`INSERT INTO inbox (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((column) => row![column]));
      return steps(taskId);
    };
    await f.watch.refresh(f.task.id);
    expect(await f.rows(f.task.id, 'owner'), "B's row").toHaveLength(1);
    expect(await f.rows(f.task.id, 'reviewer'), "A's row (A is closed)").toEqual([]);
    await f.watch.refresh(f.task.id);
    expect(await f.needs()).toMatchObject({ kinds: ['permission'], open: 1 });
  });

  it('a failed authorization read fails the needs read: nothing written, nothing dropped, retried', async () => {
    const store = await open();
    const f = await fixture(async () => store);
    const watch = new TaskNeedsWatch(f.store, { retryMs: [20] });
    onTestFinished(() => watch.close());
    const requests = new AuthorizationRequests(f.store, f.organization.id);
    const request = await requests.request({ projectId: f.project.id, target: { kind: 'task', taskId: f.task.id } as any,
      authorization: { level: 'developer' } as any, capabilities: ['task:read' as any], missingCapabilities: ['task:read' as any],
      audience: ['user:reviewer'], recipients: ['user:reviewer'], reason: 'To run', requestedBy: 'user:owner' } as any);
    await f.event(f.task.id, 'authorization.approval-requested', { requestId: request.id, recipients: ['reviewer'] });
    await watch.refresh(f.task.id);
    expect(await f.needs()).toMatchObject({ kinds: ['authorization'], open: 1 });
    expect(await f.rows()).toHaveLength(1);
    const database = failingReads(f.store, 'kvGet', (key) => key.startsWith('authorization:requests:'));
    await expect(watch.refresh(f.task.id)).rejects.toThrow('connection reset');
    // The Do turn's count fails too (its activity retries), never reads 0.
    await expect(openTaskRequests(f.store, f.organization.id, f.task.id)).rejects.toThrow('connection reset');
    expect(await f.needs()).toMatchObject({ kinds: ['authorization'], open: 1 });
    expect(await f.rows()).toHaveLength(1);
    // Decided meanwhile: a retry after the database recovers reads it (its needs, then its rows).
    await new AuthorizationRequests(database.healthy, f.organization.id).resolve(request.id, 'approve', 'user:reviewer');
    database.recover();
    await expect.poll(async () => ({ needs: await f.needs(), rows: await f.rows() }), { timeout: 5_000, interval: 20 })
      .toEqual({ needs: undefined, rows: [] });
  });

  it('a failed read writes nothing and drops nothing, and is retried', async () => {
    const store = await open();
    const f = await fixture(async () => store);
    const watch = new TaskNeedsWatch(f.store, { retryMs: [20] });
    onTestFinished(() => watch.close());
    const requests = new PermissionRequests(f.store, f.organization.id);
    const request = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as any],
      audience: ['user:reviewer'], recipients: ['user:reviewer'], reason: 'To read it', requestedBy: 'user:owner' });
    await f.event(f.task.id, 'permission.approval-requested', { requestId: request.id, recipients: ['reviewer'] });
    await watch.refresh(f.task.id);
    expect(await f.rows()).toHaveLength(1);
    // The database fails mid-read, retries included, until it recovers.
    const database = failingReads(f.store, 'kvEntries');
    await expect(watch.refresh(f.task.id)).rejects.toThrow('connection reset');
    expect(await f.needs()).toMatchObject({ kinds: ['permission'], open: 1 });
    expect(await f.rows()).toHaveLength(1);
    // Meanwhile the request was decided: a retry after the database recovers reads it.
    await new PermissionRequests(database.healthy, f.organization.id)
      .resolve(request.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    database.recover();
    await expect.poll(async () => ({ needs: await f.needs(), rows: await f.rows() }), { timeout: 5_000, interval: 20 })
      .toEqual({ needs: undefined, rows: [] });
  });

  it('boot repair waits its turn behind a live read of the same task, never runs beside it', async () => {
    const f = await fixture(open);
    let inside = 0; let most = 0;
    const read = f.store.taskMetadataAsync.bind(f.store);
    (f.store as any).taskMetadataAsync = async (id: string) => {
      inside += 1; most = Math.max(most, inside);
      try { await new Promise((resolve) => setTimeout(resolve, 30)); return await read(id); } finally { inside -= 1; }
    };
    await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id,
      amount: 500, status: 'pending_approval' } as any);
    await f.event(f.task.id, 'spend.approval-requested', { requestId: 'x', audience: ['user:reviewer'] });
    await Promise.all([f.watch.refresh(f.task.id), f.watch.repair(), f.watch.refresh(f.task.id)]);
    (f.store as any).taskMetadataAsync = read;
    expect(most).toBe(1);
    expect(await f.needs()).toMatchObject({ kinds: ['spend'], open: 1 });
  });

  it('boot repair reads a task whose only need is an open Status step', async () => {
    const f = await fixture(open);
    await (f.store as any).db.prepare(`INSERT INTO task_todos (taskId, id, text, owner, section, done, createdBy, createdAt, updatedAt)
      VALUES (?, 'dns', 'Add the DNS record', 'you', 'you', 0, 'agent', ?, ?)`).run(f.task.id, Date.now(), Date.now());
    expect(await f.store.taskNeedsCandidates(Date.now() - 1000)).toContain(f.task.id);
    await f.watch.repair();
    expect(await f.needs()).toEqual({ kinds: ['step'], open: 0, urgency: 1 });
  });

  it('a list read waits for its tasks\' writes at most a moment, then serves what is stored', async () => {
    const f = await fixture(open);
    const read = f.store.taskMetadataAsync.bind(f.store);
    (f.store as any).taskMetadataAsync = async (id: string) => { await new Promise((resolve) => setTimeout(resolve, 1_000)); return read(id); };
    const slow = f.watch.refresh(f.task.id);
    const started = Date.now();
    await f.watch.settled([f.task.id], 50);
    expect(Date.now() - started).toBeLessThan(500);
    // Another task's write is never waited for.
    const other = Date.now();
    await f.watch.settled(['task_other']);
    expect(Date.now() - other).toBeLessThan(20);
    (f.store as any).taskMetadataAsync = read;
    await slow;
  });
});

describe('put off and read-only', () => {
  it('a request put off (Not now) stays on the Status card, folded, with its answers; one withdrawn does not', () => {
    const actions = [{ label: 'Approve', primary: true, route: { method: 'POST' as const, path: '/a' } }];
    const [item] = requestAsks([{ kind: 'permission', id: 'r1', title: 'Allow reading', state: 'closed', putOff: { by: 'user:owner', at: 5 },
      mayDecide: true, actions, createdAt: 1 }]);
    expect(item).toMatchObject({ id: 'permission:r1', done: false, dismissed: { by: 'user:owner', at: 5 }, actions });
    expect(requestAsks([{ kind: 'permission', id: 'r2', title: 'Allow', state: 'closed', createdAt: 1 }])).toEqual([]);
  });

  it('a reader who may not act on a task learns only that it needs someone', () => {
    expect(coarseNeeds({ kinds: ['spend', 'credential'], open: 2, urgency: 3 })).toEqual({ kinds: [], open: 1, urgency: 3 });
    expect(coarseNeeds({ kinds: ['step'], open: 0, urgency: 1 })).toEqual({ kinds: ['step'], open: 0, urgency: 1 });
  });
});

