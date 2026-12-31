import { describe, it, expect } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import { askFirstLine, askReachNotice, ASK_LINE_MAX, askRingKey, reachLine, ringTime, RING_FLOOR_MS, RING_INTERVAL_MS, unreachableNote, type AlertReach } from '../src/domain/alert-reach.js';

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
  // The clock the events carry: a repeat rings again only RING_INTERVAL_MS later.
  // An hour ago, so every delivery it queues is due now (claimDelivery reads the real clock).
  let now = Date.now() - 3_600_000;
  const at = () => now;
  const advance = (ms: number) => { now += ms; };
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
  const escalate = (urgency: string, detail = 'Open g.co/verify on your phone', ask?: string) => store.appendEvent({ taskId: task.id,
    type: 'task.escalated', ts: at(), payload: { audience: ['@creator'], detail, urgency, ...(ask ? { ask } : {}) } });
  const mention = (urgency: string, text = 'Fresh link') => store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: at(),
    payload: { recipients: ['@creator'], by: 'do', text, urgency } });
  const inbox = () => store.listInbox('owner', organization.id);
  const channels = async (inboxId: string, state = 'pending') => ((await store.db.prepare(
    'SELECT channel FROM delivery_outbox WHERE inboxId=? AND state=? ORDER BY channel').all(inboxId, state)) as Array<{ channel: string }>)
    .map((row) => row.channel);
  // When each pending ring goes, from now (0: at once).
  const rings = async (inboxId: string) => Object.fromEntries(((await store.db.prepare(
    "SELECT channel, nextAt FROM delivery_outbox WHERE inboxId=? AND state='pending' AND channel<>'browser'").all(inboxId)) as Array<{ channel: string; nextAt: number | string }>)
    .map((row) => [row.channel, Number(row.nextAt) - now]));
  const deliverAll = async () => { for (let claim = await store.claimDelivery(); claim; claim = await store.claimDelivery()) await store.completeDelivery(claim.id); };
  const addDevice = () => store.savePushSubscription('owner', { endpoint: 'https://fcm.googleapis.com/fcm/send/phone',
    keys: { p256dh: 'p256dh', auth: 'auth' }, label: 'Chrome on Android' });
  return { store, organization, project, task, humanWait, resume, escalate, mention, inbox, channels, rings, deliverAll, addDevice, advance, at };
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
    // The lifecycle tick restating it is no new notification…
    await f.deliverAll();
    await f.humanWait();
    expect(await f.channels(raised!.id)).toEqual([]);
    // …but the agent asking again is: it rings once the same ask's hold ends (#1494).
    await f.escalate('critical');
    expect(await f.rings(raised!.id)).toEqual({ push: RING_INTERVAL_MS });
  });

  it('alerts again for a second urgent message, and for a louder mention while another ask is open', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.mention('critical');
    const [first] = await f.inbox();
    expect(first).toMatchObject({ kind: 'mentioned', urgency: 'critical' });
    expect(await f.channels(first!.id)).toEqual(['browser', 'push']);
    await f.deliverAll();
    f.advance(RING_INTERVAL_MS);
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
    // What the session carries (any organization), so the console's boot asks nothing more.
    expect(await f.store.missedAlertAnywhere('owner')).toEqual(missed);
    // The first one is kept (one tip, about the first).
    await f.mention('high');
    expect((await f.store.missedAlert('owner', f.organization.id))?.at).toBe(missed!.at);
    // Dismissed: not shown again.
    await f.store.dismissMissedAlert('owner', f.organization.id);
    expect(await f.store.missedAlert('owner', f.organization.id)).toBeUndefined();
    expect(await f.store.missedAlertAnywhere('owner')).toBeUndefined();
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

describe.each(storeBackends)('repeated rings are spaced per person per task, never dropped ($name)', ({ open }) => {
  it('rings the same ask again at most once in 5 minutes; a restatement inside waits for the hold to end', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.mention('high');
    const [row] = await f.inbox();
    expect(await f.rings(row!.id)).toEqual({ push: 0 });
    await f.deliverAll();
    // Asked again 4 minutes later: the bell and For me show it as new at once; the device rings 1 minute later.
    f.advance(4 * 60_000);
    await f.mention('high');
    const [again] = await f.inbox();
    expect(again).toMatchObject({ id: row!.id, unread: true, urgency: 'high' });
    expect(await f.channels(row!.id)).toEqual(['browser', 'push']);
    expect(await f.rings(row!.id)).toEqual({ push: 60_000 });
    // Said once more while that ring waits: still one ring, at the same time.
    f.advance(30_000);
    await f.mention('high');
    expect(await f.rings(row!.id)).toEqual({ push: 30_000 });
    // The hold ends: it is sent (claimDelivery takes what is due).
    await f.deliverAll();
    expect(await f.rings(row!.id)).toEqual({});
    expect(await f.channels(row!.id, 'delivered')).toEqual(['browser', 'push']);
  });

  it('always rings an ask that got more urgent at once, and restarts the window from it', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.mention('high');
    const [row] = await f.inbox();
    await f.deliverAll();
    f.advance(60_000);
    await f.mention('critical');
    expect(await f.rings(row!.id)).toEqual({ push: 0 });
    await f.deliverAll();
    f.advance(4 * 60_000); // 5 min after the first ring, 4 after the louder one
    await f.mention('critical');
    expect(await f.rings(row!.id)).toEqual({ push: 60_000 });
  });

  it('rings a different ask on the same task a minute after the last ring at the latest (#1494: a new SMS code rang nothing)', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.humanWait();
    await f.escalate('critical', 'Google texted a code: reply with it');
    const [row] = await f.inbox();
    expect(await f.rings(row!.id)).toEqual({ push: 0 });
    await f.deliverAll();
    // 30 s later, another ask: new and unread at once, its ring 30 s later (a minute after the last).
    f.advance(30_000);
    await f.store.markInbox('owner', row!.id, false); // read on arrival (the task on screen)
    await f.escalate('critical', 'Google has just sent a new 6-digit code');
    const [next] = await f.inbox();
    expect(next).toMatchObject({ id: row!.id, kind: 'escalated', urgency: 'critical', unread: true });
    expect(await f.rings(row!.id)).toEqual({ push: RING_FLOOR_MS - 30_000 });
    await f.deliverAll();
    // 2 minutes on, a third: at once.
    f.advance(2 * 60_000);
    await f.escalate('critical', 'Still waiting for the code');
    expect(await f.rings(row!.id)).toEqual({ push: 0 });
  });

  it('counts a reworded copy that replaces an ask as the same ask (its key)', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.humanWait();
    await f.escalate('critical');
    const [row] = await f.inbox();
    await f.deliverAll();
    f.advance(2 * 60_000);
    await f.escalate('critical', 'Open g.co/verify on your phone (reworded)', askRingKey('Open g.co/verify on your phone'));
    expect(await f.rings(row!.id)).toEqual({ push: RING_INTERVAL_MS - 2 * 60_000 });
  });

  it('drops a held ring with its ask: answered before the hold ends, nothing rings', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.humanWait();
    await f.escalate('critical');
    const [row] = await f.inbox();
    await f.deliverAll();
    f.advance(60_000);
    await f.escalate('critical');
    expect(await f.rings(row!.id)).toEqual({ push: RING_INTERVAL_MS - 60_000 });
    await f.resume();
    expect(await f.inbox()).toEqual([]);
    expect(await f.rings(row!.id)).toEqual({});
  });

  it('tells the asking agent when its ring waits', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.humanWait();
    await f.escalate('critical');
    await f.deliverAll();
    f.advance(60_000);
    await f.escalate('critical');
    const reach = await f.store.alertReach('owner', f.organization.id, 'critical', f.task.id, f.at());
    expect(reach.heldUntil).toBe(f.at() + RING_INTERVAL_MS - 60_000);
    expect(reachLine(reach)).toMatch(/push to 1 device at \d\d:\d\d UTC \(they were rung about this task a moment ago\)$/);
  });

  it('caps per task: an ask on another task rings at once', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.mention('critical');
    const other = await f.store.createTask({ projectId: f.project.id, title: 'Other', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } });
    await f.store.appendEvent({ taskId: other.id, type: 'task.mentioned', ts: f.at(),
      payload: { recipients: ['@creator'], by: 'do', text: 'Another', urgency: 'critical' } });
    const row = (await f.inbox()).find((item) => item.taskId === other.id);
    expect(await f.channels(row!.id)).toEqual(['browser', 'push']);
  });

  it('records no ring when nothing could ring, so a device added later rings at once', async () => {
    const f = await fixture(open);
    await f.mention('critical');
    const [row] = await f.inbox();
    expect(await f.channels(row!.id)).toEqual(['browser']);
    await f.deliverAll();
    await f.addDevice();
    f.advance(60_000);
    await f.mention('critical');
    expect(await f.channels(row!.id)).toEqual(['browser', 'push']);
  });

  it('counts a desktop app as reachable only while it runs', async () => {
    const f = await fixture(open);
    const desktop = await f.store.savePushSubscription('owner', { kind: 'desktop', key: 'desktop-key-0123456789', label: 'tavya on Mac' });
    let online = false;
    f.store.desktopOnline = (id) => online && id === desktop.id;
    expect(await f.store.alertReach('owner', f.organization.id, 'critical')).toMatchObject({ devices: 0, pushDevices: 0 });
    // Closed: nothing rang, so nothing is held and the one-time tip is kept.
    await f.mention('critical');
    expect(await f.store.missedAlert('owner', f.organization.id)).toMatchObject({ urgency: 'critical' });
    online = true;
    expect(await f.store.alertReach('owner', f.organization.id, 'critical')).toMatchObject({ devices: 1, pushDevices: 1 });
  });

  it('keeps no ring older than a day, and none for an erased person', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await f.mention('critical');
    const count = async () => Number(((await f.store.db.prepare('SELECT COUNT(*) n FROM alert_rings').get()) as { n: number | string }).n);
    expect(await count()).toBe(1);
    const other = await f.store.createTask({ projectId: f.project.id, title: 'Later', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } });
    f.advance(86_400_000 + 1);
    await f.store.appendEvent({ taskId: other.id, type: 'task.mentioned', ts: f.at(),
      payload: { recipients: ['@creator'], by: 'do', text: 'Later', urgency: 'critical' } });
    expect(await count()).toBe(1);
  });
});

/**
 * personal-website #9 (16 Dec 2026): an agent working in the person's browser raised three cards in under
 * three minutes (allow a site, approve a click, allow another site) while its task was Working. Each was
 * listed at once, but only the first rang a device: an approval carried no ring key, so every later card
 * was "the same ask", held five minutes, and answered before its ring went.
 */
describe.each(storeBackends)('a card raised mid-turn is an ask of its own (personal-website #9, $name)', ({ open }) => {
  const card = (f: Awaited<ReturnType<typeof fixture>>, requestId: string, message: string) => f.store.appendEvent({ taskId: f.task.id,
    type: 'mcp.elicitation-requested', ts: f.at(), payload: { requestId, recipients: ['owner'], urgency: 'high', mode: 'form',
      connectionId: 'browser-site:owner', ask: `Owner’s browser asks: ${message}` } });
  const answered = (f: Awaited<ReturnType<typeof fixture>>, requestId: string) => f.store.appendEvent({ taskId: f.task.id,
    type: 'mcp.elicitation-resolved', ts: f.at(), payload: { requestId, action: 'accept' } });
  const working = (f: Awaited<ReturnType<typeof fixture>>) => f.store.appendEvent({ taskId: f.task.id, type: 'view.updated', ts: f.at(),
    payload: { stage: 'do', status: 'active', waitingFor: null } });

  it('lists the Working task for its person at the card’s urgency, keeps it through the turn, and drops it once answered', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await working(f);
    await card(f, 'el_1', 'Let agents use **google.com** in your browser?');
    const [row] = await f.inbox();
    // A site lend raised from the person's own browser: its page waits there, so tavya's floor makes it critical
    // whatever the agent asked (wiki features/ask-loudness, rule 2).
    expect(row).toMatchObject({ kind: 'approval-requested', urgency: 'critical', floor: 'live-flow', actionable: true, unread: true });
    expect(await f.rings(row!.id)).toEqual({ push: 0 });
    // What a device shows: plain words, no markdown.
    expect((await f.store.inboxAsks([row!])).get(row!.id)).toBe('Owner’s browser asks: Let agents use google.com in your browser?');
    expect([...(await f.store.attentionAsks('owner', f.organization.id)).entries()]).toEqual([[f.task.id, expect.objectContaining({ kinds: ['approval-requested'], urgency: 3 })]]);
    // The agent works on (its turn's own ticks), and the person reads it on the task's page: still theirs to answer.
    await working(f);
    await f.store.markInbox('owner', row!.id, false);
    expect((await f.store.attentionAsks('owner', f.organization.id)).has(f.task.id)).toBe(true);
    await answered(f, 'el_1');
    expect(await f.inbox()).toEqual([]);
    expect((await f.store.attentionAsks('owner', f.organization.id)).has(f.task.id)).toBe(false);
  });

  it('rings each new card, a minute after the last ring at the latest, even with another still open', async () => {
    const f = await fixture(open);
    await f.addDevice();
    await working(f);
    await card(f, 'el_1', 'Let agents use **google.com** in your browser?');
    const [first] = await f.inbox();
    await f.deliverAll();
    await f.advance(6_000);
    await answered(f, 'el_1');
    // 16 s after the first: a new card, a new row, its ring a minute after the first one's.
    f.advance(10_000);
    await card(f, 'el_2', 'Click **“Authorize APIs”** on **google.com** in your browser? It changes an account’s security.');
    const [second] = await f.inbox();
    expect(second).toMatchObject({ kind: 'approval-requested', urgency: 'critical', unread: true });
    expect(second!.id).not.toBe(first!.id);
    expect(await f.rings(second!.id)).toEqual({ push: RING_FLOOR_MS - 16_000 });
    await f.deliverAll();
    // Another card while that one is still open (read on screen): new and unread again, and it rings.
    f.advance(2 * 60_000);
    await f.store.markInbox('owner', second!.id, false);
    await card(f, 'el_3', 'Let agents use **accounts.google.com** in your browser? It is a sign-in and account security site.');
    const [third] = await f.inbox();
    expect(third).toMatchObject({ id: second!.id, unread: true, createdAt: f.at() });
    expect(await f.rings(second!.id)).toEqual({ push: 0 });
    // Answering one leaves the task listed while the other is open.
    await answered(f, 'el_3');
    expect(await f.inbox()).toHaveLength(1);
    await answered(f, 'el_2');
    expect(await f.inbox()).toEqual([]);
  });
});

describe.each(storeBackends)('what a ring says: the ask, never its form or secrets (#1494, $name)', ({ open }) => {
  it("lists and pushes an escalation's first line, scrubbed, at most 120 characters", async () => {
    const f = await fixture(open);
    await f.humanWait();
    const sms = '```form\n{"title": "Google SMS code", "fields": [{"name": "code", "label": "Code", "default": "482913"}]}\n```';
    await f.escalate('critical', `**Google has just texted** a code; the token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is set.\n\n${sms}`);
    const [row] = await f.inbox();
    const said = (await f.store.inboxAsks([row!])).get(row!.id)!;
    expect(said).toBe('Google has just texted a code; the token [redacted] is set.');
    const g = await fixture(open);
    await g.mention('high', `${'word '.repeat(60)}\nsecond line`);
    const [mentioned] = await g.inbox();
    const line = (await g.store.inboxAsks([mentioned!])).get(mentioned!.id)!;
    expect([...line].length).toBeLessThanOrEqual(ASK_LINE_MAX);
    expect(line).toMatch(/^word word .*…$/);
  });
});

describe('an ask in a line (askFirstLine)', () => {
  it('keeps the first line of prose: no form, code, markdown marks or links', () => {
    expect(askFirstLine('```form\n{"fields": []}\n```\n\n## Need the code\nmore')).toBe('Need the code');
    expect(askFirstLine('> **Open** [g.co/verify](https://g.co/verify) on `your phone`')).toBe('Open g.co/verify on your phone');
    expect(askFirstLine('Pick one\n```form\n{"fields": [{"name": "a", "default": "secret"}]}')).toBe('Pick one');
    expect(askFirstLine('```form\n{"fields": [{"name": "a", "default": "secret"}]}')).toBe('');
    expect(askFirstLine('x'.repeat(200))).toBe(`${'x'.repeat(ASK_LINE_MAX - 1)}…`);
  });
  it('says what a message that is only a form asks: its title, else its first question (never a default)', () => {
    expect(askFirstLine('```form\n{"label": "Which logo?", "options": [{"label": "Bold", "media": "a.png"}]}\n```')).toBe('Which logo?');
    expect(askFirstLine('```form\n{"title": "Damaged parcel", "fields": [{"name": "photo", "type": "photo"}]}\n```')).toBe('Damaged parcel');
    expect(askFirstLine('```form\n{"fields": [{"name": "reply", "type": "draft", "default": "Dear Leo"}]}\n```')).toBe('Reply');
  });
  it('tells the asking agent, on its next turn, whom its question reached', () => {
    expect(askReachNotice(Date.UTC(2026, 11, 15, 20, 50, 24), ['Abhimanyu: push to 2 devices']))
      .toBe('Your question at 20:50 UTC reached Abhimanyu: push to 2 devices.');
  });
});

describe.each(storeBackends)('push devices leave an audit trail ($name)', ({ open }) => {
  const trail = async (store: Awaited<ReturnType<StoreBackend['open']>>) => ((await store.db.prepare(
    "SELECT principalId, action, scopeKey, detail FROM audit_log WHERE action LIKE 'push-device.%' ORDER BY seq").all()) as Array<Record<string, string>>)
    .map((row) => ({ ...row, detail: JSON.parse(row.detail!) }));
  it('records each device added and removed, with who removed it and why', async () => {
    const store = await open();
    const web = await store.savePushSubscription('u1', { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: 'p', auth: 'a' }, label: 'Chrome on Android' });
    // Saved again (fresh keys): the same device, nothing new to record.
    await store.savePushSubscription('u1', { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: 'p2', auth: 'a2' }, label: 'Chrome on Android' });
    const phone = await store.savePushSubscription('u1', { kind: 'fcm', token: 'token-one-0123456789abc', platform: 'android', label: 'tavya on Android' });
    await store.savePushSubscription('u1', { kind: 'fcm', token: 'token-two-0123456789abc', platform: 'android', label: 'tavya on Android', replaces: phone.id });
    await store.expirePushSubscription(web.id, 'push service 410');
    const desktop = await store.savePushSubscription('u1', { kind: 'desktop', key: 'desktop-key-0123456789', label: 'tavya on Linux' });
    await store.deletePushSubscription('u1', desktop.id);
    expect(await trail(store)).toEqual([
      { principalId: 'user:u1', action: 'push-device.added', scopeKey: 'user:u1', detail: { device: web.id, kind: 'web', label: 'Chrome on Android' } },
      { principalId: 'user:u1', action: 'push-device.added', scopeKey: 'user:u1', detail: { device: phone.id, kind: 'fcm', platform: 'android', label: 'tavya on Android' } },
      { principalId: 'system:push', action: 'push-device.removed', scopeKey: 'user:u1', detail: { device: phone.id, kind: 'fcm', label: 'tavya on Android', reason: 'its token rotated' } },
      { principalId: 'user:u1', action: 'push-device.added', scopeKey: 'user:u1', detail: expect.objectContaining({ kind: 'fcm' }) },
      { principalId: 'system:push', action: 'push-device.removed', scopeKey: 'user:u1', detail: { device: web.id, kind: 'web', label: 'Chrome on Android', reason: 'push service 410' } },
      { principalId: 'user:u1', action: 'push-device.added', scopeKey: 'user:u1', detail: { device: desktop.id, kind: 'desktop', label: 'tavya on Linux' } },
      { principalId: 'user:u1', action: 'push-device.removed', scopeKey: 'user:u1', detail: { device: desktop.id, kind: 'desktop', label: 'tavya on Linux', reason: 'turned off by them' } },
    ]);
    expect(await store.listPushSubscriptions('u1')).toEqual([expect.objectContaining({ kind: 'fcm', token: 'token-two-0123456789abc' })]);
    expect(await store.expirePushSubscription(web.id, 'again')).toBeUndefined();
  });
});

describe('when a ring goes (ringTime)', () => {
  it('rings louder at once, the same ask 5 minutes after the last ring, another ask a minute after it', () => {
    expect(ringTime(undefined, 3, 10)).toBe(10);
    expect(ringTime({ at: 0, urgency: 2, ask: 'a' }, 3, 1, 'a')).toBe(1);
    expect(ringTime({ at: 0, urgency: 2, ask: 'a' }, 2, 1, 'a')).toBe(RING_INTERVAL_MS);
    expect(ringTime({ at: 0, urgency: 3, ask: 'a' }, 2, 1, 'a')).toBe(RING_INTERVAL_MS);
    expect(ringTime({ at: 0, urgency: 2, ask: 'a' }, 2, 1, 'b')).toBe(RING_FLOOR_MS);
    expect(ringTime({ at: 0, urgency: 2, ask: 'a' }, 2, RING_INTERVAL_MS + 5, 'a')).toBe(RING_INTERVAL_MS + 5);
    expect(ringTime({ at: 0, urgency: 2 }, 2, 1)).toBe(RING_INTERVAL_MS);
  });
  it('keys an ask by its words, whitespace aside', () => {
    expect(askRingKey('Reply with  the\ncode')).toBe(askRingKey('Reply with the code'));
    expect(askRingKey('Reply with the code')).not.toBe(askRingKey('Reply with the new code'));
  });
});

describe('what an agent is told about who its ask reached', () => {
  const reach = (patch: Partial<AlertReach>): AlertReach =>
    ({ userId: 'u1', name: 'Abhimanyu', urgency: 'critical', wanted: true, devices: 0, pushDevices: 0, email: false, ...patch });
  it('names each person and the channels that ring them', () => {
    expect(reachLine(reach({ devices: 2, pushDevices: 2 }))).toBe('Abhimanyu: push to 2 devices');
    expect(reachLine(reach({ devices: 1, pushDevices: 1, email: true }))).toBe('Abhimanyu: push to 1 device and email');
    expect(reachLine(reach({}))).toBe('Abhimanyu: nothing can alert them (no device of theirs has notifications on; email off): they see it only when they open tavya');
    expect(reachLine(reach({ urgency: 'normal', wanted: false, devices: 1 }))).toBe('Abhimanyu: in their inbox only (they don\'t get alerts for normal asks)');
  });
  it('warns only when nobody it asked can be interrupted', () => {
    expect(unreachableNote([reach({})])).toMatch(/No device can alert them now/);
    expect(unreachableNote([reach({}), reach({ userId: 'u2', pushDevices: 1, devices: 1 })])).toBeUndefined();
    expect(unreachableNote([reach({ wanted: false, urgency: 'normal' })])).toBeUndefined();
  });
});
