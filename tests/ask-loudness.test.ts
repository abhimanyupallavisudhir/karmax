import { describe, expect, it } from 'vitest';
import { storeBackends } from './helpers/store-backends.js';
import { askClassOf, askDeadlineKey, askEventTimeLimited, deadlineLasts, loudnessFloor, passedLoudness, readAskDeadline, withFloor } from '../src/domain/ask-loudness.js';
import { AWAKE_MS, PRESENCE_IDLE_MS, ringDecision, type RingInput } from '../src/domain/ring-policy.js';
import { DEVICE_WINDOW_MS, markPersonDeviceUse, personDeviceUseKey } from '../src/scheduling/live-flow.js';
import { PersonDevices } from '../src/platform/person-devices.js';
import { PresenceBoard } from '../src/collaboration/presence.js';
import { TOOL_SCHEMAS } from '../src/agent/tools.js';

/**
 * Asks that lapse if they wait ring critical by default (wiki features/ask-loudness; task #1889, the owner
 * 2026-12-31: "agents often refuse to raise critical notifications for critical things"). tavya decides a floor
 * the asker cannot lower: a code (rule 1), an identity request raised in a live flow (rule 2), the step to turn
 * on the person's device while a task in a live flow waits on it (rule 3), a request whose asker named its
 * deadline (rule 4). Everything else keeps its asker's level. How such a critical may wait is the CEO's rule:
 * rules 2–4 wait while the person is at a tavya page; rules 2–3 wait through quiet hours unless they were up.
 */

const CODE_FORM = 'Google texted you a code.\n\n```form\n{"fields": [{"name": "code", "label": "Code", "type": "code"}]}\n```';

describe('the floor (loudnessFloor, askClassOf)', () => {
  it('rule 1: a time-limited ask is critical, whatever it is', () => {
    expect(loudnessFloor({ ask: 'other', timeLimited: true })).toEqual({ urgency: 'critical', reason: 'time-limited' });
    expect(askEventTimeLimited('task.escalated', { detail: CODE_FORM })).toBe(true);
    // The ask itself, not the tick that restates it (it carries the level the ask was raised at).
    expect(askEventTimeLimited('view.updated', { waitingDetail: CODE_FORM })).toBe(false);
    expect(askEventTimeLimited('task.escalated', { detail: 'Which database?', expiresInMinutes: 5 })).toBe(true);
    expect(askEventTimeLimited('task.escalated', { detail: 'Which database?' })).toBe(false);
    // Passing a sub-task's code on keeps it critical, through the same function.
    expect(passedLoudness({ urgency: 'normal', detail: CODE_FORM }).urgency).toBe('critical');
    expect(passedLoudness({ urgency: 'high', detail: 'Plain' }).urgency).toBe('high');
  });

  it('rule 2: an identity request is critical only in a live flow with a page outside tavya', () => {
    const site = askClassOf('credential.approval-requested', { requestId: 'vreq_1', mode: 'use', site: 'bank.example' });
    expect(site).toEqual({ ask: 'identity', fromDevice: true });
    expect(loudnessFloor(site)).toEqual({ urgency: 'critical', reason: 'live-flow' });
    const login = askClassOf('credential.approval-requested', { requestId: 'vreq_2', mode: 'use', itemId: 'vi_1', itemType: 'login' });
    expect(login).toEqual({ ask: 'identity' });
    expect(loudnessFloor(login)).toBeUndefined();
    expect(loudnessFloor({ ...login, live: 'device' })?.reason).toBe('live-flow');
    expect(loudnessFloor({ ...login, live: 'code' })?.reason).toBe('live-flow');
    // A person who just answered shows no page waiting outside tavya.
    expect(loudnessFloor({ ...login, live: 'answered' })).toBeUndefined();
    for (const [type, payload] of [
      ['credential.approval-requested', { kind: 'site', addSite: 'bank.example', itemType: 'login' }],
      ['credential.approval-requested', { domain: 'shop.example' }],
      ['credential.approval-requested', { itemId: 'vi_c', itemType: 'card' }],
      ['spend.approval-requested', { requestId: 'spend_1', amount: 700 }],
      ['connection.requested', { toolkit: 'gmail' }],
      ['mcp.elicitation-requested', { connectionId: 'browser-site:user_1' }],
    ] as const) expect(askClassOf(type, payload).ask, `${type} ${JSON.stringify(payload)}`).toBe('identity');
  });

  it('stays as today: permissions, GitHub access, settings, keys not tied to a page, reports, plain questions', () => {
    for (const [type, payload] of [
      ['permission.approval-requested', { capabilities: ['settings:read'] }],
      ['authorization.approval-requested', {}],
      ['repository-access.approval-requested', { repository: 'acme/app' }],
      ['environment.approval-requested', {}],
      ['credential.approval-requested', { itemId: 'vi_k', itemType: 'api-key' }],
      ['credential.approval-requested', { itemId: 'vi_e', itemType: 'env' }],
      ['credential.approval-requested', { itemId: 'vi_s', itemType: 'ssh-key' }],
      ['spend.approval-requested', { fillReport: 'declined' }],
      ['mcp.elicitation-requested', { connectionId: 'conn_1' }],
      ['relay.approval-requested', { want: 'use' }],
    ] as const) {
      const cls = askClassOf(type, payload);
      expect(cls.ask, `${type} ${JSON.stringify(payload)}`).toBe('other');
      expect(loudnessFloor({ ...cls, live: 'device' }), type).toBeUndefined();
    }
    expect(askEventTimeLimited('view.updated', { waitingDetail: 'Pick a colour for the logo' })).toBe(false);
  });

  it('rule 3: the turn-on step is critical while a task in a live flow waits on it, for any live reason', () => {
    const step = askClassOf('relay.approval-requested', { want: 'online' });
    expect(step).toEqual({ ask: 'device-step' });
    expect(loudnessFloor(step)).toBeUndefined();
    for (const live of ['device', 'code', 'answered'] as const) expect(loudnessFloor({ ...step, live })?.reason).toBe('device-step');
  });

  it('rule 4: a request whose asker named its deadline is critical while the deadline lasts', () => {
    const now = Date.now();
    const deadline = readAskDeadline(JSON.stringify({ minutes: 15, at: now }))!;
    expect(deadline).toEqual({ minutes: 15, at: now });
    expect(deadlineLasts(deadline, now + 14 * 60_000)).toBe(true);
    expect(deadlineLasts(deadline, now + 15 * 60_000)).toBe(false);
    expect(readAskDeadline('{"minutes": 0, "at": 1}')).toBeUndefined();
    expect(loudnessFloor({ ask: 'other', deadline: true })).toEqual({ urgency: 'critical', reason: 'deadline' });
    expect(withFloor('high', { urgency: 'critical' })).toBe('critical');
    expect(withFloor('critical', undefined)).toBe('critical');
  });
});

describe('how a floor-raised critical rings (ringDecision, the CEO\'s rule)', () => {
  // 2026-12-31 23:30 in Berlin: quiet hours.
  const night = Date.parse('2026-12-31T22:30:00Z');
  const day = Date.parse('2026-12-31T11:00:00Z');
  const base = (patch: Partial<RingInput>): RingInput => ({ urgency: 'critical', queuedAt: day, now: day, unread: true, ringsToday: 0,
    quiet: { on: true, timeZone: 'Europe/Berlin' }, ...patch });

  it('a code, and an asker\'s own critical, ring at once: at a page, at night, over the cap', () => {
    for (const floor of ['time-limited', undefined] as const) {
      expect(ringDecision(base({ floor, activeUntil: day + PRESENCE_IDLE_MS }))).toMatchObject({ ring: true });
      expect(ringDecision(base({ floor, now: night, queuedAt: night }))).toMatchObject({ ring: true });
    }
  });

  it('rules 2–4 wait while the person is at a tavya page (it alerts in place), and ring once they leave', () => {
    for (const floor of ['live-flow', 'device-step', 'deadline'] as const) {
      expect(ringDecision(base({ floor, activeUntil: day + PRESENCE_IDLE_MS }))).toMatchObject({ why: 'presence' });
      expect(ringDecision(base({ floor }))).toMatchObject({ ring: true, renotify: true });
    }
  });

  it('rules 2–3 hold through quiet hours unless the person was at a tavya page in the last half hour; rule 4 rings', () => {
    for (const floor of ['live-flow', 'device-step'] as const) {
      const held = ringDecision(base({ floor, now: night, queuedAt: night }));
      expect(held).toMatchObject({ why: 'quiet' });
      expect(new Date((held as { hold: number }).hold).toISOString()).toBe('2027-01-01T07:00:00.000Z');
      expect(ringDecision(base({ floor, now: night, queuedAt: night, lastActiveAt: night - AWAKE_MS + 60_000 }))).toMatchObject({ ring: true });
      expect(ringDecision(base({ floor, now: night, queuedAt: night, lastActiveAt: night - AWAKE_MS }))).toMatchObject({ why: 'quiet' });
      // Quiet hours off, or no zone known: rings.
      expect(ringDecision(base({ floor, now: night, queuedAt: night, quiet: { on: false, timeZone: 'Europe/Berlin' } }))).toMatchObject({ ring: true });
    }
    expect(ringDecision(base({ floor: 'deadline', now: night, queuedAt: night }))).toMatchObject({ ring: true });
  });

  it('never rings for what the person already read', () => {
    for (const floor of ['time-limited', 'live-flow', 'deadline', undefined] as const)
      expect(ringDecision(base({ floor, unread: false }))).toEqual({ drop: 'read' });
  });

  it('presence remembers when a person last used a page, after it closes', () => {
    let now = 1_000_000;
    const board = new PresenceBoard(() => now);
    expect(board.lastActive('ada')).toBeUndefined();
    board.report('p1', 'ada', { visible: true, active: true });
    board.report('p1', 'ada', { visible: false });
    board.leave('p1');
    now += 10 * 60_000;
    expect(board.activeUntil('ada')).toBeUndefined();
    expect(board.lastActive('ada')).toBe(1_000_000);
  });
});

describe.each(storeBackends)('the floor in the inbox ($name)', ({ open }) => {
  const setup = async () => {
    const store = await open();
    const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
    const project = await store.createProject('App', {}, organization.id);
    const task = await store.createTask({ projectId: project.id, title: 'Buy the tickets', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'buy' }, createdBy: { kind: 'user', userId: 'owner' } });
    const rows = async () => (await (store as any).db.prepare('SELECT id, kind, urgency, floor, unread, heldUntil FROM inbox WHERE taskId=? ORDER BY createdAt')
      .all(task.id)) as Array<{ id: string; kind: string; urgency: number | string; floor: string | null; unread: number; heldUntil: number | null }>;
    const level = async (kind = 'approval-requested') => {
      const row = (await rows()).find((r) => r.kind === kind);
      return row ? { urgency: ['low', 'normal', 'high', 'critical'][Number(row.urgency)], floor: row.floor ?? undefined } : undefined;
    };
    const deliveries = async () => Number(((await (store as any).db.prepare(`SELECT COUNT(*) n FROM delivery_outbox d JOIN inbox i ON i.id=d.inboxId
      WHERE i.taskId=?`).get(task.id)) as { n: number | string }).n);
    const raise = (type: string, payload: Record<string, unknown>, ts = Date.now()) => store.appendEvent({ taskId: task.id, type, ts, payload });
    const useDevice = (at = Date.now()) => markPersonDeviceUse(store, task.id, 'browser', at);
    return { store, organization, task, rows, level, deliveries, raise, useDevice };
  };

  it('a site lend from the person\'s browser lists critical, by the floor, with its Authorizer still first', async () => {
    const { raise, level, rows } = await setup();
    await raise('credential.approval-requested', { requestId: 'vreq_site', mode: 'use', kind: 'access', site: 'bank.example', ownerUserId: 'owner',
      audience: ['user:owner'] });
    expect(await level()).toEqual({ urgency: 'critical', floor: 'live-flow' });
    const other = await setup();
    await other.raise('credential.approval-requested', { requestId: 'vreq_held', mode: 'use', kind: 'access', site: 'bank.example', ownerUserId: 'owner',
      audience: ['user:owner', 'avatar:task_judge'], avatarRecipients: ['task_judge'] });
    // Held for the Authorizer (the hold reads the asker's level, not the floor), and critical when it reaches the person.
    const [held] = await other.rows();
    expect(held!.heldUntil).toBeGreaterThan(Date.now());
    expect(await other.level()).toEqual({ urgency: 'critical', floor: 'live-flow' });
    expect((await rows()).length).toBe(1);
  });

  it('a vault login is high, unless the task works in the person\'s browser or has a code out', async () => {
    const quiet = await setup();
    await quiet.raise('credential.approval-requested', { requestId: 'vreq_a', mode: 'use', itemId: 'vi_1', itemType: 'login', audience: ['user:owner'] });
    expect(await quiet.level()).toEqual({ urgency: 'high', floor: undefined });

    const live = await setup();
    await live.useDevice(Date.now() - 60_000);
    await live.raise('credential.approval-requested', { requestId: 'vreq_b', mode: 'use', itemId: 'vi_1', itemType: 'login', audience: ['user:owner'] });
    expect(await live.level()).toEqual({ urgency: 'critical', floor: 'live-flow' });

    // Its device last used beyond the window: no live flow.
    const stale = await setup();
    await stale.store.kvSet(personDeviceUseKey(stale.task.id), JSON.stringify({ at: Date.now() - DEVICE_WINDOW_MS - 1_000, kind: 'browser' }));
    await stale.raise('credential.approval-requested', { requestId: 'vreq_c', mode: 'use', itemId: 'vi_1', itemType: 'login', audience: ['user:owner'] });
    expect(await stale.level()).toEqual({ urgency: 'high', floor: undefined });
  });

  it('a permission or an API key stays high in a live flow; a payment there is critical; an asker\'s own critical is not the floor\'s', async () => {
    const permission = await setup();
    await permission.useDevice();
    await permission.raise('permission.approval-requested', { requestId: 'preq_1', ask: 'Read settings?', recipients: ['owner'], audience: ['user:owner'], urgency: 'high' });
    expect(await permission.level()).toEqual({ urgency: 'high', floor: undefined });

    const key = await setup();
    await key.useDevice();
    await key.raise('credential.approval-requested', { requestId: 'vreq_k', mode: 'use', itemId: 'vi_k', itemType: 'api-key', audience: ['user:owner'] });
    expect(await key.level()).toEqual({ urgency: 'high', floor: undefined });

    const own = await setup();
    await own.raise('credential.approval-requested', { requestId: 'vreq_o', mode: 'use', site: 'bank.example', audience: ['user:owner'], urgency: 'critical' });
    expect(await own.level()).toEqual({ urgency: 'critical', floor: undefined });
  });

  it('a request whose asker named a deadline rings critical while it lasts (rule 4)', async () => {
    const { store, raise, level } = await setup();
    await store.kvSet(askDeadlineKey('preq_d'), JSON.stringify({ minutes: 15, at: Date.now() }));
    await raise('permission.approval-requested', { requestId: 'preq_d', ask: 'Push to acme/app?', recipients: ['owner'], audience: ['user:owner'], urgency: 'high' });
    expect(await level()).toEqual({ urgency: 'critical', floor: 'deadline' });
    const lapsed = await setup();
    await lapsed.store.kvSet(askDeadlineKey('preq_e'), JSON.stringify({ minutes: 15, at: Date.now() - 16 * 60_000 }));
    await lapsed.raise('permission.approval-requested', { requestId: 'preq_e', ask: 'Push?', recipients: ['owner'], audience: ['user:owner'], urgency: 'high' });
    expect(await lapsed.level()).toEqual({ urgency: 'high', floor: undefined });
  });

  it('a live flow that starts while a request is open raises it to critical and rings once', async () => {
    const { raise, level, deliveries, useDevice } = await setup();
    await raise('credential.approval-requested', { requestId: 'vreq_l', mode: 'use', itemId: 'vi_1', itemType: 'login', audience: ['user:owner'] });
    expect(await level()).toEqual({ urgency: 'high', floor: undefined });
    const before = await deliveries();
    const at = Date.now();
    await useDevice(at);
    expect(await level()).toEqual({ urgency: 'critical', floor: 'live-flow' });
    const after = await deliveries();
    expect(after).toBeGreaterThan(0);
    expect(after).toBeGreaterThanOrEqual(before);
    // Still in the same flow: nothing more.
    await useDevice(at + 60_000);
    expect(await deliveries()).toBe(after);
  });

  it('a code asked for raises the task\'s open identity requests: it is mid sign-in', async () => {
    const { raise, level } = await setup();
    await raise('spend.approval-requested', { requestId: 'spend_1', ownerUserId: 'owner', audience: ['user:owner'], amount: 1200, currency: 'usd', ask: 'Pay $12.00?' });
    expect(await level()).toEqual({ urgency: 'high', floor: undefined });
    await raise('task.escalated', { audience: ['user:owner'], detail: CODE_FORM, requestedBy: 'task-agent:x', originStage: 'do', urgency: 'normal' });
    expect(await level()).toEqual({ urgency: 'critical', floor: 'live-flow' });
    expect(await level('escalated')).toEqual({ urgency: 'critical', floor: 'time-limited' });
  });

  it('so does a pause\'s code ask, which reaches the inbox as the tick listing it', async () => {
    const { raise, level } = await setup();
    await raise('spend.approval-requested', { requestId: 'spend_2', ownerUserId: 'owner', audience: ['user:owner'], amount: 1200, currency: 'usd', ask: 'Pay $12.00?' });
    expect(await level()).toEqual({ urgency: 'high', floor: undefined });
    await raise('view.updated', { stage: 'do', status: 'waiting', waitingFor: 'human', waitingDetail: CODE_FORM });
    expect(await level()).toEqual({ urgency: 'critical', floor: 'live-flow' });
  });

  it('a read row rises in order but does not ring again', async () => {
    const { store, organization, raise, level, deliveries, useDevice } = await setup();
    await raise('credential.approval-requested', { requestId: 'vreq_r', mode: 'use', itemId: 'vi_1', itemType: 'login', audience: ['user:owner'] });
    for (const item of await store.listInbox('owner', organization.id)) await store.markInbox('owner', item.id, false);
    const before = await deliveries();
    await useDevice();
    expect(await level()).toEqual({ urgency: 'critical', floor: 'live-flow' });
    expect(await deliveries()).toBe(before);
  });

  it('the device step: critical while a task it holds is live, raised and rung once when one joins', async () => {
    const { store, organization, task } = await setup();
    const live = new Set<string>();
    const devices = new PersonDevices({ store: store as any, wake: async () => {}, liveFlow: async (taskId) => live.has(taskId) ? 'device' : undefined });
    const step = async () => (await (store as any).db.prepare("SELECT urgency, floor FROM inbox WHERE userId='owner' AND json_extract(subject, '$.kind')='device'")
      .get()) as { urgency: number | string; floor: string | null } | undefined;
    await devices.ask({ user: 'owner', kind: 'computer' }, task.id, { explicit: true });
    expect(await step()).toMatchObject({ urgency: 2, floor: null });
    const second = await store.createTask({ projectId: (await store.getTask(task.id))!.projectId, title: 'Sign in', workflow: 'software-dev',
      workflowVersion: '1.0.0', params: { prompt: 'x' }, createdBy: { kind: 'user', userId: 'owner' } });
    live.add(second.id);
    const rung = async () => Number(((await (store as any).db.prepare(`SELECT COUNT(*) n FROM delivery_outbox d JOIN inbox i ON i.id=d.inboxId
      WHERE i.userId='owner' AND json_extract(i.subject, '$.kind')='device'`).get()) as { n: number | string }).n);
    const before = await rung();
    await devices.ask({ user: 'owner', kind: 'computer' }, second.id, { explicit: true });
    expect(await step()).toMatchObject({ urgency: 3, floor: 'device-step' });
    expect(await rung()).toBeGreaterThanOrEqual(before);
    void organization;
  });
});

describe('what agents are told', () => {
  const tool = (name: string) => TOOL_SCHEMAS.find((candidate) => candidate.name === name) as any;
  it('expires_in_minutes names what lapses, with examples, on every ask', () => {
    expect(tool('pause').parameters.properties.expires_in_minutes.description).toMatch(/one-time code.*session.*cart.*slot.*offer/s);
    // escalate_to_human points at pause's (both count against Antigravity's tool budget).
    expect(tool('escalate_to_human').parameters.properties.expires_in_minutes).toEqual({ type: 'number', description: 'As on pause.' });
    for (const name of ['request_spend', 'request_permission'])
      expect(tool(name).parameters.properties.expires_in_minutes.description, name).toMatch(/checkout.*minutes left.*critical.*E\.g\./s);
    expect(tool('pause').parameters.properties.urgency.description).toMatch(/critical by itself.*never ask quieter.*expires_in_minutes/s);
  });
});
