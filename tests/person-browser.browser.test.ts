// Agents in a person's own browser, end to end (wiki features/browser-extension):
// real Temporal, worker and gateway with real identity; a task whose (mock)
// agent calls person_browser through the gateway; a real Chromium with the
// unpacked tavya extension, signed in through the real consent page, connected
// over its one outbound socket; local test sites mapped by the browser's
// resolver. Covers: sign-in, the agent's own tab group in its own window,
// snapshot as untrusted data, a purchase and a download that just happen, tavya
// itself refused, a site the browser is signed in to asked about once (denied,
// then another lent, for every task of the person), Stop from the popup, and
// the person's own tab untouched throughout. The log holds no page text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type BrowserContext, type Page, type Worker } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { IdentityService } from '../src/auth/identity.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { bundledExtensionId } from '../src/auth/browser-extension-ids.js';
import { newId } from '../src/util/id.js';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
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
    <a href="http://news.example:PORT/">Partner</a> <a href="http://mybank.example:PORT/">My bank</a>
    <a href="http://mycreditunion.example:PORT/">My credit union</a> <a href="/invoice.bin" download>Invoice</a> <a href="/terms" target="_blank">Terms</a>
    <label>Note <input id="note" aria-label="Note"></label>`,
  'shop.example/order': '<!doctype html><title>Ordered</title><h1>Order placed</h1>',
  'shop.example/terms': '<!doctype html><title>Terms</title><h1>Terms</h1>',
  'news.example/': '<!doctype html><title>News</title><h1>news</h1>',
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

it('an agent acts freely in its own tab group; only a site the browser is signed in to asks, once, for every task; tavya itself is refused; stops', async () => {
  // The person's own tab, with something typed in it: it must stay exactly as it is.
  const mine = await context.newPage();
  await mine.goto(`http://mine.example:${sitePort}/`);
  await mine.locator('textarea').fill('my private draft');
  // Ada is signed in at her bank and her credit union (session cookies in her browser); not at the shop.
  for (const host of ['mybank.example', 'mycreditunion.example'])
    await context.addCookies([{ name: 'session', value: `ada-at-${host}`, url: `http://${host}:${sitePort}/` }]);
  const repo = await h.makeRepo(newId('browser'));
  // A short name: its tab group is titled "shop #N" (a long one falls back to "tavya #N").
  const project = await h.store.createProject('Shop', { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const shop = `http://shop.example:${sitePort}/`;
  const tool = (args: Record<string, unknown>) => `@tool person_browser ${JSON.stringify(args)}`;
  // The person's For you list, open in a tab of its own.
  const home = await context.newPage();
  await home.goto(`${url}/`);
  const startTask = (title: string, prompt: string) => api('POST', `/api/projects/${project.id}/tasks`, { title, workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt } });
  const task = await startTask('Buy the thing', `${tool({ action: 'new_page', url: shop })}\n${tool({ action: 'take_snapshot' })}\n@pause 60`);
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  const results = (text: string) => text.split('\n').filter((line) => line.startsWith('person_browser: ')).map((line) => JSON.parse(line.slice('person_browser: '.length)));
  const siteAsks = async (taskId = task.id) => (await api('GET', `/api/vault/requests?taskId=${taskId}`)).filter((r: any) => r.site);
  /** With KARMAX_SHOTS: the console's own view of this task (its Status card's ask) or a page, as the person sees it. */
  const consoleShot = async (name: string, route?: string) => {
    if (!SHOTS) return;
    const page = await context.newPage();
    // The console's addresses: /<organization>/<project>/tasks/<number> (web/app.js taskAddress).
    const slug = (text: string) => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    const organization = (await h.store.getOrganization(project.organizationId ?? 'org_personal'))!;
    const address = route ?? `/${organization.slug || slug(organization.name)}/${slug(project.name)}/tasks/${task.num}`;
    await page.goto(`${url}${address}`);
    const target = route ? page.locator('[data-personal="browser"]') : page.locator('#task-status .todo-item:has([data-todo-action])').first();
    await target.waitFor();
    await target.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    fs.mkdirSync(SHOTS, { recursive: true });
    await (route ? target : page).screenshot({ path: path.join(SHOTS, `${name}.png`) });
    await page.close();
  };
  /** A site ask answered from For you: its row (the one identity request's) offers Allow and Deny, in one click. */
  const forYouAsk = (page: Page, match: RegExp) => page.locator('.task-row', { hasText: 'Buy the thing' }).locator('[data-ask^="credential:"]', { hasText: match });
  const answerFromForYou = async (page: Page, match: RegExp, label: 'Allow' | 'Deny', shotName?: string) => {
    const row = forYouAsk(page, match);
    await row.getByRole('button', { name: label, exact: true }).waitFor({ timeout: 30_000 });
    expect(await row.locator('.row-ask-actions > button').allInnerTexts()).toEqual(['Allow', 'Deny']);
    if (shotName) { await page.waitForTimeout(300); await shot(page, shotName); }
    await row.getByRole('button', { name: label, exact: true }).click();
    await row.waitFor({ state: 'detached', timeout: 10_000 });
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

  // 1. A site the browser holds no sign-in for opens at once, nobody asked, in the agent's own group and window.
  let [opened, snapshot] = await turn();
  expect(opened).toMatchObject({ status: 'done', page_id: 1, title: 'Shop' });
  expect(snapshot.status).toBe('done');
  expect(snapshot.snapshot).toMatch(/<untrusted-data source="page of shop\.example in Ada’s browser">/);
  expect(snapshot.snapshot).toContain('secret-page-text-7Q');
  const uid = (name: string) => snapshot.snapshot.match(new RegExp(`uid=(\\d+) (?:button|link|textbox) "${name}"`))?.[1];
  for (const name of ['Add to cart', 'Place order', 'Partner', 'My bank', 'Invoice', 'Terms', 'Note']) expect(uid(name), name).toBeTruthy();
  expect(await siteAsks()).toEqual([]);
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
  expect(await api('POST', '/api/user/browser/pages/show', { task: task.id, page: 9 })).toMatchObject({ shown: false, code: 'closed', reason: 'That tab is closed, or no longer tavya’s.' });
  // The popup's chip is that task's Show tab too.
  {
    const page = await popup();
    const chip = page.locator('button.group', { hasText: `shop #${task.num}` });
    await chip.waitFor();
    expect(await chip.getAttribute('title')).toMatch(/^Show its tab/);
    await shot(page, 'popup-show-tab');
    await page.close();
  }

  // 2. Clicks and fields just happen.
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

  // 3. "Place order" buys, and nothing asks: agents act freely (wiki features/simple-permissions). A download goes too.
  const [done] = await turn(tool({ action: 'click', uid: uid('Place order') }));
  expect(done).toMatchObject({ status: 'done', title: 'Ordered' });
  expect(requests.filter((r) => r.startsWith('POST shop.example/order'))).toHaveLength(1);
  const [, back] = await turn(`${tool({ action: 'navigate_page', url: shop })}\n${tool({ action: 'take_snapshot' })}`);
  const [downloaded] = await turn(tool({ action: 'click', uid: back.snapshot.match(/uid=(\d+) link "Invoice"/)?.[1] }));
  expect(downloaded.status).toBe('done');
  expect(JSON.stringify(downloaded)).not.toMatch(/stopped/);

  // 4. tavya itself is never open to agents: refused before any tab opens.
  const [tavya] = await turn(tool({ action: 'new_page', url: `${url}/` }));
  expect(tavya).toMatchObject({ status: 'refused', code: 'blocked' });

  // 5. A link to a site Ada is signed in to: the page is stopped on its way and Ada (her Authorizer first: she has
  // none) is asked once to lend it, from her For you; said no to, the agent is told, and this task never asks again.
  const [toBank] = await turn(tool({ action: 'click', uid: back.snapshot.match(/uid=(\d+) link "My bank"/)?.[1] }));
  expect(toBank).toMatchObject({ status: 'waiting' });
  expect(toBank.reason).toMatch(/Ada’s Chrome is signed in to mybank\.example/);
  expect(toBank.reason).toMatch(/Page 1 waits on its way there and goes on by itself once it is lent/);
  expect(requests.filter((r) => r.includes('mybank.example'))).toEqual([]);
  // Its tab shows tavya's held page, never Chrome's "blocked by Chrome" (indike #96): the site, why, and the task's Status.
  const agentPage = () => context.pages().find((page) => page.url().includes(':' + sitePort) && /mybank|mycreditunion/.test(page.url()));
  await expect.poll(async () => (await agentPage()?.locator('body').innerText().catch(() => '')) ?? '').toContain('Waiting for your OK to let agents use mybank.example as you.');
  expect(await agentPage()!.locator('a').getAttribute('href')).toMatch(new RegExp(`/tasks/${task.num}/status$`));
  expect(await agentPage()!.locator('button, form, input, script').count()).toBe(0);
  if (SHOTS) for (const scheme of ['light', 'dark'] as const) {
    await agentPage()!.emulateMedia({ colorScheme: scheme });
    await agentPage()!.screenshot({ path: path.join(SHOTS, `held-page-extension-${scheme}.png`) });
  }
  expect((await siteAsks()).map((r: any) => [r.site.site, r.status])).toEqual([['mybank.example', 'pending']]);
  await consoleShot('status-lend-site');
  await answerFromForYou(home, /mybank\.example/, 'Deny', 'for-you-lend-site');
  await turn();
  const [bankAgain] = await turn(tool({ action: 'new_page', url: `http://mybank.example:${sitePort}/` }));
  expect(bankAgain).toMatchObject({ status: 'refused', code: 'declined' });
  expect(bankAgain.reason).toMatch(/^Ada did not lend mybank\.example to agents/);
  expect((await siteAsks()).length).toBe(1);
  expect(requests.filter((r) => r.includes('mybank.example'))).toEqual([]);

  // 6. Lent once: the page held on its way there goes on by itself (no agent command), the agent is woken, and every
  // other task of Ada's then uses it, unasked.
  // Page 1 (held on its way to the bank, which was not lent) goes back to the shop.
  const [, shopAgain] = await turn(`${tool({ action: 'navigate_page', url: shop, page_id: 1 })}\n${tool({ action: 'take_snapshot', page_id: 1 })}`);
  const [toUnion] = await turn(tool({ action: 'click', page_id: 1, uid: shopAgain.snapshot.match(/uid=(\d+) link "My credit union"/)?.[1] }));
  expect(toUnion).toMatchObject({ status: 'waiting' });
  // The page itself (not its favicon): loaded once, by the tab going on.
  const unionLoads = () => requests.filter((r) => r === 'GET mycreditunion.example/').length;
  const unionRequests = unionLoads();
  await answerFromForYou(home, /mycreditunion\.example/, 'Allow');
  expect((await api('GET', '/api/user/lent')).sites.map((s: any) => s.site)).toContain('mycreditunion.example');
  await expect.poll(async () => agentPage()?.title().catch(() => ''), { timeout: 15_000 }).toBe('Credit union');
  expect(unionLoads(), JSON.stringify(requests.filter((r) => r.includes('mycreditunion')))).toBe(unionRequests + 1);
  expect(await turn()).toEqual([]);
  const [union] = await turn(tool({ action: 'new_page', url: `http://mycreditunion.example:${sitePort}/` }));
  expect(union).toMatchObject({ status: 'done', title: 'Credit union' });
  const other = await startTask('Check the balance', `${tool({ action: 'new_page', url: `http://mycreditunion.example:${sitePort}/` })}\n@pause 60`);
  const otherReplies = async () => (await h.client.workflow.getHandle(other.id).query<any>('view')).messages
    .filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  await expect.poll(async () => (await otherReplies()).length, { timeout: 90_000 }).toBeGreaterThan(0);
  expect(results((await otherReplies())[0]!)).toEqual([expect.objectContaining({ status: 'done', title: 'Credit union' })]);
  expect(await siteAsks(other.id)).toEqual([]);
  await h.client.workflow.getHandle(other.id).cancel();
  await home.close();

  // 7. A screenshot is saved in the agent's world as a PNG.
  const [screenshot] = await turn(tool({ action: 'take_screenshot' }));
  expect(screenshot.saved).toMatch(/^\.karmax-injection\/browser\/page-\d+-\d+\.png$/);

  // 8. Stop, from the popup: every agent command is refused and the badge shows it. Its Lent list shows the site.
  const panel = await popup();
  await panel.locator('#sites-panel summary').click();
  await panel.locator('#log-panel summary').click();
  expect(await panel.locator('#sites .lent-row .site').allInnerTexts()).toEqual(['mycreditunion.example']);
  // Browser-side code as a string, like inExtension: the tests' tsconfig has no DOM types. Each activity time fits on
  // one line (a 12-hour "03:41 PM" wrapped in a 38-pixel column).
  const times = await panel.evaluate<number[]>(`[...document.querySelectorAll('#log time')]
    .map((time) => Math.round(time.getBoundingClientRect().height / parseFloat(getComputedStyle(time).lineHeight)))`);
  expect(times.length).toBeGreaterThan(0);
  expect(times.every((count) => count === 1)).toBe(true);
  await shot(panel, 'popup-working');
  await panel.locator('#stop').click();
  await panel.locator('#resume').waitFor();
  await shot(panel, 'popup-stopped');
  expect(await inExtension<string>('chrome.action.getBadgeText({})')).toBe('■');
  const [stopped] = await turn(tool({ action: 'take_snapshot' }));
  expect(stopped).toMatchObject({ status: 'refused', code: 'stopped' });
  // Detached: Chrome's debugging bar goes with it.
  expect(await extensionAttached()).toEqual([]);
  await panel.locator('#resume').click();
  await expect.poll(() => inExtension<string>('chrome.action.getBadgeText({})')).not.toBe('■');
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

  // No action anywhere made a card: the only asks were the two sites'.
  expect(await api('GET', `/api/tasks/${task.id}/elicitations`)).toEqual([]);
  // The log: which task did what where, never what the page said.
  const log = (await api('GET', '/api/user/browser')).log;
  expect(log.some((e: any) => e.taskId === task.id && e.site === 'shop.example' && e.action === 'click' && e.outcome === 'done')).toBe(true);
  expect(log.some((e: any) => e.taskId === task.id && e.site === 'mybank.example' && e.outcome === 'asked')).toBe(true);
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

  // 4. The field inside the other origin's frame: not typed, its field left empty. The frame is of the page's own site
  //    (acme.example), so tavya asks whether to add it to the login's sites (#1874; a frame of another site asks nothing).
  const [refused] = await turn(call('fill_credential', { item_id: item.id, field: 'password', uid: uidOf(unmasked.snapshot, /"Offer password"/) }));
  expect(refused).toMatchObject({ status: 'needs_approval', code: 'site_not_listed', site: 'ads.acme.example', origin: `https://ads.acme.example:${securePort}` });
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
  // (A uid the page still resolves meets the site check instead: tavya then asks to add other.example, #1874.)
  expect(['refused', 'needs_approval']).toContain(stale.status);
  expect(['stale_uid', 'origin_mismatch', 'site_not_listed']).toContain(stale.code);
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

/**
 * #1893 (owner, 2026-12-31, after #1884 went live: "I still can't press the tab buttons"), in the person's real console
 * with the real extension: the agent's tab link brings the tab forward; the tab's address opened from outside (an
 * email, a notification) does too; from another account the link says whose browser the tab is in (on a phone too);
 * and once the extension is replaced (the owner swapped his 1.0.0 for 1.10.0), the old copy's tab says so, and where
 * to find it, never "offline" while the browser is plainly online.
 */
it('Show tab from the console: a tab link, a #tab- address, another account, and a replaced extension (#1893)', async () => {
  const repo = await h.makeRepo(newId('tabs'));
  const project = await h.store.createProject('Tabs', { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const shop = `http://shop.example:${sitePort}/`;
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Show me the tab', workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt: `@tool person_browser ${JSON.stringify({ action: 'new_page', url: shop })}\n@pause 60` } });
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  await expect.poll(async () => (await replies()).join('\n'), { timeout: 90_000 }).toMatch(/"page_id":1/);
  const slug = (text: string) => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  const organization = (await h.store.getOrganization(project.organizationId ?? 'org_personal'))!;
  const num = (await h.store.getTask(task.id))!.num;
  const address = `/${organization.slug || slug(organization.name)}/${slug(project.name)}/tasks/${num}`;
  // The agent links its tab as person_browser told it to.
  const before = (await replies()).length;
  await h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(),
    text: `@say Please check [the shop tab](${address}#tab-1) for me.\n@pause 60` });
  await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(before);
  const groups = await inExtension<any[]>('chrome.tabGroups.query({})');
  const group = groups.find((g) => g.title === `tabs #${num}`)!;
  expect(group, JSON.stringify(groups)).toBeTruthy();
  const [tab] = await inExtension<any[]>(`chrome.tabs.query({ groupId: ${group.id} })`);
  const mine = await context.newPage();
  await mine.goto(`http://mine.example:${sitePort}/`);
  const toBack = async () => { await mine.bringToFront(); await inExtension(`chrome.tabGroups.update(${group.id}, { collapsed: true })`); };

  // 1. The link in the agent's message: the tab comes to the front in the browser, and shows live in tavya.
  const page = await context.newPage();
  await page.goto(`${url}${address}`);
  const link = page.locator('#ck-thread .msg.agent a[href$="#tab-1"]', { hasText: 'the shop tab' });
  await link.waitFor({ timeout: 20_000 });
  await toBack();
  await link.click();
  await expect.poll(async () => (await inExtension<any>(`chrome.tabs.get(${tab.id})`)).active).toBe(true);
  expect(await inExtension<any>(`chrome.tabGroups.get(${group.id})`)).toMatchObject({ collapsed: false });
  const dialog = page.locator('dialog.tab-view');
  await dialog.locator('.tab-view-live:not([hidden])').waitFor({ timeout: 20_000 });
  expect((await dialog.locator('.tab-view-title').innerText()).trim()).toBe('Shop');
  await shot(page, 'show-tab-1893-link-live');
  await dialog.locator('.tab-view-close').click();

  // 2. The tab's address opened from outside the page (an email, a notification): the task opens and shows the tab.
  await toBack();
  await page.goto(`${url}${address}#tab-1`);
  await expect.poll(async () => (await inExtension<any>(`chrome.tabs.get(${tab.id})`)).active, { timeout: 20_000 }).toBe(true);
  await dialog.waitFor();
  expect(new URL(page.url()).hash).toBe('');
  await dialog.locator('.tab-view-close').click();

  // 3. Another account (the owner's second one) on a phone: whose browser the tab is in, and which account to use.
  const jane = await identity.createUser({ name: 'Jane', email: 'jane@example.test', password: 'correct horse battery staple 3' });
  const org = project.organizationId ?? 'org_personal';
  await h.store.setOrganizationMembership(org, jane.id, 'member');
  await h.authorization.grant('system:test', { principalId: `user:${jane.id}`, scopeKey: organizationScope(org), profileId: 'viewer' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId: jane.id }, 'developer');
  await h.authorization.grant('system:test', { principalId: `user:${jane.id}`, scopeKey: projectScope(project.id), profileId: 'developer' });
  const signIn = await fetch(`${url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'jane@example.test', password: 'correct horse battery staple 3' }) });
  expect(signIn.status).toBe(200);
  const janeCookie = signIn.headers.getSetCookie().map((c) => c.split(';')[0]!);
  const other = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, args: ['--no-sandbox'] });
  try {
    const phone = await other.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36' });
    await phone.addCookies(janeCookie.map((pair) => { const [name, ...rest] = pair.split('='); return { name: name!, value: rest.join('='), url }; }));
    const theirs = await phone.newPage();
    await theirs.goto(`${url}${address}`);
    await theirs.locator('#ck-thread .msg.agent a[href$="#tab-1"]', { hasText: 'the shop tab' }).click({ timeout: 20_000 });
    await theirs.locator('dialog.tab-view .tab-view-message', { hasText: 'This task’s tabs are in Ada’s browser. Sign in to tavya as Ada to see them.' }).waitFor({ timeout: 15_000 });
    expect((await theirs.locator('dialog.tab-view .tab-view-title').innerText()).trim()).toBe('the shop tab');
    expect((await theirs.locator('dialog.tab-view .tab-view-where').innerText()).trim()).toBe('');
    await shot(theirs, 'show-tab-1893-other-account-phone');
  } finally { await other.close(); }

  // 4. The extension replaced (a new copy, signed in again): the old copy's tab is nobody's now. Said, never "offline".
  // As a fresh install starts: no sign-in, a new device id, no tabs of its own; the old copy's socket goes (its sign-in is not revoked).
  await inExtension(`(async () => { await chrome.storage.local.clear(); await chrome.storage.session.clear(); })()`);
  for (const connection of (gateway.gateway as any).browserHub.online(userId, 'extension')) connection.ws.close(1001, 'removed');
  await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.filter((b: any) => b.online).length, { timeout: 15_000 }).toBe(0);
  {
    const popupPage = await popup();
    await popupPage.locator('.server summary').click();
    await popupPage.locator('#server').fill(url);
    const consent = context.waitForEvent('page');
    await popupPage.locator('#sign-in').click();
    const window = await consent;
    await window.locator('#consent-allow').click();
    await popupPage.locator('#stop').waitFor({ state: 'visible' });
    await popupPage.close();
  }
  await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.filter((b: any) => b.online).length, { timeout: 15_000 }).toBe(1);
  const listed = (await api('GET', '/api/user/browser/pages')).tasks[task.id];
  expect(listed).toEqual([expect.objectContaining({ page: 1, online: false, gone: 'replaced' })]);
  await page.goto(`${url}${address}`);
  await page.locator('#ck-thread .msg.agent a[href$="#tab-1"]', { hasText: 'the shop tab' }).click({ timeout: 20_000 });
  const told = dialog.locator('.tab-view-message', { hasText: 'The tavya extension that opened it was replaced.' });
  await told.waitFor({ timeout: 15_000 });
  expect(await told.innerText()).toContain(`Find it in its “#${num}” tab group, or ask the agent to open it again.`);
  expect(await dialog.innerText()).not.toMatch(/offline/i);
  // The tab itself is still there, in its group: the person can find it.
  expect(await inExtension<any>(`chrome.tabs.get(${tab.id})`)).toMatchObject({ groupId: group.id });
  await shot(page, 'show-tab-1893-replaced');
  await dialog.locator('.tab-view-close').click();
  await page.close();
  await mine.close();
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
