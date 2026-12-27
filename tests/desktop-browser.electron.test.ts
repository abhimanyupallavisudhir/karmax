// tavya's browser opened by the desktop app (wiki features/computer-browser § The desktop app), end to end:
// the real app (Electron, desktop/), signed in through its loopback sign-in with its device token in a real keychain
// (gnome-keyring under Xvfb), against tavya's real gateway; the real Chromium it opens on the CLI's profile; a task's
// agent driving it with person_browser {browser: "computer"}; the real `tavya relay` beside it. What it pins:
// - "Open tavya's browser" in the tray opens it for the account, connected as the person's browser from the app;
// - an agent opens a page, reads it and clicks in it;
// - with the app quit (the computer off), the agent's ask gives the person a step naming the app, with no command;
//   started again, the app opens it by itself and the task waiting on it is woken: no step for the person to take;
// - `tavya relay` started for the same account says the app has it and opens nothing; when the app lets it go,
//   the relay opens it (the same profile), and the app then says the relay has it.
// Runs where desktop/ is installed, with a display, Playwright's Chromium and gnome-keyring (desktop.yml's linux job).
// KARMAX_DEMO_PACE=<ms> slows it and places the windows for a recording (KARMAX_DEMO_LOG=<file> logs captions).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron, chromium, type ElectronApplication, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setRolloutStage } from '../src/platform/early-access.js';
import { projectScope } from '../src/platform/authorization.js';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';

const DESKTOP = path.resolve('desktop');
const electronPath = (() => {
  try { return createRequire(path.join(DESKTOP, 'package.json'))('electron') as string; } catch { return null; }
})();
const has = (command: string) => spawnSync('which', [command]).status === 0;
const which = (command: string) => spawnSync('which', [command], { encoding: 'utf8' }).stdout.trim();
/** The person's Chrome: Playwright's Chromium where it is installed, else the computer's own Chrome (CI runners have one). */
const CHROMIUM = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || [chromium.executablePath(), which('google-chrome-stable'), which('google-chrome')]
  .find((file) => file && fs.existsSync(file)) || '';
const runnable = !!electronPath && fs.existsSync(electronPath) && !!CHROMIUM && process.platform === 'linux' && !!process.env.DISPLAY
  && has('dbus-launch') && has('gnome-keyring-daemon');
if (!runnable) console.warn('[desktop-browser] skipped: needs desktop/ installed, a display, Playwright’s Chromium, dbus-launch and gnome-keyring');
const PACE = Number(process.env.KARMAX_DEMO_PACE) || 0;
const DEMO_LOG = process.env.KARMAX_DEMO_LOG;
const PASSWORD = 'correct horse battery staple 42';
const ITEM = 'Open tavya’s browser';

let g: HostedGateway;
let app: ElectronApplication;
let page: Page;
let userData = '';
let config = '';
let directory = '';
let wrapper = '';
let keyring: Record<string, string> = {};
let keyringPids: number[] = [];
let site: http.Server;
let sitePort = 0;
let ada = { id: '', email: 'ada@example.test' };
let org = '';
let project = '';
let relay: ChildProcess | undefined;
let relayOutput = '';

const trace = (what: string) => { if (process.env.KARMAX_TRACE) console.error(`[desktop-browser] ${what}`); };
const pause = (ms = PACE) => (ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
/** A caption for a recording: when (epoch ms) and what. */
const caption = (text: string) => { if (DEMO_LOG) fs.appendFileSync(DEMO_LOG, `${Date.now()}\t${text}\n`); };
const until = async (check: () => boolean | Promise<boolean>, ms = 30_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}\n${relayOutput}`);
};
const hub = () => (g.gateway as any).browserHub;
const computers = () => hub().online(ada.id, 'computer').filter((c: any) => c.helloAt !== undefined);
const devices = () => (g.gateway as any).personDevices;

/** A session bus with an unlocked keyring, as a desktop session has: the app keeps its device token there. */
function startKeyring(): Record<string, string> {
  const launched = spawnSync('dbus-launch', ['--sh-syntax'], { encoding: 'utf8' }).stdout;
  const address = /DBUS_SESSION_BUS_ADDRESS='([^']+)'/.exec(launched)?.[1] ?? '';
  const pid = Number(/DBUS_SESSION_BUS_PID=(\d+)/.exec(launched)?.[1]);
  if (pid) keyringPids.push(pid);
  const env = { DBUS_SESSION_BUS_ADDRESS: address };
  // A keyring of its own (never the runner's), created unlocked: one with a password is (an empty one is not created at all).
  const daemon = spawnSync('gnome-keyring-daemon', ['--unlock', '--components=secrets', '--daemonize'], { input: 'tavya-test', encoding: 'utf8',
    env: { ...process.env, ...env, XDG_DATA_HOME: path.join(directory, 'keyrings'), XDG_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-runtime-')) } });
  for (const line of daemon.stdout.split('\n')) { const [key, value] = line.split('='); if (key === 'GNOME_KEYRING_CONTROL' && value) Object.assign(env, { GNOME_KEYRING_CONTROL: value }); }
  return env;
}

const appEnv = () => ({ ...process.env, ...keyring, TAVYA_URL: g.url, TAVYA_DESKTOP_USER_DATA: userData, TAVYA_CONFIG_DIR: config, TAVYA_BROWSER: wrapper,
  ELECTRON_ENABLE_LOGGING: '0' }) as Record<string, string>;
const userNamespaces = spawnSync('unshare', ['-Ur', 'true']).status === 0;

async function launch() {
  app = await _electron.launch({ executablePath: electronPath!, args: [...(userNamespaces ? [] : ['--no-sandbox']), DESKTOP, '--password-store=gnome-libsecret'], env: appEnv() });
  await app.evaluate(({ shell }) => {
    (globalThis as any).__opened = [];
    shell.openExternal = async (url: string) => { (globalThis as any).__opened.push(url); };
  });
  page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  if (PACE) await app.evaluate(() => (globalThis as any).tavyaDesktop.window().setBounds({ x: 0, y: 0, width: 760, height: 860 }));
}
const desktop = <T>(fn: string, ...args: unknown[]) => app.evaluate((_electron, [name, rest]) => (globalThis as any).tavyaDesktop[name as string](...(rest as unknown[])), [fn, args] as const) as Promise<T>;
const browserView = async () => (await desktop<Record<string, any>>('browsers'))[ada.id] ?? {};

/** For a recording: the app's Profile → Browser, which lists tavya's browser once it is connected. */
async function showBrowsers() {
  await page.goto(`${g.url}/profile#browser`);
  const box = page.locator('[data-personal="browser"]');
  await box.locator('.personal-row').first().waitFor({ timeout: 10_000 }).catch(() => {});
  await box.scrollIntoViewIfNeeded().catch(() => {});
  await pause();
}

/** The task's agent: its token, acting for Ada. */
async function agent(title: string) {
  const created = await g.store.createTask({ projectId: project, title, workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
    createdBy: { kind: 'user' as const, userId: ada.id } });
  await g.store.numberTask(created.id);
  const caps = await g.authorization.capabilities(`user:${ada.id}`, project, org);
  const token = (await g.tokens.mint({ taskId: created.id, profileId: 'do', role: 'do', principal: `user:${ada.id}`, projectId: project,
    organizationId: org, ceiling: caps as any, grantorCaps: caps as any })).token;
  return { id: created.id, token };
}
/** person_browser as an agent calls it (the platform tool posts here). */
async function personBrowser(token: string, args: Record<string, unknown>) {
  await pause();
  const response = await fetch(`${g.url}/api/person-browser`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ browser: 'computer', ...args }) });
  return await response.json() as any;
}
const uidOf = (snapshot: string, name: RegExp) => snapshot.split('\n').find((line) => name.test(line))?.match(/uid=(\S+)/)?.[1];

/** The app's sign-in as a person makes it: the system browser's consent, back on the app's loopback listener. */
async function signInThroughTheBrowser() {
  const signedIn = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: g.url, 'content-type': 'application/json' },
    body: JSON.stringify({ email: ada.email, password: PASSWORD }) });
  const browserCookie = signedIn.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
  await page.goto(g.url);
  await page.locator('#app-sign-in').click();
  const opened = () => app.evaluate(() => (globalThis as any).__opened as string[]);
  await until(async () => (await opened()).some((url) => url.includes('/oauth/authorize')), 15_000, 'the consent page');
  const asked = new URL((await opened()).find((url) => url.includes('/oauth/authorize'))!);
  const authorize = await fetch(asked, { redirect: 'manual', headers: { cookie: browserCookie } });
  const request = new URL(authorize.headers.get('location')!, g.url).searchParams.get('request')!;
  const approved = await fetch(`${g.url}/api/oauth/authorizations/${request}/approve`, { method: 'POST',
    headers: { origin: g.url, cookie: browserCookie, 'content-type': 'application/json' }, body: '{}' });
  await fetch((await approved.json() as { redirectUri: string }).redirectUri);
  await page.locator('.rail').first().waitFor();
}

describe.skipIf(!runnable)('tavya’s browser from the desktop app', () => {
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-browser-'));
    userData = path.join(directory, 'app');
    config = path.join(directory, 'config');
    keyring = startKeyring();
    site = http.createServer((req, res) => {
      const pages: Record<string, string> = {
        '/': `<!doctype html><title>Shop</title><style>body{font:20px system-ui;margin:40px}button{font-size:20px}</style><h1>Shop</h1>
          <p>Blue kettle · €39</p><button onclick="document.title='Added';this.textContent='Added ✓'">Add to cart</button>`,
      };
      res.writeHead(pages[req.url ?? ''] ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(pages[req.url ?? ''] ?? 'not found');
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    sitePort = (site.address() as { port: number }).port;
    // The person's Chrome, as the app finds it (TAVYA_BROWSER): Playwright's Chromium, the test site mapped here. `exec` keeps the pipe (fds 3, 4).
    wrapper = path.join(directory, 'chrome.sh');
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(CHROMIUM)} ${userNamespaces ? '' : '--no-sandbox '}'--host-resolver-rules=MAP *.example 127.0.0.1' `
      + `${PACE ? '--window-position=760,0 --window-size=840,860' : '--window-size=1100,800'} "$@"\n`, { mode: 0o755 });

    g = await hostedGateway();
    await setRolloutStage(g.store, 'person-browser', 'on');
    const owner = await g.owner({ name: 'Ada', email: ada.email, password: PASSWORD, organization: 'Acme' });
    ada = { id: owner.user.id, email: ada.email };
    org = owner.organization.id;
    project = (await g.store.createProject('Shop', {}, org)).id;
    await g.authorization.grant('system:test', { principalId: `user:${ada.id}`, scopeKey: projectScope(project), profileId: 'developer' });
    trace('gateway up');
    await launch();
    trace('app launched');
    await signInThroughTheBrowser();
    trace('signed in');
  }, 180_000);

  afterAll(async () => {
    if (relay && relay.exitCode === null) { relay.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 3000)); }
    await app?.close().catch(() => {});
    await g?.close();
    site?.close();
    for (const pid of keyringPids) { try { process.kill(pid); } catch { /* gone */ } }
    spawnSync('pkill', ['-f', `gnome-keyring-daemon.*${keyring.GNOME_KEYRING_CONTROL ?? 'none'}`]);
    if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  it('“Open tavya’s browser” in the tray opens it for the account, as the person’s browser from the app; an agent drives it', async () => {
    // The sign-in left the app its own device token, in the keychain.
    await until(async () => (await desktop<{ saved: boolean }>('deviceToken')).saved, 10_000, 'the device token');
    const tray = await desktop<{ items: string[] }>('tray');
    expect(tray.items).toContain(ITEM);
    expect(await browserView()).toMatchObject({ enabled: false, checked: false, label: ITEM });
    if (PACE) {
      // The app on Profile, where the person's browsers are listed: tavya's browser appears there once it connects.
      await page.goto(`${g.url}/profile#browser`);
      await page.locator('[data-personal="browser"]').scrollIntoViewIfNeeded().catch(() => {});
      await pause();
    }
    caption('The tavya app: tick “Open tavya’s browser” in its menu');
    if (PACE) { await desktop('popupTray'); await pause(2500); await desktop('closeTrayPopup'); }
    expect(await desktop<boolean>('clickTray', ITEM)).toBe(true);
    await until(() => computers().length === 1, 60_000, 'tavya’s browser to connect');
    caption('A Chrome window of its own opens for Ada’s agents');
    const [connection] = computers();
    expect(connection).toMatchObject({ kind: 'computer', app: 'desktop', device: { version: (await app.evaluate(({ app: electron }) => electron.getVersion())) } });
    expect(connection.device.browser).toMatch(/^(Chrome|Chromium) \d+ on Linux$/);
    await until(async () => (await browserView()).status === 'online', 10_000, 'the tray to say it is open');
    expect(await browserView()).toMatchObject({ enabled: true, checked: true, label: ITEM });
    // On the CLI's profile for this account: `tavya relay` would open the very same one.
    const profile = path.join(config, 'browser', new URL(g.url).host.replace(/[^A-Za-z0-9.-]/g, '_'), ada.id);
    expect(JSON.parse(fs.readFileSync(path.join(profile, 'tavya-holder.json'), 'utf8'))).toMatchObject({ app: 'desktop' });
    // The server knows it as the app's: the step for it would name the app.
    expect(await devices().lastSeen(ada.id, 'computer-browser')).toMatchObject({ app: 'desktop' });

    if (PACE) await showBrowsers();
    caption('An agent drives it with person_browser');
    const work = await agent('Buy the kettle');
    const opened = await personBrowser(work.token, { action: 'new_page', url: `http://shop.example:${sitePort}/` });
    expect(opened, JSON.stringify(opened)).toMatchObject({ status: 'done' });
    const pageId = opened.data?.page_id ?? opened.page_id;
    const snapshot = await personBrowser(work.token, { action: 'take_snapshot', page_id: pageId });
    const text = snapshot.data?.snapshot ?? snapshot.snapshot ?? JSON.stringify(snapshot);
    expect(text).toContain('Blue kettle');
    const add = uidOf(text, /button "Add to cart"/);
    expect(add).toBeTruthy();
    caption('The agent clicks “Add to cart”');
    expect(await personBrowser(work.token, { action: 'click', uid: add, page_id: pageId })).toMatchObject({ status: 'done' });
    await until(async () => JSON.stringify(await personBrowser(work.token, { action: 'list_pages' })).includes('Added'), 10_000, 'the click');
    await pause(2 * PACE);
  }, 180_000);

  it('the computer off: the agent’s ask names the app (no command); back on, the app opens it again and the waiting task resumes by itself', async () => {
    const work = await agent('Check the order');
    caption('The computer goes off (the app quits): its browser goes with it');
    await app.close();
    await until(() => computers().length === 0, 20_000, 'it to go');
    const refused = await personBrowser(work.token, { action: 'list_pages' });
    expect(refused).toMatchObject({ status: 'refused', code: 'offline' });
    const asked = await personBrowser(work.token, { action: 'ask_person', why: 'Check the order' });
    expect(JSON.stringify(asked)).toMatch(/Open tavya’s browser on your computer/);
    const step = await devices().stepText(ada.id, 'computer-browser', { cause: 'away' });
    expect(step.title).toBe('Open tavya’s browser on your computer');
    expect(step.how).toMatch(/^In the tavya app, signed in as \*\*Ada\*\*, tick \*\*Open tavya’s browser\*\* in its menu/);
    expect(step.command).toBeUndefined();
    expect(step.how).not.toMatch(/tavya relay|terminal/);
    expect(await devices().waitingFor(work.id)).toEqual([expect.objectContaining({ user: ada.id, kind: 'computer-browser' })]);

    caption('The computer is back: the app starts, and opens tavya’s browser by itself');
    await launch();
    await until(() => computers().length === 1, 60_000, 'it to come back by itself');
    // The task waiting on it was woken (the durable queue), and the step closed itself: nothing for Ada to do.
    await until(async () => (await devices().waitingFor(work.id)).length === 0, 15_000, 'the waiter to be woken');
    const pending = await (g.gateway as any).deps.api.readPending(work.id);
    expect(JSON.stringify(pending)).toMatch(/tavya browser .* is connected to tavya again/);
    expect(await devices().openAsk?.(ada.id, 'computer-browser')).toBeFalsy();
    caption('The waiting task carries on');
    expect(await personBrowser(work.token, { action: 'list_pages' })).toMatchObject({ status: 'done' });
    if (PACE) { await showBrowsers(); await pause(3 * PACE); }
  }, 180_000);

  it('`tavya relay` beside it says the app has the account’s browser and leaves it; it opens it once the app lets go, and the app then says so', async () => {
    const grant = await (g.gateway as any).appGrants.create({ userId: ada.id, kind: 'cli', clientId: 'tavya-cli', name: 'laptop', createdBy: { kind: 'user' } });
    const token = (await (g.gateway as any).appGrants.issue(grant)).accessToken as string;
    const cli = path.join(directory, 'cli');
    fs.mkdirSync(cli, { recursive: true });
    fs.writeFileSync(path.join(cli, 'accounts.json'), JSON.stringify({ version: 2, default: g.url, servers: { [g.url]: { active: ada.id,
      accounts: { [ada.id]: { user: { id: ada.id, name: 'Ada', email: ada.email }, credential: { accessToken: token, expiresAt: Date.now() + 24 * 3600_000, clientId: 'tavya-cli' },
        addedAt: Date.now() } } } } }), { mode: 0o600 });
    relay = spawn(process.execPath, [path.resolve('bin/tavya.js'), 'relay'], { env: { ...process.env, TAVYA_URL: g.url, TAVYA_TOKEN: '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '',
      TAVYA_ACCOUNT: '', TAVYA_NO_KEYCHAIN: '1', TAVYA_BROWSER: wrapper,
      // The app's profiles are under the CLI's config directory; this relay's accounts file is beside them.
      TAVYA_CONFIG_DIR: config }, stdio: ['ignore', 'pipe', 'pipe'] });
    fs.copyFileSync(path.join(cli, 'accounts.json'), path.join(config, 'accounts.json'));
    relay.stdout!.on('data', (chunk) => { relayOutput += chunk; });
    relay.stderr!.on('data', (chunk) => { relayOutput += chunk; });
    await until(() => /tavya’s browser is open in the tavya app: your agents use that one\./.test(relayOutput), 30_000, 'the relay to say the app has it');
    await pause(1500);
    expect(computers()).toHaveLength(1);
    expect(computers()[0].app).toBe('desktop');

    expect(await desktop<boolean>('clickTray', ITEM)).toBe(true);
    await until(() => computers().length === 1 && computers()[0].app === 'cli', 60_000, 'the relay to open it');
    await until(async () => (await browserView()).status === 'off', 10_000, 'the app to close its own');
    expect(await desktop<boolean>('clickTray', ITEM)).toBe(true);
    await until(async () => (await browserView()).status === 'elsewhere', 20_000, 'the app to say the relay has it');
    expect(await browserView()).toMatchObject({ checked: true, label: `${ITEM} (open in tavya relay)` });
    expect(computers()).toHaveLength(1);
  }, 180_000);
});
