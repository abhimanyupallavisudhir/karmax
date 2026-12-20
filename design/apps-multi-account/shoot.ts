// Screens for the design of several accounts in the desktop and phone apps
// (wiki features/apps-multi-account): the real console against a real hosted
// gateway, each account in its own browser context (as each has its own
// partition in the apps), with the shell's TavyaAccounts plugin stood in for
// by the contract the design gives it. The native notification banners are
// drawn over the page as the OS shows them (prototypes).
//
//   npx tsx design/apps-multi-account/shoot.ts      → design/apps-multi-account/shots/*.png
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, signIn } from '../../tests/helpers/browser.js';
import { policyVersions } from '../../src/launch/legal.js';

const OUT = path.resolve('design/apps-multi-account/shots');
fs.mkdirSync(OUT, { recursive: true });
const PASSWORD = 'correct horse battery staple 42';

const g = await hostedGateway();
const browser = await launchChromium();
try {
  const ada = await g.owner({ name: 'Ada Lovelace', email: 'ada@acme.test', password: PASSWORD, organization: 'Acme' });
  const nisada = await g.owner({ name: 'Niṣāda', email: 'nisada@studio.test', password: PASSWORD, organization: 'Studio' });
  const grace = await g.identity.createUser({ name: 'Grace Hopper', email: 'grace@navy.test', password: PASSWORD });
  await g.store.recordPolicyAcceptance({ userId: grace.id, context: 'signup', versions: policyVersions('signup') });
  for (const id of [ada.user.id, nisada.user.id, grace.id]) await (g.identity as any).db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(id);

  // One sign-in per person (the gateway limits sign-ins), its cookies reused by every screen.
  const sessions = new Map<string, Awaited<ReturnType<BrowserContext['cookies']>>>();
  async function session(email: string) {
    if (!sessions.has(email)) {
      const context = await browser.newContext();
      await signIn(context, g.url, email, PASSWORD);
      sessions.set(email, await context.cookies());
      await context.close();
    }
    return sessions.get(email)!;
  }
  const task = async (owner: { user: { id: string }; organization: { id: string } }, projectId: string, title: string) => {
    const created = await g.store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: owner.user.id }, params: { prompt: title } });
    await g.store.numberTask(created.id);
    return (await g.store.getTask(created.id))!;
  };
  const project = async (email: string, owner: { organization: { id: string } }, name: string) => {
    const context = await browser.newContext();
    await context.addCookies(await session(email));
    const made = await consoleRequest(context, g.url, 'POST', `/api/organizations/${owner.organization.id}/projects`, { name });
    await context.close();
    return made as { id: string };
  };
  const acmeSite = await project('ada@acme.test', ada, 'Website');
  const studioLaunch = await project('nisada@studio.test', nisada, 'Launch');
  for (const title of ['Keep the cart when signing in', 'Shorter checkout page', 'Index the reading list overnight']) await task(ada, acmeSite.id, title);
  const launchPlan = await task(nisada, studioLaunch.id, 'Approve the launch plan');
  await task(nisada, studioLaunch.id, 'Press kit for the launch');

  const accounts = [
    { id: ada.user.id, name: 'Ada Lovelace', email: 'ada@acme.test', forMe: 0 },
    { id: nisada.user.id, name: 'Niṣāda', email: 'nisada@studio.test', forMe: 2 },
    { id: grace.id, name: 'Grace Hopper', email: 'grace@navy.test', signedOut: true },
  ];

  /** A context as one account's partition, with the shell's plugins as the design specifies them. */
  async function partition(platform: 'electron' | 'ios', state: Record<string, unknown> | null, email?: string): Promise<{ context: BrowserContext; page: Page }> {
    const phone = platform === 'ios';
    const context = await browser.newContext(phone
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 tavya-app' }
      : { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    if (email) await context.addCookies(await session(email));
    // A string, not a function: tsx's helpers (__name) do not exist in the page.
    await context.addInitScript({ content: `(() => {
      const platform = ${JSON.stringify(platform)}, state = ${JSON.stringify(state)};
      // Listeners are kept where the script can call them, as the shell would (a link, the tray).
      const listeners = window.__tavyaListeners = {};
      const plugin = (methods) => Object.assign({}, methods, {
        addListener: async (name, callback) => { (listeners[name] ||= []).push(callback); return { remove: async () => {} }; },
        removeAllListeners: async () => {} });
      const Plugins = {
        ...(state ? {} : { __before: true }),
        TavyaAccounts: plugin({ list: async () => state, here: async () => ({}), use: async () => {}, add: async () => {},
          cancelAdd: async () => {}, remove: async () => {}, route: async () => window.__route || {} }),
        App: plugin({}),
        TavyaSignIn: plugin({ open: () => new Promise(() => {}) }),
      };
      // Before: an app holding one account, as released (no TavyaAccounts).
      if (!state) { delete Plugins.TavyaAccounts; delete Plugins.__before; }
      if (platform === 'electron') Plugins.TavyaDesktop = plugin({ show: async () => {}, setBadge: async () => {}, getHotkey: async () => ({}),
        getLaunchAtLogin: async () => ({ enabled: false }), getUpdateStatus: async () => ({ state: 'none' }) });
      window.Capacitor = { isNativePlatform: () => true, getPlatform: () => platform, isPluginAvailable: (name) => name in Plugins, Plugins };
      // The app asks once for notifications after sign-in; these screens are about accounts.
      try { localStorage.setItem('karmax-native-push-asked', '1'); } catch {}
    })();` });
    const page = await context.newPage();
    return { context, page };
  }
  const shot = (page: Page, name: string) => page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const settle = (page: Page) => page.waitForTimeout(700);

  for (const platform of ['electron', 'ios'] as const) {
    const phone = platform === 'ios';
    const prefix = phone ? 'phone' : 'desktop';
    const home = { here: ada.user.id, active: ada.user.id, adding: false, accounts, canAdd: true };

    // 0. Before: the app as released holds one account; its profile entry is a link to Profile.
    {
      const { context, page } = await partition(platform, null, 'ada@acme.test');
      await page.goto(`${g.url}/acme`);
      await page.locator('#rail-profile').waitFor();
      await settle(page);
      if (phone) { await page.locator('#mobile-menu').click(); await page.waitForTimeout(400); }
      await shot(page, `${prefix}-0-before`);
      await context.close();
    }

    // 1. The switcher: the profile entry's menu (on a phone, inside the sidebar).
    {
      const { context, page } = await partition(platform, home, 'ada@acme.test');
      await page.goto(`${g.url}/acme`);
      await page.locator('#rail-profile').waitFor();
      await settle(page);
      if (phone) { await page.locator('#mobile-menu').click(); await page.waitForTimeout(400); }
      await page.locator('#rail-profile').click();
      await page.locator('#account-menu:not([hidden])').waitFor();
      await settle(page);
      await shot(page, `${prefix}-1-switcher`);
      await page.keyboard.press('Escape');

      // 4. A link none of the accounts can see.
      await page.goto(`${g.url}/acme`);
      await page.locator('#rail-profile').waitFor();
      await settle(page);
      const link = (route: unknown, path: string) => page.evaluate(([route, path]) => {
        (window as any).__route = route;
        for (const open of (window as any).__tavyaListeners.open || []) open({ path });
        for (const open of (window as any).__tavyaListeners.appUrlOpen || []) open({ url: `io.tavya.app://open?path=${encodeURIComponent(path)}` });
      }, [route, path] as const);
      await link({ none: true }, '/globex/payroll/tasks/7');
      await page.locator('.no-account').waitFor();
      await settle(page);
      await shot(page, `${prefix}-4-link-none`);

      // 5. A link two accounts can see, neither the task's person: which one.
      await page.goto(`${g.url}/acme`);
      await page.locator('#rail-profile').waitFor();
      await settle(page);
      await link({ choose: [ada.user.id, nisada.user.id] }, '/shared/roadmap');
      await page.locator('.account-choose-dialog').waitFor();
      await settle(page);
      await shot(page, `${prefix}-5-link-choose`);

      // 3a. A notification for another account, over the account in front (the OS's banner, drawn).
      await page.keyboard.press('Escape');
      await page.evaluate(({ phone, title, account, project }) => {
        const banner = document.createElement('div');
        banner.setAttribute('style', phone
          ? 'position:fixed;top:10px;left:10px;right:10px;z-index:9999;border-radius:22px;padding:12px 14px;background:rgba(245,245,247,.92);backdrop-filter:blur(20px);box-shadow:0 8px 30px rgba(0,0,0,.25);font:13px -apple-system,system-ui,sans-serif;color:#111;display:grid;grid-template-columns:38px 1fr auto;gap:2px 10px;align-items:center'
          : 'position:fixed;top:14px;right:14px;width:356px;z-index:9999;border-radius:14px;padding:12px 14px;background:rgba(246,246,248,.95);backdrop-filter:blur(20px);box-shadow:0 10px 34px rgba(0,0,0,.28);font:13px -apple-system,system-ui,sans-serif;color:#111;display:grid;grid-template-columns:38px 1fr auto;gap:2px 10px;align-items:center');
        const mark = [...document.querySelectorAll('.brand')].find((brand) => brand.getBoundingClientRect().width)?.firstElementChild?.outerHTML || '';
        banner.innerHTML = `<span style="grid-row:span 3;width:38px;height:38px;border-radius:9px;overflow:hidden;display:block">${mark}</span>
          <b style="font-size:13px">${title}</b><span style="color:#777;font-size:11px">now</span>
          <span style="grid-column:2/4;color:#333;font-weight:600">${account}</span>
          <span style="grid-column:2/4;color:#444">${project} · Needs your approval</span>`;
        const icon = banner.firstElementChild?.firstElementChild as HTMLElement | null;
        if (icon) Object.assign(icon.style, { width: '38px', height: '38px', display: 'block' });
        document.body.appendChild(banner);
      }, { phone, title: 'Approve the launch plan', account: 'Niṣāda', project: 'Launch' });
      await page.waitForTimeout(300);
      await shot(page, `${prefix}-3a-notification`);
      await context.close();
    }

    // 3b. Clicked: the app shows Niṣāda's account on that task.
    {
      const { context, page } = await partition(platform, { ...home, here: nisada.user.id, active: nisada.user.id }, 'nisada@studio.test');
      // The task's own page needs a running workflow; its project's list shows the same task, highlighted as a link to it would.
      await page.goto(`${g.url}/studio/launch?q=`);
      const row = page.locator(`.task-row[data-id="${launchPlan.id}"], .task-row:has-text("Approve the launch plan")`).first();
      await row.waitFor();
      await row.evaluate((element) => element.classList.add('cursor'));
      await page.waitForTimeout(800);
      await shot(page, `${prefix}-3b-opened-in-its-account`);
      await context.close();
    }

    // 2a. Add account: a new partition, signed out, showing the app's sign-in.
    {
      const { context, page } = await partition(platform, { ...home, here: null, active: ada.user.id, adding: true });
      await page.goto(g.url);
      await page.locator('#app-sign-in').waitFor();
      await settle(page);
      await shot(page, `${prefix}-2a-add-account`);
      await context.close();
    }

    // 2b. The system browser's consent page: who allows it, and Use another account.
    {
      const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
        : { viewport: { width: 1280, height: 800 } });
      await context.addCookies(await session('ada@acme.test'));
      const page = await context.newPage();
      await page.route('**/api/oauth/authorizations/**', (route) => route.fulfill({ json: {
        client: { id: phone ? 'tavya-app' : 'tavya-desktop', name: 'tavya', kind: 'first-party' }, redirectHost: phone ? 'io.tavya.app' : '127.0.0.1',
        approver: { name: 'Ada Lovelace', email: 'ada@acme.test' }, levels: [], requested: {} } }));
      await page.goto(`${g.url}/oauth/consent?request=req_demo`);
      await page.locator('#consent-allow').waitFor();
      await settle(page);
      await shot(page, `${prefix}-2b-consent-as`);
      await context.close();
    }

    // 6. An account whose sign-in ended (revoked elsewhere): its own page says so, in one line.
    {
      const { context, page } = await partition(platform, { ...home, here: grace.id, active: grace.id });
      await page.goto(g.url);
      await page.locator('#app-sign-in').waitFor();
      await settle(page);
      await shot(page, `${prefix}-6-signed-out`);
      await context.close();
    }
  }
  console.log(`screens in ${OUT}`);
} finally {
  await browser.close();
  await g.close();
}
