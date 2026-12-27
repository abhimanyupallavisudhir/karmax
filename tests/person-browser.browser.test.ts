// Agents in a person's own browser, end to end (wiki features/browser-extension):
// real Temporal, worker and gateway with real identity; a task whose (mock)
// agent calls person_browser through the gateway; a real Chromium with the
// unpacked tavya extension, signed in through the real consent page, connected
// over its one outbound socket; local test sites mapped by the browser's
// resolver. Covers: sign-in, the site card, the agent's own tab group in its
// own window, snapshot as untrusted data, a consequential click refused until
// the person approves it on its card, a blocked site refused (asked for or
// navigated to), a sensitive site, a stopped download, Stop from the popup,
// and the person's own tab untouched throughout. The log holds no page text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type BrowserContext, type Locator, type Page, type Worker } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { IdentityService } from '../src/auth/identity.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { bundledExtensionId } from '../src/auth/browser-extension-ids.js';
import { newId } from '../src/util/id.js';
import manifest from '../browser-extension/manifest.json' with { type: 'json' };

const EXTENSION = path.resolve('browser-extension');
const SHOTS = process.env.KARMAX_SHOTS;
let h: Harness, gateway: Awaited<ReturnType<Harness['startGateway']>>, identity: IdentityService;
let context: BrowserContext, worker: Worker, site: http.Server, sitePort = 0, url = '', cookie = '', userId = '';
let profile = '';
// Vault logins typed blind (fill_credential with a uid): https pages, since a vault value is typed only into one.
let secureSite: https.Server, securePort = 0;
const SECURE_PAGES: Record<string, string> = {
  'login.acme.example/': `<!doctype html><title>Sign in</title><h1>Sign in to Acme</h1>
    <form action="/done" method="post"><label>Email <input id="email" name="email" autocomplete="username"></label>
    <label>Password <input id="pw" type="password" name="password" autocomplete="current-password"></label><button type="submit">Sign in</button></form>
    <button onclick="pw.type = pw.type === 'password' ? 'text' : 'password'">Show password</button>
    <label>Echo <input id="echo" readonly></label>
    <script>pw.addEventListener('input', () => { sessionStorage.setItem('typed', pw.value); echo.value = pw.value; }); echo.value = sessionStorage.getItem('typed') || '';</script>
    <iframe title="Partner offers" src="https://ads.acme.example:SPORT/frame"></iframe>`,
  'ads.acme.example/frame': '<!doctype html><title>Offers</title><label>Offer password <input id="pw" type="password"></label>',
  'www.acme.example/': '<!doctype html><title>Acme</title><h1>Acme</h1><iframe title="Acme sign-in" src="https://login.acme.example:SPORT/frame"></iframe>',
  'login.acme.example/frame': '<!doctype html><title>Embedded sign-in</title><label>Frame password <input id="pw" type="password"></label>',
  'other.example/': '<!doctype html><title>Other</title><label>Other password <input id="pw" type="password" autofocus></label>',
};
const previousGateway = process.env.KARMAX_GATEWAY_URL;
const requests: string[] = [];

const PAGES: Record<string, string> = {
  'shop.example/': `<!doctype html><title>Shop</title><h1>Shop</h1><p>secret-page-text-7Q</p>
    <button onclick="document.title='Added'">Add to cart</button>
    <form action="/order" method="post"><input type="hidden" name="method" value="card"><input type="hidden" name="action" value="buy"><button>Place order</button></form>
    <a href="http://blocked.example:PORT/">Partner</a> <a href="http://mybank.example:PORT/">My bank</a>
    <button onclick="setTimeout(() => { location.href = 'http://mycreditunion.example:PORT/'; }, 2500)">Sign in later</button> <a href="/invoice.bin" download>Invoice</a> <a href="/terms" target="_blank">Terms</a>
    <label>Note <input id="note" aria-label="Note"></label>`,
  'shop.example/order': '<!doctype html><title>Ordered</title><h1>Order placed</h1>',
  'shop.example/terms': '<!doctype html><title>Terms</title><h1>Terms</h1>',
  'news.example/': '<!doctype html><title>News</title><h1>news</h1>',
  'blocked.example/': '<!doctype html><title>Blocked</title><h1>should never load in an agent tab</h1>',
  'mybank.example/': '<!doctype html><title>Bank</title><h1>bank</h1>',
  'mycreditunion.example/': '<!doctype html><title>Credit union</title><h1>credit union</h1>',
  'mine.example/': '<!doctype html><title>Mine</title><textarea aria-label="Draft"></textarea>',
  // tavya-error 1e384b0e56bc63fa: a payment form that is another site's frame (its own process), opening its card check in a popup window.
  'shop.example/checkout': `<!doctype html><title>Checkout</title><h1>Checkout</h1>
    <iframe title="Complete your purchase" src="http://pay.example:PORT/form" width="500" height="240" style="margin:50px 0 0 80px;border:6px solid #ccc"></iframe>`,
  'pay.example/form': `<!doctype html><title>Pay</title><p>Order total: $5.00</p>
    <label>Name on card <input oninput="echo.textContent = 'Card holder: ' + this.value"></label>
    <button onclick="window.open('/verify', 'verify', 'popup,width=420,height=480'); state.textContent = 'Waiting for the card check'">Check my card</button>
    <p id="echo"></p><p id="state"></p>`,
  'pay.example/verify': "<!doctype html><title>Verify it's you</title><h1>Verify it's you</h1>",
  // #1786: the Chrome Web Store's "Add new item" dialog, reduced: its real file input is hidden behind "Select file".
  'store.example/new': `<!doctype html><title>Add new item</title><div role="dialog" aria-label="Add new item">
    <button id="pick">Select file</button><input id="file" type="file" accept=".zip" hidden
      onchange="file.files[0].text().then((text) => { document.title = 'Got ' + file.files[0].name + ': ' + text; })">
    <script>pick.onclick = () => file.click();</script></div>`,
};

beforeAll(async () => {
  site = http.createServer((req, res) => {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    requests.push(`${req.method} ${host}${req.url}`);
    if (req.url === '/invoice.bin') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=invoice.bin' }); return void res.end('x'.repeat(100)); }
    const body = PAGES[`${host}${req.url}`];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end((body ?? 'not found').replaceAll('PORT', String(sitePort)));
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  sitePort = (site.address() as { port: number }).port;
  const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-ext-tls-'));
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=acme.example',
    '-keyout', path.join(tlsDir, 'tls.key'), '-out', path.join(tlsDir, 'tls.crt')], { stdio: 'ignore' });
  secureSite = https.createServer({ key: fs.readFileSync(path.join(tlsDir, 'tls.key')), cert: fs.readFileSync(path.join(tlsDir, 'tls.crt')) }, (req, res) => {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    const body = SECURE_PAGES[`${host}${req.url}`];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end((body ?? 'not found').replaceAll('SPORT', String(securePort)));
  });
  await new Promise<void>((resolve) => secureSite.listen(0, '127.0.0.1', resolve));
  securePort = (secureSite.address() as { port: number }).port;
  fs.rmSync(tlsDir, { recursive: true, force: true });

  const port = await findFreePortFrom(49310);
  identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
  h = await bootHarness('mock', undefined, { apiAuthorization: true });
  gateway = await h.startGateway({ identity, port });
  url = gateway.url;
  process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  await setRolloutStage(h.store, 'person-browser', 'on');
  const setup = await fetch(`${url}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'correct horse battery staple' }) });
  expect(setup.status).toBe(200);
  cookie = setup.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
  userId = ((await (await fetch(`${url}/api/session`, { headers: { cookie } })).json()) as { user: { id: string } }).user.id;

  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-ext-profile-'));
  context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1200, height: 800 }, locale: 'en-US',
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', `--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`,
      '--host-resolver-rules=MAP *.example 127.0.0.1', '--ignore-certificate-errors'] });
  context.setDefaultTimeout(15_000);
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const [name, value] = cookie.split('=');
  await context.addCookies([{ name: name!, value: value!, url }]);
}, 120_000);

afterAll(async () => {
  await context?.close().catch(() => {});
  await gateway?.close();
  await h?.stop();
  await identity?.close();
  site?.close();
  secureSite?.close();
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  if (previousGateway === undefined) delete process.env.KARMAX_GATEWAY_URL; else process.env.KARMAX_GATEWAY_URL = previousGateway;
});

const api = async (method: string, route: string, body?: unknown) => {
  const response = await fetch(`${url}${route}`, { method, headers: { cookie, origin: url, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  // The popup is a 340-pixel-wide page: just it.
  if (page.url().startsWith('chrome-extension://')) await page.locator('body').screenshot({ path: path.join(SHOTS, `${name}.png`) });
  else await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
/** With KARMAX_SHOTS: `name`-desktop (1280 px) and `name`-phone (390 px) of what `target` finds, `prepare` run after each resize. */
const shotBoth = async (page: Page, name: string, target: () => Locator | Page, prepare?: () => Promise<void>, options: { tall?: boolean } = {}) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const before = page.viewportSize();
  for (const [suffix, width, height] of [['desktop', 1280, 900], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height: options.tall ? 1800 : height });
    // Let the resized page settle first: a scroll it causes would close an open Always ▾.
    await page.waitForTimeout(500);
    if (prepare) await prepare();
    await page.waitForTimeout(100);
    const t = target();
    await t.screenshot({ path: path.join(SHOTS, `${name}-${suffix}.png`) });
  }
  if (before) await page.setViewportSize(before);
};
/** The extension's own view of tabs, groups and debugger attachments (its service worker). */
const inExtension = <T>(fn: string): Promise<T> => worker.evaluate(fn) as Promise<T>;
/** Tabs the extension itself has a debugger session on (Playwright's own sessions do not count). */
const extensionAttached = () => inExtension<number[]>(`(async () => {
  const out = [];
  for (const tab of await chrome.tabs.query({})) {
    try { await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { expression: '1' }); out.push(tab.id); } catch {}
  }
  return out;
})()`);

async function popup(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${bundledExtensionId()}/popup.html`);
  return page;
}

it('signs the extension in through tavya’s consent page, and its socket connects', async () => {
  const page = await popup();
  await page.locator('#sign-in').waitFor();
  await shot(page, 'popup-signed-out');
  await page.locator('.server summary').click();
  await page.locator('#server').fill(url);
  const consent = context.waitForEvent('page');
  await page.locator('#sign-in').click();
  const window = await Promise.race([consent, page.locator('#sign-in-error:not(:empty)').waitFor().then(async () => {
    throw new Error(`sign-in failed: ${await page.locator('#sign-in-error').innerText()}`); })]);
  await window.locator('#consent-allow').waitFor();
  expect(await window.locator('.grant-title').innerText()).toMatch(/in this browser/);
  await shot(window, 'consent');
  await window.locator('#consent-allow').click();
  await page.locator('#stop').waitFor({ state: 'visible' });
  await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.map((b: any) => b.online), { timeout: 15_000 }).toEqual([true]);
  // Its token opens its socket, never the API.
  const { auth } = await inExtension<{ auth: { access: string } }>(`chrome.storage.local.get('auth')`);
  expect((await fetch(`${url}/api/projects`, { headers: { authorization: `Bearer ${auth.access}` } })).status).toBe(401);
  await page.close();
}, 60_000);

it('an agent works in its own tab group, asks for a site, a consequential click and nothing else; refuses blocked sites; stops', async () => {
  // The person's own tab, with something typed in it: it must stay exactly as it is.
  const mine = await context.newPage();
  await mine.goto(`http://mine.example:${sitePort}/`);
  await mine.locator('textarea').fill('my private draft');
  const repo = await h.makeRepo(newId('browser'));
  // A short name: its tab group is titled "shop #N" (a long one falls back to "tavya #N").
  const project = await h.store.createProject('Shop', { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const shop = `http://shop.example:${sitePort}/`;
  const tool = (args: Record<string, unknown>) => `@tool person_browser ${JSON.stringify(args)}`;
  // Ada's Autonomy asks before opening a site (Read and browse: Ask me; Balanced opens sites freely): this journey is about the cards.
  await api('PATCH', '/api/user/autonomy', { cells: { read: 'ask' } });
  // The person's For you list, open in a tab of its own.
  const home = await context.newPage();
  await home.goto(`${url}/`);
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Buy the thing', workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt: `${tool({ action: 'new_page', url: shop })}\n${tool({ action: 'take_snapshot' })}\n@pause 60` } });
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  const results = (text: string) => text.split('\n').filter((line) => line.startsWith('person_browser: ')).map((line) => JSON.parse(line.slice('person_browser: '.length)));
  const openCards = async () => (await api('GET', `/api/tasks/${task.id}/elicitations`)).filter((c: any) => c.status === 'open');
  /** With KARMAX_SHOTS: the console's own view of this task (its card) or a page, as the person sees it. */
  const consoleShot = async (name: string, route?: string) => {
    if (!SHOTS) return;
    const page = await context.newPage();
    // The console's addresses: /<organization>/<project>/tasks/<number> (web/app.js taskAddress).
    const slug = (text: string) => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    const organization = (await h.store.getOrganization(project.organizationId ?? 'org_personal'))!;
    const address = route ?? `/${organization.slug || slug(organization.name)}/${slug(project.name)}/tasks/${task.num}`;
    await page.goto(`${url}${address}`);
    // The task page's ask is on its Status card (Needs you): the ask's one place there (#1592).
    const target = route ? page.locator('[data-personal="browser"]') : page.locator('#task-status .todo-item:has([data-todo-action])').first();
    await target.waitFor();
    await target.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    fs.mkdirSync(SHOTS, { recursive: true });
    await (route ? target : page).screenshot({ path: path.join(SHOTS, `${name}.png`) });
    await page.close();
  };
  const answer = async (match: RegExp, action: 'accept' | 'decline', shotName?: string) => {
    let card: any;
    await expect.poll(async () => (card = (await openCards()).find((c: any) => match.test(c.message))) !== undefined, { timeout: 30_000 }).toBe(true);
    if (shotName) await consoleShot(shotName);
    expect(card.source.kind).toBe('browser');
    expect(card.mayDecide).toBe(true);
    await api('POST', `/api/tasks/${task.id}/elicitations/${card.id}`, { action });
    return card;
  };
  /** A card answered from For you (task #1567): its row offers the task page's own answers, in one click. */
  const forYouCard = (page: Page, match: RegExp) => page.locator('.task-row', { hasText: 'Buy the thing' }).locator('[data-ask]', { hasText: match });
  const answerFromForYou = async (page: Page, match: RegExp, label: string, shotName?: string) => {
    let card: any;
    await expect.poll(async () => (card = (await openCards()).find((c: any) => match.test(c.message))) !== undefined, { timeout: 30_000 }).toBe(true);
    const row = forYouCard(page, match);
    await row.getByRole('button', { name: label, exact: true }).waitFor({ timeout: 10_000 });
    if (shotName) { await page.waitForTimeout(300); await shot(page, shotName); }
    await row.getByRole('button', { name: label, exact: true }).click();
    await row.waitFor({ state: 'detached', timeout: 10_000 });
    return card;
  };
  let seen = 0;
  const turn = async (text?: string) => {
    if (text) await h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text: `${text}\n@pause 60` });
    try { await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(seen); }
    catch {
      const v = await view();
      throw new Error(`no reply: ${JSON.stringify({ status: v.status, stage: v.stage, waitingFor: v.waitingFor, messages: v.messages.map((m: any) => [m.author, String(m.text).slice(0, 300)]),
        events: (await h.store.eventsSince(task.id, 0)).slice(-25).map((e: any) => [e.type, JSON.stringify(e.payload).slice(0, 300)]) }, null, 1)}`);
    }
    const all = await replies();
    seen = all.length;
    return results(all.at(-1)!);
  };

  // 1. A site nobody decided on: a card for the person; allowed, the page opens in the agent's own group and window.
  // While the card is open (the agent mid-turn, the task Working), the task is in the person's For me (and the bell) at
  // its urgency, live; answered, it leaves both (personal-website #9).
  const organizationId = project.organizationId ?? 'org_personal';
  const asking = async () => (await api('GET', `/api/inbox?organizationId=${organizationId}`))
    .filter((item: any) => item.taskId === task.id && item.kind === 'approval-requested' && item.actionable);
  const forYouRow = () => home.locator('.task-row', { hasText: 'Buy the thing' });
  await expect.poll(async () => (await openCards()).length, { timeout: 30_000 }).toBe(1);
  expect((await view()).status).toBe('active');
  await expect.poll(asking, { timeout: 5_000 }).toEqual([expect.objectContaining({ urgency: 'high' })]);
  await expect.poll(async () => (await forYouRow().count()) ? forYouRow().innerText() : '', { timeout: 5_000 }).toMatch(/Needs you: approval[\s\S]*high/);
  // Its card is on the row, the task page's own card (Allow once · Deny · Always ▾), and is answered there in one click.
  await consoleShot('card-site');
  // On the task page too it is the one ask card: Allow once · Deny · Always ▾ on its Status item.
  {
    const page = await context.newPage();
    const slug = (text: string) => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    const organization = (await h.store.getOrganization(project.organizationId ?? 'org_personal'))!;
    await page.goto(`${url}/${organization.slug || slug(organization.name)}/${slug(project.name)}/tasks/${task.num}`);
    const item = page.locator('#task-status .todo-item', { hasText: /shop\.example/ }).locator('[data-ask-card]');
    await item.locator('summary').waitFor({ timeout: 15_000 });
    expect(await item.locator(':scope > button').allInnerTexts()).toEqual(['Allow once', 'Deny']);
    expect(await item.locator('summary').innerText()).toBe('Always ▾');
    await item.locator('summary').click();
    expect((await item.getByRole('menuitem').allInnerTexts()).map((text) => text.split('\n')[0])).toEqual(['Always allow shop.example', 'Read and browse: always allow', 'Delegated needs an Authorizer · Choose…']);
    if (SHOTS) {
      // Scrolling closes an open Always ▾ (web/app.js): scroll first, then open it.
      const openMenu = async (ask: Locator) => {
        await ask.scrollIntoViewIfNeeded(); await page.waitForTimeout(150);
        if (!(await ask.locator('details.ask-always').evaluate((d) => (d as unknown as { open: boolean }).open))) await ask.locator('summary').click();
        await ask.getByRole('menuitem').first().waitFor(); await page.waitForTimeout(250);
      };
      await page.setViewportSize({ width: 1280, height: 900 }); await openMenu(item);
      await page.screenshot({ path: path.join(SHOTS, 'status-card-always-menu-desktop.png') });
      // On a phone the card is the Status tab (/status).
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${page.url().replace(/\/$/, '')}/status`);
      // There an ask's buttons show once its item is open.
      const row = page.locator('#status-tab li.todo-ov-item', { hasText: /shop\.example/ }).first();
      await row.locator('[data-todo-toggle]').click();
      const tabItem = row.locator('[data-ask-card]').first();
      await tabItem.locator('summary').waitFor({ timeout: 15_000 });
      await openMenu(tabItem);
      await page.screenshot({ path: path.join(SHOTS, 'status-card-always-menu-phone.png') });
    }
    await page.close();
  }
  await forYouCard(home, /shop\.example/).getByRole('button', { name: 'Allow once' }).waitFor({ timeout: 10_000 });
  expect(await forYouCard(home, /shop\.example/).locator(':scope .row-ask-actions > button').allInnerTexts()).toEqual(['Allow once', 'Deny']);
  expect(await forYouCard(home, /shop\.example/).locator('summary').innerText()).toBe('Always ▾');
  // Always ▾ opens on the row (above its link) with the person's shortcuts; closed again, the row answers Allow once.
  await forYouCard(home, /shop\.example/).locator('summary').click();
  const menu = forYouCard(home, /shop\.example/).getByRole('menuitem');
  await menu.first().waitFor();
  // The next preset is never skipped: without an Authorizer, Delegated's entry leads to choosing one.
  expect((await menu.allInnerTexts()).map((text) => text.split('\n')[0])).toEqual(['Always allow shop.example', 'Read and browse: always allow', 'Delegated needs an Authorizer · Choose…']);
  expect(await menu.last().getAttribute('href')).toMatch(/\/profile#autonomy$/);
  await shotBoth(home, 'for-you-always-menu', () => home, async () => {
    // Scrolling closes an open Always ▾ (web/app.js): scroll first, then open it.
    await forYouCard(home, /shop\.example/).scrollIntoViewIfNeeded(); await home.waitForTimeout(150);
    // Opened afresh at this width (the menu is placed when it opens).
    if (await forYouCard(home, /shop\.example/).locator('details.ask-always').evaluate((d) => (d as unknown as { open: boolean }).open)) await forYouCard(home, /shop\.example/).locator('summary').click();
    await forYouCard(home, /shop\.example/).locator('summary').click();
    await forYouCard(home, /shop\.example/).getByRole('menuitem').first().waitFor();
  });
  // Closed again (whether a resize above left it open or not).
  if (await forYouCard(home, /shop\.example/).locator('details.ask-always').evaluate((d) => (d as unknown as { open: boolean }).open)) await forYouCard(home, /shop\.example/).locator('summary').click();
  const siteCard = await answerFromForYou(home, /shop\.example/, 'Allow once', 'for-you-site-card');
  expect((await api('GET', `/api/tasks/${task.id}/elicitations`)).find((c: any) => c.id === siteCard.id)).toMatchObject({ status: 'accepted', decidedBy: expect.stringContaining(userId) });
  expect(siteCard.message).toMatch(/Let agents use \*\*shop\.example\*\*/);
  await expect.poll(asking, { timeout: 5_000 }).toEqual([]);
  await expect.poll(async () => (await forYouRow().count()) ? forYouRow().innerText() : '', { timeout: 5_000 }).not.toMatch(/Needs you: approval/);
  await home.close();
  let [opened, snapshot] = await turn();
  expect(opened).toMatchObject({ status: 'done', page_id: 1, title: 'Shop' });
  expect(snapshot.status).toBe('done');
  expect(snapshot.snapshot).toMatch(/<untrusted-data source="page of shop\.example in Ada’s browser">/);
  expect(snapshot.snapshot).toContain('secret-page-text-7Q');
  const uid = (name: string) => snapshot.snapshot.match(new RegExp(`uid=(\\d+) (?:button|link|textbox) "${name}"`))?.[1];
  for (const name of ['Add to cart', 'Place order', 'Partner', 'Invoice', 'Terms', 'Note']) expect(uid(name), name).toBeTruthy();
  const groups = await inExtension<any[]>('chrome.tabGroups.query({})');
  expect(groups.map((g) => [g.title, g.color])).toEqual([[`shop #${task.num}`, 'yellow']]);
  const agentTabs = await inExtension<any[]>(`chrome.tabs.query({ groupId: ${groups[0].id} })`);
  expect(agentTabs).toHaveLength(1);
  // The person's tabs: in their own window, and the extension cannot even read their addresses or titles (no "tabs" permission).
  const theirs = (await inExtension<any[]>('chrome.tabs.query({})')).filter((t) => t.windowId !== agentTabs[0].windowId);
  expect(theirs.length, 'the agent works in a window of its own, beside the person’s').toBeGreaterThan(0);
  expect(theirs.every((t) => t.groupId === -1 && t.url === undefined && t.title === undefined)).toBe(true);

  // Show tab: the person's console lists the task's page (title and site, never its address) and a click brings that
  // exact tab to the front: its group expanded, the tab active, its window focused (wiki features/browser-extension § Show tab).
  await mine.bringToFront();
  await inExtension(`chrome.tabGroups.update(${groups[0].id}, { collapsed: true })`);
  const listed = (await api('GET', '/api/user/browser/pages')).tasks[task.id];
  expect(listed).toEqual([expect.objectContaining({ page: 1, kind: 'extension', title: 'Shop', site: 'shop.example', online: true })]);
  expect(JSON.stringify(listed)).not.toContain('http');
  expect(await api('POST', '/api/user/browser/pages/show', { task: task.id, page: 1 })).toMatchObject({ shown: true, page: 1 });
  expect(await inExtension<any>(`chrome.tabs.get(${agentTabs[0].id})`)).toMatchObject({ active: true });
  expect(await inExtension<any>(`chrome.tabGroups.get(${groups[0].id})`)).toMatchObject({ collapsed: false });
  expect((await inExtension<any>('chrome.windows.getLastFocused()')).id).toBe(agentTabs[0].windowId);
  expect(await api('POST', '/api/user/browser/pages/show', { task: task.id, page: 9 })).toMatchObject({ shown: false, code: 'closed', reason: 'That tab was closed.' });
  // The popup's chip is that task's Show tab too.
  {
    const page = await popup();
    const chip = page.locator('button.group', { hasText: `shop #${task.num}` });
    await chip.waitFor();
    expect(await chip.getAttribute('title')).toMatch(/^Show its tab/);
    await shot(page, 'popup-show-tab');
    await page.close();
  }

  // 2. A harmless click just happens; filling a field too.
  let [clicked, filled] = await turn(`${tool({ action: 'click', uid: uid('Add to cart') })}\n${tool({ action: 'fill', uid: uid('Note'), value: 'gift wrap' })}`);
  expect(clicked).toMatchObject({ status: 'done', title: 'Added' });
  expect(filled).toMatchObject({ status: 'done', filled: 1 });
  // While it works, the extension has a debugger on the agent's tab and nothing else.
  expect(await extensionAttached()).toEqual([agentTabs[0].id]);

  // A tab the agent's page opens (a link to a new tab) is the agent's, in its group; a tab the person opens in that
  // window is theirs, though Chrome names the agent's tab its opener too: never grouped, attached or blocked.
  const [terms] = await turn(tool({ action: 'click', uid: uid('Terms') }));
  expect(terms.status).toBe('done');
  const agentTab = (title: string) => inExtension<any>(`Promise.all([chrome.tabs.query({ groupId: ${groups[0].id} }), chrome.storage.session.get('agents')])
    .then(([tabs, { agents }]) => tabs.filter((t) => agents.tabs[t.id]).length)`).then((count) => [title, count]);
  await expect.poll(() => agentTab('Terms')).toEqual(['Terms', 2]);
  await inExtension(`chrome.windows.update(${agentTabs[0].windowId}, { focused: true })`);
  const beside = await context.newPage();
  const besideTab = (await inExtension<any[]>('chrome.tabs.query({ active: true, lastFocusedWindow: true })'))[0];
  expect(besideTab.openerTabId, 'Chrome names the agent’s tab the opener').toBeDefined();
  await beside.waitForTimeout(1500);
  await beside.goto(`http://news.example:${sitePort}/`);
  expect(await beside.title()).toBe('News');
  expect(await agentTab('News')).toEqual(['News', 2]);
  expect((await inExtension<any>(`chrome.storage.session.get('agents')`)).agents.tabs[besideTab.id]).toBeUndefined();
  expect((await extensionAttached()).includes(besideTab.id)).toBe(false);
  await beside.close();

  // 3. "Place order" buys: refused until the person approves it on its card. Declined, it did not happen.
  // For you on a phone shows the card too; answered elsewhere (here, on the task page's route), it leaves the row.
  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(`${url}/`);
  const order = tool({ action: 'click', uid: uid('Place order') });
  const declined = (async () => {
    await forYouCard(phone, /Place order/).getByRole('button', { name: 'Allow once' }).waitFor({ timeout: 30_000 });
    expect(await forYouCard(phone, /Place order/).locator(':scope .row-ask-actions > button').allInnerTexts()).toEqual(['Allow once', 'Deny']);
    expect(await forYouCard(phone, /Place order/).locator('summary').innerText()).toBe('Always ▾');
    const card = await answer(/Place order/, 'decline', 'card-place-order');
    await forYouCard(phone, /Place order/).waitFor({ state: 'detached', timeout: 10_000 });
    return card;
  })();
  let [refused] = await turn(order);
  await declined;
  expect(refused).toMatchObject({ status: 'refused', code: 'declined' });
  expect(requests.filter((r) => r.startsWith('POST shop.example/order'))).toEqual([]);
  // Approved from For you on the phone: the click happens, once.
  const approved = answerFromForYou(phone, /Place order/, 'Allow once', 'for-you-action-card-phone');
  const [done] = await turn(order);
  const card = await approved;
  await phone.close();
  expect(card.message).toMatch(/Click \*\*“Place order”\*\* on \*\*shop\.example\*\* in your browser\? It buys or pays/);
  expect(done).toMatchObject({ status: 'done', title: 'Ordered' });
  expect(requests.filter((r) => r.startsWith('POST shop.example/order'))).toHaveLength(1);

  // 4. A site the person blocked: refused before any tab opens; a link to it does not load it.
  await api('PUT', '/api/user/browser/sites/blocked.example', { access: 'blocked' });
  const before = requests.length;
  const [blocked] = await turn(tool({ action: 'new_page', url: `http://blocked.example:${sitePort}/` }));
  expect(blocked).toMatchObject({ status: 'refused', code: 'blocked' });
  const [, linked] = await turn(`${tool({ action: 'navigate_page', type: 'back' })}\n${tool({ action: 'take_snapshot' })}`);
  const partner = linked.snapshot.match(/uid=(\d+) link "Partner"/)?.[1];
  const [followed] = await turn(tool({ action: 'click', uid: partner }));
  expect(followed).toMatchObject({ status: 'refused', code: 'blocked' });
  expect(requests.slice(before).filter((r) => r.includes('blocked.example'))).toEqual([]);

  // 5. A sensitive site (banking) starts blocked: the agent may only ask, and the card says what it is.
  const bank = answer(/mybank\.example/, 'decline');
  const [sensitive] = await turn(tool({ action: 'new_page', url: `http://mybank.example:${sitePort}/` }));
  expect((await bank).message).toMatch(/banking site/);
  expect(sensitive).toMatchObject({ status: 'refused', code: 'declined' });
  expect(requests.filter((r) => r.includes('mybank.example'))).toEqual([]);

  // 5b. Sensitive sites are asked about wherever the agent meets one, even under a site the person allowed (#9: Google
  // went on from an allowed google.com to accounts.google.com). A link to one stops on its way; allowed, it goes on.
  const [, shopAgain] = await turn(`${tool({ action: 'navigate_page', url: shop })}\n${tool({ action: 'take_snapshot' })}`);
  const toBank = answer(/mybank\.example/, 'accept');
  const [banked] = await turn(tool({ action: 'click', uid: shopAgain.snapshot.match(/uid=(\d+) link "My bank"/)?.[1] }));
  expect((await toBank).message).toMatch(/\*\*mybank\.example\*\* in your browser\? It is a banking site/);
  expect(banked).toMatchObject({ status: 'done', title: 'Bank', note: expect.stringMatching(/^Done; the page then went to mybank\.example/) });
  // A page that goes to one by itself after the agent's click returned: the next call (a reload, as in #9) asks, then goes on.
  const [, bankPage] = await turn(`${tool({ action: 'navigate_page', url: shop })}\n${tool({ action: 'take_snapshot' })}`);
  const [later] = await turn(tool({ action: 'click', uid: bankPage.snapshot.match(/uid=(\d+) button "Sign in later"/)?.[1] }));
  expect(later).toMatchObject({ status: 'done', title: 'Shop' });
  // It went there 2.5 s later, and was stopped on its way: nothing reached the site.
  await new Promise((resolve) => setTimeout(resolve, 3500));
  expect(requests.filter((r) => r.includes('mycreditunion.example'))).toEqual([]);
  const toUnion = answer(/mycreditunion\.example/, 'accept');
  const [reloaded] = await turn(tool({ action: 'navigate_page', type: 'reload' }));
  expect((await toUnion).message).toMatch(/It is a banking site/);
  expect(reloaded).toMatchObject({ status: 'done', title: 'Credit union' });
  expect(requests.filter((r) => r.includes('mycreditunion.example') && !r.includes('favicon'))).toEqual(['GET mycreditunion.example/']);
  // Once the person declines one, the agent is told so, never that it is impossible.
  const union = answer(/mycreditunion\.example/, 'decline');
  await api('PUT', '/api/user/browser/sites/mycreditunion.example', { access: 'ask' });
  const [declinedSite] = await turn(tool({ action: 'navigate_page', type: 'reload' }));
  await union;
  expect(declinedSite).toMatchObject({ status: 'refused', code: 'declined' });
  expect(declinedSite.reason).toMatch(/^Ada said no to mycreditunion\.example\./);

  // 6. Downloads are Act (wiki features/autonomy § Decisions 7): with Act on Ask me, a download from an agent's page is stopped.
  await api('PATCH', '/api/user/autonomy', { cells: { read: 'ask', act: 'ask' } });
  const [, again] = await turn(`${tool({ action: 'navigate_page', url: shop })}\n${tool({ action: 'take_snapshot' })}`);
  const [downloaded] = await turn(tool({ action: 'click', uid: again.snapshot.match(/uid=(\d+) link "Invoice"/)?.[1] }));
  expect(downloaded.status).toBe('done');
  expect(JSON.stringify(downloaded.notes)).toMatch(/download \(invoice\.bin\) was stopped/);
  await expect.poll(async () => (await inExtension<any[]>('chrome.downloads.search({})')).filter((d) => d.state === 'complete')).toEqual([]);
  await api('PATCH', '/api/user/autonomy', { cells: { read: 'ask' } });

  // 7. A screenshot is saved in the agent's world as a PNG.
  const [screenshot] = await turn(tool({ action: 'take_screenshot' }));
  expect(screenshot.saved).toMatch(/^\.karmax-injection\/browser\/page-1-\d+\.png$/);

  // 8. Stop, from the popup: every agent command is refused, the server knows, the badge shows it.
  const panel = await popup();
  // Its sections opened: a site's switches sit beside it, and each activity time fits on one line
  // (a 12-hour "03:41 PM" wrapped in a 38-pixel column; the first site row lost its switches' columns).
  await panel.locator('#sites-panel summary').click();
  await panel.locator('#log-panel summary').click();
  // Browser-side code as a string, like inExtension: the tests' tsconfig has no DOM types.
  const layout = await panel.evaluate<{ rows: number[]; times: number[] }>(`(() => {
    const middle = (element) => { const box = element.getBoundingClientRect(); return Math.round(box.top + box.height / 2); };
    const lines = (element) => element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight);
    return {
      rows: [...document.querySelectorAll('#sites .row')].map((row) => new Set([...row.children].map(middle)).size),
      times: [...document.querySelectorAll('#log time')].map((time) => Math.round(lines(time))),
    };
  })()`);
  expect(layout.rows.length).toBeGreaterThan(0);
  expect(layout.rows.every((centres) => centres === 1)).toBe(true);
  expect(layout.times.length).toBeGreaterThan(0);
  expect(layout.times.every((count) => count === 1)).toBe(true);
  await shot(panel, 'popup-working');
  await panel.locator('#stop').click();
  await panel.locator('#resume').waitFor();
  await shot(panel, 'popup-stopped');
  await expect.poll(async () => (await api('GET', '/api/user/browser')).stopped?.by).toBe(`user:${userId}`);
  expect(await inExtension<string>('chrome.action.getBadgeText({})')).toBe('■');
  const [stopped] = await turn(tool({ action: 'take_snapshot' }));
  expect(stopped).toMatchObject({ status: 'refused', code: 'stopped' });
  // Detached: Chrome's debugging bar goes with it.
  expect(await extensionAttached()).toEqual([]);
  await panel.locator('#resume').click();
  await expect.poll(async () => (await api('GET', '/api/user/browser')).stopped).toBe(null);
  const [resumed] = await turn(tool({ action: 'list_pages' }));
  expect(resumed.status).toBe('done');
  await panel.close();

  // The person's own tab: never attached, never grouped, exactly as they left it.
  expect(await mine.locator('textarea').inputValue()).toBe('my private draft');
  expect(mine.url()).toBe(`http://mine.example:${sitePort}/`);
  const mineId = (await inExtension<any[]>('chrome.tabs.query({})')).filter((t) => t.windowId !== agentTabs[0].windowId).map((t) => t.id);
  expect((await extensionAttached()).filter((id) => mineId.includes(id))).toEqual([]);
  expect(requests.filter((r) => r.includes('mine.example') && !r.includes('favicon'))).toEqual(['GET mine.example/']);

  await consoleShot('profile-browser', '/profile#browser');

  // Profile → Autonomy: the preset, its table, the exceptions; and “No Authorizer” one click from choosing one.
  {
    const page = await context.newPage();
    await page.goto(`${url}/profile#autonomy`);
    const pane = page.locator('.settings-pane[data-pane="autonomy"]');
    const presets = pane.locator('[data-autonomy-preset]');
    await presets.first().waitFor();
    expect(await presets.allInnerTexts()).toEqual(['Careful', 'Balanced', 'Delegated', 'Full']);
    // Balanced, with Read and browse set to Ask me (above): it says customized; the table opens below.
    expect(await pane.locator('[data-autonomy-preset][aria-pressed="true"]').innerText()).toBe('Balanced');
    expect(await pane.locator('.autonomy-customized').innerText()).toContain('customized');
    await pane.locator('details.autonomy-customize > summary').click();
    expect(await pane.getByLabel('Read and browse', { exact: true }).inputValue()).toBe('ask');
    // The Burst brake's switch, on (wiki features/autonomy § Burst brake), and Stop all at the pane's top.
    expect(await pane.locator('[data-autonomy-brake]').isChecked()).toBe(true);
    expect(await pane.locator('[data-autonomy-stop="stop"]').count()).toBe(1);
    const act = pane.getByLabel('Act', { exact: true });
    expect(await act.inputValue()).toBe('do');
    await act.selectOption('ask');
    await expect.poll(async () => (await api('GET', '/api/user/autonomy')).table.act).toBe('ask');
    expect((await api('GET', '/api/user/browser')).ordinaryActions).toBe('ask');
    if (SHOTS) {
      await pane.locator('details.autonomy-exceptions > summary').click();
      await pane.locator('details.autonomy-history > summary').click();
      // The whole Profile page, once the Saved · Undo toast has gone.
      await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 20_000 }).catch(() => {});
      // The site box stays in its column, clear of the selects beside it.
      const site = (await pane.locator('.autonomy-add-site').boundingBox())!, what = (await pane.locator('.autonomy-add-row').boundingBox())!;
      expect(site.x + site.width).toBeLessThanOrEqual(what.x);
      // The app scrolls inside its own column, so a tall viewport shows the whole pane.
      await shotBoth(page, 'profile-autonomy', () => pane, async () => { await page.locator('.toast').waitFor({ state: 'detached' }).catch(() => {}); }, { tall: true });
    }
    await pane.locator('[data-autonomy-preset="balanced"]').click();
    await expect.poll(async () => (await api('GET', '/api/user/autonomy')).preset).toBe('balanced');
    const mine = page.locator('.personal-authorizers');
    await expect.poll(async () => mine.evaluate((section) => { const r = section.getBoundingClientRect(); return r.height > 0; })).toBe(true);
    await page.close();
  }
  // The task form: Autonomy [Same as mine ▾] beside the Authorizer.
  {
    const page = await context.newPage();
    await page.goto(`${url}/`);
    await page.locator('#expand-task').click();
    const row = page.locator('#tf-body [data-row="autonomy"]');
    await row.waitFor();
    const select = row.locator('select');
    expect(await select.inputValue()).toBe('same');
    expect(await select.locator('option').allInnerTexts()).toEqual(['Same as mine', 'Careful', 'Balanced', 'Delegated', 'Full']);
    if (SHOTS) {
      await shotBoth(page, 'task-form-autonomy', () => page, async () => {
        await row.scrollIntoViewIfNeeded();
        await page.mouse.wheel(0, 120);
      });
    }
    await page.close();
  }

  // The log: which task did what where, never what the page said.
  const log = (await api('GET', '/api/user/browser')).log;
  expect(log.some((e: any) => e.taskId === task.id && e.site === 'shop.example' && e.action === 'click' && e.kind === 'purchase' && e.outcome === 'approved')).toBe(true);
  expect(log.some((e: any) => e.site === 'blocked.example' && e.outcome === 'refused')).toBe(true);
  expect(JSON.stringify(log)).not.toContain('secret-page-text-7Q');
  const local = await inExtension<{ log: unknown[] }>(`chrome.storage.local.get('log')`);
  expect(JSON.stringify(local.log)).not.toContain('secret-page-text-7Q');
  expect(JSON.stringify(local.log)).not.toContain('gift wrap');
  await h.client.workflow.getHandle(task.id).cancel();
}, 600_000);

/**
 * A network between the browser and tavya that can "switch VPN" (tavya #1644, 19–20 Dec 2026): the
 * connections already open stop carrying anything in either direction, and nothing closes them —
 * the route is just gone — while new connections are refused until the new route is up (`thaw`).
 */
async function switchableNetwork(target: number) {
  const pairs = new Set<{ client: net.Socket; upstream: net.Socket; frozen: boolean }>();
  let refusing = false;
  const server = net.createServer((client) => {
    if (refusing) return void client.destroy();
    const upstream = net.connect(target, '127.0.0.1');
    const pair = { client, upstream, frozen: false };
    pairs.add(pair);
    client.on('data', (data) => { if (!pair.frozen) upstream.write(data); });
    upstream.on('data', (data) => { if (!pair.frozen) client.write(data); });
    client.on('close', () => { if (!pair.frozen) upstream.destroy(); });
    upstream.on('close', () => { if (!pair.frozen) client.destroy(); });
    client.on('error', () => {});
    upstream.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    connections: () => [...pairs].filter((p) => !p.frozen && !p.client.destroyed).length,
    switchVpn: () => { refusing = true; for (const pair of pairs) pair.frozen = true; },
    thaw: () => { refusing = false; },
    close: async () => { for (const pair of pairs) { pair.client.destroy(); pair.upstream.destroy(); } await new Promise((resolve) => server.close(resolve)); },
  };
}

it('a VPN switch silently kills its socket: it notices within a minute, says so, reconnects, and tavya keeps both (tavya #1644)', async () => {
  const network = await switchableNetwork(Number(new URL(url).port));
  try {
    // The extension reaches tavya through that network from now on.
    await inExtension(`chrome.storage.local.set({ server: ${JSON.stringify(network.url)} })`);
    for (const connection of gateway.gateway.browserHub.online(userId)) connection.ws.close(1012, 'moving');
    await expect.poll(() => network.connections(), { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.some((b: any) => b.online), { timeout: 20_000 }).toBe(true);
    const page = await popup();
    await expect.poll(() => page.locator('#who').innerText()).toBe('Ada');

    const switched = Date.now();
    network.switchVpn();
    // tavya's side: the heartbeat ends the silent socket (no pong within 20–40 s) and keeps why.
    await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.some((b: any) => b.online), { timeout: 60_000, interval: 1_000 }).toBe(false);
    // The browser's side: the extension gives up on its "open" socket within a minute, and its popup says so.
    await expect.poll(() => page.locator('#who').innerText(), { timeout: 75_000, interval: 1_000 }).toBe('Ada · reconnecting…');
    const noticed = Date.now() - switched;
    expect(noticed).toBeLessThan(75_000);
    expect(await page.locator('#who').getAttribute('title')).toMatch(/^Not connected to .* since \d\d:\d\d( [AP]M)?\. It reconnects by itself/);
    await shot(page, 'popup-reconnecting');

    // The new route is up: it reconnects by itself, through its backoff.
    network.thaw();
    await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.some((b: any) => b.online), { timeout: 60_000, interval: 1_000 }).toBe(true);
    await expect.poll(() => page.locator('#who').innerText(), { timeout: 15_000 }).toBe('Ada');
    await page.close();

    // Every connect and drop, newest first: the drop tavya's heartbeat ended, the reconnect after it.
    const { history } = await api('GET', '/api/user/browser');
    const dropAt = history.findIndex((e: any) => e.event === 'closed' && e.closer === 'tavya' && e.reason === 'heartbeat');
    expect(dropAt).toBeGreaterThan(0);
    expect(history[dropAt - 1]).toMatchObject({ event: 'online' });
    expect(history[dropAt]).toMatchObject({ grant: expect.any(String), device: expect.any(String), browser: expect.any(String), version: manifest.version, code: 1006 });
    expect(history[dropAt].heard).toBeLessThanOrEqual(switched + 1_000);
    // Profile → Browser & computer shows it.
    const profilePage = await context.newPage();
    await profilePage.goto(`${url}/profile#browser`);
    const box = profilePage.locator('[data-personal="browser"]');
    await box.locator('details.browser-history > summary').click();
    await expect.poll(() => box.locator('.browser-history tbody').innerText()).toMatch(/Dropped \(network, VPN or sleep\)[\s\S]*Connected/);
    if (SHOTS) {
      await box.scrollIntoViewIfNeeded();
      fs.mkdirSync(SHOTS, { recursive: true });
      await box.screenshot({ path: path.join(SHOTS, 'profile-browser-connection.png') });
    }
    await profilePage.close();
  } finally {
    // Back on tavya's own address for what follows.
    await inExtension(`chrome.storage.local.set({ server: ${JSON.stringify(url)} })`);
    for (const connection of gateway.gateway.browserHub.online(userId)) connection.ws.close(1012, 'moving');
    await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.some((b: any) => b.online), { timeout: 30_000 }).toBe(true);
    await network.close();
  }
}, 240_000);

it('types a vault login blind into the person’s browser: only on the item’s own origin, frame by frame; masked while the page lasts', async () => {
  const PASSWORD = 'Acme-Vault-Pass-73619';
  const item = await api('POST', '/api/user/vault/items', { type: 'login', label: 'Acme', domains: ['login.acme.example'], username: 'ada@acme.example',
    secrets: { password: PASSWORD } });
  const repo = await h.makeRepo(newId('fill'));
  const project = await h.store.createProject(newId('Fill'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const call = (name: string, args: Record<string, unknown>) => `@tool ${name} ${JSON.stringify(args)}`;
  const login = `https://login.acme.example:${securePort}/`;
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Sign in to Acme', workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt: `${call('person_browser', { action: 'new_page', url: login })}\n${call('person_browser', { action: 'take_snapshot' })}\n@pause 60` } });
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  let seen = 0;
  /** One turn of the agent: what each tool answered (its first line, as the mock agent reports it). */
  const turn = async (text?: string) => {
    if (text) await h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text: `${text}\n@pause 60` });
    try {
      await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(seen);
    } catch (error) {
      const v = await view();
      const cards = await api('GET', `/api/tasks/${task.id}/elicitations`);
      throw new Error(`no reply: stage ${v.stage}, waiting ${JSON.stringify(v.waitingFor)}, cards ${JSON.stringify(cards)}, hub ${JSON.stringify(gateway.gateway.browserHub.online(userId).map((c: any) => ({ id: c.id, ready: c.ws.readyState, policy: { version: c.policy.version, acked: c.policy.acked }, decides: c.decides, credentials: c.credentials, connectedAt: c.connectedAt, attached: [...c.attached.keys()] })))}, last ${JSON.stringify(v.messages.slice(-3))}`, { cause: error });
    }
    const all = await replies();
    seen = all.length;
    return all.at(-1)!.split('\n').filter((line: string) => /^(person_browser|fill_credential): /.test(line)).map((line: string) => JSON.parse(line.slice(line.indexOf(': ') + 2)));
  };
  const uidOf = (snapshot: string, name: RegExp) => {
    const line = snapshot.split('\n').find((l) => /uid=\d+ textbox/.test(l) && name.test(l));
    if (!line) throw new Error(`no ${name} in\n${snapshot}`);
    return line.match(/uid=(\d+)/)![1]!;
  };
  /** The agent's tab on `host` (Playwright sees every tab of the profile). */
  const tab = (host: string) => context.pages().find((p) => p.url().includes(host))!;
  const everything: string[] = [];

  // 1. The sign-in page: its own fields, and a frame of another origin (ads.acme.example) with a password field in it.
  const [opened, snap] = await turn();
  expect(opened).toMatchObject({ status: 'done' });
  everything.push(JSON.stringify(snap));
  const pw = uidOf(snap.snapshot, /"Password"/), email = uidOf(snap.snapshot, /"Email"/);
  expect(snap.snapshot).toMatch(/Iframe "Partner offers"[\s\S]*Offer password/);

  // 2. Username and password typed blind: the page has them, the agent never did.
  const [user, pass, after] = await turn([call('fill_credential', { item_id: item.id, field: 'username', uid: email }),
    call('fill_credential', { item_id: item.id, field: 'password', uid: pw }), call('person_browser', { action: 'take_snapshot' })].join('\n'));
  expect(user).toMatchObject({ status: 'done', filled: true, origin: `https://login.acme.example:${securePort}` });
  expect(pass).toMatchObject({ status: 'done', filled: true });
  const page = tab('login.acme.example');
  expect(await page.locator('#email').inputValue()).toBe('ada@acme.example');
  expect(await page.locator('#pw').inputValue()).toBe(PASSWORD);
  // The snapshot masks the password field, and the page's own copy of it (its echo).
  expect(after.snapshot).toMatch(/textbox "Password" value="••••"/);
  expect(after.snapshot).toMatch(/textbox "Echo"[^\n]*value="••••"/);
  everything.push(JSON.stringify([user, pass, after]));

  // 3. "Show password" would make it a text field: it stays a password field (lib/keep-masked.js), so a screenshot shows
  // discs, and so does the page's own copy of it (its echo); the snapshot masks it either way.
  const show = after.snapshot.split('\n').find((l: string) => /button "Show password"/.test(l)).match(/uid=(\d+)/)[1];
  const [clicked, unmasked] = await turn([call('person_browser', { action: 'click', uid: show }), call('person_browser', { action: 'take_snapshot' })].join('\n'));
  expect(clicked).toMatchObject({ status: 'done' });
  expect(await page.locator('#pw').getAttribute('type')).toBe('password');
  expect(await page.locator('#echo').getAttribute('type')).toBe('password');
  expect(await page.locator('#pw').inputValue()).toBe(PASSWORD);
  expect(unmasked.snapshot).toMatch(/textbox "Password" value="••••"/);
  everything.push(JSON.stringify([clicked, unmasked]));

  // 4. The field inside the other origin's frame: refused, its field left empty.
  const [refused] = await turn(call('fill_credential', { item_id: item.id, field: 'password', uid: uidOf(unmasked.snapshot, /"Offer password"/) }));
  expect(refused).toMatchObject({ status: 'refused', code: 'origin_mismatch', origin: `https://ads.acme.example:${securePort}` });
  expect(await page.frameLocator('iframe').locator('#pw').inputValue()).toBe('');
  everything.push(JSON.stringify(refused));

  // 5. A reload forgets what was filled (memory only, per page): the page's own copy shows again — it is the page's now.
  const [reloaded, fresh] = await turn([call('person_browser', { action: 'navigate_page', type: 'reload' }), call('person_browser', { action: 'take_snapshot' })].join('\n'));
  expect(reloaded).toMatchObject({ status: 'done' });
  // (What reaches the conversation is redacted by tavya as a value this task used: the last line of defence, not this one.)
  expect(fresh.snapshot).toMatch(new RegExp(`textbox "Echo" value="(\\[redacted\\]|${PASSWORD})"`));
  expect(await inExtension<object>('chrome.storage.local.get(null)').then(JSON.stringify)).not.toContain(PASSWORD);
  expect(await inExtension<object>('chrome.storage.session.get(null)').then(JSON.stringify)).not.toContain(PASSWORD);

  // 6. After the page went elsewhere, the uid from before is refused: nothing is typed in the page it went to.
  const staleUid = uidOf(fresh.snapshot, /"Password"/);
  const [moved, stale] = await turn([call('person_browser', { action: 'navigate_page', url: `https://other.example:${securePort}/` }),
    call('fill_credential', { item_id: item.id, field: 'password', uid: staleUid })].join('\n'));
  expect(moved).toMatchObject({ status: 'done' });
  expect(stale).toMatchObject({ status: 'refused' });
  expect(['stale_uid', 'origin_mismatch']).toContain(stale.code);
  expect(await tab('other.example').locator('#pw').inputValue()).toBe('');
  everything.push(JSON.stringify([moved, stale]));

  // 7. A page of another site that embeds the item's own origin in a frame: the field in that frame is filled.
  const [embedding, embedded] = await turn([call('person_browser', { action: 'navigate_page', url: `https://www.acme.example:${securePort}/` }),
    call('person_browser', { action: 'take_snapshot' })].join('\n'));
  expect(embedding).toMatchObject({ status: 'done' });
  expect(embedded.snapshot).toMatch(/Iframe "Acme sign-in"[\s\S]*Frame password/);
  const [inFrame, masked] = await turn([call('fill_credential', { item_id: item.id, field: 'password', uid: uidOf(embedded.snapshot, /"Frame password"/) }),
    call('person_browser', { action: 'take_snapshot' })].join('\n'));
  expect(inFrame).toMatchObject({ status: 'done', filled: true, origin: `https://login.acme.example:${securePort}` });
  expect(await tab('www.acme.example').frameLocator('iframe').locator('#pw').inputValue()).toBe(PASSWORD);
  expect(masked.snapshot).toMatch(/textbox "Frame password" value="••••"/);
  everything.push(JSON.stringify([embedding, embedded, inFrame, masked]));

  // The agent never held it: no answer of its turns but the one after the reload carries the value (nor needed redacting), nor do the logs.
  for (const text of everything) { expect(text).not.toContain(PASSWORD); expect(text).not.toContain('[redacted]'); }
  expect(JSON.stringify((await api('GET', '/api/user/browser')).log)).not.toContain(PASSWORD);
  expect(JSON.stringify(await inExtension<object>(`chrome.storage.local.get('log')`))).not.toContain(PASSWORD);
  const log = (await api('GET', '/api/user/browser')).log.filter((e: any) => e.taskId === task.id && e.action === 'fill_credential');
  expect(log.map((e: any) => e.outcome)).toEqual(expect.arrayContaining(['done']));
  await h.client.workflow.getHandle(task.id).cancel();
}, 300_000);

it('reads and drives another site’s frame (a payment form) through chrome.debugger, and the window it opens is the task’s (tavya-error 1e384b0e56bc63fa)', async () => {
  const repo = await h.makeRepo(newId('frame'));
  const project = await h.store.createProject(newId('Pay'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const call = (args: Record<string, unknown>) => `@tool person_browser ${JSON.stringify(args)}`;
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Pay the fee', workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt: `${call({ action: 'new_page', url: `http://shop.example:${sitePort}/checkout` })}\n${call({ action: 'take_snapshot' })}\n@pause 60` } });
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  let seen = 0;
  const turn = async (text?: string) => {
    if (text) await h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text: `${text}\n@pause 60` });
    try { await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(seen); } catch (error) {
      throw new Error(`no reply: cards ${JSON.stringify(await api('GET', `/api/tasks/${task.id}/elicitations`))}`, { cause: error });
    }
    const all = await replies();
    seen = all.length;
    return all.at(-1)!.split('\n').filter((line: string) => line.startsWith('person_browser: ')).map((line: string) => JSON.parse(line.slice('person_browser: '.length)));
  };
  const uid = (snapshot: string, name: RegExp) => snapshot.split('\n').find((l) => name.test(l))?.match(/uid=(\d+)/)?.[1];

  // The frame's contents, read through its own session: before, an empty Iframe.
  const [opened, snap] = await turn();
  expect(opened).toMatchObject({ status: 'done' });
  expect(snap.snapshot, snap.snapshot).toMatch(/Iframe "Complete your purchase"[\s\S]*Order total: \$5\.00[\s\S]*button "Check my card"/);
  const [filled, typed] = await turn([call({ action: 'fill', uid: uid(snap.snapshot, /textbox "Name on card"/), value: 'Ada' }), call({ action: 'take_snapshot' })].join('\n'));
  expect(filled).toMatchObject({ status: 'done' });
  expect(typed.snapshot).toContain('Card holder: Ada');
  // A click in the frame opens the card check: the task's next page, which the click's answer names.
  const [clicked, waited, pages] = await turn([call({ action: 'click', uid: uid(typed.snapshot, /button "Check my card"/) }),
    call({ action: 'wait_for', text: 'Waiting for the card check' }), call({ action: 'list_pages' })].join('\n'));
  expect(clicked, JSON.stringify(clicked)).toMatchObject({ status: 'done' });
  expect(waited).toMatchObject({ status: 'done' });
  const verify = pages.pages.find((page: any) => /Verify it's you/.test(page.title ?? ''));
  expect(verify, JSON.stringify(pages)).toMatchObject({ page_id: 2, selected: false });
  expect(JSON.stringify(clicked.notes ?? [])).toMatch(/It opened a new tab or window.*page 2 of this task/);
  await h.client.workflow.getHandle(task.id).cancel();
}, 240_000);

it('an agent gives a file of its world to a "Select file" button whose input is hidden (the Chrome Web Store’s dialog, #1786)', async () => {
  const repo = await h.makeRepo(newId('upload'));
  const project = await h.store.createProject(newId('Store'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const call = (args: Record<string, unknown>) => `@tool person_browser ${JSON.stringify(args)}`;
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Publish the extension', workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt: [
      call({ action: 'new_page', url: `http://store.example:${sitePort}/new` }), call({ action: 'take_snapshot' }), '@pause 60'].join('\n') } });
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  let seen = 0;
  const turn = async (text?: string) => {
    if (text) await h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text: `${text}\n@pause 60` });
    await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(seen);
    const all = await replies();
    seen = all.length;
    const lines = all.at(-1)!.split('\n');
    const failed = lines.find((line: string) => line.startsWith('person_browser refused: '));
    if (failed) throw new Error(failed);
    return lines.filter((line: string) => line.startsWith('person_browser: ')).map((line: string) => JSON.parse(line.slice('person_browser: '.length)));
  };
  const [opened, snap] = await turn();
  expect(opened, JSON.stringify(opened)).toMatchObject({ status: 'done' });
  const button = snap.snapshot.split('\n').find((l: string) => /button "Select file"/.test(l))?.match(/uid=(\d+)/)?.[1];
  expect(button, snap.snapshot).toBeTruthy();
  const [uploaded] = await turn(['@write dist/extension.zip :: the packaged extension', call({ action: 'upload_file', uid: button, file_path: 'dist/extension.zip' })].join('\n'));
  expect(uploaded, JSON.stringify(uploaded)).toMatchObject({ status: 'done', uploaded: 'extension.zip', via: 'chooser', title: 'Got extension.zip: the packaged extension' });
  await h.client.workflow.getHandle(task.id).cancel();
}, 240_000);

it('signs out: its tokens are revoked and forgotten, the popup offers Sign in, and it stays offline', async () => {
  const { auth } = await inExtension<{ auth: { refresh: string } }>(`chrome.storage.local.get('auth')`);
  expect(auth?.refresh).toBeTruthy();
  const page = await popup();
  await page.locator('#sign-out').click();
  // chrome.storage ignores a key set to undefined: signing out once left the tokens, so the popup stayed signed in.
  await page.locator('#sign-in').waitFor({ state: 'visible' });
  expect(await inExtension<object>(`chrome.storage.local.get(['auth', 'user'])`)).toEqual({});
  await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.filter((b: any) => b.online)).toEqual([]);
  const refreshed = await fetch(`${url}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: 'tavya-browser', grant_type: 'refresh_token', refresh_token: auth.refresh }) });
  expect(refreshed.status).toBe(400);
  await page.reload();
  await page.locator('#sign-in').waitFor({ state: 'visible' });
  expect(await page.locator('#sign-out').isVisible()).toBe(false);
  await page.close();
}, 60_000);
