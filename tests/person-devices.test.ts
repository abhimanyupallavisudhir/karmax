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
import { deleteBrowserConnectionData, markWaiting } from '../src/platform/browser-connections.js';
import { DEVICE_WAIT_KEPT_MS, deviceMeanwhileText, versionAtLeast, type DeviceKind, type DeviceSeen } from '../src/domain/person-devices.js';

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
  store.connectUserNames(async () => [{ id: 'ada', name: 'Ada' }, { id: 'nisada', name: 'Niṣāda' }] as any);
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
    for (const kind of ['browser', 'computer'] as DeviceKind[]) made.setPresence(kind, (user) => (online[`${user}:${kind}`] ?? []));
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
    expect(deviceMeanwhileText('browser')).toMatch(/Don’t ask the person in a message/);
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
