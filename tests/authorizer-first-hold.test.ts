import { describe, it, expect } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import { AUTHORIZER_HOLD_MS, readRequestHold, requestHoldKey } from '../src/domain/authorizer-hold.js';

/**
 * Authorizer first (wiki features/authorizer-first): while
 * an Authorizer decides a request, the people also asked are not told. Their
 * For you row is hidden and its notifications wait up to five minutes. The
 * wait ends when the Authorizer decides (nobody is told), defers or fails
 * (everyone is told at once), or when the five minutes pass. A critical
 * request is never held.
 */
describe.each(storeBackends)('Authorizer first: the hold ($name)', ({ open }) => {
  const setup = async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Deploy the site', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'deploy' }, createdBy: { kind: 'user', userId: 'owner' } });
    const asked = async () => Object.fromEntries([...(await store.attentionAsks('owner', organization.id))].map(([id, ask]) => [id, ask.kinds]));
    const listed = async () => (await store.listInbox('owner', organization.id)).map((item) => item.kind);
    const deliveries = async () => (await (store as any).db.prepare(`SELECT d.nextAt, d.createdAt, d.channel FROM delivery_outbox d
      JOIN inbox i ON i.id=d.inboxId WHERE i.taskId=? AND d.state='pending'`).all(task.id)) as Array<{ nextAt: number | string; createdAt: number | string; channel: string }>;
    const raise = (requestId: string, extra: Record<string, unknown> = {}, ts = Date.now()) => store.appendEvent({ taskId: task.id,
      type: 'permission.approval-requested', ts, payload: { requestId, ask: 'Let #1 read payments?', recipients: ['owner'],
        audience: ['@creator', 'avatar:task_judge'], avatarRecipients: ['task_judge'], urgency: 'high', ...extra } });
    const hold = async (requestId: string) => readRequestHold(await store.kvGet(requestHoldKey(task.id, requestId)));
    const view = async (patch: Record<string, unknown>, ts = Date.now()) => {
      const next = { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [],
        state: {}, updatedAt: ts, ...patch } as any;
      await store.saveView(task.id, next, undefined, undefined, undefined, { lifecycleEvent: false });
      await store.appendEvent({ taskId: task.id, type: 'view.updated', ts, payload: { stage: next.stage, status: next.status,
        waitingFor: next.waitingFor?.kind ?? null, waitingDetail: next.waitingFor?.detail ?? null } });
    };
    return { store, organization, task, asked, listed, deliveries, raise, hold, view };
  };

  it('hides the ask and holds its notifications while the Authorizer decides', async () => {
    const { asked, listed, deliveries, raise, hold } = await setup();
    const at = Date.now();
    await raise('preq_1', {}, at);
    expect(await asked()).toEqual({});
    expect(await listed()).toEqual([]);
    const queued = await deliveries();
    expect(queued.length).toBeGreaterThan(0);
    for (const delivery of queued) expect(Number(delivery.nextAt)).toBe(at + AUTHORIZER_HOLD_MS);
    expect(await hold('preq_1')).toEqual({ at, until: at + AUTHORIZER_HOLD_MS });
  });

  // #1673: a page announces a row only if it was listed after what it last read, so a row says when it was listed.
  it('a row whose hold ran out says it was listed when the hold ended; one released says nothing more', async () => {
    const { store, organization, raise } = await setup();
    const raisedAt = Date.now() - AUTHORIZER_HOLD_MS - 1_000;
    await raise('preq_1', {}, raisedAt);
    const [ranOut] = await store.listInbox('owner', organization.id);
    expect(ranOut).toMatchObject({ kind: 'approval-requested', createdAt: raisedAt, listedAt: raisedAt + AUTHORIZER_HOLD_MS });

    const other = await setup();
    const at = Date.now() - 10_000;
    await other.raise('preq_2', {}, at);
    const now = Date.now();
    await other.store.appendEvent({ taskId: other.task.id, ts: now, type: 'avatar.decision-called', payload: { requestId: 'preq_2', avatarId: 'task_judge', error: 'no account' } });
    const [released] = await other.store.listInbox('owner', other.organization.id);
    expect(released).toMatchObject({ kind: 'approval-requested', createdAt: now });
    expect(released).not.toHaveProperty('listedAt');
  });

  it('the Authorizer deciding tells nobody', async () => {
    const { store, task, asked, deliveries, raise, hold } = await setup();
    await raise('preq_1');
    await store.appendEvent({ taskId: task.id, type: 'permission.approval-resolved', ts: Date.now(),
      payload: { requestId: 'preq_1', status: 'approved', resolvedBy: 'avatar:task_judge' } });
    expect(await asked()).toEqual({});
    expect(await deliveries()).toEqual([]);
    expect(await hold('preq_1')).toBeUndefined();
  });

  it('after five minutes it is the normal ask', async () => {
    const { asked, raise } = await setup();
    await raise('preq_1', {}, Date.now() - AUTHORIZER_HOLD_MS - 1_000);
    expect(Object.values(await asked())).toEqual([['approval-requested']]);
  });

  it('an Authorizer that defers, or cannot be called in, ends the hold at once', async () => {
    for (const end of [
      { type: 'avatar.decision-missing', payload: { subject: { kind: 'permission', id: 'preq_1' }, avatarId: 'task_judge', ended: 'done', deferred: true, reason: 'Only the owner can judge this.' } },
      { type: 'avatar.decision-called', payload: { requestId: 'preq_1', avatarId: 'task_judge', error: 'no account' } },
    ]) {
      const { store, task, asked, deliveries, raise, hold } = await setup();
      const at = Date.now() - 10_000;
      await raise('preq_1', {}, at);
      const now = Date.now();
      await store.appendEvent({ taskId: task.id, ts: now, ...end });
      expect(Object.values(await asked())).toEqual([['approval-requested']]);
      for (const delivery of await deliveries()) expect(Number(delivery.nextAt)).toBeLessThanOrEqual(now);
      expect((await hold('preq_1'))?.released).toEqual({ at: now, reason: end.type === 'avatar.decision-called' ? 'failed' : 'escalated' });
    }
  });

  it('a critical request is never held', async () => {
    const { asked, deliveries, raise, hold } = await setup();
    const at = Date.now();
    await raise('preq_1', { urgency: 'critical' }, at);
    expect(Object.values(await asked())).toEqual([['approval-requested']]);
    for (const delivery of await deliveries()) expect(Number(delivery.nextAt)).toBeLessThanOrEqual(at);
    expect(await hold('preq_1')).toBeUndefined();
  });

  it('raised again for people only, it is no longer held', async () => {
    const { asked, raise, hold } = await setup();
    await raise('preq_1');
    // The Authorizer left it: the summon asks people (no Authorizer named).
    await raise('preq_1', { audience: ['@owners'], avatarRecipients: [] });
    expect(Object.values(await asked())).toEqual([['approval-requested']]);
    expect((await hold('preq_1'))?.released?.reason).toBe('people');
  });

  it('a task waiting on the request asks nobody else while it is held', async () => {
    const { asked, raise, view, store, task } = await setup();
    // Only the Authorizer was asked (#1563): nobody's approval row stands for the hold.
    await raise('preq_1', { recipients: [], audience: ['avatar:task_judge'] });
    await view({ status: 'waiting', waitingFor: { kind: 'human', detail: 'Let #1 read payments?' } });
    expect(await asked()).toEqual({});
    // Released, it asks as before.
    await store.appendEvent({ taskId: task.id, type: 'avatar.decision-missing', ts: Date.now(),
      payload: { subject: { kind: 'permission', id: 'preq_1' }, avatarId: 'task_judge', ended: 'done' } });
    expect(Object.values(await asked())).toEqual([['escalated']]);
  });

  it('a second held request on a visible ask rings nobody again', async () => {
    const { asked, deliveries, raise } = await setup();
    await raise('preq_0', { urgency: 'critical' });
    const before = (await deliveries()).length;
    await raise('preq_1');
    expect(Object.values(await asked())).toEqual([['approval-requested']]);
    expect((await deliveries()).length).toBe(before);
  });

  // #1573 (2026-12-27): a vault reveal asked of the Authorizer alone, which it left to the owner (the phone number
  // goes public on the App Store). No person had a row to release, so the owner's For you had only a mention
  // and no Approve card: the request is raised for the people who decide it now.
  it('a vault request asked of its Authorizer alone, left to people: they are asked it now', async () => {
    const { store, task, asked, listed } = await setup();
    await store.appendEvent({ taskId: task.id, type: 'credential.approval-requested', ts: Date.now() - 10_000,
      payload: { requestId: 'vreq_1', status: 'approval-needed', mode: 'reveal', kind: 'access', itemId: 'vi_contact', itemType: 'note',
        audience: ['avatar:task_judge'] } });
    expect(await asked()).toEqual({});
    await store.appendEvent({ taskId: task.id, type: 'avatar.decision-missing', ts: Date.now(),
      payload: { subject: { kind: 'credential', id: 'vreq_1' }, avatarId: 'task_judge', ended: 'deferred', deferred: true,
        reason: 'It makes your phone public on the store, so you should decide.' } });
    expect(await asked()).toEqual({ [task.id]: ['approval-requested'] });
    expect(await listed()).toEqual(['approval-requested']);
    // Decided, it leaves.
    await store.appendEvent({ taskId: task.id, type: 'credential.approval-resolved', ts: Date.now(),
      payload: { requestId: 'vreq_1', itemId: 'vi_contact', action: 'task', resumed: true } });
    expect(await asked()).toEqual({});
  });

  it('a request that asked people besides its Authorizer is not raised again when it is left to them', async () => {
    const { store, task, raise, organization } = await setup();
    await raise('preq_1', {}, Date.now() - 10_000);
    await store.appendEvent({ taskId: task.id, ts: Date.now(), type: 'avatar.decision-missing',
      payload: { subject: { kind: 'permission', id: 'preq_1' }, avatarId: 'task_judge', ended: 'done', deferred: true } });
    expect((await store.listInbox('owner', organization.id)).map((item) => item.kind)).toEqual(['approval-requested']);
  });
});
