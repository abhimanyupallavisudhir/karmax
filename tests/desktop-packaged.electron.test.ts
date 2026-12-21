// The built desktop app (an AppImage, or the unpacked executable), not the source tree: the release smoke test of
// several accounts (wiki features/apps-multi-account, features/desktop-apps § Build and release). A packaged build has
// Electron's fuses on (no main-process inspector), its files in an asar and, as an AppImage, the AppRun sandbox rule,
// so this drives it only as a person would: its pages over Chrome's debugging port, its sign-in through a stand-in for
// the system browser (an `xdg-open` on PATH that records the address, which this test then approves as that person).
// Two people sign in, each is notified on its own connection (also while the other is on screen), the menu switches,
// one signs out from Profile and the other stays signed in, also after the app restarts.
//   TAVYA_DESKTOP_APP=desktop/dist/tavya-1.1.0-x86_64.AppImage [KARMAX_SHOTS=dir] xvfb-run -a -s '-screen 0 1440x900x24' \
//     npx vitest run tests/desktop-packaged.electron.test.ts
// Skips without TAVYA_DESKTOP_APP or a display. desktop.yml runs it on the AppImage it built.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DesktopPushSockets } from '../src/collaboration/desktop-push.js';
import { PushDeliveryAdapter, vaultVapidKeys } from '../src/collaboration/push-delivery.js';
import { pushTag } from '../src/domain/alert-text.js';
import { DesktopReleases } from '../src/gateway/desktop-downloads.js';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';

const APP = process.env.TAVYA_DESKTOP_APP ? path.resolve(process.env.TAVYA_DESKTOP_APP) : '';
const runnable = !!APP && fs.existsSync(APP) && (process.platform !== 'linux' || !!process.env.DISPLAY);
const SHOTS = process.env.KARMAX_SHOTS ? path.resolve(process.env.KARMAX_SHOTS) : '';
const PASSWORD = 'correct horse battery staple 42';

type Person = { id: string; name: string; email: string; cookie: string; organizationId: string; projectId: string };
type AccountList = { here: string | null; active: string | null; adding: boolean; accounts: Array<{ id: string; name: string; signedOut?: boolean }> };

let g: HostedGateway;
const sockets = new DesktopPushSockets();
let work: string;
let app: ChildProcess | null = null;
let browser: Browser | null = null;
const people: Record<string, Person> = {};
const ada = () => people.ada!, nisada = () => people.nisada!;

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resolve(port));
  }).on('error', reject);
});

/** Starts the built app as a launcher would (its own process group), with its debugging port for this test. */
async function launch() {
  const port = await freePort();
  (globalThis as any).__port = port;
  app = spawn(APP, [`--remote-debugging-port=${port}`], { detached: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, TAVYA_URL: g.url, TAVYA_DESKTOP_USER_DATA: path.join(work, 'profile'), PATH: `${path.join(work, 'bin')}:${process.env.PATH}`,
      TAVYA_TEST_OPENED: path.join(work, 'opened'), ELECTRON_ENABLE_LOGGING: '0' } });
  let stderr = '';
  app.stderr!.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  for (let tries = 0; ; tries++) {
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break; } catch (error) {
      if (tries > 120 || app.exitCode !== null) throw new Error(`the app did not open its debugging port: ${String(error)}\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}
async function quit(): Promise<boolean> {
  let graceful = false;
  if (app?.pid && app.exitCode === null) {
    const exited = new Promise((resolve) => app!.once('exit', resolve));
    // As the system asks an app to quit (a logout, a shutdown): SIGTERM to the app's main process, which quits as
    // tavya → Quit does, its storage written out. (Signalling the whole group would also stop the network service
    // before it saved the cookies.)
    const main = spawnSync('ps', ['-o', 'pid=,args=', '-g', String(app.pid)], { encoding: 'utf8' }).stdout.split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(.*)$/)).filter((match): match is RegExpMatchArray => !!match)
      .find(([, , args]) => /(^|\/)tavya(\s|$)/.test(args!) && !args!.includes('--type='));
    if (main) process.kill(Number(main[1]), 'SIGTERM');
    graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20_000))]);
    if (!graceful) {
      try { process.kill(-app.pid, 'SIGTERM'); } catch { /* gone */ }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    }
    try { process.kill(-app.pid, 'SIGKILL'); } catch { /* gone */ }
  }
  await browser?.close().catch(() => {});
  browser = null;
  app = null;
  return graceful;
}

/** Every console page of the app's views (each account's view is a page of its own). */
function pages(): Page[] {
  return browser!.contexts().flatMap((context) => context.pages()).filter((page) => page.url().startsWith(g.url));
}
/** The page signed in as `userId`. */
async function pageOf(userId: string): Promise<Page> {
  for (let tries = 0; tries < 200; tries++) {
    for (const page of pages()) {
      const me = await page.evaluate(async () => { try { const r = await fetch('/api/user/me'); return r.ok ? ((await r.json()) as { id: string }).id : null; } catch { return null; } }).catch(() => null);
      if (me === userId) return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`no view signed in as ${userId}`);
}
/**
 * The view on screen. A hidden view's document still says it is visible, so ask the app as each page can: the view of
 * the account being added is in front, else the active account's (desktop/src/accounts.cjs `shown`).
 */
async function shownPage(): Promise<Page> {
  for (let tries = 0; tries < 200; tries++) {
    const views = await Promise.all(pages().map(async (page) => ({ page, list: await accounts(page).catch(() => null) })));
    if (views.length && views.every((view) => view.list)) {
      const front = views.find((view) => view.list!.adding) ?? views.find((view) => view.list!.here && view.list!.here === view.list!.active)
        ?? (views.length === 1 ? views[0] : undefined);
      if (front) return front.page;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('no view on screen');
}
const accounts = (page: Page) => page.evaluate(() => (globalThis as any).Capacitor.Plugins.TavyaAccounts.list() as Promise<AccountList>);
const opened = () => (fs.existsSync(path.join(work, 'opened')) ? fs.readFileSync(path.join(work, 'opened'), 'utf8').split('\n').filter(Boolean) : []);

/** The person signs in from a sign-in page: the system browser (played here) asks, and they allow it. */
async function signInFrom(page: Page, person: Person) {
  const before = opened().length;
  await page.locator('#app-sign-in').click();
  await expect.poll(() => opened().slice(before).find((url) => url.includes('/oauth/authorize')), { timeout: 15_000 }).toBeTruthy();
  const asked = new URL(opened().slice(before).find((url) => url.includes('/oauth/authorize'))!);
  const authorize = await fetch(asked, { redirect: 'manual', headers: { cookie: person.cookie } });
  const request = new URL(authorize.headers.get('location')!, g.url).searchParams.get('request')!;
  const approved = await fetch(`${g.url}/api/oauth/authorizations/${request}/approve`, { method: 'POST',
    headers: { origin: g.url, cookie: person.cookie, 'content-type': 'application/json' }, body: '{}' });
  expect(approved.status).toBe(200);
  expect(await (await fetch((await approved.json() as { redirectUri: string }).redirectUri)).text()).toMatch(/Signed in/);
  return asked;
}

/** Records the notifications a page shows from now on (Electron shows the page's own Notification natively). */
async function recordNotifications(page: Page) {
  await page.evaluate(() => {
    const w = globalThis as any;
    const fresh = !w.__shown;
    w.__shown = [];
    if (!fresh) return;
    const Real = w.Notification;
    w.Notification = Object.assign(function (this: unknown, title: string, options: { body?: string; tag?: string }) {
      w.__shown.push([title, options?.body ?? '', options?.tag ?? '']);
      return new Real(title, options);
    }, { permission: Real.permission, requestPermission: Real.requestPermission.bind(Real) });
  });
}
const shown = (page: Page) => page.evaluate(() => (globalThis as any).__shown as string[][]);

/** A device of kind desktop for the person, connected (its view registered it at sign-in and holds its socket). */
async function connectedDevice(person: Person) {
  await expect.poll(async () => (await g.store.listPushSubscriptions(person.id)).filter((device) => device.kind === 'desktop').length, { timeout: 20_000 }).toBe(1);
  const device = (await g.store.listPushSubscriptions(person.id)).find((entry) => entry.kind === 'desktop')!;
  await expect.poll(() => sockets.connected(device.id), { timeout: 20_000 }).toBe(1);
  return device;
}
let inboxSeq = 0;
/** Something for the person to review: tavya's own delivery sends it to their devices now. */
async function notify(person: Person, title: string) {
  const task = await g.store.createTask({ projectId: person.projectId, title, workflow: 'just-do', workflowVersion: '1.0.0',
    params: {} as any, createdBy: { kind: 'user', userId: person.id } });
  const adapter = new PushDeliveryAdapter({ store: g.store, keys: async () => { throw new Error('no web devices'); }, siteName: async () => 'tavya', desktop: sockets });
  await adapter.deliver({ inbox: { id: `inbox_${++inboxSeq}`, organizationId: person.organizationId, userId: person.id, eventSeq: inboxSeq, taskId: task.id,
    kind: 'review-requested', urgency: 'high', unread: true, actionable: true, createdAt: Date.now() }, queuedAt: Date.now() - 3 * 60_000,
  task: { id: task.id, num: task.num, title: task.title, projectId: person.projectId } });
  return [`Review #${task.num}`, title, pushTag(task.id)];
}

/** The whole screen (the app's window, and a notification the system shows), when screens are asked for. */
async function screen(name: string, page?: Page) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  // No tooltip left by the last click; the system's notifications only where the screen is about one.
  await page?.mouse.move(1, 1).catch(() => {});
  if (!name.includes('notification')) spawnSync('dunstctl', ['close-all']);
  await new Promise((resolve) => setTimeout(resolve, 700));
  if (spawnSync('import', ['-window', 'root', path.join(SHOTS, `${name}.png`)]).status !== 0 && page) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

describe.skipIf(!runnable)('the built desktop app with several accounts', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    g = await hostedGateway(({ broker }) => ({ desktopReleases: new DesktopReleases({ fetch: (async () => Response.json([])) as unknown as typeof fetch }),
      hostLocal: true, pushKeys: vaultVapidKeys(broker), desktopPush: sockets, deliveryChannels: ['browser', 'push'] }));
    for (const [key, name, email, organization, project] of [['ada', 'Ada Lovelace', 'ada@acme.test', 'Acme', 'Site'], ['nisada', 'Niṣāda', 'nisada@studio.test', 'Studio', 'Launch']] as const) {
      const made = await g.owner({ name, email, password: PASSWORD, organization });
      await (g.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(made.user.id);
      const signedIn = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: g.url, 'content-type': 'application/json',
        'x-forwarded-for': `198.51.100.${Object.keys(people).length + 10}` }, body: JSON.stringify({ email, password: PASSWORD }) });
      const cookie = signedIn.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
      const made2 = await (await fetch(`${g.url}/api/organizations/${made.organization.id}/projects`, { method: 'POST',
        headers: { origin: g.url, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: project }) })).json() as { id: string };
      // Quiet hours off, so a notification rings now.
      await g.store.setDeliveryPreferences({ userId: made.user.id, organizationId: made.organization.id, browser: true, email: false, slack: false, routine: false, quietHours: false });
      people[key] = { id: made.user.id, name, email, cookie, organizationId: made.organization.id, projectId: made2.id };
    }
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-desktop-packaged-'));
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'bin', 'xdg-open'), '#!/bin/sh\nprintf \'%s\\n\' "$1" >> "$TAVYA_TEST_OPENED"\n', { mode: 0o755 });
    await launch();
    await (await shownPage()).locator('#app-sign-in').waitFor({ timeout: 60_000 });
  }, 180_000);
  afterAll(async () => {
    await quit();
    await g?.close();
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  it('signs in to one account, then adds a second beside it', async () => {
    await screen('1-sign-in', await shownPage());
    await signInFrom(await shownPage(), ada());
    const adaPage = await pageOf(ada().id);
    await adaPage.locator('.rail').first().waitFor();
    await adaPage.locator('#rail-profile').click();
    await adaPage.locator('#account-menu [data-add-account]').click();
    // A view of its own for the account being added, in front.
    await expect.poll(async () => (await Promise.all(pages().map((page) => accounts(page).catch(() => null)))).some((list) => list?.adding), { timeout: 20_000 }).toBe(true);
    const addPage = await shownPage();
    await expect.poll(() => addPage.locator('#app-sign-in').innerText().catch(() => '')).toBe('Add account');
    const asked = await signInFrom(addPage, nisada());
    expect(asked.searchParams.get('prompt')).toBe('select_account');
    const nisadaPage = await pageOf(nisada().id);
    await nisadaPage.locator('.rail').first().waitFor();
    await expect.poll(async () => (await accounts(nisadaPage)).accounts.map((account) => account.name).sort()).toEqual(['Ada Lovelace', 'Niṣāda']);
    expect((await accounts(nisadaPage)).active).toBe(nisada().id);
    expect(await shownPage()).toBe(nisadaPage);
    // The menu lists both, this one checked.
    await nisadaPage.locator('#rail-profile').click();
    await expect.poll(() => nisadaPage.locator('#account-menu .account-row').count()).toBe(2);
    expect(await nisadaPage.locator('#account-menu .account-row[aria-checked="true"]').innerText()).toMatch(/Niṣāda/);
    await screen('2-two-accounts', nisadaPage);
    await nisadaPage.keyboard.press('Escape');
  });

  it('notifies each account on its own connection, also the one not on screen', async () => {
    await Promise.all([connectedDevice(ada()), connectedDevice(nisada())]);
    const adaPage = await pageOf(ada().id), nisadaPage = await pageOf(nisada().id);
    for (const page of [adaPage, nisadaPage]) await recordNotifications(page);
    // Niṣāda is on screen; Ada's view, behind it, still rings for Ada.
    const forAda = await notify(ada(), 'Fix the login');
    await expect.poll(() => shown(adaPage)).toEqual([forAda]);
    await screen('3-notification-for-the-other-account', nisadaPage);
    const forNisada = await notify(nisada(), 'Ship the launch post');
    await expect.poll(() => shown(nisadaPage)).toEqual([forNisada]);
    // Each only its own.
    expect(await shown(adaPage)).toEqual([forAda]);
  });

  it('switches from the menu, each view as it was left', async () => {
    const nisadaPage = await pageOf(nisada().id);
    await nisadaPage.goto(`${g.url}/studio/launch`);
    await nisadaPage.locator('.rail').first().waitFor();
    await nisadaPage.locator('#rail-profile').click();
    await nisadaPage.locator(`#account-menu [data-account="${ada().id}"]`).click();
    const adaPage = await pageOf(ada().id);
    await expect.poll(async () => (await shownPage()) === adaPage).toBe(true);
    expect((await accounts(adaPage)).active).toBe(ada().id);
    expect(nisadaPage.url()).toBe(`${g.url}/studio/launch`);
    await screen('4-switched-to-ada', adaPage);
  });

  it('signs out of one from Profile; the other stays signed in and notified', async () => {
    const adaPage = await pageOf(ada().id);
    await adaPage.locator('#rail-profile').click();
    await adaPage.locator(`#account-menu [data-account="${nisada().id}"]`).click();
    const nisadaPage = await pageOf(nisada().id);
    await expect.poll(async () => (await shownPage()) === nisadaPage).toBe(true);
    await nisadaPage.goto(`${g.url}/profile`);
    await nisadaPage.locator('#profile-logout').click();
    // Niṣāda is gone from this app; Ada is on screen, still signed in.
    const left = await pageOf(ada().id);
    await expect.poll(async () => (await accounts(left)).accounts.map((account) => account.id), { timeout: 20_000 }).toEqual([ada().id]);
    await expect.poll(async () => (await shownPage()) === left).toBe(true);
    expect(await left.evaluate(async () => (await fetch('/api/user/me')).status)).toBe(200);
    // Niṣāda's sign-in ended on tavya too, and this computer no longer rings for her.
    await expect.poll(async () => (await g.store.listPushSubscriptions(nisada().id)).filter((device) => device.kind === 'desktop').length).toBe(0);
    const grants = async (cookie: string) => ((await (await fetch(`${g.url}/api/user/app-grants`, { headers: { cookie } })).json()) as { grants: Array<{ clientId: string }> })
      .grants.filter((grant) => grant.clientId === 'tavya-desktop').length;
    await expect.poll(() => grants(nisada().cookie)).toBe(0);
    expect(await grants(ada().cookie)).toBe(1);
    // Ada still rings.
    await connectedDevice(ada());
    await recordNotifications(left);
    const forAda = await notify(ada(), 'Review the pricing page');
    await expect.poll(() => shown(left)).toEqual([forAda]);
    await left.locator('#rail-profile').click();
    await expect.poll(() => left.locator('#account-menu .account-row').count()).toBe(1);
    await screen('5-signed-out-of-one', left);
    await left.keyboard.press('Escape');
  });

  it('opens again as the account that stayed', async () => {
    expect(await quit()).toBe(true);
    await launch();
    const adaPage = await pageOf(ada().id);
    await adaPage.locator('.rail').first().waitFor();
    expect((await accounts(adaPage)).accounts.map((account) => account.id)).toEqual([ada().id]);
    await screen('6-reopened', adaPage);
  });
});
