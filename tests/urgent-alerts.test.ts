import { describe, it, expect } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import { reachLine, unreachableNote, type AlertReach } from '../src/domain/alert-reach.js';

/**
 * #1456 (2026-12-14): an agent asked its owner twice at urgency "critical"
 * (escalate_to_human, then notify) and nothing rang. Two causes, pinned here:
 *
 *  - escalate_to_human's urgency arrives on `task.escalated`, AFTER the
 *    lifecycle tick that lists the ask at the kind's default (normal, which
 *    pushes nothing by default); the restatement raised the row to critical and
 *    queued nothing, so even a person with devices got no push. Likewise a
 *    second message to the same person, or a louder mention while another ask
 *    was open, never alerted again.
 *  - the owner had no device with push on (and email is off by default): an
 *    urgent ask that can ring nobody must say so — to the asking agent
 *    (alertReach) and, once, to the person (missedAlert).
 */

async function fixture(open: StoreBackend['open']) {
  const store = await open();
  const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
  const project = await store.createProject('App', {}, organization.id);
  // The owner's CEO task, whose agent created the task that asks: '@creator' is the owner.
  const ceo = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'run it' }, createdBy: { kind: 'user', userId: 'owner' } });
  const task = await store.createTask({ projectId: project.id, title: 'Publish the extension', workflow: 'software-dev',
    workflowVersion: '1.0.0', params: { prompt: 'publish' }, createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' } as any });
  const at = () => Date.now();
  const humanWait = async () => {
    const view = { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', audience: ['@creator'], detail: 'Open g.co/verify on your phone' },
      messages: [], actions: [], state: {}, updatedAt: at() } as any;
    await store.saveView(task.id, view, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: at(), payload: { stage: 'do', status: 'waiting', waitingFor: 'human' } });
  };
  // The person answered: the task works again, and its ask is discharged.
  const resume = async () => {
    await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {}, updatedAt: at() } as any, undefined, undefined, undefined, { lifecycleEvent: false });
    await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: at(), payload: { stage: 'do', status: 'active', waitingFor: null } });
  };
  const escalate = (urgency: string) => store.appendEvent({ taskId: task.id, type: 'task.escalated', ts: at(),
    payload: { audience: ['@creator'], detail: 'Open g.co/verify on your phone', urgency } });
  const mention = (urgency: string) => store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: at(),
    payload: { recipients: ['@creator'], by: 'do', text: 'Fresh link', urgency } });
  const inbox = () => store.listInbox('owner', organization.id);
  const channels = async (inboxId: string, state = 'pending') => ((await store.db.prepare(
    'SELECT channel FROM delivery_outbox WHERE inboxId=? AND state=? ORDER BY channel').all(inboxId, state)) as Array<{ channel: string }>)
    .map((row) => row.channel);
  const deliverAll = async () => { for (let claim = await store.claimDelivery(); claim; claim = await store.claimDelivery()) await store.completeDelivery(claim.id); };
  const addDevice = () => store.savePushSubscription('owner', { endpoint: 'https://fcm.googleapis.com/fcm/send/phone',
    keys: { p256dh: 'p256dh', auth: 'auth' }, label: 'Chrome on Android' });
  return { store, organization, task, humanWait, resume, escalate, mention, inbox, channels, deliverAll, addDevice };
}

describe.each(storeBackends)('urgent asks alert the person ($name)', ({ open }) => {
  it('pushes a critical escalate_to_human whose urgency arrives after the lifecycle tick (#1456)', async () => {
    const f = await fixture(open);
    await f.addDevice();
    // The order production recorded: view.updated (waiting on a human), then task.escalated.
    await f.humanWait();
    const [listed] = await f.inbox();
    expect(listed).toMatchObject({ kind: 'escalated', urgency: 'normal' });
    expect(await f.channels(listed!.id)).toEqual(['browser']);
    await f.deliverAll();
    await f.escalate('critical');
    const [raised] = await f.inbox();
    expect(raised).toMatchObject({ id: listed!.id, urgency: 'critical' });
    expect(await f.channels(raised!.id)).toEqual(['browser', 'push']);
    // A restatement that is no louder is not a new notification.
    await f.deliverAll();
    await f.humanWait();
    await f.escalate('critical');
    expect(await f.channels(raised!.id)).toEqual([]);
  });

  it('alerts again for a second urgent message, and for a louder mention while another ask is open', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.mention('critical');
    const [first] = await f.inbox();
    expect(first).toMatchObject({ kind: 'mentioned', urgency: 'critical' });
    expect(await f.channels(first!.id)).toEqual(['browser', 'push']);
    await f.deliverAll();
    await f.mention('critical');
    expect(await f.channels(first!.id)).toEqual(['browser', 'push']);

    const g = await fixture(open);
    await g.addDevice();
    await g.humanWait(); // a normal ask, open
    await g.deliverAll();
    await g.mention('critical');
    const rows = await g.inbox();
    expect(rows).toEqual([expect.objectContaining({ kind: 'escalated', urgency: 'critical' })]);
    expect(await g.channels(rows[0]!.id)).toEqual(['browser', 'push']);
  });

  it('records the first urgent ask nothing could ring, until a device gets push or the person dismisses it', async () => {
    const f = await fixture(open);
    // Nothing to ring: the reach says so, for the agent.
    expect(await f.store.alertReach('owner', f.organization.id, 'critical'))
      .toMatchObject({ wanted: true, devices: 0, pushDevices: 0, email: false });
    // A normal ask wants no interruption: nothing is missed.
    await f.humanWait();
    expect(await f.store.missedAlert('owner', f.organization.id)).toBeUndefined();
    await f.escalate('critical');
    const missed = await f.store.missedAlert('owner', f.organization.id);
    expect(missed).toMatchObject({ urgency: 'critical', taskId: f.task.id, organizationId: f.organization.id });
    // The first one is kept (one tip, about the first).
    await f.mention('high');
    expect((await f.store.missedAlert('owner', f.organization.id))?.at).toBe(missed!.at);
    // Dismissed: not shown again.
    await f.store.dismissMissedAlert('owner', f.organization.id);
    expect(await f.store.missedAlert('owner', f.organization.id)).toBeUndefined();
    await f.resume();
    await f.mention('critical');
    expect(await f.inbox()).toEqual([expect.objectContaining({ kind: 'mentioned', urgency: 'critical' })]);
    expect(await f.store.missedAlert('owner', f.organization.id)).toBeUndefined();
    // A device that rings clears it; should it go again, the next miss is a tip again.
    const device = await f.addDevice();
    expect(await f.store.alertReach('owner', f.organization.id, 'critical')).toMatchObject({ devices: 1, pushDevices: 1 });
    expect(await f.store.alertReach('owner', f.organization.id, 'normal')).toMatchObject({ wanted: false, devices: 1, pushDevices: 0 });
    await f.store.deletePushSubscription('owner', device.id);
    await f.mention('critical'); // said again: delivered again, and nothing rings
    expect(await f.store.missedAlert('owner', f.organization.id)).toMatchObject({ urgency: 'critical' });
  });

  it('counts email only where this installation sends it, and queues no email it cannot', async () => {
    const f = await fixture(open);
    await f.store.setDeliveryPreferences({ userId: 'owner', organizationId: f.organization.id, browser: true, email: true, slack: false, routine: true });
    f.store.deliveryChannels = new Set(['browser', 'push']);
    expect(await f.store.alertReach('owner', f.organization.id, 'critical')).toMatchObject({ email: false });
    await f.mention('critical');
    const [row] = await f.inbox();
    expect(await f.channels(row!.id)).toEqual(['browser']);
    expect(await f.store.missedAlert('owner', f.organization.id)).toMatchObject({ urgency: 'critical' });
    f.store.deliveryChannels = new Set(['browser', 'push', 'email']);
    expect(await f.store.alertReach('owner', f.organization.id, 'critical')).toMatchObject({ email: true });
    // Email reaches them now: the tip has nothing left to say.
    expect(await f.store.missedAlert('owner', f.organization.id)).toBeUndefined();
  });
});

describe('what an agent is told about who its ask reached', () => {
  const reach = (patch: Partial<AlertReach>): AlertReach =>
    ({ userId: 'u1', name: 'Abhimanyu', urgency: 'critical', wanted: true, devices: 0, pushDevices: 0, email: false, ...patch });
  it('names each person and the channels that ring them', () => {
    expect(reachLine(reach({ devices: 2, pushDevices: 2 }))).toBe('Abhimanyu: push to 2 devices');
    expect(reachLine(reach({ devices: 1, pushDevices: 1, email: true }))).toBe('Abhimanyu: push to 1 device and email');
    expect(reachLine(reach({}))).toBe('Abhimanyu: nothing can alert them (no device of theirs has push on; email off): they see it only when they open tavya');
    expect(reachLine(reach({ urgency: 'normal', wanted: false, devices: 1 }))).toBe('Abhimanyu: in their inbox only (they don\'t get alerts for normal asks)');
  });
  it('warns only when nobody it asked can be interrupted', () => {
    expect(unreachableNote([reach({})])).toMatch(/No device can alert them now/);
    expect(unreachableNote([reach({}), reach({ userId: 'u2', pushDevices: 1, devices: 1 })])).toBeUndefined();
    expect(unreachableNote([reach({ wanted: false, urgency: 'normal' })])).toBeUndefined();
  });
});
