import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/db.js';
import { PersonDevices } from '../src/platform/person-devices.js';
import { BrowserHub, type BrowserConnection } from '../src/gateway/browser-hub.js';
import { PersonBrowser, deviceSeenOf } from '../src/platform/person-browser.js';
import { STORE_EXTENSION_IDS } from '../src/auth/browser-extension-ids.js';
import {
  AGENT_INPUT_CAPABILITY, CAPABILITY_FROM, EXTENSION_STORE_URL, agentInputMinimum, deviceStepText, extensionCopyOf, outdatedBrowser,
  type DeviceKind, type DeviceSeen,
} from '../src/domain/person-devices.js';

/**
 * Outdated browsers (wiki features/person-devices § Outdated browsers; owner, 2026-12-30): indike #96's agent clicked
 * Google's Continue four times in extension 1.0.0 — a copy of the first store listing or the zip, which never update —
 * each answered "done", none taken, and nothing ever told its person to move. One minimum per program for agents'
 * input; a browser below it gets its person one step at once (once per browser), which ticks itself when a current one
 * connects; agents' input there is refused (tests/person-browser.test.ts § an outdated browser takes no input).
 */
const stores: Store[] = [];
afterEach(async () => { for (const store of stores.splice(0)) await store.close?.(); });

async function fixture() {
  const store = await Store.create(':memory:');
  stores.push(store);
  store.connectUserNames(async () => [{ id: 'ada', name: 'Ada', email: 'ada@example.com' }] as any);
  const org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'ada' })).id;
  const project = await store.createProject('Shop', {}, org);
  const online: Record<string, DeviceSeen[]> = {};
  const live = new Set<string>();
  const woke: Array<{ taskId: string; text: string }> = [];
  const devices = new PersonDevices({ store, wake: async (taskId, text) => { woke.push({ taskId, text }); }, grantLive: async (grant) => live.has(grant) });
  for (const kind of ['browser', 'computer', 'computer-browser'] as DeviceKind[]) devices.setPresence(kind, (user) => online[`${user}:${kind}`] ?? []);
  /** A browser says hello: online in the registry, as the gateway's presence lists it. */
  const hello = async (grant: string, device: DeviceSeen) => {
    live.add(grant);
    (online[`${device.user}:${device.kind}`] ??= []).push(device);
    await devices.online(device);
    return devices.outdated(device, { grant, organizationId: org });
  };
  const leave = (device: DeviceSeen) => {
    const list = online[`${device.user}:${device.kind}`] ?? [];
    list.splice(list.indexOf(device), 1);
  };
  const rows = async () => (await store.listInbox('ada', org) as any[]).filter((row) => row.subject?.kind === 'device');
  const task = async () => {
    const created = await store.createTask({ projectId: project.id, title: 'Sign in to MyAccessID', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' } });
    await store.saveView(created.id, { taskId: created.id, title: 'x', workflow: 'just-do', stage: 'do', status: 'active', messages: [], actions: [], state: {}, updatedAt: 1 } as any);
    return created;
  };
  return { store, org, devices, hello, leave, live, rows, task, woke };
}

const extension = (version: string, extras: Partial<DeviceSeen> = {}): DeviceSeen => ({ user: 'ada', kind: 'browser', version, label: 'Chromium on Linux',
  capabilities: versionAtLeastFocused(version) ? ['credentials', 'files', 'focused'] : version >= '1.3.0' ? ['credentials'] : [], ...extras });
function versionAtLeastFocused(version: string) { return version === '1.7.1' || version === '1.7.2' || version.startsWith('1.8'); }

describe('one minimum per program for agents’ input', () => {
  it('is the `focused` capability’s first release: extension 1.7.1, CLI 1.19.0, app 1.10.0; a hello without it is outdated', () => {
    expect(AGENT_INPUT_CAPABILITY).toBe('focused');
    expect([agentInputMinimum('extension'), agentInputMinimum('cli'), agentInputMinimum('desktop')]).toEqual(['1.7.1', '1.19.0', '1.10.0']);
    expect(agentInputMinimum('extension')).toBe(CAPABILITY_FROM.focused!.extension);
    expect(outdatedBrowser({ capabilities: [] })).toBe(true);
    expect(outdatedBrowser({}), 'not a browser’s hello: not judged').toBe(false);
    expect(outdatedBrowser({ capabilities: ['focused'] })).toBe(false);
  });
  it('the old click note is gone: the server source keeps one minimum (no second copy of 1.7.1 for input)', () => {
    const source = fs.readFileSync('src/platform/person-browser.ts', 'utf8');
    expect(source).not.toContain('olderClickText');
    expect(source).not.toContain('Chrome updates it by itself');
  });
});

describe('the step’s words', () => {
  const base = { kind: 'browser' as const, cause: 'too-old' as const, name: 'Ada', selector: 'ada@example.com', version: '1.0.0', minVersion: '1.7.1' };
  it('a copy that is not the store’s (the first listing, the zip, or one too old to say) moves to the Chrome Web Store’s', () => {
    const step = deviceStepText({ ...base, copy: 'other' });
    expect(step.title).toBe('Update the tavya extension from the Chrome Web Store');
    expect(step.link).toEqual({ label: 'Add to Chrome', url: EXTENSION_STORE_URL });
    expect(EXTENSION_STORE_URL).toBe(`https://chromewebstore.google.com/detail/tavya/${STORE_EXTENSION_IDS.chrome}`);
    expect(step.how).toContain('Your tavya extension (1.0.0) never updates, and agents’ clicks may not register in it (they need 1.7.1 or later).');
    expect(step.how).toContain(`1. [Add tavya to Chrome](${EXTENSION_STORE_URL}) from the Chrome Web Store.`);
    expect(step.how).toContain('2. In `chrome://extensions`, remove the old tavya.');
    expect(step.how).toContain('3. Click the new tavya’s toolbar icon and sign in as **Ada**.');
    expect(deviceStepText(base).title, 'no copy said: not the store’s').toBe(step.title);
  });
  it('the store’s own copy updates itself: the step says so, and how to now', () => {
    const step = deviceStepText({ ...base, copy: 'store', version: '1.7.0' });
    expect(step.title).toBe('Update the tavya extension');
    expect(step.how).toMatch(/Chrome updates it by itself within hours; to update now, open chrome:\/\/extensions/);
    expect(step.link).toBeUndefined();
  });
  it('which copy, from the ID its hello says', () => {
    expect(extensionCopyOf(STORE_EXTENSION_IDS.chrome)).toBe('store');
    expect(extensionCopyOf(STORE_EXTENSION_IDS.chromeLegacy)).toBe('other');
    expect(extensionCopyOf(undefined)).toBe('other');
  });
});

describe('the person’s one step, raised by the browser itself', () => {
  it('extension 1.0.0 says hello: one step at once, rung once, with no task waiting; once per browser', async () => {
    const f = await fixture();
    const old = extension('1.0.0');
    expect(await f.hello('grant_old', old)).toBe(true);
    const ask = await f.devices.openAsk('ada', 'browser');
    expect(ask).toMatchObject({ standing: true, cause: 'too-old', tasks: [], capabilities: ['focused'], grants: ['grant_old'],
      title: 'Update the tavya extension from the Chrome Web Store' });
    expect(ask!.shownAt).toBeDefined();
    const rows = await f.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0].subject).toMatchObject({ device: 'browser', standing: true, link: { url: EXTENSION_STORE_URL }, tasks: [] });
    // It reconnects (a restart, a deploy): never raised again for this browser, nor a second row.
    f.leave(old);
    expect(await f.hello('grant_old', extension('1.0.0'))).toBe(false);
    expect(await f.rows()).toHaveLength(1);
    // A minute's sweep keeps it with no task on it while its browser is still signed in.
    await f.devices.sweepAsks();
    expect(await f.devices.openAsk('ada', 'browser')).toBeDefined();
  });

  it('a task refused there joins the same step; the task leaving keeps it; the store’s copy connecting ticks it and wakes the task', async () => {
    const f = await fixture();
    await f.hello('grant_old', extension('1.0.0'));
    const waiting = await f.task();
    await f.devices.wait({ user: 'ada', kind: 'browser', capabilities: ['focused'], minVersion: '1.7.1' }, waiting.id);
    const answer = await f.devices.ask({ user: 'ada', kind: 'browser', capabilities: ['focused'], minVersion: '1.7.1', why: 'Click Continue on Google' }, waiting.id, { explicit: true });
    expect(answer).toMatchObject({ status: 'asked' });
    expect(answer.text).toContain('Ada already has “Update the tavya extension from the Chrome Web Store”');
    expect(await f.rows()).toHaveLength(1);
    const other = await f.task();
    await f.devices.ask({ user: 'ada', kind: 'browser', capabilities: ['focused'] }, other.id, { explicit: true });
    await f.devices.withdraw(other.id);
    expect((await f.devices.openAsk('ada', 'browser'))?.tasks.map((t) => t.taskId)).toEqual([waiting.id]);
    // The store's copy (1.7.2) signs in beside it: the step ticks itself and the waiting task is woken.
    expect(await f.hello('grant_store', extension('1.7.2', { copy: 'store' }))).toBe(false);
    expect(await f.devices.openAsk('ada', 'browser')).toBeUndefined();
    expect(await f.rows()).toEqual([]);
    expect(f.woke.map((w) => w.taskId)).toEqual([waiting.id]);
  });

  it('not raised while a current browser of that kind is online too, nor after Not now; closes once the old browser is signed out', async () => {
    const f = await fixture();
    await f.hello('grant_store', extension('1.7.2', { copy: 'store' }));
    expect(await f.hello('grant_old', extension('1.0.0'))).toBe(false);
    expect(await f.rows()).toEqual([]);

    const g = await fixture();
    await g.hello('grant_a', extension('1.0.0'));
    await g.devices.putAside('ada', 'browser');
    expect(await g.hello('grant_b', extension('1.3.2'))).toBe(false);
    expect(await g.rows()).toEqual([]);

    const h = await fixture();
    const old = extension('1.0.0');
    await h.hello('grant_old', old);
    h.leave(old);
    h.live.delete('grant_old');
    await h.devices.sweepAsks();
    expect(await h.devices.openAsk('ada', 'browser')).toBeUndefined();
    expect(await h.rows()).toEqual([]);
  });

  it('tavya’s browser on a computer below CLI 1.19.0: its step is the update, with the exact command for their account', async () => {
    const f = await fixture();
    const relay: DeviceSeen = { user: 'ada', kind: 'computer-browser', version: '1.16.0', app: 'cli', capabilities: ['credentials', 'files'] };
    expect(await f.hello('grant_cli', relay)).toBe(true);
    const [row] = await f.rows();
    expect(row.subject).toMatchObject({ device: 'computer-browser', title: 'Update the tavya CLI',
      command: 'npm install -g @tavya/cli@latest && tavya relay --account ada@example.com' });
    expect(row.subject.how).toMatch(/^It runs 1\.16\.0; this needs 1\.19\.0 or later\./);
  });
});

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(raw: string) { const message = JSON.parse(raw); this.sent.push(message); if (message.type === 'ping') queueMicrotask(() => this.from({ type: 'pong' })); }
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.close(); }
  from(message: Record<string, unknown>) { this.emit('message', Buffer.from(JSON.stringify(message))); }
}

describe('the hub', () => {
  it('reads which copy an extension is from its hello, and sends a task’s command to the current one of two', async () => {
    const hellos: BrowserConnection[] = [];
    const hub = new BrowserHub({ hello: async (c) => { hellos.push(c); }, message: async () => {}, grantLive: async () => true });
    const current = new FakeSocket();
    hub.accept(current as never, { id: 'grant_store', userId: 'ada' });
    current.from({ type: 'hello', device: { id: 'p1', browser: 'Chromium on Linux', version: '1.8.1' }, extension: { id: STORE_EXTENSION_IDS.chrome },
      capabilities: { focused: 1 } });
    await vi.waitFor(() => expect(hellos).toHaveLength(1));
    // The old copy, connected after (the newest): its hello says no ID, and nothing it can.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const old = new FakeSocket();
    hub.accept(old as never, { id: 'grant_old', userId: 'ada' });
    old.from({ type: 'hello', device: { id: 'p2', browser: 'Chromium on Linux', version: '1.0.0' }, extension: { id: 'not an id' } });
    await vi.waitFor(() => expect(hellos).toHaveLength(2));
    expect(hellos[0]!.device.extensionId).toBe(STORE_EXTENSION_IDS.chrome);
    expect(hellos[1]!.device.extensionId).toBeUndefined();
    expect(deviceSeenOf(hellos[0]!)).toMatchObject({ kind: 'browser', copy: 'store', capabilities: ['focused'] });
    expect(deviceSeenOf(hellos[1]!)).toMatchObject({ kind: 'browser', copy: 'other', capabilities: [] });
    expect(hub.online('ada')[0]!.grantId).toBe('grant_old');
    expect(hub.pick('ada', 'task_1')!.grantId).toBe('grant_store');
    // A page the old one holds stays with it (its tab is there).
    hellos[1]!.pages.add('task_1:7');
    expect(hub.pick('ada', 'task_1', 7)!.grantId).toBe('grant_old');
    hub.close?.();
  });

  it('the extension sends its own ID in its hello', () => {
    const background = fs.readFileSync('browser-extension/background.js', 'utf8');
    expect(background).toMatch(/type: 'hello'[^]*?extension: \{ id: chrome\.runtime\.id \}/);
  });
});

describe('PersonBrowser.connected', () => {
  it('an outdated browser’s hello raises its person’s step (in the organization their agents last used it in), a current one’s does not', async () => {
    const store = await Store.create(':memory:');
    stores.push(store);
    store.connectUserNames(async () => [{ id: 'ada', name: 'Ada', email: 'ada@example.com' }] as any);
    const org = (await store.createOrganization({ name: 'Niṣāda', ownerUserId: 'ada' })).id;
    const devices = new PersonDevices({ store, wake: async () => {} });
    const raised: Array<{ grant: string; organizationId: string }> = [];
    const outdated = devices.outdated.bind(devices);
    devices.outdated = async (device, browser) => { raised.push(browser); return outdated(device, browser); };
    const service = new PersonBrowser({ store, hub: { online: () => [] } as any, consoleHosts: () => ['tavya.io'], devices, borrow: async () => ({ status: 'denied' }) as any });
    const connection = (grantId: string, version: string, focused?: boolean) => ({ userId: 'ada', grantId, kind: 'extension', device: { id: grantId, browser: 'Chromium on Linux', version },
      helloAt: Date.now(), connectedAt: Date.now(), ...(focused ? { focused } : {}), pages: new Set(), attached: new Map() }) as any;
    await service.connected(connection('grant_old', '1.0.0'));
    expect(await devices.openAsk('ada', 'browser')).toMatchObject({ standing: true, organizationId: org });
    // The store's copy signs in: nothing is raised for it, and its hello ticks the step.
    await service.connected(connection('grant_new', '1.7.2', true));
    expect(raised).toEqual([{ grant: 'grant_old', organizationId: org }]);
    expect(await devices.openAsk('ada', 'browser')).toBeUndefined();
  });
});
