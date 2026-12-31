import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { PersonDevices, deletePersonDeviceData } from '../src/platform/person-devices.js';
import { deleteBrowserConnectionData } from '../src/platform/browser-connections.js';
import { openRelayRequest, relayRequest } from '../src/platform/relays.js';
import { matchAccounts } from '../src/cli/config.js';
import { relayDevice } from '../src/gateway/relay-hub.js';
import { storeBackends } from './helpers/store-backends.js';
import {
  DEVICE_ASIDE_MS, DEVICE_KINDS, DEVICE_STEP_AFTER_MS, DEVICE_WAIT_KEPT_MS, accountSelector, capabilityVersion, cliVersionOfRelay, deviceMeanwhileText, deviceStepShowAt, deviceStepText,
  endedBlocked, parseRelayVersion, relayCommand, satisfies, versionAtLeast,
  type DeviceCause, type DeviceKind, type DeviceSeen,
} from '../src/domain/person-devices.js';

/** A waiter as #1645 wrote it (`person-browser:waiting:<owner>:<task>` = ms), before the one mechanism. */
const markWaiting = (store: { kvSet(k: string, v: string): Promise<void> }, owner: string, taskId: string) =>
  store.kvSet(`person-browser:waiting:${owner}:${taskId}`, String(Date.now()));

/**
 * The one mechanism that resumes work waiting on a person's device (wiki
 * features/person-devices; owner, 2026-12-20: "every instance of relay,
 * browser extension stuff that breaks when the computer is offline … continues
 * smoothly once the computer is back online"). A refusal writes a waiter; the
 * device's hello wakes it once — the right account only, a new enough version
 * only — and it survives a restart: no wait lives only in memory.
 */
const stores: Store[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close?.();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function fixture(open?: () => Promise<Store>) {
  const store = await (open ?? (() => Store.create(':memory:')))();
  stores.push(store);
  store.connectUserNames(async () => [{ id: 'ada', name: 'Ada', email: 'ada@example.com' }, { id: 'nisada', name: 'Niṣāda', email: 'nisada@example.com' }] as any);
  const project = await store.createProject(`Devices ${Math.random().toString(36).slice(2, 8)}`);
  const task = async (status = 'active') => {
    const created = await store.createTask({ projectId: project.id, title: 'Needs a device', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
    await store.saveView(created.id, { taskId: created.id, title: 'x', workflow: 'just-do', stage: 'do', status, messages: [], actions: [], state: {}, updatedAt: 1 } as any);
    return created;
  };
  const woke: Array<{ taskId: string; text: string }> = [];
  const online: Record<string, DeviceSeen[]> = {};
  const devices = (now?: () => number) => {
    const made = new PersonDevices({ store, wake: async (taskId, text) => { woke.push({ taskId, text }); }, ...(now ? { now } : {}) });
    for (const kind of ['browser', 'computer', 'computer-browser'] as DeviceKind[]) made.setPresence(kind, (user) => (online[`${user}:${kind}`] ?? []));
    return made;
  };
  const connect = (device: DeviceSeen) => { (online[`${device.user}:${device.kind}`] ??= []).push(device); return device; };
  return { store, project, task, woke, devices, connect, online };
}

const chrome = (user: string, version = '1.3.0'): DeviceSeen => ({ user, kind: 'browser', version, label: 'Chrome on macOS' });

describe('versions', () => {
  it('compare by their numbers; an unknown one is older than any floor', () => {
    expect(versionAtLeast('1.10.0', '1.9.2')).toBe(true);
    expect(versionAtLeast('1.3.0', '1.3.0')).toBe(true);
    expect(versionAtLeast('1.2.9', '1.3.0')).toBe(false);
    expect(versionAtLeast('', '1.3.0')).toBe(false);
    expect(versionAtLeast('', undefined)).toBe(true);
    expect(versionAtLeast('v2', '1.3.0')).toBe(true);
  });
  it('the refusal’s ending: woken by itself, how to wait, never ask in a message', () => {
    expect(deviceMeanwhileText('browser')).toMatch(/wakes this task the moment it is back: to wait for it, pause/);
    expect(deviceMeanwhileText('browser')).toMatch(/Don’t ask them in a message/);
    expect(deviceMeanwhileText('browser')).toContain('person_browser {action: "ask_person"');
    expect(deviceMeanwhileText('computer')).toContain('use_person_computer {ask: "person"}');
    expect(deviceMeanwhileText('computer')).toMatch(/this task’s own connection/);
  });
});

describe('a person’s device comes back', () => {
  it('wakes every task waiting on it once, saying what came back', async () => {
    const f = await fixture();
    const devices = f.devices();
    const [one, two] = [await f.task(), await f.task()];
    await devices.wait({ user: 'ada', kind: 'browser', feature: 'person_browser' }, one.id);
    await devices.wait({ user: 'ada', kind: 'browser' }, two.id);
    expect((await devices.waitingFor(one.id)).map((row) => row.kind)).toEqual(['browser']);
    expect(await devices.online(f.connect(chrome('ada')))).toBe(2);
    expect(f.woke.map((w) => w.taskId).sort()).toEqual([one.id, two.id].sort());
    expect(f.woke[0]!.text).toMatch(/^Ada’s browser \(Chrome on macOS\) is connected to tavya again.*Continue the work that needed it\.$/);
    // Taken: a second hello wakes nobody.
    expect(await devices.online(chrome('ada'))).toBe(0);
    expect(f.woke).toHaveLength(2);
    expect(await devices.waitingFor(one.id)).toEqual([]);
  });

  it('two devices connecting at once (two browsers, two apps of a deploy drain) wake a task once', async () => {
    const f = await fixture();
    const [a, b] = [f.devices(), f.devices()];
    const task = await f.task();
    await a.wait({ user: 'ada', kind: 'browser' }, task.id);
    await Promise.all([a.online(chrome('ada')), b.online(chrome('ada')), a.sweep(), b.online(chrome('ada'))]);
    expect(f.woke.filter((w) => w.taskId === task.id)).toHaveLength(1);
  });

  it('another account’s device never wakes this person’s waiters, nor another kind', async () => {
    const f = await fixture();
    const devices = f.devices();
    const task = await f.task();
    await devices.wait({ user: 'nisada', kind: 'browser' }, task.id);
    // The owner's main account signed in instead of Niṣāda's: nothing happens.
    expect(await devices.online(f.connect(chrome('ada')))).toBe(0);
    // Niṣāda's relay is not her browser.
    expect(await devices.online(f.connect({ user: 'nisada', kind: 'computer', version: '1.5.0' }))).toBe(0);
    expect(f.woke).toEqual([]);
    expect(await devices.online(f.connect(chrome('nisada')))).toBe(1);
    expect(f.woke[0]!.text).toMatch(/^Niṣāda’s browser/);
  });

  it('too old for what needs it: the task hears so once and keeps waiting; an updated one wakes it', async () => {
    const f = await fixture();
    const devices = f.devices();
    const task = await f.task();
    await devices.wait({ user: 'ada', kind: 'browser', minVersion: '1.3.0', feature: 'blind fill' }, task.id);
    expect(await devices.online(chrome('ada', '1.2.0'))).toBe(0);
    expect(await devices.online(chrome('ada', '1.2.0'))).toBe(0);
    expect(f.woke).toHaveLength(1);
    expect(f.woke[0]!.text).toMatch(/its tavya extension is 1\.2\.0; this needs 1\.3\.0 or later.*keeps waiting/);
    expect(await devices.waitingFor(task.id)).toHaveLength(1);
    expect(await devices.online(chrome('ada', '1.3.1'))).toBe(1);
    expect(f.woke.at(-1)!.text).toMatch(/is connected to tavya again/);
  });

  it('a device that connected between the check and the waiter: the caller hears it is online, and no waiter is left', async () => {
    const f = await fixture();
    const devices = f.devices();
    const task = await f.task();
    f.connect(chrome('ada'));
    expect(await devices.wait({ user: 'ada', kind: 'browser' }, task.id)).toMatchObject({ online: { user: 'ada', version: '1.3.0' } });
    expect(await devices.waitingFor(task.id)).toEqual([]);
    // Too old does not count as online.
    expect(await devices.wait({ user: 'ada', kind: 'browser', minVersion: '2.0.0' }, task.id)).toEqual({});
  });

  it('survives a restart: a waiter written before it is woken by the next process’s hello', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'person-devices-'));
    dirs.push(home);
    const file = path.join(home, 'karmax.db');
    const before = await fixture(() => Store.create(file));
    const task = await before.task();
    await before.devices().wait({ user: 'ada', kind: 'computer', feature: 'use_person_computer' }, task.id);
    await before.store.close?.();
    stores.splice(stores.indexOf(before.store), 1);

    const after = await fixture(() => Store.create(file));
    const devices = after.devices();
    expect(await devices.waitingFor(task.id)).toHaveLength(1);
    expect(await devices.online(after.connect({ user: 'ada', kind: 'computer', version: '1.5.0', label: 'Ada’s MacBook' }))).toBe(1);
    expect(after.woke).toEqual([{ taskId: task.id, text: expect.stringMatching(/^Ada’s computer \(Ada’s MacBook\) is connected to tavya again/) }]);
  });

  it('the sweep wakes waiters whose device is online (its hello reached the other app), drops ended tasks’, and gives up after 7 days', async () => {
    let now = Date.now();
    const f = await fixture();
    const devices = f.devices(() => now);
    const [online, ended, old] = [await f.task(), await f.task(), await f.task()];
    await devices.wait({ user: 'ada', kind: 'browser' }, online.id);
    await devices.wait({ user: 'nisada', kind: 'browser' }, ended.id);
    await f.store.saveView(ended.id, { taskId: ended.id, title: 'x', workflow: 'just-do', stage: 'do', status: 'cancelled', messages: [], actions: [], state: {}, updatedAt: 2 } as any);
    now -= DEVICE_WAIT_KEPT_MS + 60_000;
    await devices.wait({ user: 'nisada', kind: 'computer' }, old.id);
    now = Date.now();
    f.connect(chrome('ada'));
    expect(await devices.sweep()).toEqual({ woken: 1, dropped: 1, gaveUp: 1 });
    expect(f.woke.map((w) => w.taskId).sort()).toEqual([online.id, old.id].sort());
    expect(f.woke.find((w) => w.taskId === old.id)!.text).toMatch(/has not come back since .*tavya stopped waiting for it/);
    expect(await devices.sweep()).toEqual({ woken: 0, dropped: 0, gaveUp: 0 });
  });

  it('an ended task is never woken, also by a hello', async () => {
    const f = await fixture();
    const devices = f.devices();
    const task = await f.task();
    await devices.wait({ user: 'ada', kind: 'browser' }, task.id);
    await f.store.saveView(task.id, { taskId: task.id, title: 'x', workflow: 'just-do', stage: 'do', status: 'done', messages: [], actions: [], state: {}, updatedAt: 2 } as any);
    expect(await devices.online(chrome('ada'))).toBe(0);
    expect(f.woke).toEqual([]);
  });

  it('#1645’s browser waiters, written before this, are woken the same way', async () => {
    const f = await fixture();
    const task = await f.task();
    await markWaiting(f.store, 'ada', task.id);
    expect(await f.devices().online(chrome('ada'))).toBe(1);
    expect(await f.store.kvGet(`person-browser:waiting:ada:${task.id}`)).toBeUndefined();
  });

  it('remembers when each device was last connected', async () => {
    const f = await fixture();
    const devices = f.devices();
    await devices.online(chrome('ada'));
    await devices.offline(chrome('ada'), 1_000);
    expect(await devices.lastSeen('ada', 'browser')).toEqual({ at: 1_000, version: '1.3.0', label: 'Chrome on macOS' });
  });

  it('account erasure deletes every row of the person’s, and no one else’s', async () => {
    const f = await fixture();
    const devices = f.devices();
    const [mine, theirs] = [await f.task(), await f.task()];
    await devices.wait({ user: 'ada', kind: 'browser' }, mine.id);
    await devices.wait({ user: 'ada', kind: 'computer' }, mine.id);
    await devices.wait({ user: 'nisada', kind: 'browser' }, theirs.id);
    await markWaiting(f.store, 'ada', mine.id);
    await devices.online(chrome('nobody'));
    await devices.offline(chrome('ada'));
    await deleteBrowserConnectionData(f.store, 'ada');
    const left = (await f.store.kvEntries('person-')).map((row) => row.key);
    expect(left.filter((key) => /:ada:|:ada$/.test(key))).toEqual([]);
    expect(left).toContain(`person-device:wait:nisada:browser:${theirs.id}`);
    expect(await devices.waitingFor(mine.id)).toEqual([]);
    await deletePersonDeviceData(f.store, 'nisada');
    expect(await devices.waitingFor(theirs.id)).toEqual([]);
  });
});

/** KarmaxApi.deviceNotice: the wake goes through the durable queue of kept messages, never a signal that can be lost. */
describe('waking a task for its device', () => {
  async function api(stage: string, actions: unknown[]) {
    const store = await Store.create(':memory:');
    stores.push(store);
    await store.claimPersonalOrganization('owner');
    const project = await store.createProject('Wake');
    const authorization = await AuthorizationService.create(store);
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    const signals: unknown[][] = [];
    let fail = 0;
    const client = { workflow: { getHandle: () => ({
      signal: async (...args: unknown[]) => { if (fail-- > 0) throw new Error('engine unavailable'); signals.push(args); }, query: async () => undefined }),
    start: async () => ({}) } } as any;
    const bus = new KarmaxBus();
    store.onEventRecorded((event) => bus.emit(event));
    const karmax = new KarmaxApi({ store, client, taskQueue: 'test', tokens: new TokenAuthority(store), authorization, bus });
    const task = await store.createTask({ projectId: project.id, title: 'Wait', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: 'start', 'agent:do': { provider: 'mock' } } });
    const view = (over: Record<string, unknown> = {}) => ({ taskId: task.id, title: 'Wait', workflow: 'software-dev', stage, status: 'waiting',
      messages: [{ id: 'm0', role: 'user', text: 'start', ts: 1 }], actions, state: {}, updatedAt: 1,
      participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 0 }], ...over }) as any;
    await store.saveView(task.id, view());
    const followUps = () => signals.filter(([name]) => name === 'followUp').map(([, message]) => message as { id: string; text: string });
    const settled = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };
    return { store, karmax, task, view, followUps, settled, failNext: (n: number) => { fail = n; } };
  }
  const DO = [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }];

  it('a waiting task in Do is woken with tavya’s own notice', async () => {
    const f = await api('do', DO);
    await f.karmax.deviceNotice(f.task.id, 'Ada’s browser is connected to tavya again.');
    await f.settled();
    expect(f.followUps()).toEqual([expect.objectContaining({ text: 'Ada’s browser is connected to tavya again.', id: expect.stringMatching(/^n/) })]);
    expect(await f.store.kvGet(`pending-messages:${f.task.id}`)).toBeUndefined();
  });

  it('a failed signal keeps it, and it is delivered on the next view change (or the next boot)', async () => {
    const f = await api('do', DO);
    f.failNext(1);
    await f.karmax.deviceNotice(f.task.id, 'back');
    await f.settled();
    expect(f.followUps()).toEqual([]);
    expect(await f.store.kvGet(`pending-messages:${f.task.id}`)).toContain('back');
    await f.karmax.flushPendingMessages(f.task.id);
    await f.settled();
    expect(f.followUps().map((m) => m.text)).toEqual(['back']);
  });

  it('a task that takes no message now (its computer starting) gets it as soon as it does', async () => {
    const f = await api('setup', [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }]);
    await f.karmax.deviceNotice(f.task.id, 'back');
    await f.settled();
    expect(f.followUps()).toEqual([]);
    await f.store.saveView(f.task.id, f.view({ stage: 'do', actions: DO, updatedAt: 2 }));
    await f.karmax.flushPendingMessages(f.task.id);
    await f.settled();
    expect(f.followUps().map((m) => m.text)).toEqual(['back']);
  });

  it('work in Review is not pulled back (a note for its next turn); an ended task hears nothing', async () => {
    const f = await api('review', DO);
    await f.karmax.deviceNotice(f.task.id, 'back');
    await f.settled();
    expect(f.followUps()).toEqual([]);
    expect(await f.store.kvGet(`pending-messages:${f.task.id}`)).toBeUndefined();
    await f.store.saveView(f.task.id, f.view({ stage: 'do', status: 'done', updatedAt: 3 }));
    await f.karmax.deviceNotice(f.task.id, 'back again');
    await f.settled();
    expect(f.followUps()).toEqual([]);
    expect(await f.store.kvGet(`pending-messages:${f.task.id}`)).toBeUndefined();
  });
});


// ── the person's one step (wiki features/person-devices § The ask) ──

describe('a wake that fails is never lost (CEO, 2026-12-20)', () => {
  it('the claimed waiter is put back, and the next sweep wakes it', async () => {
    const f = await fixture();
    let fail = 1;
    const devices = new PersonDevices({ store: f.store, wake: async (taskId, text) => { if (fail-- > 0) throw new Error('queue unavailable'); f.woke.push({ taskId, text }); } });
    devices.setPresence('browser', (user) => f.online[`${user}:browser`] ?? []);
    const task = await f.task();
    await devices.wait({ user: 'ada', kind: 'browser' }, task.id);
    expect(await devices.online(f.connect(chrome('ada')))).toBe(0);
    expect((await devices.waitingFor(task.id)).map((row) => row.user)).toEqual(['ada']);
    expect(await devices.sweep()).toMatchObject({ woken: 1 });
    expect(f.woke.map((w) => w.taskId)).toEqual([task.id]);
    expect(await devices.waitingFor(task.id)).toEqual([]);
  });
});

describe.each(storeBackends)('one step per person and device kind, shared by every task waiting on it ($name)', ({ open }) => {
  it('never set up: shown at once, one row and one ring for two tasks; it ticks itself and wakes both', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const rings: boolean[] = [];
    const sync = f.store.syncDeviceInbox.bind(f.store);
    f.store.syncDeviceInbox = async (...args) => { const fresh = await sync(...args); if (args[2]) rings.push(fresh); return fresh; };
    const [one, two] = [await f.task(), await f.task()];
    const first = await devices.ask({ user: 'ada', kind: 'browser', why: 'Their shop account' }, one.id);
    expect(first).toMatchObject({ status: 'asked', ask: { cause: 'never', title: 'Install the tavya extension' } });
    expect(first.text).toMatch(/^Asked Ada: “Install the tavya extension”/);
    expect(first.text).not.toMatch(/ask them in a message|tell them in a message:? (?!copy)/);
    const second = await devices.ask({ user: 'ada', kind: 'browser' }, two.id, { explicit: true });
    expect(second.text).toMatch(/^Ada already has “Install the tavya extension”/);
    expect(rings).toEqual([true, false]);
    const rows = (await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device');
    expect(rows).toHaveLength(1);
    expect((rows[0]!.subject as any).tasks.map((t: any) => t.id)).toEqual([one.id, two.id]);
    expect((rows[0]!.subject as any).how).toContain('/download#in-your-browser');
    // Each task's wait says what it waits on (a turn that ends on it parks).
    expect((await devices.asksFor(one.id)).map((a) => a.ask.title)).toEqual(['Install the tavya extension']);
    // Installed and signed in: the step ticks, its row goes, both tasks wake, once.
    expect(await devices.online(f.connect(chrome('ada')))).toBe(2);
    expect(await devices.openAsk('ada', 'browser')).toBeUndefined();
    expect((await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device')).toEqual([]);
    expect(await devices.asksFor(one.id)).toEqual([]);
    expect(f.woke.map((w) => w.taskId).sort()).toEqual([one.id, two.id].sort());
  });

  it('another account’s device never ticks it; already online answers “repeat your call”, with no step', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const task = await f.task();
    await devices.ask({ user: 'nisada', kind: 'browser' }, task.id, { explicit: true });
    await devices.online(f.connect(chrome('ada')));
    expect(await devices.openAsk('nisada', 'browser')).toBeDefined();
    expect(f.woke).toEqual([]);
    const other = await f.task();
    f.connect(chrome('nisada'));
    expect(await devices.ask({ user: 'nisada', kind: 'browser' }, other.id, { explicit: true })).toMatchObject({ status: 'online', text: expect.stringMatching(/Repeat your call\.$/) });
  });

  it('a drop that heals inside the threshold shows nothing and pings no one; still away past it, one ring', async () => {
    const f = await fixture(open);
    let now = 1_000_000;
    const devices = f.devices(() => now);
    await devices.offline(chrome('ada'), now - 60_000);
    const task = await f.task();
    // Not asked by the agent (tavya's own ask): the threshold holds.
    const asked = await devices.ask({ user: 'ada', kind: 'browser' }, task.id);
    expect(asked).toMatchObject({ status: 'asked', ask: { cause: 'dropped', title: 'Open Chrome', showAt: now - 60_000 + DEVICE_STEP_AFTER_MS } });
    expect(asked.text).toMatch(/only if it is still offline at/);
    const rows = async () => (await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device');
    now += 2 * 60_000;
    expect(await devices.sweepAsks()).toEqual({ shown: 0, closed: 0 });
    expect(await rows()).toEqual([]);
    // Past the threshold, still away: shown once (a second sweep shows nothing new).
    now += 3 * 60_000;
    expect((await devices.sweepAsks()).shown).toBe(1);
    expect((await devices.sweepAsks()).shown).toBe(0);
    expect(await rows()).toHaveLength(1);

    // Another person's drop comes back inside it: never shown, the task just woken.
    const quick = await f.task();
    await devices.offline(chrome('nisada'), now - 30_000);
    await devices.ask({ user: 'nisada', kind: 'browser' }, quick.id);
    now += 60_000;
    await devices.online(f.connect(chrome('nisada')));
    now += 10 * 60_000;
    await devices.sweepAsks();
    expect((await f.store.listInbox('nisada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device')).toEqual([]);
    expect(f.woke.map((w) => w.taskId)).toEqual([quick.id]);
  });

  it('too old: “Update”; a hello of the old version does not tick it, the new one does', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    f.connect(chrome('ada', '1.2.0'));
    const task = await f.task();
    const asked = await devices.ask({ user: 'ada', kind: 'browser', minVersion: '1.3.0', feature: 'blind fill' }, task.id);
    // A copy that does not say it is the store's (none released before 2026-12-31 does) never updates: the step moves it there.
    expect(asked).toMatchObject({ status: 'asked', ask: { cause: 'too-old', title: 'Update the tavya extension from the Chrome Web Store', minVersion: '1.3.0' } });
    await devices.online(chrome('ada', '1.2.0'));
    expect(await devices.openAsk('ada', 'browser')).toBeDefined();
    expect(await devices.online(chrome('ada', '1.3.1'))).toBe(1);
    expect(await devices.openAsk('ada', 'browser')).toBeUndefined();
  });

  it('tavya’s browser too old (#1573): “Update”, never “Open”; what it must say it can ticks it, from either program, and nothing less', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const cli = (version: string, capabilities: string[]): DeviceSeen => ({ user: 'ada', kind: 'computer-browser', version, app: 'cli', capabilities });
    f.connect(cli('1.11.1', ['credentials', 'files']));
    const task = await f.task();
    const asked = await devices.ask({ user: 'ada', kind: 'computer-browser', minVersion: '1.13.0', capabilities: ['transfers'] }, task.id, { explicit: true });
    expect(asked).toMatchObject({ status: 'asked', ask: { cause: 'too-old', title: 'Update the tavya CLI', capabilities: ['transfers'] } });
    expect(asked.text).toMatch(/once the update connects/);
    expect(asked.text).not.toMatch(/the moment it is back/);
    // The same old one again ticks nothing; a newer number without the capability neither.
    await devices.online(cli('1.11.1', ['credentials', 'files']));
    await devices.online(cli('1.12.0', ['credentials', 'files']));
    expect(await devices.openAsk('ada', 'computer-browser')).toBeDefined();
    // The desktop app that takes large files (its own 1.5.0) ticks it: the capability decides, not the CLI's number.
    expect(await devices.online({ user: 'ada', kind: 'computer-browser', version: '1.5.0', app: 'desktop', capabilities: ['credentials', 'files', 'transfers'] })).toBe(1);
    expect(await devices.openAsk('ada', 'computer-browser')).toBeUndefined();
  });

  it('a step an earlier release showed as “Open tavya’s browser” for a browser too old rewords itself in place, unrung, and still ticks only with the update', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const rings: boolean[] = [];
    const sync = f.store.syncDeviceInbox.bind(f.store);
    f.store.syncDeviceInbox = async (...args) => { const fresh = await sync(...args); if (args[2]) rings.push(fresh); return fresh; };
    f.connect({ user: 'ada', kind: 'computer-browser', version: '1.11.1', app: 'cli', capabilities: ['credentials', 'files'] });
    await devices.offline({ user: 'ada', kind: 'computer', version: '1.11.1', app: 'cli' });
    const task = await f.task();
    // As #1573's ask left it: the waiter by version only, and the step shown with the old words.
    const waiter = { at: Date.now(), lastAt: Date.now(), minVersion: '1.13.0', feature: 'upload_file', cause: 'too-old' };
    await f.store.kvSet(`person-device:wait:ada:computer-browser:${task.id}`, JSON.stringify(waiter));
    await f.store.kvSet(`person-device:task:${task.id}:ada:computer-browser`, '1');
    const old = { id: 'dev_old', cause: 'too-old', title: 'Open tavya’s browser on your computer', minVersion: '1.13.0', organizationId: 'org_personal',
      openedAt: 1, showAt: 1, tasks: [{ taskId: task.id, at: 1, why: 'Update tavya for this step' }] };
    await f.store.kvSet('person-device:ask:ada:computer-browser', JSON.stringify(old));
    await f.store.kvSet(`person-device:asked:${task.id}:ada:computer-browser`, 'dev_old');
    await f.store.syncDeviceInbox('ada', 'computer-browser', { organizationId: 'org_personal', askId: 'dev_old', cause: 'too-old', title: old.title,
      how: 'In a terminal…', tasks: [{ id: task.id, title: 'x' }] }, 1);
    await f.store.kvSet('person-device:ask:ada:computer-browser', JSON.stringify({ ...old, shownAt: 1 }));
    rings.length = 0;
    const rows = async () => (await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device');
    const before = await rows();
    // After the deploy, the next sweep says it in place: the same row, the update's words, nobody rung.
    await devices.sweepAsks();
    const after = await rows();
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(after[0]!.subject).toMatchObject({ title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account ada@example.com' });
    expect((after[0]!.subject as any).how).toMatch(/^It runs 1\.11\.1; this needs 1\.13\.0 or later\./);
    expect(rings).toEqual([false]);
    expect(await devices.openAsk('ada', 'computer-browser')).toMatchObject({ title: 'Update the tavya CLI' });
    // Said once: the next sweep has nothing new to say.
    await devices.sweepAsks();
    expect(rings).toEqual([false]);
    expect((await devices.asksFor(task.id)).map((held) => held.ask.title)).toEqual(['Update the tavya CLI']);
    // The old relay again ticks nothing; the updated CLI does, and the task resumes.
    await devices.online({ user: 'ada', kind: 'computer-browser', version: '1.11.1', app: 'cli', capabilities: ['credentials', 'files'] });
    expect(await devices.openAsk('ada', 'computer-browser')).toBeDefined();
    expect(await devices.online({ user: 'ada', kind: 'computer-browser', version: '1.13.0', app: 'cli', capabilities: ['credentials', 'files', 'transfers'] })).toBe(1);
    expect(await devices.openAsk('ada', 'computer-browser')).toBeUndefined();
    expect(await rows()).toEqual([]);
  });

  it('“Not now” wakes every waiting task to carry on without it, and sticks for a day: no new step, no ring, the agents told', async () => {
    const f = await fixture(open);
    let now = 5_000_000;
    const devices = f.devices(() => now);
    const rings: boolean[] = [];
    const sync = f.store.syncDeviceInbox.bind(f.store);
    f.store.syncDeviceInbox = async (...args) => { const fresh = await sync(...args); if (args[2]) rings.push(fresh); return fresh; };
    const [one, two, three] = [await f.task(), await f.task(), await f.task()];
    for (const task of [one, two]) await devices.ask({ user: 'ada', kind: 'computer' }, task.id, { explicit: true });
    expect(rings).toEqual([true, false]);
    expect(await devices.putAside('ada', 'computer')).toBe(2);
    expect(f.woke.map((w) => w.text)).toEqual([expect.stringMatching(/^Ada said not now to “Turn on browsing through your computer”\. Carry on without their computer; tavya will not ask them again about it for a day, so do not ask/),
      expect.any(String)]);
    expect(await devices.waitingFor(one.id)).toEqual([]);
    // Any task asking again within the day: nothing opened, nobody rung, and the agent is told why.
    now += 3_600_000;
    const again = await devices.ask({ user: 'ada', kind: 'computer' }, three.id, { explicit: true });
    expect(again).toMatchObject({ status: 'aside', text: expect.stringMatching(/^Ada said not now to “Turn on browsing through your computer” at .* UTC; tavya does not ask them again before .* do not ask them/) });
    expect(await devices.openAsk('ada', 'computer')).toBeUndefined();
    expect(rings).toEqual([true, false]);
    expect((await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device')).toEqual([]);
    // …but the task still waits on the computer, and is woken if it comes back.
    expect((await devices.waitingFor(three.id)).map((w) => w.kind)).toEqual(['computer']);
    // A day later, asking opens it again (and rings once).
    now += DEVICE_ASIDE_MS;
    expect(await devices.ask({ user: 'ada', kind: 'computer' }, one.id, { explicit: true })).toMatchObject({ status: 'asked' });
    expect(rings).toEqual([true, false, true]);
    expect(await devices.online(f.connect({ user: 'ada', kind: 'computer', version: '1.5.0', app: 'cli' }))).toBe(2);
  });

  it('“Not now” ends when the device connects: a later ask may ring again', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const task = await f.task();
    await devices.ask({ user: 'ada', kind: 'browser' }, task.id, { explicit: true });
    await devices.putAside('ada', 'browser');
    expect(await devices.aside('ada', 'browser')).toBeDefined();
    await devices.online(chrome('ada'));
    expect(await devices.aside('ada', 'browser')).toBeUndefined();
  });

  it('“I did it” looks again: offline says what is missing, online ticks it and wakes the task', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const task = await f.task();
    await devices.ask({ user: 'nisada', kind: 'computer' }, task.id, { explicit: true });
    expect(await devices.check('nisada', 'computer')).toEqual({ done: false, text: expect.stringMatching(/^Not connected to tavya as Niṣāda yet\./) });
    // Signed in as another account on the same computer: still not hers.
    f.connect({ user: 'ada', kind: 'computer', version: '1.5.0' });
    expect((await devices.check('nisada', 'computer')).done).toBe(false);
    f.connect({ user: 'nisada', kind: 'computer', version: '1.5.0' });
    expect(await devices.check('nisada', 'computer')).toEqual({ done: true });
    expect(f.woke.map((w) => w.taskId)).toEqual([task.id]);
  });

  it('a turn that ends on a refusal that cannot heal by itself opens the step by itself, once; a drop does not', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const [never, dropped] = [await f.task(), await f.task()];
    await devices.wait({ user: 'ada', kind: 'browser' }, never.id);
    expect((await devices.waitingFor(never.id))[0]).toMatchObject({ cause: 'never' });
    // The activity at the turn's end has no hubs: a fresh instance reads the kept rows.
    const atTurnEnd = new PersonDevices({ store: f.store, wake: async () => { throw new Error('not from here'); } });
    expect(await atTurnEnd.askIfStuck(never.id)).toBe(true);
    expect(await atTurnEnd.askIfStuck(never.id)).toBe(false);
    expect((await atTurnEnd.asksFor(never.id)).map((a) => a.ask.title)).toEqual(['Install the tavya extension']);
    await devices.offline({ user: 'nisada', kind: 'computer', version: '1.5.0' });
    await devices.wait({ user: 'nisada', kind: 'computer' }, dropped.id);
    expect(await atTurnEnd.askIfStuck(dropped.id)).toBe(false);
    expect(await atTurnEnd.asksFor(dropped.id)).toEqual([]);
  });

  it('refused, then finished another way: the turn did not end blocked, so nobody is asked or rung', async () => {
    const f = await fixture(open);
    let now = 9_000_000;
    const devices = f.devices(() => now);
    const atTurnEnd = new PersonDevices({ store: f.store, wake: async () => { throw new Error('not from here'); }, now: () => now });
    let rang = 0;
    const sync = f.store.syncDeviceInbox.bind(f.store);
    f.store.syncDeviceInbox = async (...args) => { if (args[2]) rang++; return sync(...args); };
    const step = (taskId: string, at: number, activity: Record<string, unknown>) =>
      f.store.appendEvent({ taskId, type: 'agent.activity', ts: at, payload: { id: `a${at}`, phase: 'completed', ...activity } });
    const [carried, stuck] = [await f.task(), await f.task()];
    // No extension: refused; the agent then used its own browser (chrome-devtools) and wrote its report.
    await devices.wait({ user: 'ada', kind: 'browser' }, carried.id);
    await step(carried.id, now + 200, { kind: 'tool', title: 'mcp__karmax_control__person_browser' });
    await step(carried.id, now + 30_000, { kind: 'tool', title: 'mcp__chrome-devtools__navigate_page' });
    await step(carried.id, now + 60_000, { kind: 'tool', title: 'mcp__karmax_control__update_status' });
    expect(await atTurnEnd.askIfStuck(carried.id)).toBe(false);
    expect(await atTurnEnd.asksFor(carried.id)).toEqual([]);
    expect(await devices.openAsk('ada', 'browser')).toBeUndefined();
    expect(rang).toBe(0);
    // Refused after its last real step, then only notes and a pause: it ended blocked, so the step opens (once).
    now += 120_000;
    await step(stuck.id, now - 5_000, { kind: 'command', title: 'npm test' });
    await devices.wait({ user: 'ada', kind: 'browser' }, stuck.id);
    await step(stuck.id, now + 300, { kind: 'tool', title: 'mcp__karmax_control__person_browser' });
    await step(stuck.id, now + 20_000, { kind: 'tool', title: 'mcp__karmax_control__update_working_memory' });
    await step(stuck.id, now + 25_000, { kind: 'message', title: 'Waiting for the extension' });
    expect(await atTurnEnd.askIfStuck(stuck.id)).toBe(true);
    expect(rang).toBe(1);
    // A later refusal resets it: carried on before it, blocked after it.
    expect(endedBlocked(1_000, [{ at: 500, kind: 'command', phase: 'completed', title: 'ls' }])).toBe(true);
    expect(endedBlocked(1_000, [{ at: 5_000, kind: 'command', phase: 'completed', title: 'ls' }])).toBe(false);
    expect(endedBlocked(1_000, [{ at: 5_000, kind: 'command', phase: 'failed', title: 'ls' }])).toBe(true);
  });

  it('a task woken by an older device is not parked on the step its other tasks still wait on (A needs 1.3.0, B any)', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const nudged: string[] = [];
    const withNudge = new PersonDevices({ store: f.store, wake: async (taskId, text) => { f.woke.push({ taskId, text }); }, nudge: async (taskId) => { nudged.push(taskId); } });
    for (const kind of ['browser', 'computer'] as DeviceKind[]) withNudge.setPresence(kind, (user) => (f.online[`${user}:${kind}`] ?? []));
    const [a, b] = [await f.task(), await f.task()];
    await withNudge.ask({ user: 'ada', kind: 'browser', minVersion: '1.3.0', feature: 'blind fill' }, a.id, { explicit: true });
    await withNudge.ask({ user: 'ada', kind: 'browser' }, b.id, { explicit: true });
    // 1.2 connects: B wakes (it needs any); A hears it is too old and keeps waiting.
    expect(await withNudge.online(f.connect(chrome('ada', '1.2.0')))).toBe(1);
    expect(f.woke.map((w) => w.taskId)).toEqual([a.id, b.id]);
    expect(f.woke[0]!.text).toMatch(/too|1\.3\.0 or later/);
    // B's turn ends: it holds no step (its waiter was claimed), so it does not park; A still does.
    expect(await withNudge.asksFor(b.id)).toEqual([]);
    expect((await withNudge.asksFor(a.id)).length).toBe(1);
    expect((await withNudge.openAsk('ada', 'browser'))!.tasks.map((t) => t.taskId)).toEqual([a.id]);
    // B is refused again later and listed again without a waiter of its own (a row written by an older release):
    await f.store.kvSet(`person-device:asked:${b.id}:ada:browser`, (await withNudge.openAsk('ada', 'browser'))!.id);
    const raw = await f.store.kvGet('person-device:ask:ada:browser');
    const ask = JSON.parse(raw!);
    await f.store.kvSet('person-device:ask:ada:browser', JSON.stringify({ ...ask, tasks: [...ask.tasks, { taskId: b.id, at: 1 }] }));
    // 1.3 arrives: the step ticks, A wakes, and B — listed but with nothing to wake — is nudged to look again.
    f.online['ada:browser'] = [];
    expect(await withNudge.online(f.connect(chrome('ada', '1.3.0')))).toBe(1);
    expect(f.woke.map((w) => w.taskId)).toEqual([a.id, b.id, a.id]);
    expect(nudged).toEqual([b.id]);
    expect(await withNudge.asksFor(b.id)).toEqual([]);
    void devices;
  });

  it('a step ticking never nudges a task still waiting on a newer version than the step’s (CEO, 2026-12-20)', async () => {
    const f = await fixture(open);
    const nudged: string[] = [];
    const devices = new PersonDevices({ store: f.store, wake: async (taskId, text) => { f.woke.push({ taskId, text }); }, nudge: async (taskId) => { nudged.push(taskId); } });
    for (const kind of ['browser', 'computer'] as DeviceKind[]) devices.setPresence(kind, (user) => (f.online[`${user}:${kind}`] ?? []));
    const [a, b] = [await f.task(), await f.task()];
    await devices.ask({ user: 'ada', kind: 'browser' }, a.id, { explicit: true });
    await devices.ask({ user: 'ada', kind: 'browser' }, b.id, { explicit: true });
    // B is refused again, now needing 1.4.0: its waiter says so, the step (any version) does not.
    await devices.wait({ user: 'ada', kind: 'browser', minVersion: '1.4.0', feature: 'blind fill' }, b.id);
    expect((await devices.openAsk('ada', 'browser'))!.minVersion).toBeUndefined();
    // 1.3.0 connects: the step ticks and A wakes; B hears it is too old and is not nudged to end its turn.
    expect(await devices.online(f.connect(chrome('ada', '1.3.0')))).toBe(1);
    expect(await devices.openAsk('ada', 'browser')).toBeUndefined();
    expect(f.woke.map((w) => w.taskId).sort()).toEqual([a.id, b.id].sort());
    expect(f.woke.find((w) => w.taskId === b.id)!.text).toMatch(/1\.4\.0 or later/);
    expect(nudged).toEqual([]);
    expect((await devices.waitingFor(b.id))).toMatchObject([{ minVersion: '1.4.0' }]);
    // 1.4.0 wakes it.
    expect(await devices.online(f.connect(chrome('ada', '1.4.0')))).toBe(1);
    expect(await devices.waitingFor(b.id)).toEqual([]);
  });

  it('a waiter rewritten without the hubs (the turn-end activity) keeps the cause its refusal recorded (CEO, 2026-12-20)', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const task = await f.task();
    await devices.wait({ user: 'ada', kind: 'browser', minVersion: '1.3.0' }, task.id);
    await devices.offline({ user: 'ada', kind: 'browser', version: '1.2.0' });
    await devices.wait({ user: 'ada', kind: 'browser', minVersion: '1.3.0' }, task.id);
    const cause = (await devices.waitingFor(task.id))[0]!.cause;
    expect(cause).toBeTruthy();
    const atTurnEnd = new PersonDevices({ store: f.store, wake: async () => { throw new Error('not from here'); } });
    await atTurnEnd.wait({ user: 'ada', kind: 'browser', minVersion: '1.3.0' }, task.id);
    expect((await atTurnEnd.waitingFor(task.id))[0]!.cause).toBe(cause);
    // askIfStuck's ask() → wait() keeps it too.
    await atTurnEnd.askIfStuck(task.id);
    expect((await atTurnEnd.waitingFor(task.id))[0]!.cause).toBe(cause);
  });

  it('a waiter given up on after 7 days frees its task from the step, and a step nobody waits on closes', async () => {
    const f = await fixture(open);
    let now = 1_000_000;
    const devices = f.devices(() => now);
    const [old, fresh] = [await f.task(), await f.task()];
    await devices.ask({ user: 'ada', kind: 'browser' }, old.id, { explicit: true });
    now += DEVICE_WAIT_KEPT_MS - 60_000;
    await devices.ask({ user: 'ada', kind: 'browser' }, fresh.id, { explicit: true });
    now += 2 * 60_000;
    expect((await devices.sweep()).gaveUp).toBe(1);
    expect(await devices.asksFor(old.id)).toEqual([]);
    expect((await devices.openAsk('ada', 'browser'))!.tasks.map((t) => t.taskId)).toEqual([fresh.id]);
    const rows = async () => (await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device');
    expect((await rows())[0]!.subject).toMatchObject({ tasks: [{ id: fresh.id }] });
    now += DEVICE_WAIT_KEPT_MS;
    expect((await devices.sweep()).gaveUp).toBe(1);
    expect(await devices.openAsk('ada', 'browser')).toBeUndefined();
    expect(await rows()).toEqual([]);
  });

  it('an explicit ask is shown at once, also for a device that may come back by itself', async () => {
    const f = await fixture(open);
    const now = 2_000_000;
    const devices = f.devices(() => now);
    await devices.offline(chrome('ada'), now - 60_000);
    expect(deviceStepShowAt('dropped', { lastSeenAt: now - 60_000, explicit: true, now })).toBe(now);
    expect(deviceStepShowAt('dropped', { lastSeenAt: now - 60_000, explicit: false, now })).toBe(now - 60_000 + DEVICE_STEP_AFTER_MS);
    const task = await f.task();
    const asked = await devices.ask({ user: 'ada', kind: 'browser' }, task.id, { explicit: true });
    expect(asked).toMatchObject({ status: 'asked', ask: { cause: 'dropped', showAt: now } });
    expect((await devices.openAsk('ada', 'browser'))?.shownAt).toBe(now);
    expect(asked.text).not.toMatch(/only if it is still offline/);
    expect((await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device')).toHaveLength(1);
  });

  it('a step its person was rung for already (carried over) is shown later without ringing', async () => {
    const f = await fixture(open);
    let now = 3_000_000;
    const devices = f.devices(() => now);
    const rings: boolean[] = [];
    const sync = f.store.syncDeviceInbox.bind(f.store);
    f.store.syncDeviceInbox = async (user, kind, notice, at, options) => { if (notice) rings.push(options?.ring !== false); return sync(user, kind, notice, at, options); };
    await devices.offline({ user: 'ada', kind: 'computer', version: '1.5.0', app: 'cli' }, now - 30_000);
    const task = await f.task();
    expect(await devices.ask({ user: 'ada', kind: 'computer' }, task.id, { quiet: true })).toMatchObject({ status: 'asked', ask: { quiet: true } });
    expect(rings).toEqual([]);
    now += DEVICE_STEP_AFTER_MS;
    expect((await devices.sweepAsks()).shown).toBe(1);
    expect(rings).toEqual([false]);
  });

  it('two steps shown in the same millisecond each keep their row (unique event seq)', async () => {
    const f = await fixture(open);
    const at = 1_700_000_000_000;
    const notice = (askId: string) => ({ organizationId: 'org_personal', askId, cause: 'never', title: 'x', how: 'y', tasks: [] });
    expect(await f.store.syncDeviceInbox('ada', 'browser', notice('dev_a'), at, { ring: false })).toBe(true);
    expect(await f.store.syncDeviceInbox('ada', 'computer', notice('dev_b'), at, { ring: false })).toBe(true);
    const rows = (await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device');
    expect(rows.map((row) => (row.subject as any).device).sort()).toEqual(['browser', 'computer']);
    expect(new Set(rows.map((row) => row.eventSeq)).size).toBe(2);
    // The same step again: its row updated in place, not a second one, not a ring.
    expect(await f.store.syncDeviceInbox('ada', 'browser', { ...notice('dev_a'), title: 'z' }, at + 5, { ring: false })).toBe(false);
    expect((await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device')).toHaveLength(2);
    await f.store.syncDeviceInbox('ada', 'browser', undefined);
    expect((await f.store.listInbox('ada', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device').map((row) => (row.subject as any).device)).toEqual(['computer']);
  });

  it('survives a restart: a new process wakes the step’s tasks when the device connects', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-devices-'));
    dirs.push(dir);
    const file = path.join(dir, 'db.sqlite');
    const before = await fixture(() => Store.create(file));
    const task = await before.task();
    await before.devices().ask({ user: 'ada', kind: 'browser' }, task.id, { explicit: true });
    await before.store.close?.();
    stores.splice(stores.indexOf(before.store), 1);
    const after = await fixture(() => Store.create(file));
    const devices = after.devices();
    expect((await devices.asksFor(task.id)).length).toBe(1);
    expect(await devices.online(after.connect(chrome('ada')))).toBe(1);
    expect(after.woke.map((w) => w.taskId)).toEqual([task.id]);
  });

  it('account erasure deletes the steps too', async () => {
    const f = await fixture(open);
    const devices = f.devices();
    const task = await f.task();
    await devices.ask({ user: 'ada', kind: 'computer' }, task.id, { explicit: true });
    await deletePersonDeviceData(f.store, 'ada');
    expect((await f.store.kvEntries('person-device:')).map((row) => row.key).filter((key) => key.includes('ada'))).toEqual([]);
  });
});

describe('the exact command, with the account (owner, 2026-12-20)', () => {
  const nisada = { id: 'u_nisada', name: 'Niṣāda Pallavi', email: 'nisada@example.com' };
  const main = { id: 'u_main', name: 'Abhimanyu', email: 'abhi@example.com' };

  it('names the person’s own account by their email, which the CLI’s own matcher resolves to it alone, never by a name (CEO, 2026-12-20)', () => {
    const selector = accountSelector(nisada, [main]);
    expect(selector).toBe('nisada@example.com');
    expect(matchAccounts([main, nisada], selector)).toEqual([nisada]);
    // Another account on the computer, with the same first name and an email starting alike: a name or a prefix
    // would find it; the email finds only the person's own account, or none (then the CLI signs in as them).
    const other = { id: 'u_other', name: 'Niṣāda Other', email: 'nisada@example.com.au' };
    expect(matchAccounts([main, other], 'nisada')).toEqual([other]);
    expect(matchAccounts([main, other], selector)).toEqual([]);
    expect(matchAccounts([main, other, nisada], selector)).toEqual([nisada]);
    expect(matchAccounts([main, other], 'nisada@')).toEqual([]);
    // Case and accents still do not matter.
    expect(matchAccounts([main, nisada], 'Nisada@Example.com')).toEqual([nisada]);
    // No email (or one the shell would need quoted): the id, which the matcher takes exactly.
    expect(accountSelector({ id: 'u_x', name: 'Xavier' })).toBe('u_x');
    expect(accountSelector({ id: 'u_q', email: "o'neil@example.com" })).toBe('u_q');
    expect(matchAccounts([main, { id: 'u_x' }], 'u_x')).toEqual([{ id: 'u_x' }]);
  });

  it('puts the update first for a CLI too old or never seen', () => {
    expect(relayCommand({ selector: 'nisada', cliVersion: '1.5.0' })).toBe('tavya relay --account nisada');
    expect(relayCommand({ selector: 'nisada', cliVersion: '1.4.15' })).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada');
    expect(relayCommand({ selector: 'nisada' })).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada');
    expect(relayCommand({ selector: 'nisada', cliVersion: '1.5.0', install: true })).toBe('tavya relay --install --account nisada');
  });

  it('every step tavya writes carries the account: no bare `tavya relay`, and the extension names who to sign in as', () => {
    for (const kind of DEVICE_KINDS) for (const cause of ['never', 'too-old', 'dropped', 'away'] as DeviceCause[]) {
      const step = deviceStepText({ kind, cause, selector: 'nisada', name: 'Niṣāda', email: 'nisada@example.com', severalAccounts: true, minVersion: '1.3.0' });
      for (const command of step.how.match(/tavya relay[^`\n]*/g) ?? []) expect(command).toMatch(/--account nisada/);
      if (kind === 'computer') expect(step.command).toMatch(/tavya relay --account nisada$/);
      if (kind === 'browser' && cause !== 'too-old') expect(step.how).toContain('**Niṣāda** (nisada@example.com)');
      // A device too old is updated, whatever its kind: opening or turning it on again changes nothing (#1573).
      if (cause === 'too-old') expect(step.title, kind).toMatch(/^Update /);
      else expect(step.title, `${kind} ${cause}`).not.toMatch(/^Update /);
    }
  });

  it('tavya’s browser on the computer: its step is the exact relay command, a CLI older than 1.9.0 updated first', () => {
    const step = (cliVersion?: string, cause: DeviceCause = 'never') => deviceStepText({ kind: 'computer-browser', cause, selector: 'nisada', name: 'Niṣāda',
      ...(cliVersion ? { cliVersion } : {}) });
    expect(step('1.9.0')).toMatchObject({ title: 'Open tavya’s browser on your computer', command: 'tavya relay --account nisada' });
    expect(step('1.8.0').command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada');
    expect(step().command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada');
    expect(step('1.9.0', 'away').how).toContain('```\ntavya relay --account nisada\n```');
    // The agent is told the one call that asks for it, never to ask in a message.
    expect(deviceMeanwhileText('computer-browser')).toContain('person_browser {action: "ask_person", browser: "computer", why: "…"}');
  });

  it('tavya’s browser online but too old: the step is the update (the CLI’s exact command, the app’s menu), never "Open"', () => {
    const step = (app?: 'cli' | 'desktop', version = '1.11.1', minVersion = '1.13.0') => deviceStepText({ kind: 'computer-browser', cause: 'too-old',
      selector: 'nisada', name: 'Niṣāda', version, minVersion, ...(app ? { app } : {}), ...(app === 'cli' ? { cliVersion: version } : app === 'desktop' ? { appVersion: version } : {}) });
    // A CLI new enough to open the browser (≥ 1.9.0) but too old for the feature still gets the update in front, and a restart.
    const cli = step('cli');
    expect(cli).toMatchObject({ title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account nisada' });
    expect(cli.how).toContain('It runs 1.11.1; this needs 1.13.0 or later.');
    expect(cli.how).toContain('Stop the relay running now (Ctrl+C in its terminal)');
    expect(cli.how).toContain('```\nnpm install -g @tavya/cli@latest && tavya relay --account nisada\n```');
    expect(cli.how).not.toContain('tavya app');
    const app = step('desktop', '1.4.0', '1.5.0');
    expect(app.title).toBe('Update the tavya app');
    expect(app.command).toBeUndefined();
    expect(app.how).toContain('It runs 1.4.0; this needs 1.5.0 or later.');
    expect(app.how).toContain('**Check for updates…**');
    expect(app.how).not.toMatch(/tavya relay|npm/);
    const unknown = step(undefined);
    expect(unknown.title).toBe('Update tavya on your computer');
    expect(unknown.command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada');
    expect(unknown.how).toContain('**Check for updates…**');
  });

  it('#1573: ask_person after an upload refused a CLI 1.11.1 browser opens "Update the tavya CLI" with the command, not "Open"', async () => {
    const f = await fixture();
    const devices = f.devices();
    devices.setPresence('computer-browser', (user) => f.online[`${user}:computer-browser`] ?? []);
    f.connect({ user: 'nisada', kind: 'computer-browser', version: '1.11.1', app: 'cli' });
    const task = await f.task();
    // The refusal (olderBrowser) writes the waiter with the version the feature needs; ask_person carries it.
    await devices.wait({ user: 'nisada', kind: 'computer-browser', minVersion: '1.13.0', feature: 'upload_file' }, task.id);
    const answer = await devices.ask({ user: 'nisada', kind: 'computer-browser', minVersion: '1.13.0', feature: 'person_browser' }, task.id, { explicit: true });
    expect(answer.status).toBe('asked');
    if (answer.status !== 'asked') return;
    expect(answer.ask.cause).toBe('too-old');
    expect(answer.ask.title).toBe('Update the tavya CLI');
    expect(answer.text).toContain('“Update the tavya CLI”');
    const step = await devices.stepText('nisada', 'computer-browser', answer.ask);
    expect(step.command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada@example.com');
  });

  it('the step follows the CLI the person runs: its browser’s version, else their relay’s', async () => {
    const f = await fixture();
    const devices = f.devices();
    expect((await devices.stepText('nisada', 'computer-browser', { cause: 'never' })).command)
      .toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada@example.com');
    // A relay of CLI 1.9.0 ran (but its browser never opened: no display, say): no update in front.
    await devices.offline(relayDevice({ userId: 'nisada', version: 'cli 1.9.0', label: 'Laptop' }));
    expect((await devices.stepText('nisada', 'computer-browser', { cause: 'never' })).command).toBe('tavya relay --account nisada@example.com');
    // Its browser last said 1.9.2 itself.
    await devices.offline({ user: 'nisada', kind: 'computer-browser', version: '1.9.2' });
    expect((await devices.stepText('nisada', 'computer-browser', { cause: 'away' })).command).toBe('tavya relay --account nisada@example.com');
  });

  it('tavya’s browser too old: the update itself, as the person runs it (CLI in a terminal, CLI service, the app, either)', () => {
    const step = (args: { app?: 'cli' | 'desktop'; service?: boolean; version?: string; minVersion?: string } = {}) => deviceStepText({ kind: 'computer-browser',
      cause: 'too-old', selector: 'nisada@example.com', name: 'Niṣāda', cliVersion: '1.11.1', version: '1.11.1', minVersion: '1.13.0', ...args });
    const cli = step({ app: 'cli' });
    expect(cli).toEqual({ title: 'Update the tavya CLI', command: 'npm install -g @tavya/cli@latest && tavya relay --account nisada@example.com',
      how: 'It runs 1.11.1; this needs 1.13.0 or later. Stop the relay running now (Ctrl+C in its terminal), then in a terminal, signed in as **Niṣāda**:\n\n'
        + '```\nnpm install -g @tavya/cli@latest && tavya relay --account nisada@example.com\n```\n\nYour sign-ins in tavya’s browser stay.' });
    // A relay installed as a service is replaced by the updated CLI's (uninstall stops the old one).
    const service = step({ app: 'cli', service: true });
    expect(service.command).toBe('npm install -g @tavya/cli@latest && tavya relay --uninstall && tavya relay --install --account nisada@example.com');
    expect(service.how).not.toContain('Ctrl+C');
    const app = step({ app: 'desktop', version: '1.4.2', minVersion: '1.5.0' });
    expect(app.title).toBe('Update the tavya app');
    expect(app.command).toBeUndefined();
    expect(app.how).toBe('It runs 1.4.2; this needs 1.5.0 or later. In the tavya app, signed in as **Niṣāda**: its menu → **Check for updates…**; once it restarts, '
      + 'tick **Open tavya’s browser** if it is not open. Your sign-ins in tavya’s browser stay.');
    const either = step({ version: undefined, minVersion: undefined });
    expect(either.title).toBe('Update tavya on your computer');
    expect(either.how).toMatch(/^It runs an older version; this needs a newer one\. In the tavya app.*Or, for the tavya CLI: stop the relay running now/s);
    // Never "Open" for a browser that needs an update: opening it changes nothing.
    for (const each of [cli, service, app, either]) expect(each.title).not.toMatch(/^Open/);
  });

  it('what a browser must say it can decides, when a waiter names it; the version each program has it from is what is said', () => {
    const need = { minVersion: '1.13.0', capabilities: ['transfers'] };
    expect(satisfies({ version: '1.5.0', capabilities: ['files', 'transfers'] }, need)).toBe(true);
    expect(satisfies({ version: '1.14.0', capabilities: ['files'] }, need)).toBe(false);
    expect(satisfies({ version: '1.14.0' }, need)).toBe(false);
    // A waiter written before capabilities were kept still goes by its version.
    expect(satisfies({ version: '1.13.0' }, { minVersion: '1.13.0' })).toBe(true);
    expect(capabilityVersion(['transfers'], 'cli')).toBe('1.13.0');
    expect(capabilityVersion(['transfers'], 'desktop')).toBe('1.5.0');
    expect(capabilityVersion(['files', 'transfers'], 'cli')).toBe('1.13.0');
    expect(capabilityVersion(['credentials'], 'extension')).toBe('1.3.0');
    expect(capabilityVersion(['transfers'], 'extension')).toBeUndefined();
    expect(capabilityVersion(['transfers'], undefined)).toBeUndefined();
  });

  it('tavya’s browser: the step names the desktop app for its people (no command), the CLI’s exact command for CLI users, both when not known', () => {
    const step = (args: { app?: 'cli' | 'desktop'; appVersion?: string; cliVersion?: string } = {}) => deviceStepText({ kind: 'computer-browser', cause: 'away',
      selector: 'nisada', name: 'Niṣāda', email: 'nisada@example.com', severalAccounts: true, ...args });
    const app = step({ app: 'desktop', appVersion: '1.2.0' });
    expect(app).toEqual({ title: 'Open tavya’s browser on your computer',
      how: 'In the tavya app, signed in as **Niṣāda** (nisada@example.com), tick **Open tavya’s browser** in its menu (the tavya icon in the menu bar or system tray).\n\n'
        + 'It opens a Chrome window of its own for your agents (sign in to sites there as you would). Closing it stops it.' });
    expect(app.how).not.toMatch(/tavya relay|terminal/);
    // An app from before it could open the browser updates first (it updates itself; the menu says when).
    expect(step({ app: 'desktop', appVersion: '1.1.0' }).how).toContain('update it first (its menu → **Check for updates…**), then tick **Open tavya’s browser**');
    expect(step({ app: 'cli', cliVersion: '1.9.0' })).toMatchObject({ command: 'tavya relay --account nisada' });
    expect(step({ app: 'cli', cliVersion: '1.9.0' }).how).not.toContain('tavya app');
    const unknown = step();
    expect(unknown.command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada');
    expect(unknown.how).toMatch(/^In the tavya app, signed in as \*\*Niṣāda\*\* \(nisada@example\.com\), tick \*\*Open tavya’s browser\*\* .* Or in a terminal:\n\n```\nnpm install -g @tavya\/cli@latest && tavya relay --account nisada\n```/s);
  });

  it('the step follows the program the person opens tavya’s browser with: its sign-in, else their relay’s', async () => {
    const f = await fixture();
    const devices = f.devices();
    // The desktop app's relay is all tavya has seen: the step is the app's.
    await devices.offline(relayDevice({ userId: 'nisada', version: 'desktop 1.1.0', label: 'Laptop' }));
    let step = await devices.stepText('nisada', 'computer-browser', { cause: 'never' });
    expect(step.command).toBeUndefined();
    expect(step.how).toContain('update it first');
    // Its browser connected from the app 1.2.0 (the app's sign-in says so).
    await devices.offline({ user: 'nisada', kind: 'computer-browser', version: '1.2.0', app: 'desktop' });
    step = await devices.stepText('nisada', 'computer-browser', { cause: 'away' });
    expect(step.command).toBeUndefined();
    expect(step.how).toContain('tick **Open tavya’s browser**');
    expect(step.how).not.toContain('update it first');
    // Then from `tavya relay` (CLI 1.10.0): its exact command, with the account.
    await devices.offline({ user: 'nisada', kind: 'computer-browser', version: '1.10.0', app: 'cli' });
    expect((await devices.stepText('nisada', 'computer-browser', { cause: 'away' })).command).toBe('tavya relay --account nisada@example.com');
    // A browser recorded before the app could open one (no program said) was the CLI's.
    await devices.offline({ user: 'nisada', kind: 'computer-browser', version: '1.9.0' });
    expect((await devices.stepText('nisada', 'computer-browser', { cause: 'away' })).command).toBe('tavya relay --account nisada@example.com');
  });

  it('reads the relay hello strings the hub stores: CLI service, CLI in the foreground, the desktop app', () => {
    const seen = (version: string) => relayDevice({ userId: 'nisada', version, label: 'Laptop' });
    expect(seen('cli 1.5.0 service')).toEqual({ user: 'nisada', kind: 'computer', version: '1.5.0', app: 'cli', service: true, label: 'Laptop' });
    expect(seen('cli 1.5.0')).not.toHaveProperty('service');
    expect(seen('cli 1.5.0')).toMatchObject({ version: '1.5.0', app: 'cli' });
    expect(seen('desktop 1.0.2')).toMatchObject({ version: '1.0.2', app: 'desktop' });
    expect(cliVersionOfRelay(seen('cli 1.5.0 service'))).toBe('1.5.0');
    expect(cliVersionOfRelay(seen('cli 1.5.0'))).toBe('1.5.0');
    // The desktop app's version is not a CLI's: the command keeps the CLI install first.
    expect(cliVersionOfRelay(seen('desktop 1.0.2'))).toBeUndefined();
    // A version an earlier release stored without its word: no program, so no CLI version is assumed.
    expect(parseRelayVersion('1.5.0 service')).toEqual({ version: '1.5.0' });
    expect(cliVersionOfRelay({ version: '1.5.0 service' })).toBeUndefined();
  });

  it('the command follows the program last seen: a current CLI service needs no update; the desktop app’s person gets the install', async () => {
    const f = await fixture();
    const devices = f.devices();
    await devices.offline(relayDevice({ userId: 'nisada', version: 'cli 1.5.0 service', label: 'Server' }));
    expect((await devices.stepText('nisada', 'computer', { cause: 'away' })).command).toBe('tavya relay --account nisada@example.com');
    await devices.offline(relayDevice({ userId: 'nisada', version: 'desktop 1.0.2', label: 'Laptop' }));
    expect((await devices.stepText('nisada', 'computer', { cause: 'away' })).command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada@example.com');
  });

  it('the step shown to a person uses their own account, as the server knows it', async () => {
    const f = await fixture();
    const devices = f.devices();
    const step = await devices.stepText('nisada', 'computer', { cause: 'never' });
    expect(step.command).toBe('npm install -g @tavya/cli@latest && tavya relay --account nisada@example.com');
    await devices.offline({ user: 'nisada', kind: 'computer', version: '1.5.0', app: 'cli' });
    expect((await devices.stepText('nisada', 'computer', { cause: 'away' })).command).toBe('tavya relay --account nisada@example.com');
  });
});

describe('the per-task relay steps from before, carried over at boot', () => {
  it('each open one joins its person’s one step without ringing again; its old request is withdrawn', async () => {
    const store = await Store.create(':memory:');
    stores.push(store);
    await store.claimPersonalOrganization('owner');
    store.connectUserNames(async () => [{ id: 'owner', name: 'Owner', email: 'owner@example.com' }] as any);
    const project = await store.createProject('Carry');
    const authorization = await AuthorizationService.create(store);
    const karmax = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal: async () => {}, query: async () => undefined }) } } as any,
      taskQueue: 'test', tokens: new TokenAuthority(store), authorization, bus: new KarmaxBus() });
    const task = await store.createTask({ projectId: project.id, title: 'Book', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
    await store.saveView(task.id, { taskId: task.id, title: 'Book', workflow: 'just-do', stage: 'do', status: 'waiting', messages: [], actions: [], state: {}, updatedAt: 1 } as any);
    const { request } = await openRelayRequest(store, { taskId: task.id, projectId: project.id, organizationId: 'org_personal', owner: 'owner', requester: 'owner',
      want: 'online', why: 'Blocked' });
    const woke: string[] = [];
    const devices = new PersonDevices({ store, wake: async (taskId) => { woke.push(taskId); } });
    let rang = 0;
    const sync = store.syncDeviceInbox.bind(store);
    store.syncDeviceInbox = async (user, kind, notice, at, options) => { if (notice && options?.ring !== false) rang++; return sync(user, kind, notice, at, options); };
    expect(await karmax.adoptRelayOnlineAsks(devices)).toBe(1);
    expect(await karmax.adoptRelayOnlineAsks(devices)).toBe(0);
    expect((await relayRequest(store, request.id))?.status).toBe('withdrawn');
    expect((await devices.asksFor(task.id)).map((a) => a.kind)).toEqual(['computer']);
    expect(rang).toBe(0);
    expect((await store.listInbox('owner', 'org_personal')).filter((row) => (row.subject as any)?.kind === 'device')).toHaveLength(1);
    expect(await devices.online({ user: 'owner', kind: 'computer', version: '1.5.0' })).toBe(1);
    expect(woke).toEqual([task.id]);
  });
});
