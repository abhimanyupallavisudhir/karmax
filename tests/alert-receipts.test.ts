import { describe, expect, it } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import { AccountErasureService } from '../src/privacy/account-erasure.js';
import { ALERT_RECEIPTS_MS, DEVICE_CLOSE_MS, parseAlertReceipts, summarizeAlertReceipts } from '../src/domain/alert-receipts.js';
import { metricsReport } from '../src/platform/metrics.js';
import { TEST_ASK_MS, testAskTaskId } from '../src/store/db.js';

/**
 * #1596 (pramana #292): "critical notifications don't pop up". What each urgent
 * ask did on each surface is recorded (alert receipts) so it is measured; a
 * person's second account can hear their urgent asks (linked accounts); and
 * Profile's Test is a real ask (kind `test`).
 */
async function fixture(open: StoreBackend['open']) {
  const store = await open();
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'abhi' });
  const project = await store.createProject('Site', {}, organization.id);
  const other = await store.createOrganization({ name: 'Pramana', ownerUserId: 'nisada' });
  const otherProject = await store.createProject('Site', {}, other.id);
  const task = async (projectId: string, owner: string, title: string) => store.createTask({ projectId, title, workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: title }, createdBy: { kind: 'user', userId: owner } });
  const mention = async (taskId: string, urgency: string, at = Date.now()) => {
    await store.appendEvent({ taskId, type: 'task.mentioned', ts: at, payload: { recipients: ['@creator'], by: 'do', text: 'Now, please', urgency } });
  };
  const row = async (userId: string, organizationId: string, taskId: string) =>
    (await store.listInbox(userId, organizationId)).find((item) => item.taskId === taskId)!;
  return { store, organization, project, other, otherProject, task, mention, row };
}

describe.each(storeBackends)('alert receipts ($name)', ({ open }) => {
  it('records that an urgent ask was asked, and what each surface reported, for its own person only', async () => {
    const { store, organization, project, task, mention, row } = await fixture(open);
    const urgent = await task(project.id, 'abhi', 'Rotate the key');
    await mention(urgent.id, 'critical');
    const ask = await row('abhi', organization.id, urgent.id);
    expect((await store.alertReceiptsFor('abhi', ask.id)).map((r) => `${r.surface}:${r.outcome}`)).toEqual(['inbox:asked']);
    // A normal ask is not counted.
    const routine = await task(project.id, 'abhi', 'Tidy up');
    await mention(routine.id, 'normal');
    expect(await store.alertReceiptsFor('abhi', (await row('abhi', organization.id, routine.id)).id)).toEqual([]);

    const recorded = await store.recordAlertReceipts('abhi', [
      { inboxId: ask.id, surface: 'in-app', outcome: 'shown', visible: true, focused: false, buttons: 2 },
      { inboxId: ask.id, surface: 'push', outcome: 'closed', closeMs: 1_200 },
      // Not theirs: someone else's ask id, or one that never existed.
      { inboxId: 'inbox_nobody', surface: 'popup', outcome: 'shown' },
    ]);
    expect(recorded).toBe(2);
    expect(await store.recordAlertReceipts('mallory', [{ inboxId: ask.id, surface: 'popup', outcome: 'shown' }])).toBe(0);
    const receipts = await store.alertReceiptsFor('abhi', ask.id);
    // Urgency and organization are the server's, never the caller's; no text anywhere.
    // With how many answer buttons it put up (#1883).
    expect(receipts.find((r) => r.surface === 'in-app')).toMatchObject({ urgency: 'critical', organizationId: organization.id, visible: true, focused: false, buttons: 2 });
    expect(receipts.find((r) => r.surface === 'push')).not.toHaveProperty('buttons');
    expect(receipts.find((r) => r.surface === 'push')).toMatchObject({ outcome: 'closed', closeMs: 1_200 });
    expect(JSON.stringify(receipts)).not.toMatch(/Now, please|Rotate/);
  });

  it('keeps receipts 30 days', async () => {
    const { store, organization, project, task, mention, row } = await fixture(open);
    const urgent = await task(project.id, 'abhi', 'Rotate the key');
    await mention(urgent.id, 'critical');
    const ask = await row('abhi', organization.id, urgent.id);
    const old = Date.now() - ALERT_RECEIPTS_MS - 60_000;
    await store.recordAlertReceipts('abhi', [{ inboxId: ask.id, surface: 'sound', outcome: 'shown' }], old);
    expect((await store.alertReceiptsFor('abhi', ask.id)).some((r) => r.surface === 'sound')).toBe(true);
    await store.recordAlertReceipts('abhi', [{ inboxId: ask.id, surface: 'in-app', outcome: 'shown' }]);
    expect((await store.alertReceiptsFor('abhi', ask.id)).map((r) => r.surface).sort()).toEqual(['in-app', 'inbox']);
  });

  it('counts created against shown in metrics_report, and closes by the device apart', async () => {
    const { store, organization, project, task, mention, row } = await fixture(open);
    const asks = [];
    for (const title of ['Seen in the page', 'Closed by the desktop', 'Shown nowhere', 'Tapped', 'Answered from its button']) {
      const created = await task(project.id, 'abhi', title);
      await mention(created.id, 'critical');
      asks.push((await row('abhi', organization.id, created.id)).id);
    }
    await store.recordAlertReceipts('abhi', [
      { inboxId: asks[0]!, surface: 'in-app', outcome: 'shown' }, { inboxId: asks[0]!, surface: 'sound', outcome: 'shown' },
      { inboxId: asks[1]!, surface: 'push', outcome: 'shown' }, { inboxId: asks[1]!, surface: 'push', outcome: 'closed', closeMs: DEVICE_CLOSE_MS - 1_500 },
      { inboxId: asks[3]!, surface: 'popup', outcome: 'shown' }, { inboxId: asks[3]!, surface: 'popup', outcome: 'opened' },
      // A button's answer (#1852): the server records it as it makes the answer (a client may not claim one).
      { inboxId: asks[4]!, surface: 'push', outcome: 'shown' }, { inboxId: asks[4]!, surface: 'push', outcome: 'closed', closeMs: 500 },
      { inboxId: asks[4]!, surface: 'push', outcome: 'answered' },
    ]);
    const report = await metricsReport(store, organization.id, { days: 7 });
    expect(report.alerts.critical.now).toEqual({ asked: 5, inApp: 1, sounded: 1, notified: 3, closedByDevice: 1, opened: 1, answered: 1, unseen: 1 });
    expect(report.alerts.high.now.asked).toBe(0);
    expect(report.alerts.critical.prev.asked).toBe(0);
  });

  it('keeps only well-formed receipts, at most a page\'s worth, with nothing beyond the fields it names', () => {
    expect(parseAlertReceipts({ receipts: [
      { inboxId: 'inbox_1', surface: 'popup', outcome: 'closed', visible: true, closeMs: 5.4, text: 'the ask', ip: '192.0.2.1' },
      // How long it stood belongs to a close only.
      { inboxId: 'inbox_2', surface: 'push', outcome: 'shown', closeMs: 5 },
      // The server's own surface and outcome are not the caller's to claim.
      { inboxId: 'inbox_3', surface: 'inbox', outcome: 'shown' }, { inboxId: 'inbox_4', surface: 'popup', outcome: 'asked' },
      { inboxId: 'inbox_5', surface: 'push', outcome: 'answered' },
      { inboxId: 'not an id!', surface: 'popup', outcome: 'shown' },
      // How many answer buttons it put up belongs to a shown one only, and is a small count (#1883).
      { inboxId: 'inbox_6', surface: 'push', outcome: 'shown', buttons: 2 }, { inboxId: 'inbox_7', surface: 'push', outcome: 'closed', buttons: 2 },
      { inboxId: 'inbox_8', surface: 'in-app', outcome: 'shown', buttons: 99 }, { inboxId: 'inbox_9', surface: 'in-app', outcome: 'shown', buttons: '2' },
    ] })).toEqual([{ inboxId: 'inbox_1', surface: 'popup', outcome: 'closed', visible: true, closeMs: 5 },
      { inboxId: 'inbox_2', surface: 'push', outcome: 'shown' }, { inboxId: 'inbox_6', surface: 'push', outcome: 'shown', buttons: 2 },
      { inboxId: 'inbox_7', surface: 'push', outcome: 'closed' }, { inboxId: 'inbox_8', surface: 'in-app', outcome: 'shown' },
      { inboxId: 'inbox_9', surface: 'in-app', outcome: 'shown' }]);
    expect(parseAlertReceipts({ receipts: Array.from({ length: 50 }, (_, n) => ({ inboxId: `inbox_${n}`, surface: 'sound', outcome: 'shown' })) })).toHaveLength(20);
    expect(summarizeAlertReceipts([]).critical.asked).toBe(0);
  });
});

describe.each(storeBackends)('linked accounts ($name)', ({ open }) => {
  it('links on a request and its acceptance, crosses only high and critical asks, and either side unlinks', async () => {
    const { store, other, otherProject, project, organization, task, mention, row } = await fixture(open);
    await store.requestAccountLink('abhi', 'Nisada@example.test', 'nisada');
    // An email with no account is asked all the same (nothing to learn from the answer), and goes nowhere.
    await store.requestAccountLink('abhi', 'ghost@example.test', undefined);
    expect(await store.accountLinkRequests('nisada')).toMatchObject({ incoming: [{ userId: 'abhi' }], outgoing: [] });
    expect((await store.accountLinkRequests('abhi')).outgoing.map((r) => r.email).sort()).toEqual(['ghost@example.test', 'nisada@example.test']);
    // Only the account asked can accept, and only what was asked.
    expect(await store.acceptAccountLink('abhi', 'nisada')).toBe(false);
    expect(await store.acceptAccountLink('nisada', 'abhi')).toBe(true);
    expect(await store.linkedAccounts('abhi')).toEqual(['nisada']);
    expect(await store.linkedAccounts('nisada')).toEqual(['abhi']);
    expect((await store.accountLinkRequests('nisada')).incoming).toEqual([]);

    const critical = await task(otherProject.id, 'nisada', 'Verify the domain');
    await mention(critical.id, 'critical');
    const routine = await task(otherProject.id, 'nisada', 'Tidy up');
    await mention(routine.id, 'normal');
    expect((await store.linkedAsks('abhi')).map((ask) => ask.taskId)).toEqual([critical.id]);
    // Its push is queued for the linked account's devices too, when only they have one.
    await store.savePushSubscription('abhi', { endpoint: 'https://fcm.googleapis.com/fcm/send/abhi', keys: { p256dh: 'p', auth: 'a' } });
    const later = await task(otherProject.id, 'nisada', 'Renew the certificate');
    await mention(later.id, 'critical');
    const laterAsk = await row('nisada', other.id, later.id);
    expect(((await store.db.prepare("SELECT channel FROM delivery_outbox WHERE inboxId=? AND channel='push'").all(laterAsk.id)) as unknown[]).length).toBe(1);
    // A receipt from the linked account's page about it is kept; about a normal ask it is not.
    expect(await store.recordAlertReceipts('abhi', [{ inboxId: laterAsk.id, surface: 'popup', outcome: 'shown' },
      { inboxId: (await row('nisada', other.id, routine.id)).id, surface: 'popup', outcome: 'shown' }])).toBe(1);
    // A task both accounts were asked about alerts each for its own ask only.
    const shared = await task(project.id, 'abhi', 'Shared');
    await mention(shared.id, 'critical');
    expect((await row('abhi', organization.id, shared.id)).unread).toBe(true);

    // Read in its own account: it no longer crosses.
    await store.markInbox('nisada', (await row('nisada', other.id, critical.id)).id, false);
    expect((await store.linkedAsks('abhi')).map((ask) => ask.taskId)).toEqual([later.id]);
    // Either side unlinks.
    await store.unlinkAccount('abhi', 'nisada');
    expect(await store.linkedAccounts('nisada')).toEqual([]);
    expect(await store.linkedAsks('abhi')).toEqual([]);
  });

  it('lets a request be withdrawn or declined, and forgets it after a day', async () => {
    const { store } = await fixture(open);
    await store.requestAccountLink('abhi', 'nisada@example.test', 'nisada');
    await store.cancelAccountLinkRequest('abhi', 'nisada@example.test', 'nisada');
    expect(await store.accountLinkRequests('nisada')).toMatchObject({ incoming: [] });
    expect(await store.acceptAccountLink('nisada', 'abhi')).toBe(false);
    await store.requestAccountLink('abhi', 'nisada@example.test', 'nisada', Date.now() - 2 * 86_400_000);
    expect((await store.accountLinkRequests('nisada')).incoming).toEqual([]);
    expect(await store.acceptAccountLink('nisada', 'abhi')).toBe(false);
  });

  it('erases receipts, links and requests with the account', async () => {
    const { store, organization, project, task, mention, row } = await fixture(open);
    // Acme keeps an owner when Abhi's access goes.
    await store.setOrganizationMembership(organization.id, 'cofounder', 'owner');
    await store.requestAccountLink('nisada', 'abhi@example.test', 'abhi');
    await store.acceptAccountLink('abhi', 'nisada');
    await store.requestAccountLink('abhi', 'third@example.test', 'third');
    const urgent = await task(project.id, 'abhi', 'Rotate the key');
    await mention(urgent.id, 'critical');
    const ask = await row('abhi', organization.id, urgent.id);
    await store.recordAlertReceipts('abhi', [{ inboxId: ask.id, surface: 'in-app', outcome: 'shown' }]);
    const service = new AccountErasureService(store, { listUsers: async () => [], removeUser: async () => undefined } as any);
    await (service as any).clearAccess('abhi');
    expect(await store.alertReceiptsFor('abhi', ask.id)).toEqual([]);
    expect(await store.linkedAccounts('nisada')).toEqual([]);
    expect((await store.accountLinkRequests('third')).incoming).toEqual([]);
    expect((await store.accountLinkRequests('abhi')).outgoing).toEqual([]);
  });
});

describe.each(storeBackends)('Profile\'s Test is a real ask ($name)', ({ open }) => {
  it('is an inbox row of kind test that goes through the outbox, replaces the last one, never crosses, and ends by itself', async () => {
    const { store, organization } = await fixture(open);
    await store.requestAccountLink('nisada', 'abhi@example.test', 'abhi');
    await store.acceptAccountLink('abhi', 'nisada');
    await store.savePushSubscription('abhi', { endpoint: 'https://fcm.googleapis.com/fcm/send/abhi', keys: { p256dh: 'p', auth: 'a' } });
    await store.savePushSubscription('nisada', { endpoint: 'https://fcm.googleapis.com/fcm/send/nisada', keys: { p256dh: 'p', auth: 'a' } });
    const first = await store.createTestAsk('abhi', organization.id, 'critical');
    expect(first).toMatchObject({ kind: 'test', urgency: 'critical', unread: true, taskId: testAskTaskId('abhi') });
    const second = await store.createTestAsk('abhi', organization.id, 'high');
    const inbox = await store.listInbox('abhi', organization.id);
    expect(inbox.map((item) => item.id)).toEqual([second.id]);
    const channels = ((await store.db.prepare('SELECT channel, inboxId FROM delivery_outbox WHERE inboxId IN (?, ?) ORDER BY channel')
      .all(first.id, second.id)) as Array<{ channel: string; inboxId: string }>);
    expect(channels).toEqual([{ channel: 'browser', inboxId: second.id }, { channel: 'push', inboxId: second.id }]);
    // Never a linked account's alert, never counted as an ask.
    expect(await store.linkedAsks('nisada')).toEqual([]);
    expect((await store.alertReceiptsFor('abhi', second.id)).filter((r) => r.surface === 'inbox')).toEqual([]);
    // It ends: read, or TEST_ASK_MS after it was made.
    expect(await store.expireTestAsks(Date.now())).toEqual([]);
    expect(await store.expireTestAsks(Date.now() + TEST_ASK_MS + 1_000)).toEqual(['abhi']);
    expect(await store.listInbox('abhi', organization.id)).toEqual([]);
    const third = await store.createTestAsk('abhi', organization.id, 'critical');
    await store.markInbox('abhi', third.id, false);
    expect(await store.expireTestAsks(Date.now())).toEqual(['abhi']);
  });
});

describe('whose ask a link opens (withAccount)', () => {
  it('adds as=<user> to the query, before any fragment', async () => {
    const { withAccount } = await import('../src/domain/account-links.js');
    expect(withAccount('/acme/site/tasks/9/status', 'u2')).toBe('/acme/site/tasks/9/status?as=u2');
    expect(withAccount('/acme/settings#settings-agents', 'u2')).toBe('/acme/settings?as=u2#settings-agents');
    expect(withAccount('/inbox?x=1&as=old', 'u2')).toBe('/inbox?x=1&as=u2');
  });
});
