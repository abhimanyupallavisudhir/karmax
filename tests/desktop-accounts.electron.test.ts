// Several tavya accounts in the desktop app at once (wiki features/apps-multi-account), driven end to end:
// Electron through Playwright against a real hosted gateway, two people signing in through the system
// browser (the test plays it). Each account has its own view and browser partition (cookies, drafts),
// its own relay connection; the menu switches; a link opens in the account that can see it; a revoked
// sign-in marks only that account; Remove forgets it; the same person added again goes back to their view.
// Runs where desktop/ is installed and there is a display (desktop.yml), and skips elsewhere.
// Screens: KARMAX_SHOTS=design/apps-multi-account/after xvfb-run -a npx vitest run tests/desktop-accounts.electron.test.ts
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron, type ElectronApplication, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DesktopReleases } from '../src/gateway/desktop-downloads.js';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';

const DESKTOP = path.resolve('desktop');
const electronPath = (() => {
  try { return createRequire(path.join(DESKTOP, 'package.json'))('electron') as string; } catch { return null; }
})();
const runnable = !!electronPath && fs.existsSync(electronPath) && (process.platform !== 'linux' || !!process.env.DISPLAY);
const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';

let g: HostedGateway;
let app: ElectronApplication;
let userData: string;
const people: Record<string, { id: string; email: string; cookie: string; organizationId: string }> = {};
const desktop = <T = any>(name: string, ...args: unknown[]) =>
  app.evaluate((_electron, [fn, rest]) => (globalThis as any).tavyaDesktop[fn as string](...(rest as unknown[])), [name, args] as const) as Promise<T>;
const opened = () => app.evaluate(() => (globalThis as any).__opened as string[]);
const accountsNow = () => desktop<{ active: string | null; adding: string | null; accounts: Record<string, { slot: string; signedOut?: boolean }>; shown: string; views: string[] }>('accounts');

/** The page of an account's view: the Playwright page whose URL is the console and whose session is that account's. */
async function pageOf(userId: string): Promise<Page> {
  for (let tries = 0; tries < 100; tries++) {
    for (const page of app.windows()) {
      const me = await page.evaluate(async () => { try { const r = await fetch('/api/user/me'); return r.ok ? ((await r.json()) as { id: string }).id : null; } catch { return null; } }).catch(() => null);
      if (me === userId) return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no view signed in as ${userId}`);
}
/** The view in front (waiting for it to have loaded a page Playwright sees). */
async function shownPage(): Promise<Page> {
  for (let tries = 0; tries < 100; tries++) {
    const url = await app.evaluate(() => (globalThis as any).tavyaDesktop.view().getURL());
    for (const page of url ? app.windows() : []) {
      if (page.url() !== url) continue;
      // Several views can show the same URL: tell them apart by a mark main sets in the shown one.
      const mark = crypto.randomUUID();
      await app.evaluate((_e, value) => (globalThis as any).tavyaDesktop.view().executeJavaScript(`window.__mark=${JSON.stringify(value)}`), mark);
      if (await page.evaluate(() => (globalThis as any).__mark).catch(() => null) === mark) return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('no shown page');
}

/** The person signs in from the app's sign-in page: the system browser (played here) allows it as them. */
async function signInFrom(page: Page, email: string, button = '#app-sign-in') {
  const before = (await opened()).length;
  await page.locator(button).click();
  await expect.poll(async () => (await opened()).slice(before).find((url) => url.includes('/oauth/authorize'))).toBeTruthy();
  const asked = new URL((await opened()).slice(before).find((url) => url.includes('/oauth/authorize'))!);
  const authorize = await fetch(asked, { redirect: 'manual', headers: { cookie: people[email]!.cookie } });
  const request = new URL(authorize.headers.get('location')!, g.url).searchParams.get('request')!;
  const approved = await fetch(`${g.url}/api/oauth/authorizations/${request}/approve`, { method: 'POST',
    headers: { origin: g.url, cookie: people[email]!.cookie, 'content-type': 'application/json' }, body: '{}' });
  expect(approved.status).toBe(200);
  expect(await (await fetch((await approved.json() as { redirectUri: string }).redirectUri)).text()).toMatch(/Signed in/);
  return asked;
}

describe.skipIf(!runnable)('the desktop app with several accounts', () => {
  beforeAll(async () => {
    g = await hostedGateway(() => ({ desktopReleases: new DesktopReleases({ fetch: (async () => Response.json([])) as unknown as typeof fetch }), hostLocal: true }));
    for (const [name, email, organization] of [['Ada Lovelace', 'ada@acme.test', 'Acme'], ['Niṣāda', 'nisada@studio.test', 'Studio']] as const) {
      const made = await g.owner({ name, email, password: PASSWORD, organization });
      // Verified, as most people are: the screens show no reminder to confirm the address.
      await (g.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(made.user.id);
      const signedIn = await fetch(`${g.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: g.url, 'content-type': 'application/json',
        'x-forwarded-for': `198.51.100.${Object.keys(people).length + 10}` }, body: JSON.stringify({ email, password: PASSWORD }) });
      const cookie = signedIn.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
      people[email] = { id: made.user.id, email, cookie, organizationId: made.organization.id };
      const project = await fetch(`${g.url}/api/organizations/${made.organization.id}/projects`, { method: 'POST',
        headers: { origin: g.url, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: organization === 'Acme' ? 'Site' : 'Launch' }) });
      expect(project.status).toBe(200);
    }
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-desktop-accounts-'));
    app = await _electron.launch({ executablePath: electronPath!, args: [DESKTOP],
      env: { ...process.env, TAVYA_URL: g.url, TAVYA_DESKTOP_USER_DATA: userData, ELECTRON_ENABLE_LOGGING: '0' } as Record<string, string> });
    await app.evaluate(({ shell }) => {
      (globalThis as any).__opened = [];
      shell.openExternal = async (url: string) => { (globalThis as any).__opened.push(url); };
    });
    const first = await app.firstWindow();
    await first.locator('#app-sign-in').waitFor();
  }, 90_000);
  afterAll(async () => {
    await app?.close().catch(() => {});
    await g?.close();
    if (userData) fs.rmSync(userData, { recursive: true, force: true });
  });

  it('learns the first account in the default slot, then adds a second in a view of its own', async () => {
    const ada = people['ada@acme.test']!, nisada = people['nisada@studio.test']!;
    await signInFrom(await app.firstWindow(), ada.email);
    const adaPage = await pageOf(ada.id);
    await adaPage.locator('.rail').first().waitFor();
    await expect.poll(async () => (await accountsNow()).accounts[ada.id]?.slot).toBe('default');
    // The profile entry opens the accounts menu: Ada, Add account, Profile.
    await adaPage.locator('#rail-profile').click();
    const menu = adaPage.locator('#account-menu');
    await expect.poll(() => menu.isVisible()).toBe(true);
    expect(await menu.locator('.account-row').count()).toBe(1);
    // Add account: a new view in front, its sign-in saying so.
    await menu.locator('[data-add-account]').click();
    await expect.poll(async () => (await accountsNow()).adding).toBeTruthy();
    const adding = (await accountsNow()).adding!;
    expect(adding).not.toBe('default');
    expect((await accountsNow()).shown).toBe(adding);
    const addPage = await shownPage();
    await addPage.locator('#app-sign-in').waitFor();
    expect(await addPage.locator('#app-sign-in').innerText()).toBe('Add account');
    expect(await addPage.locator('#app-sign-in-cancel').count()).toBe(1);
    // The browser is asked to show whose sign-in it is first.
    const asked = await signInFrom(addPage, nisada.email);
    expect(asked.searchParams.get('prompt')).toBe('select_account');
    const nisadaPage = await pageOf(nisada.id);
    await nisadaPage.locator('.rail').first().waitFor();
    await expect.poll(async () => (await accountsNow()).accounts[nisada.id]?.slot).toBe(adding);
    const now = await accountsNow();
    expect(now).toMatchObject({ active: nisada.id, adding: null, shown: adding });
    expect(now.views.sort()).toEqual([adding, 'default'].sort());
    // The menu lists both, this one checked.
    await nisadaPage.locator('#rail-profile').click();
    const rows = nisadaPage.locator('#account-menu .account-row');
    await expect.poll(() => rows.count()).toBe(2);
    expect(await nisadaPage.locator('#account-menu .account-row[aria-checked="true"]').innerText()).toMatch(/Niṣāda/);
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await app.evaluate(() => (globalThis as any).tavyaDesktop.window().setSize(1280, 800));
      await nisadaPage.screenshot({ path: path.join(SHOTS, 'desktop-accounts-menu.png') });
    }
    await nisadaPage.keyboard.press('Escape');
  });

  it('keeps each account’s cookies and drafts to itself', async () => {
    const adaPage = await pageOf(people['ada@acme.test']!.id), nisadaPage = await pageOf(people['nisada@studio.test']!.id);
    await adaPage.evaluate(() => (globalThis as any).localStorage.setItem('draft-test', 'Ada’s draft'));
    expect(await nisadaPage.evaluate(() => (globalThis as any).localStorage.getItem('draft-test'))).toBeNull();
    const cookies = await app.evaluate(async ({ session }, url) => {
      const all = await Promise.all([session.defaultSession, ...[...new Set((globalThis as any).tavyaDesktop.accounts().views)]
        .filter((slot: any) => slot !== 'default').map((slot: any) => session.fromPartition(`persist:tavya-${slot}`))]
        .map((ses: any) => ses.cookies.get({ url })));
      return all.map((list: any[]) => list.filter((cookie) => cookie.name.includes('session_token')).length);
    }, g.url);
    expect(cookies).toEqual([1, 1]);
  });

  it('switches from the menu, each view as it was left', async () => {
    const ada = people['ada@acme.test']!;
    const nisadaPage = await pageOf(people['nisada@studio.test']!.id);
    await nisadaPage.goto(`${g.url}/studio/launch`);
    await nisadaPage.locator('#rail-profile').click();
    await nisadaPage.locator(`#account-menu [data-account="${ada.id}"]`).click();
    await expect.poll(async () => (await accountsNow()).shown).toBe('default');
    expect((await accountsNow()).active).toBe(ada.id);
    expect(nisadaPage.url()).toBe(`${g.url}/studio/launch`);
  });

  it('opens a link in the account that can see it, read first', async () => {
    const ada = people['ada@acme.test']!, nisada = people['nisada@studio.test']!;
    const adaPage = await pageOf(ada.id);
    const route = (target: string, as?: string) => adaPage.evaluate(([p, a]) => (globalThis as any).Capacitor.Plugins.TavyaAccounts.route({ path: p, ...(a ? { as: a } : {}) }), [target, as] as const);
    expect(await route('/acme/site')).toEqual({ id: ada.id });
    expect(await route('/studio/launch')).toEqual({ id: nisada.id });
    expect(await route('/inbox', nisada.id)).toEqual({ id: nisada.id });
    expect(await route('/elsewhere/project')).toEqual({ none: true });
    // Opening it moves to that account's view, on that page.
    await adaPage.evaluate((id) => (globalThis as any).Capacitor.Plugins.TavyaAccounts.use({ id, path: '/studio/launch?q=open' }), nisada.id);
    await expect.poll(async () => (await accountsNow()).shown).toBe((await accountsNow()).accounts[nisada.id]!.slot);
    const nisadaPage = await pageOf(nisada.id);
    await expect.poll(() => nisadaPage.url()).toBe(`${g.url}/studio/launch?q=open`);
  });

  it('runs a relay connection per account', async () => {
    const ada = people['ada@acme.test']!, nisada = people['nisada@studio.test']!;
    for (const id of [ada.id, nisada.id]) {
      const page = await pageOf(id);
      await page.evaluate(() => (globalThis as any).Capacitor.Plugins.TavyaRelay.set({ enabled: true }));
    }
    await expect.poll(async () => Object.values(await desktop<Record<string, { status: string }>>('relays')).map((relay) => relay.status), { timeout: 15_000 })
      .toEqual(['online', 'online']);
    for (const id of [ada.id, nisada.id]) {
      const page = await pageOf(id);
      await expect.poll(async () => (await page.evaluate(async () => (await fetch('/api/user/relay')).json() as Promise<{ relay: { online: boolean } }>)).relay.online).toBe(true);
    }
    // The tray: each account's switch under one item, each For me a switcher.
    const tray = await desktop<{ items: string[] }>('tray');
    expect(tray.items).toEqual(expect.arrayContaining(['Ada Lovelace', 'Niṣāda', 'Route agents’ browsing through this computer']));
  });

  it('marks only the account whose sign-in was revoked; the other keeps working', async () => {
    const ada = people['ada@acme.test']!, nisada = people['nisada@studio.test']!;
    // Ada revokes the app's sign-in from another browser (Profile → Apps and tokens).
    const grants = (await (await fetch(`${g.url}/api/user/app-grants`, { headers: { cookie: ada.cookie } })).json() as { grants: Array<{ id: string; clientId: string }> }).grants;
    const app_ = grants.find((grant) => grant.clientId === 'tavya-desktop')!;
    expect((await fetch(`${g.url}/api/user/app-grants/${app_.id}`, { method: 'DELETE', headers: { origin: g.url, cookie: ada.cookie } })).status).toBe(200);
    // Ada's view, reloaded, is signed out: it says so, and only Ada is marked.
    const slots = await accountsNow();
    await app.evaluate(({ webContents, session }) => {
      for (const contents of webContents.getAllWebContents()) if (contents.session.getStoragePath() === session.defaultSession.getStoragePath()) contents.reload();
    });
    await expect.poll(async () => (await accountsNow()).accounts[ada.id]?.signedOut, { timeout: 15_000 }).toBe(true);
    expect(slots.accounts[nisada.id]!.signedOut).toBeUndefined();
    expect((await accountsNow()).accounts[nisada.id]!.signedOut).toBeUndefined();
    const nisadaPage = await pageOf(nisada.id);
    expect(await nisadaPage.evaluate(async () => (await fetch('/api/user/me')).status)).toBe(200);
    await expect.poll(async () => (await desktop<Record<string, { status: string }>>('relays'))[nisada.id]!.status).toBe('online');
    // Ada's page: "Ada Lovelace was signed out", Sign in again, Other accounts, Remove.
    await nisadaPage.locator('#rail-profile').click();
    await nisadaPage.locator(`#account-menu [data-account="${ada.id}"]`).click();
    await expect.poll(async () => (await accountsNow()).shown).toBe('default');
    const ended = await shownPage();
    await ended.locator('.app-sign-in-ended').waitFor();
    expect(await ended.locator('.app-sign-in-ended').innerText()).toMatch(/Ada Lovelace was signed out/);
    expect(await ended.locator('#app-sign-in').innerText()).toBe('Sign in again');
    if (SHOTS) await ended.screenshot({ path: path.join(SHOTS, 'desktop-accounts-signed-out.png') });
    // Signing in again names Ada (the consent page refuses another account).
    await ended.locator('#app-sign-in').click();
    await expect.poll(async () => (await opened()).filter((url) => url.includes('login_hint=')).length).toBeGreaterThan(0);
    expect(new URL((await opened()).filter((url) => url.includes('login_hint=')).at(-1)!).searchParams.get('login_hint')).toBe(ada.id);
    // Remove instead: Ada is forgotten here, her storage wiped; Niṣāda is shown.
    await ended.reload();
    await ended.locator('#app-sign-in-remove').waitFor();
    await ended.locator('#app-sign-in-remove').click();
    await expect.poll(async () => Object.keys((await accountsNow()).accounts)).toEqual([nisada.id]);
    expect((await accountsNow()).views).toEqual([(await accountsNow()).accounts[nisada.id]!.slot]);
    expect(await app.evaluate(async ({ session }, url) => (await session.defaultSession.cookies.get({ url })).length, g.url)).toBe(0);
  });

  it('adding the same person again goes back to their view', async () => {
    const nisada = people['nisada@studio.test']!;
    const nisadaPage = await pageOf(nisada.id);
    await nisadaPage.evaluate(() => (globalThis as any).Capacitor.Plugins.TavyaAccounts.add());
    await expect.poll(async () => (await accountsNow()).adding).toBe('default');
    const addPage = await shownPage();
    await addPage.locator('#app-sign-in').waitFor();
    await signInFrom(addPage, nisada.email);
    await expect.poll(async () => (await accountsNow()).adding).toBeNull();
    const now = await accountsNow();
    expect(Object.keys(now.accounts)).toEqual([nisada.id]);
    expect(now.shown).toBe(now.accounts[nisada.id]!.slot);
    expect(now.views).toEqual([now.accounts[nisada.id]!.slot]);
  });
  it('removing one account wipes its storage, token and files, leaves the others as they were, and signs it out on tavya once online', async () => {
    const ada = people['ada@acme.test']!, nisada = people['nisada@studio.test']!;
    // Ada again, beside Niṣāda (the freed default slot).
    await (await pageOf(nisada.id)).evaluate(() => (globalThis as any).Capacitor.Plugins.TavyaAccounts.add());
    await expect.poll(async () => (await accountsNow()).adding).toBe('default');
    const addPage = await shownPage();
    await addPage.locator('#app-sign-in').waitFor();
    await signInFrom(addPage, ada.email);
    await expect.poll(async () => (await accountsNow()).accounts[ada.id]?.slot).toBe('default');
    const nisadaSlot = (await accountsNow()).accounts[nisada.id]!.slot;
    const adaPage = await pageOf(ada.id), nisadaPage = await pageOf(nisada.id);
    for (const page of [adaPage, nisadaPage]) await page.evaluate(() => (globalThis as any).localStorage.setItem('draft-test', 'kept?'));
    // Each account's offline files, and its device token where the keychain keeps one.
    const dirOf = (slot: string) => desktop<string>('slotDir', slot);
    const [adaDir, nisadaDir] = [await dirOf('default'), await dirOf(nisadaSlot)];
    for (const dir of [adaDir, nisadaDir]) {
      fs.mkdirSync(path.join(dir, 'offline-files'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'offline-files', 'marker'), 'x');
    }
    const nisadaToken = fs.existsSync(path.join(nisadaDir, 'device-token.bin'));
    const desktopGrants = async (cookie: string) => ((await (await fetch(`${g.url}/api/user/app-grants`, { headers: { cookie } })).json()) as { grants: Array<{ clientId: string }> })
      .grants.filter((grant) => grant.clientId === 'tavya-desktop').length;
    expect(await desktopGrants(ada.cookie)).toBe(1);
    const nisadaGrants = await desktopGrants(nisada.cookie);

    // Offline: tavya can't be told at once.
    await app.evaluate(() => {
      const pending = (globalThis as any).tavyaDesktop.revocations();
      pending.online = pending.fetcher;
      pending.fetcher = async () => { throw new TypeError('fetch failed'); };
    });
    await nisadaPage.evaluate((id) => (globalThis as any).Capacitor.Plugins.TavyaAccounts.remove({ id }), ada.id);
    await expect.poll(async () => Object.keys((await accountsNow()).accounts)).toEqual([nisada.id]);
    expect((await accountsNow()).views).toEqual([nisadaSlot]);
    // Ada's: cookies, storage, offline files and token gone.
    const cookies = () => app.evaluate(async ({ session }, [url, slot]) => [
      (await session.defaultSession.cookies.get({ url })).length,
      (await session.fromPartition(`persist:tavya-${slot}`).cookies.get({ url })).length,
    ], [g.url, nisadaSlot] as const);
    await expect.poll(cookies).toEqual([0, 1]);
    await expect.poll(() => fs.existsSync(path.join(adaDir, 'offline-files', 'marker'))).toBe(false);
    expect(fs.existsSync(path.join(adaDir, 'device-token.bin'))).toBe(false);
    // Niṣāda's: all as it was, still signed in.
    expect(fs.existsSync(path.join(nisadaDir, 'offline-files', 'marker'))).toBe(true);
    expect(fs.existsSync(path.join(nisadaDir, 'device-token.bin'))).toBe(nisadaToken);
    expect(await nisadaPage.evaluate(() => (globalThis as any).localStorage.getItem('draft-test'))).toBe('kept?');
    expect(await nisadaPage.evaluate(async () => (await fetch('/api/user/me')).status)).toBe(200);
    expect(await desktopGrants(nisada.cookie)).toBe(nisadaGrants);
    // Ada's sign-in is still live on tavya, and kept only to end it.
    await expect.poll(() => app.evaluate(() => (globalThis as any).tavyaDesktop.revocations().size)).toBe(1);
    expect(await desktopGrants(ada.cookie)).toBe(1);

    // Back online: the next try ends it, and nothing is left to end.
    expect(await app.evaluate(async () => {
      const pending = (globalThis as any).tavyaDesktop.revocations();
      pending.fetcher = pending.online;
      return pending.flush();
    })).toBe(0);
    expect(await desktopGrants(ada.cookie)).toBe(0);
    expect(await desktopGrants(nisada.cookie)).toBe(nisadaGrants);
    expect(await nisadaPage.evaluate(async () => (await fetch('/api/user/me')).status)).toBe(200);
  });
});
