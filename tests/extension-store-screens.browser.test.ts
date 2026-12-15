// Chrome Web Store / Edge Add-ons screenshots of the tavya browser extension
// (wiki ops/chrome-web-store § Screenshots), 1280×800: the real extension in a
// real Chromium, signed in to a real gateway, driven by a scripted mock agent
// that types natural messages; an invented shop ("Paper Corner") and person
// (Ada), never real data.
//
// Without KARMAX_SHOTS it walks every scene once and checks it rendered. With it:
//   KARMAX_SHOTS=browser-extension/store/screenshots xvfb-run -a -s '-screen 0 1280x800x24' \
//     npx vitest run tests/extension-store-screens.browser.test.ts
// The first scene is the whole browser window (its tab group and the popup),
// so it needs a display (Xvfb) and ImageMagick's `import`; the others are pages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type BrowserContext, type Page, type Worker } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { IdentityService } from '../src/auth/identity.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { bundledExtensionId } from '../src/auth/browser-extension-ids.js';
import { newId } from '../src/util/id.js';

const EXTENSION = path.resolve('browser-extension');
const OUT = process.env.KARMAX_SHOTS ? path.resolve(process.env.KARMAX_SHOTS) : '';
const WINDOW = !!OUT && !!process.env.DISPLAY;
const SIZE = { width: 1280, height: 800 };
const SHOP = 'papercorner.example';

let h: Harness, gateway: Awaited<ReturnType<Harness['startGateway']>>, identity: IdentityService;
let context: BrowserContext, worker: Worker, site: http.Server, sitePort = 0, url = '', cookie = '';
let profile = '', script = '';
const previous = { gateway: process.env.KARMAX_GATEWAY_URL, script: process.env.KARMAX_MOCK_SCRIPT };

const SHOP_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Paper Corner · A4 copier paper</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: #1f2933; background: #fbfaf7; }
  header { display: flex; align-items: center; gap: 24px; padding: 18px 48px; background: #1d4d4f; color: #fff; }
  header b { font-size: 22px; letter-spacing: .5px; } header span { opacity: .8; }
  main { display: grid; grid-template-columns: 360px 1fr; gap: 48px; padding: 40px 48px; }
  .pic { height: 300px; border-radius: 12px; background: linear-gradient(135deg, #fff 0 60%, #e8e4da 60%); box-shadow: 0 2px 12px #0002; display: grid; place-items: center; font-size: 64px; color: #9aa5b1; }
  h1 { margin: 0 0 8px; font-size: 30px; } .price { font-size: 26px; color: #1d4d4f; font-weight: 700; margin: 12px 0; }
  label { display: block; margin: 16px 0 6px; } input { font: inherit; padding: 8px 10px; width: 80px; border: 1px solid #cbd2d9; border-radius: 6px; }
  button { font: inherit; font-weight: 600; padding: 12px 22px; border-radius: 8px; border: 0; margin: 18px 12px 0 0; cursor: pointer; }
  .add { background: #e4f0ef; color: #1d4d4f; } .order { background: #1d4d4f; color: #fff; }
  .cart { margin-top: 24px; padding: 14px 18px; border: 1px solid #e4e7eb; border-radius: 10px; background: #fff; width: 420px; }
</style></head><body>
<header><b>Paper Corner</b><span>Office supplies, delivered tomorrow</span></header>
<main><div class="pic">A4</div><div>
  <h1>A4 copier paper, 80 g/m² — box of 5 reams</h1><p>2,500 sheets, bright white, for laser and inkjet printers.</p>
  <div class="price">£24.50</div>
  <label for="qty">Boxes</label><input id="qty" aria-label="Boxes" value="1">
  <div><button class="add" onclick="document.querySelector('.cart').hidden=false">Add to basket</button>
  <form action="/order" method="post" style="display:inline"><button class="order">Place order</button></form></div>
  <div class="cart" hidden>Basket: 1 × A4 copier paper (5 reams) — £24.50<br>Delivery to: 12 High Street · tomorrow</div>
</div></main></body></html>`;

beforeAll(async () => {
  site = http.createServer((req, res) => {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== SHOP) { res.writeHead(404); return void res.end(); }
    const body = req.url === '/order' ? '<!doctype html><title>Order placed · Paper Corner</title><h1>Thank you — order placed</h1>' : SHOP_PAGE;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  sitePort = (site.address() as { port: number }).port;

  script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-ext-shots-')), 'script.json');
  fs.writeFileSync(script, '[]');
  process.env.KARMAX_MOCK_SCRIPT = script;

  const port = await findFreePortFrom(49410);
  identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
  h = await bootHarness('mock', undefined, { apiAuthorization: true });
  gateway = await h.startGateway({ identity, port });
  url = gateway.url;
  process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
  await setRolloutStage(h.store, 'person-browser', 'on');
  // tavya.io's mark, as the phone apps' store pictures have it (tests/store-screens.browser.test.ts).
  await h.store.setSettings('global', 'appearance', { icon: 'royal-gold-arrow' });
  const setup = await fetch(`${url}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'correct horse battery staple' }) });
  expect(setup.status).toBe(200);
  cookie = setup.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];

  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-ext-profile-'));
  context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: !WINDOW, viewport: SIZE,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', `--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`,
      `--host-resolver-rules=MAP ${SHOP} 127.0.0.1`, '--hide-crash-restore-bubble', '--no-default-browser-check', '--window-position=0,0', `--window-size=${SIZE.width},${SIZE.height}`] });
  context.setDefaultTimeout(20_000);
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
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  if (script) fs.rmSync(path.dirname(script), { recursive: true, force: true });
  for (const [key, value] of [['KARMAX_GATEWAY_URL', previous.gateway], ['KARMAX_MOCK_SCRIPT', previous.script]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

const api = async (method: string, route: string, body?: unknown) => {
  const response = await fetch(`${url}${route}`, { method, headers: { cookie, origin: url, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};
const inExtension = <T>(fn: string): Promise<T> => worker.evaluate(fn) as Promise<T>;
const tool = (args: Record<string, unknown>) => `@tool person_browser ${JSON.stringify(args)}`;
const saved: string[] = [];
async function save(page: Page, name: string) {
  if (!OUT) return;
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  saved.push(name);
}

it('shoots the store screenshots', async () => {
  // Sign in from the popup through tavya's consent page.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${bundledExtensionId()}/popup.html`);
  await popup.locator('.server summary').click();
  await popup.locator('#server').fill(url);
  const consent = context.waitForEvent('page');
  await popup.locator('#sign-in').click();
  const window = await consent;
  await window.locator('#consent-allow').waitFor();
  await window.locator('#consent-allow').click();
  await popup.locator('#stop').waitFor({ state: 'visible' });
  await expect.poll(async () => (await api('GET', '/api/user/browser')).browsers.map((b: any) => b.online), { timeout: 15_000 }).toEqual([true]);
  await popup.close();

  const userId = ((await (await fetch(`${url}/api/session`, { headers: { cookie } })).json()) as { user: { id: string } }).user.id;
  const repo = await h.makeRepo(newId('office'));
  const project = await h.store.createProject('Office', { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  await h.store.setProjectMembership(project.id, { kind: 'user', userId }, 'owner');
  const shop = `http://${SHOP}:${sitePort}/`;
  // The agent's script: open the shop and put the paper in the basket; then, asked, place the order (the click asks
  // first). The page's element ids are fixed by SHOP_PAGE (checked by the purchase in the log at the end).
  const [ADD, ORDER] = ['15', '17'];
  fs.writeFileSync(script, JSON.stringify([
    { match: 'Order a box of A4', directives: [tool({ action: 'new_page', url: shop }), tool({ action: 'take_snapshot' }), tool({ action: 'click', uid: ADD }),
      '@say Paper Corner is open in your browser, in a tab group of its own. A box of A4 copier paper (5 reams) is £24.50, delivered tomorrow; it’s in the basket. Shall I place the order?',
      '@pause 60'].join('\n') },
    { match: 'place the order', directives: [tool({ action: 'click', uid: ORDER }),
      '@say Done — order placed: 1 box of A4 copier paper, £24.50, arriving tomorrow.', '@pause 60'].join('\n') },
  ]));
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { title: 'Order printer paper', workflow: 'software-dev',
    params: { 'agent:do': { provider: 'mock' }, prompt: 'Order a box of A4 copier paper from Paper Corner, in my browser — I’m signed in there.' } });
  const view = async () => h.client.workflow.getHandle(task.id).query<any>('view');
  const replies = async () => (await view()).messages.filter((m: any) => m.role === 'agent' || m.role === 'assistant').map((m: any) => String(m.text));
  const openCards = async () => (await api('GET', `/api/tasks/${task.id}/elicitations`)).filter((c: any) => c.status === 'open');
  const card = async (match: RegExp) => {
    let found: any;
    await expect.poll(async () => (found = (await openCards()).find((c: any) => match.test(c.message))) !== undefined, { timeout: 60_000 }).toBe(true);
    return found;
  };
  const taskPage = async () => {
    const page = await context.newPage();
    await page.setViewportSize(SIZE);
    const slug = (text: string) => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    const organization = (await h.store.getOrganization(project.organizationId ?? 'org_personal'))!;
    await page.goto(`${url}/${organization.slug || slug(organization.name)}/${slug(project.name)}/tasks/${task.num}`);
    await page.locator('.browser-ask').first().waitFor();
    // The conversation and its card, full width: the details rail folded away.
    if (await page.locator('#tp-rail-toggle[aria-expanded="true"]').count()) { await page.locator('#tp-rail-toggle').click(); await page.mouse.move(640, 790); }
    await page.locator('.browser-ask').first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    return page;
  };

  // 1. The site card: a new site asks the person first.
  const siteCard = await card(new RegExp(SHOP.replace('.', '\\.')));
  let page = await taskPage();
  await save(page, '2-allow-site');
  await page.close();
  await api('POST', `/api/tasks/${task.id}/elicitations/${siteCard.id}`, { action: 'accept' });
  await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(0);
  let seen = (await replies()).length;
  const message = async (text: string) => h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text });

  // 2. The agent's own tab group, in a window of its own, with the popup open over it.
  if (WINDOW) {
    const { windowId } = await inExtension<{ windowId: number }>(`chrome.storage.session.get('agents').then((v) => v.agents ?? {})`);
    await inExtension(`chrome.windows.update(${windowId}, { left: 0, top: 0, width: ${SIZE.width}, height: ${SIZE.height}, focused: true })`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await inExtension('chrome.action.openPopup().catch(() => {})');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.mkdirSync(OUT, { recursive: true });
    execFileSync('import', ['-window', 'root', '-crop', `${SIZE.width}x${SIZE.height}+0+0`, path.join(OUT, '1-agent-tab-group.png')]);
    saved.push('1-agent-tab-group');
  }

  // 3. A consequential click waits for the person: "Place order" buys.
  await message('Yes, place the order.');
  const orderCard = await card(/Place order/);
  page = await taskPage();
  await save(page, '3-ask-before-buying');
  await page.close();
  await api('POST', `/api/tasks/${task.id}/elicitations/${orderCard.id}`, { action: 'accept' });
  await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBeGreaterThan(seen);

  // 4. Profile → Personal → Browser: sites, what agents did, Stop.
  page = await context.newPage();
  await page.setViewportSize(SIZE);
  await page.goto(`${url}/profile`);
  const log = page.locator('details.browser-log');
  await log.waitFor();
  await log.locator('summary').click();
  // The Browser section at the top: the browser, who may use it, the sites and the log open.
  await page.locator('[data-personal="browser"]').evaluate((element: any) => element.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(400);
  await save(page, '4-sites-and-activity');
  await page.close();

  // The small promo tile (440×280): tavya's mark and what the extension is for.
  page = await context.newPage();
  await page.setViewportSize({ width: 440, height: 280 });
  const icon = fs.readFileSync(path.resolve('web/brand/royal-gold-arrow/icon.svg'), 'utf8');
  await page.setContent(`<!doctype html><html><head><style>
    @font-face { font-family: Inter; src: url(data:font/woff2;base64,${fs.readFileSync(path.resolve('web/fonts/inter/InterVariable.woff2')).toString('base64')}); }
    body { margin: 0; width: 440px; height: 280px; display: grid; place-items: center; background: #16131f; color: #f4f1ea; font-family: Inter, sans-serif; }
    .tile { display: flex; align-items: center; gap: 22px; padding: 0 34px; }
    .tile svg { width: 96px; height: 96px; flex: none; }
    b { display: block; font-size: 40px; font-weight: 700; letter-spacing: -.5px; }
    span { display: block; margin-top: 6px; font-size: 19px; line-height: 1.3; color: #d8c48a; }
  </style></head><body><div class="tile">${icon}<div><b>tavya</b><span>Agents in your own browser, on the sites you allow</span></div></div></body></html>`);
  await page.waitForTimeout(300);
  if (OUT) { await page.screenshot({ path: path.join(OUT, 'promo-tile-440x280.png') }); }
  await page.close();

  const entries = (await api('GET', '/api/user/browser')).log;
  expect(entries.some((e: any) => e.site === SHOP && e.kind === 'purchase' && e.outcome === 'approved')).toBe(true);
  if (OUT) for (const name of saved) {
    const size = execFileSync('identify', ['-format', '%wx%h', path.join(OUT, `${name}.png`)]).toString();
    expect(size, name).toBe(`${SIZE.width}x${SIZE.height}`);
  }
  await h.client.workflow.getHandle(task.id).cancel();
}, 600_000);
