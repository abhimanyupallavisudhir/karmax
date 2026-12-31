/**
 * tavya's browser on a person's computer, end to end (wiki features/computer-browser):
 * the real `tavya relay` process opens a real Chromium with a profile of its own, drives it over a pipe
 * (`--remote-debugging-pipe`: no port, not even on loopback), and connects to tavya's real gateway as one
 * more of the person's browsers. A task's agent drives it with person_browser {browser: "computer"},
 * through the same PersonBrowser, Autonomy table and cards as the extension. What it pins:
 * - it opens pages, clicks, types, takes snapshots and screenshots, and types a vault login blind;
 * - the Autonomy table asks where it should (a purchase raises the person's card) and blocks what it blocks;
 * - who may use it: the person's own tasks; another person's task asks them; a task acting for nobody,
 *   a task's own token, a sign-in an agent approved or one held back can never connect as it;
 * - no TCP port is open in Chrome's process tree (and the check itself sees a port when there is one);
 * - a drop (sleep, a network change) heals by itself and the command runs; closing its window stops it,
 *   and agents are told so without waiting.
 * Needs Xvfb on Linux (CI installs it) and Playwright's Chromium.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { Store } from '../src/store/db.js';
import { IdentityService } from '../src/auth/identity.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { Vault } from '../src/autonomy/vault.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { BROWSER_PROTOCOL } from '../src/relay/local-browser.mjs';
import crypto from 'node:crypto';
import { prepareUpload } from '../src/domain/person-browser-tool.js';
import { BudgetService, PaymentRegistry, VaultCardProvider } from '../src/autonomy/payments.js';

const CHROMIUM = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath();
const LINUX = process.platform === 'linux';
const runnable = fs.existsSync(CHROMIUM) && (!LINUX || spawnSync('which', ['Xvfb']).status === 0 || !!process.env.DISPLAY);
if (!runnable) console.warn('[computer-browser] skipped: needs Playwright’s Chromium, and Xvfb on Linux (CI installs both)');
const SHOTS = process.env.KARMAX_SHOTS;
const PACE = Number(process.env.KARMAX_DEMO_PACE) || 0;
const LIVE = process.env.KARMAX_RUN_LIVE === '1';
const PASSWORD = 'Abhi-S3cret-Pass-5521';

let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let gateway: Gateway;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let org: string;
let shop: { id: string; name: string };
let xvfb: ChildProcess | undefined;
let display = process.env.DISPLAY ?? '';
let site: http.Server, sitePort = 0, secure: https.Server, securePort = 0;
let wrapper = '';
let relayChild: ChildProcess | undefined;
let relayOutput = '';
let config = '';
let identity: IdentityService;
let loginItem = '';
let payments: PaymentRegistry;
let cards: VaultCardProvider;
const CARD = { number: '4242424242424242', cvc: '737', expMonth: 12, expYear: 2031 };
/** Abhimanyu, whose computer it is, and Jane, a colleague: their ids as tavya's sign-in service made them. */
let ABHI = '', JANE = '';
const PEOPLE: Array<[string, string, string]> = [];

const PAGES: Record<string, string> = {
  'shop.example/': `<!doctype html><title>Shop</title><h1>Shop</h1>
    <button onclick="document.title='Added'">Add to cart</button>
    <form action="/order" method="post"><input type="hidden" name="method" value="card"><input type="hidden" name="action" value="buy"><button>Place order</button></form>
    <label>Note <input id="note" aria-label="Note" oninput="document.title='Note: ' + this.value"></label>`,
  'shop.example/order': '<!doctype html><title>Ordered</title><h1>Order placed</h1>',
  // #1840: a page its person uses from Show tab's live view: a button that changes what it paints, a field, room to scroll.
  'shop.example/verify': `<!doctype html><title>Verify it's you</title><style>body{margin:0;font:16px sans-serif}#go{position:absolute;left:40px;top:40px;width:200px;height:60px}
    #code{position:absolute;left:40px;top:140px;width:200px;height:30px}#tall{height:3000px}</style>
    <button id="go" onclick="document.body.style.background='rgb(0, 160, 0)'; document.title='Confirmed'">It's me</button>
    <input id="code" aria-label="Code"><div id="tall"></div>`,
  // tavya-error 6d3025f74d9cbea9: Tello's checkout, reduced. Its Finalize Order goes on in the page's next frame, as checkout
  // scripts do (a framework's render, a payment provider's tokenizing); a tab behind another one draws no frame.
  'shop.example/finalize': `<!doctype html><title>Checkout</title><h1>Your order summary</h1>
    <button onclick="requestAnimationFrame(() => { document.title = 'Ordered (' + document.visibilityState + ')'; })">Finalize Order</button>`,
  // tavya-error c088491cb43daf3e: Gmail's create-filter panel, reduced. Its checkboxes are 1×1 px inputs far off the left
  // edge, shown as their labels; any press outside the panel closes it (Gmail's own, measured on mail.google.com).
  'mail.example/filter': `<!doctype html><title>Filter</title><style>.standin{position:absolute;left:-9743px;width:1px;height:1px;margin:0}
    #panel{position:absolute;top:60px;left:200px;width:400px;padding:12px;border:1px solid #888}</style>
    <div id="panel"><div><input type="checkbox" class="standin" id="spam"><label for="spam">Never send it to Spam</label></div>
    <button onclick="document.title = 'Created: ' + document.getElementById('spam').checked">Create filter</button></div>
    <script>document.addEventListener('mousedown', (e) => { if (!panel.contains(e.target)) { panel.remove(); document.title = 'Closed'; } }, true);</script>`,
  'blocked.example/': '<!doctype html><title>Blocked</title><h1>never loads</h1>',
  // tavya-error ea68dfa11ab29cda: NatWest's login step 2, reduced. Its Continue is a web component, a shadow <button> whose
  // words are the host's own <span>, shown in it through a <slot>.
  'mybank.example/login': `<!doctype html><title>Login step 2</title><label>PIN <input aria-label="PIN"></label>
    <ibank-button id="continue"><span>Continue</span></ibank-button>
    <script>customElements.define('ibank-button', class extends HTMLElement { constructor() { super();
      this.attachShadow({ mode: 'open' }).innerHTML = '<button style="padding:12px 40px"><span style="position:absolute;width:1px;height:1px;overflow:hidden"></span><slot></slot></button>';
      this.shadowRoot.querySelector('button').addEventListener('click', () => { document.title = 'Signed in'; }); } });</script>`,
  'mybank.example/': '<!doctype html><title>Bank</title><h1>Your accounts</h1>',
  // What a site's own script sees of the browser: Google's sign-in refuses one whose navigator.webdriver is true. In the
  // page, another site's frame (its own process), a popup it opens and a worker (which has no navigator.webdriver at all).
  'whoami.example/': `<!doctype html><title>Who am I</title><p id="seen"></p><p id="worker"></p>
    <iframe title="Other site" src="http://pay.example:PORT/whoami" width="300" height="60"></iframe>
    <button onclick="window.open('/popup', 'whoami', 'popup,width=420,height=300')">Open popup</button>
    <script>seen.textContent = 'webdriver: ' + navigator.webdriver;
    new Worker(URL.createObjectURL(new Blob(["postMessage('webdriver' in navigator ? 'worker webdriver: ' + navigator.webdriver : 'worker has no webdriver')"],
      { type: 'text/javascript' }))).onmessage = (e) => { worker.textContent = e.data; };</script>`,
  'pay.example/whoami': `<!doctype html><title>Frame</title><p id="seen"></p><script>seen.textContent = 'frame webdriver: ' + navigator.webdriver;</script>`,
  'whoami.example/popup': `<!doctype html><title>Popup</title><p id="seen"></p><script>seen.textContent = 'popup webdriver: ' + navigator.webdriver;</script>`,
  // tavya-error 1e384b0e56bc63fa: a checkout whose payment form is another site's frame (its own process), which opens
  // its card check in a popup window: Google's "Complete your purchase" and "Verify it's you", reduced.
  'shop.example/checkout': `<!doctype html><title>Developer Agreement</title><h1>Pay the registration fee</h1>
    <iframe title="Complete your purchase" src="http://pay.example:PORT/form" width="500" height="260" style="margin:60px 0 0 90px;border:7px solid #ccc"></iframe>
    <iframe title="Partner" src="http://blocked.example:PORT/widget" width="300" height="80"></iframe>
    <p id="status">Please switch to the popup window</p>`,
  'pay.example/form': `<!doctype html><title>Pay</title><p>Order total: $5.00</p>
    <label>Name on card <input id="name" oninput="echo.textContent = 'Card holder: ' + this.value"></label>
    <button onclick="window.open('/verify', 'verify', 'popup,width=420,height=520'); state.textContent = 'Payment pending'">Buy</button>
    <p id="echo"></p><p id="state"></p>`,
  'pay.example/verify': `<!doctype html><title>Verify it's you</title><h1>Verify it's you</h1>
    <button onclick="document.title = 'Verified'">Confirm with your bank</button>`,
  // tavya-error 1b1cbdb9d4a01193: the Chrome Web Store's "Add new item" shows only a "Select file" button that clicks a
  // display:none <input type=file> (no accessibility node, so no uid), and a drop zone. Reduced, with the same in
  // another site's frame (its own process) and a button that opens no file chooser.
  'shop.example/upload': `<!doctype html><title>Add new item</title><h1>Add new item</h1>
    <input type="file" id="picker" accept=".zip" style="display:none">
    <button onclick="picker.click()">Select file</button> <button onclick="document.title = 'Next pressed'">Next</button>
    <iframe title="Icon" src="http://pay.example:PORT/icon" width="400" height="120"></iframe>
    <script>picker.addEventListener('change', async () => { const f = picker.files[0]; document.title = 'Got ' + f.name + ' (' + f.type + '): ' + await f.text(); });</script>`,
  'pay.example/icon': `<!doctype html><title>Icon</title><label style="display:none">Icon <input type="file" id="icon"></label>
    <span role="button" tabindex="0" onclick="setTimeout(() => icon.click(), 150)">Select icon</span><p id="seen"></p>
    <script>icon.addEventListener('change', async () => { seen.textContent = 'Icon ' + icon.files[0].name + ': ' + await icon.files[0].text(); });</script>`,
  'blocked.example/widget': '<!doctype html><title>Widget</title><p>blocked-widget-text</p><button>Widget button</button>',
  // #1786: the Chrome Web Store's "Add new item" dialog, reduced: a "Select file" button whose real file input is hidden
  // (it is not in the snapshot), and another site's upload widget in a frame of its own process, with its input hidden too.
  'store.example/new': `<!doctype html><title>Add new item</title><div role="dialog" aria-label="Add new item"><h2>Add new item</h2>
    <button id="pick">Select file</button><p>or drop it here</p>
    <input id="file" type="file" accept=".zip" hidden onchange="file.files[0].text().then((text) => { document.title = 'Got ' + file.files[0].name + ': ' + text; })">
    <script>pick.onclick = () => file.click();</script></div>
    <iframe title="Upload widget" src="http://pay.example:PORT/upload" width="400" height="120"></iframe>`,
  'pay.example/upload': `<!doctype html><title>Upload</title><button onclick="other.click()">Choose a file</button>
    <input id="other" type="file" hidden onchange="other.files[0].text().then((text) => { state.textContent = 'Frame got ' + other.files[0].name + ': ' + text; })"><p id="state"></p>`,
};
// #1815: Partner Center's Packages page, reduced: a file input and a drop zone, each reading the whole file it gets
// (its size and a checksum of every byte), as a site's uploader reads it to send it.
PAGES['store.example/packages'] = `<!doctype html><title>Packages</title><h1>Packages</h1>
  <label>Package file <input type="file" id="pkg" accept=".appx,.msix"></label>
  <div id="zone" role="region" aria-label="Drop your packages here" style="width:400px;height:150px;border:2px dashed">Drop your packages here</div>
  <p id="seen"></p><script>
  // Every byte read, into a checksum (FNV-1a; crypto.subtle needs a secure context, which this test site is not).
  const read = async (file, how) => {
    let h = 0x811c9dc5;
    for (let at = 0; at < file.size; at += 16 * 1024 * 1024) {
      const bytes = new Uint8Array(await file.slice(at, at + 16 * 1024 * 1024).arrayBuffer());
      for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
    }
    seen.textContent = how + ' ' + file.name + ' ' + file.size + ' ' + h.toString(16);
  };
  pkg.addEventListener('change', () => read(pkg.files[0], 'input'));
  zone.addEventListener('dragover', (e) => e.preventDefault());
  zone.addEventListener('drop', (e) => { e.preventDefault(); read(e.dataTransfer.files[0], 'drop'); });</script>`;
// A checkout whose card form is a payment provider's frame from another site (its own process), as Stripe's or
// Braintree's: a number box that moves focus on by itself once complete, MM / YY and CVC. The frame says what it holds
// only as checks (never the digits); its own boxes show nothing else. Also: a page of another site that embeds the same
// form (a fill there must type nothing), and a split MM and YY (two digits) form.
const CARD_FRAME = `<!doctype html><title>Card</title>
  <label>Card number <input id="num" autocomplete="cc-number" inputmode="numeric"></label>
  <label>MM / YY <input id="exp" autocomplete="cc-exp"></label>
  <label>CVC <input id="cvc" autocomplete="cc-csc"></label>
  <p id="state">empty</p>
  <script>
    const luhn = (d) => { let sum = 0; for (let i = 0; i < d.length; i++) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; } return d.length >= 12 && sum % 10 === 0; };
    const check = () => { state.textContent = 'number ' + (luhn(num.value.replace(/\\D/g, '')) ? 'valid' : 'invalid') + ' · expiry ' + (/^\\d\\d\\/\\d\\d$/.test(exp.value) ? exp.value : 'bad')
      + ' · cvc ' + cvc.value.length + ' digits'; };
    for (const box of [num, exp, cvc]) box.addEventListener('input', check);
    num.addEventListener('input', () => { if (num.value.replace(/\\D/g, '').length >= 16) exp.focus(); });
  </script>`;
const SECURE: Record<string, string> = {
  'checkout.shop.example/': `<!doctype html><title>Checkout</title><h1>Checkout</h1><p>Order total: $6.85</p>
    <iframe title="Secure card payment" src="https://js.pay.example:PORT/card" width="520" height="200"></iframe>
    <button onclick="document.title = 'Paid'">Pay $6.85</button>`,
  'js.pay.example/card': CARD_FRAME,
  'evil.example/': `<!doctype html><title>Not the shop</title><iframe title="Secure card payment" src="https://js.pay.example:PORT/card" width="520" height="200"></iframe>`,
  'checkout.shop.example/split': `<!doctype html><title>Checkout</title><p>Order total: $6.85</p>
    <label>Card number <input id="num" autocomplete="cc-number"></label> <input id="mm" maxlength="2" placeholder="MM" aria-label="MM">
    <input id="yy" maxlength="2" placeholder="YY" aria-label="YY"> <label>CVC <input id="cvc"></label><p id="state"></p>
    <script>for (const box of [num, mm, yy, cvc]) box.addEventListener('input', () => { state.textContent = 'month ' + mm.value + ' year ' + yy.value; });</script>`,
  // Tello's checkout (tavya-error 94a3a037240a7e17): the expiry is two native dropdowns, Month 01…12 and Year 2026…2046.
  'checkout.shop.example/selects': `<!doctype html><title>Checkout</title><p>Order total: $6.85</p>
    <label>Card number <input id="num" autocomplete="cc-number"></label>
    <select id="mm" aria-label="Month"><option value="">Month</option>${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${String(i + 1).padStart(2, '0')}</option>`).join('')}</select>
    <select id="yy" aria-label="Year"><option value="">Year</option>${Array.from({ length: 21 }, (_, i) => `<option>${2026 + i}</option>`).join('')}</select>
    <label>CVC <input id="cvc"></label><p id="state"></p>
    <script>for (const box of [mm, yy]) box.addEventListener('change', () => { state.textContent = 'chose month ' + mm.value + ' year ' + yy.value; });</script>`,
  // admin-docs #12: Tello's checkout, reduced. Its card fields are a payment provider's frame (Braintree-style hosted
  // fields) that checks the card when its last field loses focus and tells the page so; until then Finalize Order does
  // nothing at all (no error, no request). A person's click blurs the CVC field first, so theirs went through.
  'checkout.shop.example/hosted': `<!doctype html><title>Checkout</title><h1>Checkout</h1><p>Order total: $6.85</p>
    <iframe title="Card details" src="https://js.pay.example:PORT/hosted" width="520" height="160"></iframe>
    <p><button id="finalize">Finalize Order</button> <button id="coupon">Apply coupon</button></p>
    <div style="position:relative;width:260px"><button id="gift">Gift options</button>
      <div role="dialog" aria-label="Cookie banner" style="position:absolute;inset:0;background:#fff">We use cookies</div></div>
    <p id="state">card not checked</p>
    <script>
      let ready = false;
      addEventListener('message', (e) => { if (e.origin === 'https://js.pay.example:PORT' && e.data === 'card-ok') { ready = true; state.textContent = 'card checked'; } });
      finalize.addEventListener('click', () => { if (!ready) return; fetch('/order', { method: 'POST' }).catch(() => {}); document.title = 'Order placed'; state.textContent = 'Order 100042 placed'; });
      gift.addEventListener('click', () => { document.title = 'Gift options'; });
    </script>`,
  'js.pay.example/hosted': `<!doctype html><title>Card</title>
    <label>Card number <input id="num" autocomplete="cc-number"></label>
    <label>MM / YY <input id="exp" autocomplete="cc-exp"></label>
    <label>CVC <input id="cvc" autocomplete="cc-csc"></label><p id="seen"></p>
    <script>cvc.addEventListener('blur', () => { seen.textContent = 'cvc blurred'; if (num.value.replace(/\\D/g, '').length >= 15 && cvc.value.length >= 3) parent.postMessage('card-ok', '*'); });</script>`,
  'login.acme.example/': `<!doctype html><title>Sign in</title><h1>Sign in to Acme</h1>
    <form><label>Email <input id="email" autocomplete="username"></label>
    <label>Password <input id="pw" type="password" autocomplete="current-password"></label></form>
    <p id="typed"></p><script>pw.addEventListener('input', () => { typed.textContent = pw.value.length + ' characters'; window.__typed = pw.value; });</script>`,
};

const until = async (check: () => boolean | Promise<boolean>, ms = 20_000, what = 'condition') => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}\n${relayOutput}`);
};
const hub = () => (gateway as any).browserHub;
const computers = (userId: string) => hub().online(userId, 'computer').filter((c: any) => c.helloAt !== undefined);

/** A whole sign-in of the CLI (what `tavya login` leaves), or one an agent approved, or one held back. */
async function cliGrant(userId: string, extra: Record<string, unknown> = {}) {
  const grants = (gateway as any).appGrants;
  const grant = await grants.create({ userId, kind: 'cli', clientId: 'tavya-cli', name: 'laptop', createdBy: { kind: 'user' }, ...extra });
  return (await grants.issue(grant)).accessToken as string;
}

function signedIn(dir: string, accounts: Array<{ id: string; token: string }>) {
  fs.mkdirSync(dir, { recursive: true });
  const entries = Object.fromEntries(accounts.map(({ id, token }) => {
    const [, name, email] = PEOPLE.find(([p]) => p === id)!;
    return [id, { user: { id, name, email }, credential: { accessToken: token, expiresAt: Date.now() + 24 * 3600_000, clientId: 'tavya-cli' }, addedAt: Date.now() }];
  }));
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ version: 2, default: server.url, servers: { [server.url]: { active: accounts[0]!.id, accounts: entries } } }), { mode: 0o600 });
}

function startRelay() {
  relayOutput = '';
  const child = spawn(process.execPath, [path.resolve('bin/tavya.js'), 'relay'], {
    env: { ...process.env, TAVYA_URL: server.url, TAVYA_TOKEN: '', KARMAX_TOKEN: '', KARMAX_GATEWAY_URL: '', TAVYA_ACCOUNT: '',
      TAVYA_CONFIG_DIR: config, TAVYA_NO_KEYCHAIN: '1', TAVYA_BROWSER: wrapper, DISPLAY: display }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', (chunk) => { relayOutput += chunk; });
  child.stderr!.on('data', (chunk) => { relayOutput += chunk; });
  relayChild = child;
  return child;
}
async function stopRelay() {
  const child = relayChild;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

const task = async (userId: string | undefined, title = 'Publish the extension') => {
  const created = await store.createTask({ projectId: shop.id, title, workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
    ...(userId ? { createdBy: { kind: 'user' as const, userId } } : {}) });
  await store.numberTask(created.id);
  return (await store.getTask(created.id))!;
};
/** The task's agent: its token, acting for the person who made the task (or for nobody). */
async function agentToken(taskId: string, userId?: string) {
  const caps = userId ? await authorization.capabilities(`user:${userId}`, shop.id, org) : ['*'];
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: userId ? `user:${userId}` : `task:${taskId}`, projectId: shop.id,
    organizationId: org, ceiling: caps as any, grantorCaps: caps as any })).token;
}
/** person_browser as an agent calls it (the platform tool posts here). */
async function personBrowser(token: string, args: Record<string, unknown>) {
  // KARMAX_DEMO_PACE=<ms>: slowed so a screen recording can be followed.
  if (PACE) await new Promise((r) => setTimeout(r, PACE));
  const response = await fetch(`${server.url}/api/person-browser`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ browser: 'computer', ...args }) });
  return await response.json() as any;
}
const elicitations = () => (gateway as any).elicitations();
/**
 * Show tab for Abhimanyu, as the gateway serves it (its BrowserPages, wired to this hub and its person devices). Not
 * through the route: this harness's sessions read no task through the engine; the route is tests/browser-pages.test.ts's.
 */
const showTab = () => (gateway as any).personBrowserRoutes.deps.pages;
const view = (taskId: string, page: number, last = false) => showTab().view(ABHI, taskId, page, { last });
const uidOf = (snapshot: string, name: RegExp) => snapshot.split('\n').find((line) => name.test(line))?.match(/uid=(\S+)/)?.[1];
const shot = (name: string, png: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(png, 'base64'));
};

/** Every process under `pid` (Linux: /proc). */
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(entry)]);
    } catch { /* gone */ }
  }
  const out: number[] = [];
  const walk = (p: number) => { for (const c of children.get(p) ?? []) { out.push(c); walk(c); } };
  walk(pid);
  return out;
}
/** The TCP ports these processes listen on (any address), from their sockets' inodes and /proc/net/tcp{,6}. */
function listening(pids: number[]): number[] {
  const inodes = new Set<string>();
  for (const pid of pids) {
    let fds: string[] = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) { try { const link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); const m = link.match(/^socket:\[(\d+)\]$/); if (m) inodes.add(m[1]!); } catch { /* closed */ } }
  }
  const ports: number[] = [];
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let rows: string[] = [];
    try { rows = fs.readFileSync(table, 'utf8').trim().split('\n').slice(1); } catch { continue; }
    for (const row of rows) {
      const cols = row.trim().split(/\s+/);
      if (cols[3] === '0A' && inodes.has(cols[9]!)) ports.push(parseInt(cols[1]!.split(':')[1]!, 16));
    }
  }
  return ports;
}

const describeIf = runnable ? describe : describe.skip;
describeIf('tavya’s browser on the person’s computer, end to end', () => {
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'computer-browser-'));
    if (LINUX && !display) {
      for (let n = 110; n < 130 && !xvfb; n++) {
        if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
        xvfb = spawn('Xvfb', [`:${n}`, '-screen', '0', '1280x900x24'], { stdio: 'ignore' });
        display = `:${n}`;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
    site = http.createServer((req, res) => {
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      const body = PAGES[`${host}${req.url}`];
      res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
      res.end((body ?? 'not found').replaceAll('PORT', String(sitePort)));
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    sitePort = (site.address() as { port: number }).port;
    spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=acme.example',
      '-keyout', path.join(directory, 'tls.key'), '-out', path.join(directory, 'tls.crt')], { stdio: 'ignore' });
    secure = https.createServer({ key: fs.readFileSync(path.join(directory, 'tls.key')), cert: fs.readFileSync(path.join(directory, 'tls.crt')) }, (req, res) => {
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      const body = SECURE[`${host}${req.url}`];
      res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
      res.end((body ?? 'not found').replaceAll('PORT', String(securePort)));
    });
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve));
    securePort = (secure.address() as { port: number }).port;
    // The person's Chrome, as `tavya relay` finds it (TAVYA_BROWSER): this test's Chromium, with the test sites
    // mapped to this machine. A wrapper that execs it keeps the pipe (fds 3 and 4) Chrome is driven on.
    wrapper = path.join(directory, 'chrome.sh');
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(CHROMIUM)} --no-sandbox --ignore-certificate-errors `
      + `'--host-resolver-rules=MAP *.example 127.0.0.1' --window-size=1200,800 "$@"\n`, { mode: 0o755 });

    const port = await findFreePortFrom(52_780);
    identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
    ABHI = (await identity.createUser({ name: 'Abhimanyu', email: 'abhi@example.test', password: 'correct horse battery staple' })).id;
    JANE = (await identity.createUser({ name: 'Jane', email: 'jane@example.test', password: 'correct horse battery staple 2' })).id;
    PEOPLE.push([ABHI, 'Abhimanyu', 'abhi@example.test'], [JANE, 'Jane', 'jane@example.test']);
    store = await Store.create(':memory:');
    org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
    shop = await store.createProject('Shop', {}, org);
    tokens = new TokenAuthority(store);
    authorization = await AuthorizationService.create(store);
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
    for (const user of [ABHI, JANE]) {
      await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: organizationScope(org), profileId: 'viewer' });
      await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
      await store.setOrganizationMembership(org, user, 'member');
    }
    store.connectUserNames(() => PEOPLE.map(([id, name, email]) => ({ id, name, email })) as any);
    await setRolloutStage(store, 'person-browser', 'on');
    const broker = new CredentialBroker(new Vault(path.join(directory, 'vault')));
    loginItem = (await VaultItems.personal(store, broker, ABHI, directory).save({ type: 'login', label: 'Acme', domains: ['acme.example'],
      username: 'abhi@example.test', secrets: { password: PASSWORD } })).id;
    const client = { workflow: { getHandle: () => ({ terminate: async () => undefined, signal: async () => undefined, executeUpdate: async () => ({}),
      query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
    const bus = new KarmaxBus();
    const worlds = new WorldRegistry();
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization, bus });
    // A card of the shop's project, on the rail that keeps its details in the vault (fill_payment_card reads them there).
    payments = new PaymentRegistry(store);
    cards = new VaultCardProvider(store, broker);
    payments.register(cards);
    gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, broker, identity, taskQueue: 'test',
      payments, paymentRegistry: payments,
      staticDir: path.resolve('web'), bus, contributions: new ContributionRegistry(), overlays: new Overlays(),
      agentInfo: { provider: 'mock', reason: 'computer browser' } } as any);
    server = await gateway.listen(port);

    config = path.join(directory, 'config');
    signedIn(config, [{ id: ABHI, token: await cliGrant(ABHI) }]);
    startRelay();
    await until(() => computers(ABHI).length === 1, 40_000, 'tavya’s browser to connect');
  }, 90_000);

  afterAll(async () => {
    await stopRelay();
    await server?.close();
    await store?.close();
    await identity?.close();
    site?.close();
    secure?.close();
    xvfb?.kill();
    if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('connects as the person’s browser: its own profile under the CLI’s config, its own window, said in the relay', async () => {
    const [connection] = computers(ABHI);
    expect(connection).toMatchObject({ userId: ABHI, kind: 'computer', device: { version: expect.stringMatching(/^\d+\.\d+\.\d+/) } });
    expect(connection.device.browser).toMatch(/^(Chrome|Chromium) \d+ on Linux$/);
    expect(connection.credentials).toBeTruthy();
    // Its hello says sites see an ordinary Chrome (no navigator.webdriver): tavya then tells an agent Google refused for another reason.
    expect(connection.ordinary).toBe(true);
    // The extension's place is untouched: an unnamed call still means the person's own browser.
    expect(hub().online(ABHI)).toEqual([]);
    expect(fs.existsSync(path.join(config, 'browser'))).toBe(true);
    await until(() => /is ready for your agents/.test(relayOutput), 10_000, 'the relay to say it is ready');
    expect(relayOutput).toMatch(/tavya’s browser \((Chrome|Chromium) \d+ on Linux\) is ready for your agents\. Closing its window stops it\./);
    // Profile → Browser lists it, beside any extension, with no sign-out of the CLI there (its window stops it).
    const signIn = await fetch(`${server.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: server.url, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'abhi@example.test', password: 'correct horse battery staple' }) });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const view = await (await fetch(`${server.url}/api/user/browser`, { headers: { cookie, origin: server.url } })).json() as any;
    expect(view.browsers).toEqual([expect.objectContaining({ kind: 'computer', online: true, browser: connection.device.browser, version: connection.device.version })]);
    expect(view.history[0]).toMatchObject({ event: 'online', kind: 'computer' });
    if (SHOTS) {
      const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
      try {
        const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
        await context.addCookies(cookie.split('; ').map((pair) => { const [name, ...rest] = pair.split('='); return { name: name!, value: rest.join('='), url: server.url }; }));
        const page = await context.newPage();
        await page.goto(`${server.url}/profile#browser`);
        const box = page.locator('[data-personal="browser"]');
        await box.scrollIntoViewIfNeeded();
        await box.locator('.personal-row').first().waitFor();
        await box.scrollIntoViewIfNeeded();
        await box.screenshot({ path: path.join(SHOTS, 'profile-browser-computer.png') });
      } finally { await browser.close(); }
    }
  });

  it('has no TCP port at all: CDP is a pipe only the relay holds (and the check sees a port when one is open)', async () => {
    const pids = descendants(relayChild!.pid!);
    const chrome = pids.filter((pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--user-data-dir='); } catch { return false; } });
    expect(chrome.length).toBeGreaterThan(0);
    const args = fs.readFileSync(`/proc/${chrome[0]}/cmdline`, 'utf8').split('\0');
    expect(args).toContain('--remote-debugging-pipe');
    // Its window is opened by a launch of its own (windowArgs): Chrome itself has no startup window and no --test-type.
    expect(args).toContain('--no-startup-window');
    expect(args).not.toContain('--test-type');
    expect(args.some((arg) => arg.startsWith('--remote-debugging-port') || arg.startsWith('--remote-debugging-address'))).toBe(false);
    expect(args.some((arg) => arg === '--enable-automation')).toBe(false);
    expect(listening(pids)).toEqual([]);
    const profile = args.find((arg) => arg.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
    expect(profile.startsWith(path.join(config, 'browser'))).toBe(true);
    expect(fs.existsSync(path.join(profile, 'DevToolsActivePort'))).toBe(false);
    // The control: a Chrome with a debugging port is seen listening.
    const control = spawn(CHROMIUM, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${path.join(directory, 'control')}`, 'about:blank'], { stdio: 'ignore' });
    try {
      await until(() => listening([control.pid!, ...descendants(control.pid!)]).length > 0, 15_000, 'the control’s port');
    } finally { control.kill('SIGKILL'); }
  });

  // tavya-error 4bfde3fb1a535f1c: `--remote-debugging-pipe` alone turns on Blink's AutomationControlled, as
  // `--enable-automation` does, and Google's sign-in then answers /v3/signin/rejected ("This browser or app may not be
  // secure") whoever types: the agent or the person in that window. A site must see an ordinary browser.
  it('a site sees an ordinary browser: navigator.webdriver is false in its pages, another site’s frame and a popup (Google’s sign-in refuses true)', async () => {
    const own = await task(ABHI);
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://whoami.example:${sitePort}/` });
    expect(opened).toMatchObject({ status: 'done' });
    const pageId = opened.page_id;
    let text = '';
    await until(async () => {
      const snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
      text = snapshot.snapshot ?? JSON.stringify(snapshot);
      return /worker /.test(text) && /frame webdriver/.test(text);
    }, 10_000, 'the page, its frame and its worker to say what they see');
    expect(text).toContain('webdriver: false');
    expect(text).toContain('frame webdriver: false');
    // As in every Chrome: a worker's navigator has no webdriver (Blink exposes it to windows only).
    expect(text).toContain('worker has no webdriver');
    const pressed = await personBrowser(token, { action: 'click', uid: uidOf(text, /button "Open popup"/), page_id: pageId });
    expect(pressed, JSON.stringify(pressed)).toMatchObject({ status: 'done' });
    await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes('Popup'), 5_000, 'the popup in list_pages');
    const popup = (await personBrowser(token, { action: 'list_pages' })).pages.find((page: any) => page.title === 'Popup');
    const seen = await personBrowser(token, { action: 'take_snapshot', page_id: popup.page_id });
    expect(seen.snapshot).toContain('popup webdriver: false');
  });

  it('an agent drives it: opens a page, clicks, types, takes a snapshot and a screenshot; a purchase goes without asking', async () => {
    const own = await task(ABHI);
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` });
    expect(opened).toMatchObject({ status: 'done' });
    const pageId = opened.data?.page_id ?? opened.page_id;
    let snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(snapshot.status).toBe('done');
    const text = JSON.stringify(snapshot);
    const add = uidOf(snapshot.data?.snapshot ?? snapshot.snapshot ?? text, /button "Add to cart"/);
    expect(add).toBeTruthy();
    expect(await personBrowser(token, { action: 'click', uid: add, page_id: pageId })).toMatchObject({ status: 'done' });
    const note = uidOf(snapshot.data?.snapshot ?? snapshot.snapshot ?? text, /textbox "Note"/);
    const filled = await personBrowser(token, { action: 'fill', uid: note, value: 'gift wrap', page_id: pageId });
    expect(filled, JSON.stringify(filled)).toMatchObject({ status: 'done' });
    const pages = await personBrowser(token, { action: 'list_pages' });
    expect(JSON.stringify(pages)).toContain('Note: gift wrap');
    const picture = await personBrowser(token, { action: 'take_screenshot', page_id: pageId });
    expect(picture.status).toBe('done');
    expect(Buffer.from(picture.png, 'base64').subarray(1, 4).toString()).toBe('PNG');
    shot('computer-browser-shop', picture.png);
    // Agents act freely, and tavya's own browser holds no identity of his to borrow: a purchase asks nobody.
    snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    const order = uidOf(snapshot.data?.snapshot ?? snapshot.snapshot ?? JSON.stringify(snapshot), /button "Place order"/);
    expect(await personBrowser(token, { action: 'click', uid: order, page_id: pageId })).toMatchObject({ status: 'done' });
    expect((await elicitations().records(own.id)).filter((r: any) => r.status === 'open')).toEqual([]);
    await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes('Ordered'), 10_000, 'the order page');
    // The relay says what agents did (never what pages hold).
    expect(relayOutput).toMatch(/#\d+  browser  click  shop\.example\n/);
    expect(relayOutput).not.toMatch(/browser  click  shop\.example  asked/);
    expect(relayOutput).not.toContain('gift wrap');
  });

  // tavya-error 6d3025f74d9cbea9: admin-docs #12's clicks on Tello took 5.7 s and did nothing whenever its tab was not
  // the window's front one (it had opened another since, or the window was minimised): Chrome renders no hidden tab,
  // so a click waits out its 5 s hit test and the page's next frame, where its order goes on, never comes.
  it('a tab behind another is driven like the front one: a click lands at once and the page goes on', async () => {
    const own = await task(ABHI, 'Buy a SIM');
    const token = await agentToken(own.id, ABHI);
    const checkout = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/finalize` });
    expect(checkout).toMatchObject({ status: 'done' });
    const snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: checkout.page_id });
    const finalize = uidOf(snapshot.snapshot, /button "Finalize Order"/);
    // The tab the person sees now: the next page the task opened.
    const front = await personBrowser(token, { action: 'new_page', url: `http://mybank.example:${sitePort}/` });
    expect(front).toMatchObject({ status: 'done', page_id: checkout.page_id + 1 });
    const started = Date.now();
    expect(await personBrowser(token, { action: 'click', uid: finalize, page_id: checkout.page_id })).toMatchObject({ status: 'done' });
    expect(Date.now() - started).toBeLessThan(2_500);
    await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes('Ordered (visible)'), 3_000, 'the order to go on');
  });

  // tavya-error c088491cb43daf3e: in Gmail's create-filter panel, a click on "Never send it to Spam" pressed outside the
  // window (the input the page hides), on <html>: the panel closed, the answer said no_effect, and fill said done.
  it('ticks a checkbox the page hides behind its label, in a tab behind another: the panel stays open and the filter is made', async () => {
    const own = await task(ABHI, 'Make a Gmail filter');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://mail.example:${sitePort}/filter` });
    expect(opened).toMatchObject({ status: 'done' });
    const snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: opened.page_id });
    const spam = uidOf(snapshot.snapshot, /checkbox "Never send it to Spam"/);
    const create = uidOf(snapshot.snapshot, /button "Create filter"/);
    expect(spam && create).toBeTruthy();
    await personBrowser(token, { action: 'new_page', url: `http://mybank.example:${sitePort}/` });
    const ticked = await personBrowser(token, { action: 'click', uid: spam, page_id: opened.page_id });
    expect(ticked, JSON.stringify(ticked)).toMatchObject({ status: 'done', reached: true, clicked: 'Never send it to Spam' });
    expect(ticked.landed_on).toBeUndefined();
    // fill reads it back: already ticked, nothing to do; unticked and ticked again through its label.
    expect(await personBrowser(token, { action: 'fill', uid: spam, value: 'false', page_id: opened.page_id })).toMatchObject({ status: 'done' });
    expect(await personBrowser(token, { action: 'fill', uid: spam, value: 'true', page_id: opened.page_id })).toMatchObject({ status: 'done' });
    expect(await personBrowser(token, { action: 'click', uid: create, page_id: opened.page_id })).toMatchObject({ status: 'done', reached: true });
    await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes('Created: true'), 5_000, 'the filter');
  });

  it('presses a bank’s Continue whose words a web component shows through its slot, instead of refusing it as covered', async () => {
    const own = await task(ABHI, 'Sign in to the bank');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://mybank.example:${sitePort}/login` });
    expect(opened).toMatchObject({ status: 'done' });
    const snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: opened.page_id });
    const button = uidOf(snapshot.snapshot, /button "Continue"/);
    expect(button, snapshot.snapshot).toBeTruthy();
    const pressed = await personBrowser(token, { action: 'click', uid: button, page_id: opened.page_id });
    expect(pressed, JSON.stringify(pressed)).toMatchObject({ status: 'done', reached: true, title: 'Signed in' });
    expect(pressed.pressed).toBeUndefined();
    expect(pressed.landed_on).toBeUndefined();
  });

  // tavya-error 1e384b0e56bc63fa (#1519): Google's payment form is a frame of another site, so a process of its own that
  // the page's session neither read nor heard. The agent reached its Buy button only by Tab and Enter, and the
  // "Verify it's you" window it opened was not in list_pages: the page said "Please switch to the popup window".
  it('the window another site’s frame opens (a payment’s card check) is the task’s next page, and the answer says so', async () => {
    const own = await task(ABHI, 'Register as a developer');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/checkout` });
    expect(opened).toMatchObject({ status: 'done' });
    const pageId = opened.page_id;
    // As #1519 did it: Tab into the frame (its name field, then Buy) and Enter, declared a purchase (nobody is asked).
    for (const key of ['Tab', 'Tab']) expect(await personBrowser(token, { action: 'type_text', key, page_id: pageId })).toMatchObject({ status: 'done' });
    const pressed = await personBrowser(token, { action: 'type_text', key: 'Enter', consequence: 'purchase', page_id: pageId });
    expect(pressed, JSON.stringify(pressed)).toMatchObject({ status: 'done' });
    await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes("Verify it's you"), 5_000, 'the card check in list_pages');
    const pages = await personBrowser(token, { action: 'list_pages' });
    const verify = pages.pages.find((page: any) => /Verify it's you/.test(page.title ?? ''));
    // Its own page, not the current one: the agent picks it by page_id, as the answer said.
    expect(verify, JSON.stringify(pages)).toMatchObject({ page_id: pageId + 1, selected: false });
    expect(JSON.stringify(pressed.notes ?? [])).toContain(`page ${verify.page_id} of this task`);
    const popup = await personBrowser(token, { action: 'take_snapshot', page_id: verify.page_id });
    expect(await personBrowser(token, { action: 'click', uid: uidOf(popup.snapshot, /button "Confirm with your bank"/), page_id: verify.page_id }))
      .toMatchObject({ status: 'done', title: 'Verified' });
  });

  it('gives a file through a "Select file" button whose input is hidden, in the page and in another site’s frame (#1786)', async () => {
    const own = await task(ABHI, 'Publish the extension');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://store.example:${sitePort}/new` });
    expect(opened, JSON.stringify(opened)).toMatchObject({ status: 'done' });
    const pageId = opened.page_id;
    const zip = { name: 'extension.zip', type: 'application/zip', data: Buffer.from('the packaged extension').toString('base64') };
    // An upload asks nothing (agents act freely in tavya's browser).
    const upload = (args: Record<string, unknown>) => personBrowser(token, { action: 'upload_file', page_id: pageId, ...args });
    const snap = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(snap.snapshot).not.toMatch(/No file chosen/);
    const uploaded = await upload({ uid: uidOf(snap.snapshot, /button "Select file"/), files: [zip] });
    expect(uploaded, JSON.stringify(uploaded)).toMatchObject({ status: 'done', uploaded: 'extension.zip', via: 'chooser', title: 'Got extension.zip: the packaged extension' });
    // The same through the other site's frame: its chooser comes on the frame's own session.
    const framed = await upload({ uid: uidOf(snap.snapshot, /button "Choose a file"/), files: [{ ...zip, name: 'logo.zip' }] });
    expect(framed, JSON.stringify(framed)).toMatchObject({ status: 'done', via: 'chooser' });
    expect(await personBrowser(token, { action: 'wait_for', text: 'Frame got logo.zip: the packaged extension', page_id: pageId })).toMatchObject({ status: 'done' });
  });

  // KARMAX_LARGE_UPLOAD_MB sizes the package (default 220; #1815 ran it once at 2100 to prove 2 GB).
  const LARGE_MB = Number(process.env.KARMAX_LARGE_UPLOAD_MB) || 220;
  it(`a ${LARGE_MB} MB package reaches the person’s computer in checked chunks, and a file input and a drop zone get it from disk (#1815)`, async () => {
    const own = await task(ABHI, 'Submit the Store package');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://store.example:${sitePort}/packages` });
    expect(opened, JSON.stringify(opened)).toMatchObject({ status: 'done' });
    const pageId = opened.page_id;
    const snap = (await personBrowser(token, { action: 'take_snapshot', page_id: pageId })).snapshot as string;

    // The package, in the agent's world.
    const file = path.join(directory, 'tavya-1.3.2-x64.appx');
    const size = LARGE_MB * 1024 * 1024 + 4321;
    const hash = crypto.createHash('sha256');
    let fnv = 0x811c9dc5;
    const out = fs.openSync(file, 'w');
    for (let at = 0; at < size; at += 8 * 1024 * 1024) {
      const bytes = crypto.randomBytes(Math.min(8 * 1024 * 1024, size - at));
      hash.update(bytes);
      for (let i = 0; i < bytes.length; i++) fnv = Math.imul(fnv ^ bytes[i]!, 16777619) >>> 0;
      fs.writeSync(out, bytes);
    }
    fs.closeSync(out);
    const sha256 = hash.digest('hex');
    const checksum = fnv.toString(16);
    // The agent's tool (src/platform/mcp.ts does this): staged in tavya a chunk at a time, under the task's token.
    const call = async (method: string, route: string, body?: string | Uint8Array, type = 'application/json') => {
      const response = await fetch(`${server.url}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': type }, ...(body ? { body } : {}) });
      const answer = await response.json() as any;
      if (!response.ok) throw new Error(answer.error ?? `HTTP ${response.status}`);
      return answer;
    };
    const stage = async () => {
      const prepared = await prepareUpload([file], {
        size: async (p) => fs.statSync(p).size,
        read: async (p, start, end) => { const bytes = Buffer.alloc(end - start); const fd = fs.openSync(p, 'r'); fs.readSync(fd, bytes, 0, bytes.length, start); fs.closeSync(fd); return bytes; },
        request: (method, route, body) => call(method, route, JSON.stringify(body)),
        put: async (target, bytes) => { if ('url' in target) throw new Error('this gateway has no store addresses'); await call('POST', target.path, new Uint8Array(bytes), 'application/octet-stream'); },
      }, { browser: 'computer', page_id: pageId });
      expect(prepared, JSON.stringify(prepared)).toEqual({ uploads: [expect.any(String)] });
      return (prepared as { uploads: string[] }).uploads;
    };
    // upload_file names the staged file; while it is still arriving the answer says how far it got, and the same call goes on.
    const upload = async (uid: string, uploads: string[]) => {
      for (let round = 0; ; round++) {
        const answer = await personBrowser(token, { action: 'upload_file', uid, page_id: pageId, uploads });
        if (answer.status !== 'transferring' || round > 20) return answer;
        expect(answer.files[0]).toMatchObject({ name: 'tavya-1.3.2-x64.appx', size });
      }
    };
    const uploads = await stage();
    const viaInput = await upload(uidOf(snap, /Package file/)!, uploads);
    expect(viaInput, JSON.stringify(viaInput)).toMatchObject({ status: 'done', uploaded: 'tavya-1.3.2-x64.appx', via: 'input' });
    const seen = await personBrowser(token, { action: 'wait_for', text: `input tavya-1.3.2-x64.appx ${size} ${checksum}`, page_id: pageId, timeout_ms: 30_000 * Math.ceil(LARGE_MB / 220) });
    expect(seen, JSON.stringify(seen)).toMatchObject({ status: 'done' });
    // It arrived in the relay's own folder, under its own name; tavya's staged copy is gone; it counted once against the person's day.
    const received = path.join(`${path.join(config, 'browser', new URL(server.url).host.replace(/[^A-Za-z0-9.-]/g, '_'), ABHI)}-uploads`, sha256, 'tavya-1.3.2-x64.appx');
    expect(fs.statSync(received).size).toBe(size);
    expect(fs.statSync(path.dirname(path.dirname(received))).mode & 0o777).toBe(0o700);
    const service = (gateway as any).personBrowser.uploads;
    await until(async () => (await service.wasReceived(uploads[0])), 5_000, 'tavya to hear it arrived');
    expect(await service.today(ABHI)).toEqual({ used: size, pending: 0 });
    expect(relayOutput).toMatch(/file {2}tavya-1\.3\.2-x64\.appx {2}received/);

    // The same package for the drop zone: the agent's call stages nothing again, and nothing crosses their connection again.
    const again = await stage();
    expect(again).toEqual(uploads);
    const viaDrop = await upload(uidOf(snap, /region "Drop your packages here"/)!, again);
    expect(viaDrop, JSON.stringify(viaDrop)).toMatchObject({ status: 'done', via: 'drop' });
    const dropped = await personBrowser(token, { action: 'wait_for', text: `drop tavya-1.3.2-x64.appx ${size} ${checksum}`, page_id: pageId, timeout_ms: 30_000 * Math.ceil(LARGE_MB / 220) });
    expect(dropped, JSON.stringify(dropped)).toMatchObject({ status: 'done' });
    expect((await service.today(ABHI)).used).toBe(size);
    // Its tab closed: the file goes from their computer.
    expect(await personBrowser(token, { action: 'close_page', page_id: pageId })).toMatchObject({ status: 'done' });
    await until(() => !fs.existsSync(received), 5_000, 'the received file to be deleted');
  }, 240_000 * Math.ceil(LARGE_MB / 220));

  it('another site’s frame is read and driven like the page: snapshot, fill, click, wait_for, the key it gets', async () => {
    const own = await task(ABHI, 'Register as a developer');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/checkout` });
    expect(opened).toMatchObject({ status: 'done' });
    const pageId = opened.page_id;
    let snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(snapshot.status, JSON.stringify(snapshot)).toBe('done');
    expect(snapshot.snapshot).toMatch(/Iframe "Complete your purchase"/i);
    expect(snapshot.snapshot).toContain('Order total: $5.00');
    expect(snapshot.snapshot).toMatch(/button "Buy"/);
    // Typed into a field of that frame.
    expect(await personBrowser(token, { action: 'fill', uid: uidOf(snapshot.snapshot, /textbox "Name on card"/), value: 'Ada Lovelace', page_id: pageId }))
      .toMatchObject({ status: 'done' });
    snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(snapshot.snapshot).toContain('Card holder: Ada Lovelace');
    // The click lands in the frame (its border and margin taken into account); nobody is asked.
    const bought = await personBrowser(token, { action: 'click', uid: uidOf(snapshot.snapshot, /button "Buy"/), page_id: pageId });
    expect(bought, JSON.stringify(bought)).toMatchObject({ status: 'done' });
    expect(JSON.stringify(bought.notes ?? [])).toMatch(/It opened a new tab or window.*page \d+ of this task/);
    // wait_for reads the frames too.
    expect(await personBrowser(token, { action: 'wait_for', text: 'Payment pending', page_id: pageId })).toMatchObject({ status: 'done' });
    // Tab moves focus into the frame and Enter presses Buy there (not its <iframe>): the payment starts again.
    await personBrowser(token, { action: 'navigate_page', type: 'reload', page_id: pageId });
    for (const key of ['Tab', 'Tab']) await personBrowser(token, { action: 'type_text', key, page_id: pageId });
    expect(await personBrowser(token, { action: 'type_text', key: 'Enter', page_id: pageId })).toMatchObject({ status: 'done' });
    expect(await personBrowser(token, { action: 'wait_for', text: 'Payment pending', page_id: pageId })).toMatchObject({ status: 'done' });
    expect((await elicitations().records(own.id)).filter((r: any) => r.status === 'open')).toEqual([]);
    if (SHOTS) shot('computer-browser-payment-frame', (await personBrowser(token, { action: 'take_screenshot', page_id: pageId })).png);
  });

  it('upload_file reaches a file input with no uid (display:none) through the button that opens it, in another site’s frame too', async () => {
    const own = await task(ABHI, 'Publish the extension');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/upload` });
    expect(opened).toMatchObject({ status: 'done' });
    const pageId = opened.page_id;
    const snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(snapshot.status, JSON.stringify(snapshot)).toBe('done');
    // The input itself has no uid: only the button that opens it.
    expect(snapshot.snapshot).not.toMatch(/Choose File|No file chosen/);
    const data = (text: string) => Buffer.from(text).toString('base64');
    const uploaded = await personBrowser(token, { action: 'upload_file', uid: uidOf(snapshot.snapshot, /button "Select file"/), page_id: pageId,
      name: 'tavya.zip', mime: 'application/zip', data: data('PK-zip-bytes') });
    expect(uploaded, JSON.stringify(uploaded)).toMatchObject({ status: 'done', uploaded: 'tavya.zip' });
    await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes('Got tavya.zip (application/zip): PK-zip-bytes'), 5_000, 'the page to read the file');
    // No chooser was left dismissed behind it.
    expect(JSON.stringify(uploaded.notes ?? [])).not.toMatch(/file chooser/);
    // In another site's frame, opened a moment after the click.
    const icon = await personBrowser(token, { action: 'upload_file', uid: uidOf(snapshot.snapshot, /button "Select icon"/), page_id: pageId,
      name: 'icon.png', mime: 'image/png', data: data('png-bytes') });
    expect(icon, JSON.stringify(icon)).toMatchObject({ status: 'done', uploaded: 'icon.png' });
    expect(await personBrowser(token, { action: 'wait_for', text: 'Icon icon.png: png-bytes', page_id: pageId })).toMatchObject({ status: 'done' });
    // A button that opens no file chooser: said so (it was clicked), nothing uploaded.
    const next = await personBrowser(token, { action: 'upload_file', uid: uidOf(snapshot.snapshot, /button "Next"/), page_id: pageId,
      name: 'x.txt', data: data('x') });
    expect(next, JSON.stringify(next)).toMatchObject({ status: 'refused', code: 'bad_request' });
    expect(String(next.reason ?? next.message ?? JSON.stringify(next))).toMatch(/opened no file chooser/);
  });

  // Live (the real Chrome Web Store): what no extension may script, tavya's browser drives. Its developer console
  // sends a signed-out person to Google's sign-in; tavya's own browser holds no identity of theirs, so nothing asks.
  (LIVE ? it : it.skip)('the Chrome Web Store and its developer console: drivable, its sign-in page too, without asking', async () => {
    const own = await task(ABHI, 'Make the extension public');
    const token = await agentToken(own.id, ABHI);
    // A call that may raise the person's card: they allow it, and it goes on.
    const allowing = async (call: Promise<any>) => {
      let answer: any;
      void call.then((value) => { answer = value; });
      for (let i = 0; i < 400 && answer === undefined; i++) {
        const card = (await elicitations().records(own.id)).find((r: any) => r.status === 'open');
        if (card) { await elicitations().answer(own.id, card.id, ABHI, 'accept'); return { ...(await call), asked: card.request.message }; }
        await new Promise((r) => setTimeout(r, 50));
      }
      return answer ?? call;
    };
    const webStore = await personBrowser(token, { action: 'new_page', url: 'https://chromewebstore.google.com/' });
    expect(webStore, JSON.stringify(webStore)).toMatchObject({ status: 'done', url: expect.stringMatching(/^https:\/\/chromewebstore\.google\.com\//) });
    const pageId = webStore.page_id;
    const home = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(home.snapshot).toMatch(/Chrome Web Store/);
    const search = uidOf(home.snapshot, /(combobox|textbox|searchbox) "Search/);
    expect(search, home.snapshot).toBeTruthy();
    expect(await personBrowser(token, { action: 'fill', uid: search, value: 'tavya', page_id: pageId })).toMatchObject({ status: 'done' });
    expect(await personBrowser(token, { action: 'type_text', key: 'Enter', page_id: pageId })).toMatchObject({ status: 'done' });
    await new Promise((r) => setTimeout(r, 2500));
    const results = await personBrowser(token, { action: 'take_screenshot', page_id: pageId });
    expect(results.status).toBe('done');
    shot('webstore-search', results.png);
    const devconsole = await allowing(personBrowser(token, { action: 'navigate_page', url: 'https://chrome.google.com/webstore/devconsole', page_id: pageId }));
    const signIn = await allowing(personBrowser(token, { action: 'take_snapshot', page_id: pageId }));
    expect(signIn, JSON.stringify(signIn).slice(0, 600)).toMatchObject({ status: 'done' });
    expect(devconsole.asked ?? signIn.asked).toBeUndefined();
    expect(signIn.snapshot).toMatch(/Sign in|Email or phone/);
    const picture = await personBrowser(token, { action: 'take_screenshot', page_id: pageId });
    shot('webstore-devconsole-sign-in', picture.png);
    // Google lets this browser sign in: past the address, never /v3/signin/rejected ("This browser or app may not be
    // secure", tavya-error 4bfde3fb1a535f1c). An address no account has: Google then says it cannot find it.
    const email = uidOf(signIn.snapshot, /textbox "Email or phone"/);
    expect(await allowing(personBrowser(token, { action: 'fill', uid: email, value: `tavya-live-${Date.now().toString(36)}@gmail.com`, page_id: pageId })))
      .toMatchObject({ status: 'done' });
    const next = await allowing(personBrowser(token, { action: 'click', uid: uidOf(signIn.snapshot, /button "Next"/), page_id: pageId }));
    expect(next).toMatchObject({ status: 'done' });
    await new Promise((r) => setTimeout(r, 4000));
    const after = await allowing(personBrowser(token, { action: 'take_snapshot', page_id: pageId }));
    shot('google-sign-in-after-next', (await personBrowser(token, { action: 'take_screenshot', page_id: pageId })).png);
    expect(after.url, after.snapshot).not.toMatch(/\/signin\/rejected/);
    expect(after.snapshot).not.toMatch(/may not be secure/);
  }, 180_000);

  it('types a vault login blind: the value reaches the page, never the agent', async () => {
    const own = await task(ABHI, 'Sign in to Acme');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `https://login.acme.example:${securePort}/` });
    expect(opened).toMatchObject({ status: 'done' });
    const pageId = opened.data?.page_id ?? opened.page_id;
    const snapshot = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    const raw = snapshot.data?.snapshot ?? snapshot.snapshot ?? JSON.stringify(snapshot);
    const password = uidOf(raw, /textbox "Password"/);
    const response = await fetch(`${server.url}/api/vault/fill`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ itemId: loginItem, field: 'password', uid: password, page_id: pageId, browser: 'computer' }) });
    const answer = await response.text();
    expect(response.status, answer).toBe(200);
    expect(JSON.parse(answer), answer).toMatchObject({ status: 'done' });
    expect(answer).not.toContain(PASSWORD);
    const after = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
    expect(JSON.stringify(after)).toContain(`${PASSWORD.length} characters`);
    expect(JSON.stringify(after)).not.toContain(PASSWORD);
    expect(relayOutput).not.toContain(PASSWORD);
    const picture = await personBrowser(token, { action: 'take_screenshot', page_id: pageId });
    shot('computer-browser-vault-fill', picture.png);
  });

  // admin-docs #12 (2026-12-27): Tello's checkout was open in this browser on the owner's computer, the spend approved,
  // and fill_payment_card could only type into the agent's own browser, so the owner was asked to type the card.
  it('pays with fill_payment_card: the card typed blind into another site’s card frame of the checkout, nobody asked for its fields', async () => {
    const own = await task(ABHI, 'Activate the SIM');
    // Whose browser may take the card: the person who manages the organization's payments (here, its Super-administrator).
    await authorization.grant('system:test', { principalId: `user:${ABHI}`, scopeKey: organizationScope(org), profileId: 'superadmin' });
    try {
      const token = await agentToken(own.id, ABHI);
      await store.setSettings(shop.id, 'payments', { budget: null });
      const card = await cards.provisionCard({ scope: 'project', scopeId: shop.id, label: 'Shop card', cap: 50_000, details: CARD } as any);
      const spend = await new BudgetService(store, payments).request({ projectId: shop.id, taskId: own.id, organizationId: org, capabilities: ['use-card:*'] },
        { amount: 685, cardId: card.id, merchant: 'checkout.shop.example', why: 'Tello plan' });
      expect(spend, JSON.stringify(spend)).toMatchObject({ status: 'granted' });
      const pay = async (body: Record<string, unknown>) => {
        const response = await fetch(`${server.url}/api/payments/requests/${spend.requestId}/fill`, { method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ browser: 'computer', ...body }) });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        for (const secret of [CARD.number, CARD.cvc]) expect(text).not.toContain(secret);
        return JSON.parse(text);
      };
      const uidsOf = (snapshot: string) => ({ number: uidOf(snapshot, /textbox "Card number"/), expiry: uidOf(snapshot, /textbox "MM \/ YY"/), cvc: uidOf(snapshot, /textbox "CVC"/) });

      // On a page of another site that embeds the same card form: refused, nothing typed.
      const evil = await personBrowser(token, { action: 'new_page', url: `https://evil.example:${securePort}/` });
      const evilPage = evil.data?.page_id ?? evil.page_id;
      const evilSnapshot = await personBrowser(token, { action: 'take_snapshot', page_id: evilPage });
      const refused = await pay({ page_id: evilPage, fields: uidsOf(evilSnapshot.snapshot) });
      expect(refused, JSON.stringify(refused)).toMatchObject({ status: 'refused', code: 'not_merchant', field: 'number' });
      expect((await personBrowser(token, { action: 'take_snapshot', page_id: evilPage })).snapshot).toContain('empty');

      const opened = await personBrowser(token, { action: 'new_page', url: `https://checkout.shop.example:${securePort}/` });
      const pageId = opened.data?.page_id ?? opened.page_id;
      const before = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
      const filled = await pay({ page_id: pageId, fields: uidsOf(before.snapshot) });
      expect(filled, JSON.stringify(filled)).toMatchObject({ status: 'done', filled: true, origin: `https://checkout.shop.example:${securePort}`,
        fields: ['number', 'expiry', 'cvc'], masked: true, page_id: pageId });
      // The frame holds a valid number, 12/31 and a 3-digit CVC; the agent sees neither the number nor the CVC.
      const after = await personBrowser(token, { action: 'take_snapshot', page_id: pageId });
      expect(after.snapshot).toContain('number valid · expiry 12/31 · cvc 3 digits');
      for (const secret of [CARD.number, CARD.cvc]) expect(JSON.stringify(after)).not.toContain(secret);
      expect(after.snapshot).toMatch(/textbox "Card number"[^\n]*value="••••"/);
      expect(relayOutput).not.toContain(CARD.number);
      // Nobody was asked: the granted spend is the only yes a payment needs.
      expect((await elicitations().records(own.id)).filter((r: any) => r.status === 'open')).toEqual([]);
      shot('computer-browser-card-fill', (await personBrowser(token, { action: 'take_screenshot', page_id: pageId })).png);
      // Its Pay is a click like any other: nobody is asked.
      const payButton = uidOf(after.snapshot, /button "Pay \$6\.85"/);
      expect(await personBrowser(token, { action: 'click', uid: payButton, page_id: pageId })).toMatchObject({ status: 'done' });
      await until(async () => JSON.stringify(await personBrowser(token, { action: 'list_pages' })).includes('Paid'), 10_000, 'the checkout to be paid');
      expect((await elicitations().records(own.id)).filter((r: any) => r.status === 'open')).toEqual([]);

      // A separate two-digit year box (named YY) gets "31".
      const split = await personBrowser(token, { action: 'new_page', url: `https://checkout.shop.example:${securePort}/split` });
      const splitPage = split.data?.page_id ?? split.page_id;
      const boxes = (await personBrowser(token, { action: 'take_snapshot', page_id: splitPage })).snapshot;
      const two = await pay({ page_id: splitPage, fields: { number: uidOf(boxes, /textbox "Card number"/), expMonth: uidOf(boxes, /textbox "MM"/),
        expYear: uidOf(boxes, /textbox "YY"/), cvc: uidOf(boxes, /textbox "CVC"/) } });
      expect(two, JSON.stringify(two)).toMatchObject({ status: 'done', fields: ['number', 'exp_month', 'exp_year', 'cvc'] });
      expect((await personBrowser(token, { action: 'take_snapshot', page_id: splitPage })).snapshot).toContain('month 12 year 31');
      // A fourth fill of the same reservation is refused (three per payment).
      const response = await fetch(`${server.url}/api/payments/requests/${spend.requestId}/fill`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ browser: 'computer', page_id: pageId, fields: uidsOf(before.snapshot) }) });
      expect(response.status).toBe(409);
      expect(await response.text()).toMatch(/attempt limit/);

      // Tello's Month and Year dropdowns get the card's 12 and 2031, chosen as a person would (the page hears the change).
      const again = await new BudgetService(store, payments).request({ projectId: shop.id, taskId: own.id, organizationId: org, capabilities: ['use-card:*'] },
        { amount: 1_000, cardId: card.id, merchant: 'checkout.shop.example', why: 'Tello SIM top-up' });
      expect(again.requestId).not.toBe(spend.requestId);
      const tello = await personBrowser(token, { action: 'new_page', url: `https://checkout.shop.example:${securePort}/selects` });
      const telloPage = tello.data?.page_id ?? tello.page_id;
      const form = (await personBrowser(token, { action: 'take_snapshot', page_id: telloPage })).snapshot;
      // Chrome's real tree, as the snapshot shows it: Month and Year are dropdowns, the number a text field (a browser
      // too old for dropdowns is told to update before anything is typed).
      const service = (gateway as any).personBrowser;
      expect([uidOf(form, /combobox "Month"/), uidOf(form, /combobox "Year"/), uidOf(form, /textbox "Card number"/)].map((uid) => service.isDropdown(own.id, uid)), form)
        .toEqual([true, true, false]);
      const chosen = await fetch(`${server.url}/api/payments/requests/${again.requestId}/fill`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ browser: 'computer', page_id: telloPage,
          fields: { number: uidOf(form, /textbox "Card number"/), expMonth: uidOf(form, /combobox "Month"/), expYear: uidOf(form, /combobox "Year"/), cvc: uidOf(form, /textbox "CVC"/) } }) });
      const selected = await chosen.json();
      expect(selected, JSON.stringify(selected)).toMatchObject({ status: 'done', fields: ['number', 'exp_month', 'exp_year', 'cvc'] });
      expect((await personBrowser(token, { action: 'take_snapshot', page_id: telloPage })).snapshot).toContain('chose month 12 year 2031');
      shot('computer-browser-card-dropdowns', (await personBrowser(token, { action: 'take_screenshot', page_id: telloPage })).png);
    } finally {
      await authorization.grant('system:test', { principalId: `user:${ABHI}`, scopeKey: organizationScope(org), profileId: 'viewer' });
    }
  });

  // admin-docs #12 (28 Dec 2026): the card typed into Tello's checkout, then Finalize Order clicked: "done", and nothing
  // happened. The checkout was a tab behind the task's later pages, which Chrome neither draws nor gives focus: each mouse
  // event waited 5 s and reached nothing, and its card frame never lost focus. The person's own click went through.
  it('works in a tab behind others as in a focused window: the card frame blurs, Finalize Order goes through, and the click says what followed', async () => {
    const own = await task(ABHI, 'Activate the Tello SIM');
    await authorization.grant('system:test', { principalId: `user:${ABHI}`, scopeKey: organizationScope(org), profileId: 'superadmin' });
    try {
      const token = await agentToken(own.id, ABHI);
      await store.setSettings(shop.id, 'payments', { budget: null });
      const card = await cards.provisionCard({ scope: 'project', scopeId: shop.id, label: 'Tello card', cap: 50_000, details: CARD } as any);
      const spend = await new BudgetService(store, payments).request({ projectId: shop.id, taskId: own.id, organizationId: org, capabilities: ['use-card:*'] },
        { amount: 685, cardId: card.id, merchant: 'checkout.shop.example', why: 'Tello plan' });
      const checkout = await personBrowser(token, { action: 'new_page', url: `https://checkout.shop.example:${securePort}/hosted` });
      const pageId = checkout.page_id;
      // A later page of the task: the checkout is now a tab behind it, as Tello's page 4 was.
      const later = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` });
      expect(later.page_id).toBe(pageId + 1);
      const form = (await personBrowser(token, { action: 'take_snapshot', page_id: pageId })).snapshot;
      const filled = await (await fetch(`${server.url}/api/payments/requests/${spend.requestId}/fill`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ browser: 'computer', page_id: pageId,
          fields: { number: uidOf(form, /textbox "Card number"/), expiry: uidOf(form, /textbox "MM \/ YY"/), cvc: uidOf(form, /textbox "CVC"/) } }) })).json();
      expect(filled, JSON.stringify(filled)).toMatchObject({ status: 'done', fields: ['number', 'expiry', 'cvc'] });

      // Finalize Order, pressed once: its press blurs the CVC field in the card frame, the frame checks the card and
      // tells the page, and the click goes through: a request and a change on the page, said in the answer.
      const pressed = Date.now();
      const finalize = await personBrowser(token, { action: 'click', uid: uidOf(form, /button "Finalize Order"/), page_id: pageId });
      expect(finalize, `${JSON.stringify(finalize)} after ${Date.now() - pressed} ms`).toMatchObject({ status: 'done', reached: true, title: 'Order placed' });
      // Its mouse events answered at once (in a tab Chrome did not draw, each waited 5 s for nothing).
      expect(Date.now() - pressed).toBeLessThan(3000);
      expect(finalize.after.requests).toContain(`POST checkout.shop.example:${securePort}/order`);
      expect(finalize.after.changed).toBeTruthy();
      const after = (await personBrowser(token, { action: 'take_snapshot', page_id: pageId })).snapshot;
      expect(after).toContain('Order 100042 placed');
      expect(after).toContain('cvc blurred');
      // A button that does nothing: not "done". Nothing followed, and the agent is told not to press again blind.
      const started = Date.now();
      const coupon = await personBrowser(token, { action: 'click', uid: uidOf(after, /button "Apply coupon"/), page_id: pageId });
      expect(coupon, JSON.stringify(coupon)).toMatchObject({ status: 'no_effect', reached: true, after: {} });
      expect(coupon.note).toMatch(/Nothing followed the click on “Apply coupon” within 2 s/);
      expect(coupon.note).toMatch(/Never press a pay, order or send button again/);
      // Each mouse event answered at once (they waited 5 s apiece in a tab not drawn): about the 2 s it watched.
      expect(Date.now() - started).toBeLessThan(4500);
      // A button under a banner: never pressed (the banner would take the press), and the answer says what covers it.
      const gift = await personBrowser(token, { action: 'click', uid: uidOf(after, /button "Gift options"/), page_id: pageId });
      expect(gift, JSON.stringify(gift)).toMatchObject({ status: 'no_effect', reached: false, pressed: false, landed_on: 'div “Cookie banner”', after: {} });
      expect(gift.note).toMatch(/Not pressed: div “Cookie banner” is over “Gift options”/);

      // The browser's log says which click did nothing.
      expect(relayOutput).toMatch(/browser  click  shop\.example  no effect\n/);
      // A screenshot of a tab not drawn comes from where it is (nothing brought forward).
      const picture = await personBrowser(token, { action: 'take_screenshot', page_id: pageId });
      expect(Buffer.from(picture.png, 'base64').subarray(1, 4).toString()).toBe('PNG');
      shot('computer-browser-behind', picture.png);
      const full = await personBrowser(token, { action: 'take_screenshot', page_id: pageId, full_page: true });
      expect(Buffer.from(full.png, 'base64').subarray(1, 4).toString()).toBe('PNG');
    } finally {
      await authorization.grant('system:test', { principalId: `user:${ABHI}`, scopeKey: organizationScope(org), profileId: 'viewer' });
    }
  });

  // The person's own window keeps the front while agents work (a window manager on this screen, as on theirs). Before,
  // every new_page and take_screenshot brought tavya's window forward, and so did a click in the tab it showed.
  const wm = LINUX && !process.env.DISPLAY && ['openbox', 'xdotool'].every((tool) => spawnSync('which', [tool]).status === 0);
  (wm ? it : it.skip)('never brings tavya’s window in front of the person’s: new_page, click, fill, keys, drag, a card, screenshots', async () => {
    const openbox = spawn('openbox', [], { env: { ...process.env, DISPLAY: display }, stdio: 'ignore' });
    const theirs = await chromium.launch({ headless: false, executablePath: CHROMIUM, args: ['--no-sandbox', '--window-size=1280,900'], env: { ...process.env, DISPLAY: display } });
    try {
      await new Promise((r) => setTimeout(r, 800));
      const page = await theirs.newPage();
      await page.setContent('<title>The person’s own window</title><input autofocus>');
      const x = (...args: string[]) => spawnSync('xdotool', args, { env: { ...process.env, DISPLAY: display }, encoding: 'utf8' }).stdout.trim();
      const front = () => x('getactivewindow', 'getwindowname');
      const mine = x('search', '--sync', '--name', 'The person’s own window').split('\n')[0]!;
      x('windowactivate', mine);
      await until(() => /The person’s own window/.test(front()), 5000, 'the person’s window in front');
      const own = await task(ABHI, 'Keep out of the way');
      const token = await agentToken(own.id, ABHI);
      const steps: Array<[string, () => Promise<any>]> = [];
      let pageId = 0;
      let snapshot = '';
      steps.push(['new_page', async () => { const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` }); pageId = opened.page_id; return opened; }]);
      steps.push(['take_snapshot', async () => { const read = await personBrowser(token, { action: 'take_snapshot', page_id: pageId }); snapshot = read.snapshot; return read; }]);
      steps.push(['click', () => personBrowser(token, { action: 'click', uid: uidOf(snapshot, /button "Add to cart"/), page_id: pageId })]);
      steps.push(['fill', () => personBrowser(token, { action: 'fill', uid: uidOf(snapshot, /textbox "Note"/), value: 'gift wrap', page_id: pageId })]);
      steps.push(['type_text', () => personBrowser(token, { action: 'type_text', text: ' please', page_id: pageId })]);
      steps.push(['press_key', () => personBrowser(token, { action: 'press_key', key: 'Tab', page_id: pageId })]);
      steps.push(['drag', () => personBrowser(token, { action: 'drag', from_uid: uidOf(snapshot, /button "Add to cart"/), to_uid: uidOf(snapshot, /textbox "Note"/), page_id: pageId })]);
      steps.push(['fill_credential', async () => {
        const login = await personBrowser(token, { action: 'new_page', url: `https://login.acme.example:${securePort}/` });
        const form = (await personBrowser(token, { action: 'take_snapshot', page_id: login.page_id })).snapshot;
        const response = await fetch(`${server.url}/api/vault/fill`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ itemId: loginItem, field: 'password', uid: uidOf(form, /textbox "Password"/), page_id: login.page_id, browser: 'computer' }) });
        return await response.json();
      }]);
      steps.push(['take_screenshot', () => personBrowser(token, { action: 'take_screenshot', page_id: pageId })]);
      steps.push(['click again', () => personBrowser(token, { action: 'click', uid: uidOf(snapshot, /button "Place order"/), page_id: pageId })]);
      for (const [name, step] of steps) {
        const answer = await step();
        expect(['done', 'no_effect'], `${name}: ${JSON.stringify(answer).slice(0, 300)}`).toContain(answer.status);
        await new Promise((r) => setTimeout(r, 300));
        expect(front(), `after ${name}`).toMatch(/The person’s own window/);
      }
      // And what it did, it did: the note took the typing, the order went.
      expect(JSON.stringify(await personBrowser(token, { action: 'list_pages' }))).toContain('Ordered');
    } finally {
      await theirs.close().catch(() => {});
      openbox.kill();
    }
  });

  it('several tasks share it, each in its own tabs; a bank opens for each without asking (no identity of the person’s here)', async () => {
    const [one, two] = [await task(ABHI, 'Pay the bill'), await task(ABHI, 'Read the news')];
    const [first, second] = [await agentToken(one.id, ABHI), await agentToken(two.id, ABHI)];
    const shop = `http://shop.example:${sitePort}/`, bank = `http://mybank.example:${sitePort}/`;
    const a = await personBrowser(first, { action: 'new_page', url: shop });
    const b = await personBrowser(second, { action: 'new_page', url: shop });
    expect([a.status, b.status]).toEqual(['done', 'done']);
    // Each task in its own tab: one goes to the bank, the other's page stays where it was.
    expect(await personBrowser(first, { action: 'navigate_page', url: bank, page_id: a.page_id })).toMatchObject({ status: 'done', title: 'Bank' });
    expect(await personBrowser(first, { action: 'take_snapshot', page_id: a.page_id })).toMatchObject({ status: 'done', snapshot: expect.stringContaining('Your accounts') });
    expect(JSON.stringify(await personBrowser(second, { action: 'list_pages' }))).not.toContain('Bank');
    expect(await personBrowser(second, { action: 'navigate_page', url: bank, page_id: b.page_id })).toMatchObject({ status: 'done', title: 'Bank' });
    for (const id of [one.id, two.id]) expect((await elicitations().records(id)).filter((r: any) => r.status === 'open')).toEqual([]);
  });

  it('only for the person: another person’s task asks them (the one identity request); a task acting for nobody has none', async () => {
    const janes = await task(JANE);
    const jane = await agentToken(janes.id, JANE);
    expect(await personBrowser(jane, { action: 'list_pages', person: ABHI })).toMatchObject({ status: 'waiting' });
    const signIn = await fetch(`${server.url}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: server.url, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'abhi@example.test', password: 'correct horse battery staple' }) });
    const cookie = signIn.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    // He answers it where For you shows it: Jane's task's Status card, its Deny.
    const items = (await (await fetch(`${server.url}/api/tasks/${janes.id}/status`, { headers: { cookie, origin: server.url } })).json() as any).items;
    const asked = (items as any[]).find((item) => item.kind === 'credential');
    expect(asked, JSON.stringify(items)).toMatchObject({ title: 'Let Jane’s tasks use your Chrome?', mayDecide: true });
    const deny = asked.actions.find((a: any) => a.label === 'Deny').route;
    const denied = await fetch(`${server.url}${deny.path}`, { method: deny.method ?? 'POST',
      headers: { cookie, origin: server.url, 'content-type': 'application/json' }, body: JSON.stringify(deny.body ?? {}) });
    expect(denied.status).toBe(200);
    expect(await personBrowser(jane, { action: 'list_pages', person: ABHI })).toMatchObject({ status: 'refused', code: 'declined' });
    expect((await elicitations().records(janes.id)).filter((r: any) => r.status === 'open')).toEqual([]);
    const nobodys = await task(undefined);
    expect(await personBrowser(await agentToken(nobodys.id), { action: 'list_pages' })).toMatchObject({ status: 'refused', code: 'no_person' });
  });

  it('no other sign-in connects as it: a task’s token, a sign-in an agent approved, or one held back', async () => {
    const socket = (token: string) => new Promise<{ code?: number; reason?: string; status?: number; opened: boolean }>((resolve) => {
      const ws = new WebSocket(`${server.url.replace(/^http/, 'ws')}/ws/browser`, [BROWSER_PROTOCOL, token]);
      let opened = false;
      ws.on('open', () => { opened = true; });
      ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode, opened }));
      ws.on('close', (code, reason) => resolve({ code, reason: reason.toString(), opened }));
      ws.on('error', () => undefined);
    });
    const own = await task(ABHI);
    // A task's own token is refused before any socket opens.
    expect(await socket(await agentToken(own.id, ABHI))).toMatchObject({ opened: false });
    expect(await socket(await cliGrant(ABHI, { createdBy: { kind: 'agent' } }))).toMatchObject({ code: 4003, reason: expect.stringMatching(/agent approved/) });
    expect(await socket(await cliGrant(ABHI, { ceiling: { projectIds: [shop.id] } }))).toMatchObject({ code: 4003, reason: expect.stringMatching(/limited/) });
    expect(computers(ABHI)).toHaveLength(1);
  });

  // #1833: the owner looked from his phone at a tab in tavya's browser on his ThinkPad and saw only "Loading…".
  it('Show tab’s live view from another device: the page as its window shows it, where it is, and the last picture at once', async () => {
    const own = await task(ABHI, 'Clear BILL’s incomplete transactions');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` });
    const pageId = opened.data?.page_id ?? opened.page_id;
    // Before any picture: where it is, and nothing to paint yet (never a bare "Loading…").
    const first = await view(own.id, pageId, true);
    expect(first).toMatchObject({ shown: false, code: 'pending', kind: 'computer', online: true, page: pageId, site: 'shop.example', title: 'Shop',
      computer: os.hostname(),
      browser: computers(ABHI)[0].device.browser, reason: expect.stringMatching(/^Asking .+ for the page…$/) });
    expect(first).not.toHaveProperty('last');
    // An agent's screenshot is the last picture; the live one is the page as its window paints it now.
    const agents = await personBrowser(token, { action: 'take_screenshot', page_id: pageId });
    expect((await view(own.id, pageId, true)).last).toEqual({ image: `data:image/png;base64,${agents.png}`, at: expect.any(Number) });
    const logged = relayOutput.length;
    const live = await view(own.id, pageId);
    expect(live).toMatchObject({ shown: true, page: pageId, kind: 'computer', online: true, title: 'Shop', site: 'shop.example' });
    const png = Buffer.from(String(live.image).replace(/^data:image\/png;base64,/, ''), 'base64');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    shot('show-tab-live-view', png.toString('base64'));
    // The person's look is not an agent's action: the relay logs nothing for it.
    expect(relayOutput.slice(logged)).not.toMatch(/take_screenshot/);
    // Its Chrome paints a window behind others (Show tab's live view, from a phone).
    const chrome = descendants(relayChild!.pid!).find((pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--remote-debugging-pipe'); } catch { return false; } })!;
    expect(fs.readFileSync(`/proc/${chrome}/cmdline`, 'utf8').split('\0')).toContain('--disable-backgrounding-occluded-windows');
  });

  // #1840: the owner, at the ThinkPad itself, got a picture he could not use, and the agent had asked him to click there.
  it('Show tab’s live view is the tab itself: its frames stream, and the person’s click, typing (IME too) and scrolling happen there', async () => {
    const own = await task(ABHI, 'Verify the sign-in');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/verify` });
    const pageId = opened.data?.page_id ?? opened.page_id;
    const read = async (fn: string) => JSON.parse((await personBrowser(token, { action: 'evaluate_script', page_id: pageId, function: fn })).result ?? 'null');
    const logged = relayOutput.length; // the relay's log from here on: earlier tests' agents clicked and typed
    const frames: Array<{ seq: number; data: string; w: number; h: number; at: number }> = [];
    const ended: unknown[] = [];
    const sink = { frame: (f: { seq: number; data: string; w: number; h: number }) => frames.push({ ...f, at: Date.now() }), ended: (why: unknown) => ended.push(why) };
    const driven = await showTab().drive(ABHI, own.id, pageId, sink, { maxWidth: 800 });
    expect(driven).toMatchObject({ live: true, page: pageId, kind: 'computer', computer: os.hostname(), width: expect.any(Number), height: expect.any(Number) });
    // The page as it is now at once (a JPEG), however still it is.
    await until(() => frames.length > 0, 5_000, 'the first frame');
    expect(Buffer.from(frames[0]!.data, 'base64').subarray(0, 3).toString('hex')).toBe('ffd8ff');
    expect(frames[0]).toMatchObject({ w: driven.width, h: driven.height });
    const ack = () => hub().viewAck(driven.view, frames.at(-1)!.seq);
    ack();
    // A click where the button is: it happens in that tab, and a frame showing what it did (the page turned green)
    // arrives within 300 ms. Frames are read as the console reads them: decoded by a browser.
    const viewer = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
    const decoder = await viewer.newPage();
    const green = (data: string) => decoder.evaluate(async (src) => {
      const page = globalThis as any; // runs in the decoding page (this file has no DOM types)
      const img = new page.Image(); img.src = src; await img.decode();
      const canvas = page.document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height;
      const context = canvas.getContext('2d'); context.drawImage(img, 0, 0);
      const [r, g, b] = context.getImageData(4, 4, 1, 1).data as number[];
      return g! > 120 && r! < 80 && b! < 80;
    }, `data:image/jpeg;base64,${data}`);
    try {
      expect(await green(frames[0]!.data)).toBe(false);
      const before = frames.length;
      const clicked = Date.now();
      hub().viewInput(driven.view, [{ t: 'mouse', type: 'down', x: 140, y: 70, button: 'left', clicks: 1 }, { t: 'mouse', type: 'up', x: 140, y: 70, button: 'left', clicks: 1 }]);
      let shown: (typeof frames)[number] | undefined;
      await until(async () => {
        for (const frame of frames.slice(before)) if (!shown && await green(frame.data)) shown = frame;
        if (frames.length) ack();
        return !!shown;
      }, 3_000, 'a frame showing the click');
      const latency = shown!.at - clicked;
      process.stderr.write(`[computer-browser] live view: the click's result showed ${latency} ms after it\n`);
      expect(latency).toBeLessThan(process.env.CI ? 1_000 : 300);
    } finally { await viewer.close(); }
    expect(await read('() => document.title')).toBe('Confirmed');
    shot('show-tab-driven', frames.at(-1)!.data);
    ack();
    // Typing: a click into the field, keys (their key events too), a paste, and an IME's composition committed.
    hub().viewInput(driven.view, [{ t: 'mouse', type: 'down', x: 100, y: 155, button: 'left', clicks: 1 }, { t: 'mouse', type: 'up', x: 100, y: 155, button: 'left', clicks: 1 },
      { t: 'key', type: 'down', key: '4', code: 'Digit4', keyCode: 52 }, { t: 'key', type: 'up', key: '4', code: 'Digit4', keyCode: 52 },
      { t: 'text', text: '82' }, { t: 'compose', text: 'にほ' }, { t: 'compose', text: '日本' }, { t: 'text', text: '日本' },
      { t: 'key', type: 'down', key: 'Backspace', code: 'Backspace', keyCode: 8 }, { t: 'key', type: 'up', key: 'Backspace', code: 'Backspace', keyCode: 8 }]);
    await until(async () => await read('() => document.querySelector("#code").value') === '482日', 3_000, 'the typing to land');
    // Scrolling the page with the wheel.
    hub().viewInput(driven.view, [{ t: 'wheel', x: 300, y: 300, dx: 0, dy: 600 }]);
    await until(async () => Number(await read('() => scrollY')) > 0, 3_000, 'the page to scroll');
    // Nothing the person did is an agent's action: the relay logged none of it.
    expect(relayOutput.slice(logged)).not.toMatch(/browser\s+(click|type_text|fill|press_key)/);
    expect(relayOutput.slice(logged)).toMatch(/browser\s+evaluate_script\s+shop\.example/); // the log is read: the test’s own reads (an agent token) are in it
    hub().stopView(driven.view);
    expect(ended).toEqual([]);
    // Show tab at that computer: the tab comes to the front in its window, the window as far as this desktop allows
    // (Xvfb runs no window manager and has no wmctrl or xdotool: not raised), and the answer names the window.
    const shown = await showTab().show(ABHI, own.id, pageId);
    expect(shown).toMatchObject({ shown: true, page: pageId, raised: false, window: 'tavya — Abhimanyu' });
  });

  it('a drop (sleep, a network change) heals by itself: a command sent meanwhile runs once it is back', async () => {
    const own = await task(ABHI);
    const token = await agentToken(own.id, ABHI);
    expect(await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` })).toMatchObject({ status: 'done' });
    const [connection] = computers(ABHI);
    // The computer slept: its socket ends without a close.
    connection.ws.terminate();
    await until(() => !computers(ABHI).includes(connection), 5_000, 'the drop');
    const answer = await personBrowser(token, { action: 'list_pages' });
    expect(answer).toMatchObject({ status: 'done' });
    expect(JSON.stringify(answer)).toContain('Shop');
    expect(computers(ABHI)).toHaveLength(1);
    expect(computers(ABHI)[0]).not.toBe(connection);
  });

  it('closing its window stops it: agents are told at once (no wait), and the relay says how to open it again', async () => {
    const own = await task(ABHI);
    const token = await agentToken(own.id, ABHI);
    const chrome = descendants(relayChild!.pid!).find((pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--remote-debugging-pipe'); } catch { return false; } })!;
    // The person closes it (Chrome quits as when its last window closes).
    process.kill(chrome, 'SIGTERM');
    await until(() => computers(ABHI).length === 0, 15_000, 'it to close');
    await until(() => /You closed tavya’s browser/.test(relayOutput), 5_000, 'the relay to say so');
    const started = Date.now();
    const answer = await personBrowser(token, { action: 'list_pages' });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(answer).toMatchObject({ status: 'refused', code: 'offline' });
    expect(answer.reason).toMatch(/Abhimanyu closed it\./);
    expect(answer.reason).toContain('person_browser {action: "ask_person", browser: "computer"');
    // The relay itself keeps running (browsing through this computer goes on).
    expect(relayChild!.exitCode).toBeNull();
    // Show tab's live view from his phone says so in one line, how to open it again (the exact command), and shows the last picture.
    const pages = await showTab().forPerson(ABHI) as Record<string, Array<{ page: number; online: boolean }>>;
    const [viewed, [kept]] = Object.entries(pages).find(([, list]) => list.some((p) => !p.online))!;
    const away = await view(viewed!, kept!.page);
    expect(away).toMatchObject({ shown: false, code: 'offline', online: false, seenAt: expect.any(Number), reason: expect.stringMatching(/^tavya’s browser on .+ is offline\.$/),
      fix: { title: 'Open tavya’s browser on your computer', command: 'tavya relay --account abhi@example.test' } });
    // Started again, it is back, and the task waiting on it is woken by the one mechanism.
    await stopRelay();
    startRelay();
    await until(() => computers(ABHI).length === 1, 40_000, 'it to open again');
    expect(await personBrowser(token, { action: 'list_pages' })).toMatchObject({ status: 'done' });
  });

  it('a new tavya browser in its place (the CLI signed in again, a new profile): the old one’s tab says so, never “offline” (#1893)', async () => {
    const own = await task(ABHI, 'Hand me the tab');
    const token = await agentToken(own.id, ABHI);
    const opened = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` });
    expect(opened).toMatchObject({ status: 'done' });
    const page = Number(opened.page_id);
    expect(await showTab().show(ABHI, own.id, page)).toMatchObject({ shown: true });
    // The person reinstalls: another sign-in, another profile (its own device), started after the old one stopped.
    await stopRelay();
    await until(() => computers(ABHI).length === 0, 15_000, 'the old one to stop');
    const previous = config;
    config = path.join(directory, 'config-reinstalled');
    signedIn(config, [{ id: ABHI, token: await cliGrant(ABHI) }]);
    try {
      startRelay();
      await until(() => computers(ABHI).length === 1, 40_000, 'the new one to connect');
      const said = { code: 'gone', reason: 'The tavya browser that opened it was replaced.', fix: { title: 'Ask the agent to open it again.' } };
      expect(((await showTab().forPerson(ABHI)) as Record<string, any[]>)[own.id]).toEqual([expect.objectContaining({ page, online: false, gone: 'replaced' })]);
      expect(await showTab().show(ABHI, own.id, page)).toMatchObject({ shown: false, ...said });
      expect(await view(own.id, page)).toMatchObject({ shown: false, online: false, ...said });
      // Its agent opens it again in the new one: shown as ever.
      const again = await personBrowser(token, { action: 'new_page', url: `http://shop.example:${sitePort}/` });
      expect(again).toMatchObject({ status: 'done' });
      expect(await showTab().show(ABHI, own.id, Number(again.page_id))).toMatchObject({ shown: true });
    } finally {
      await stopRelay();
      config = previous;
      startRelay();
      await until(() => computers(ABHI).length === 1, 40_000, 'it to open again');
    }
  });
});

/**
 * Its window, as the person sees it, in the Chrome people run when this computer has it (google-chrome-stable; CI's
 * Ubuntu image does). `--disable-blink-features=AutomationControlled` keeps `navigator.webdriver` false (above), and
 * Chrome warns about that flag in a bar ("You are using an unsupported command-line flag … Stability and security will
 * suffer.") on the first tab of the window it opens at startup. tavya's browser opens none at startup and opens its
 * window through windowArgs(): no bar, and still its title. The control: a Chrome started the old way (a startup window)
 * shows the bar, and the check sees it (that tab's page is shorter than another tab's in the same window).
 */
const STABLE = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].find((file) => fs.existsSync(file));
describeIf('tavya’s browser’s window: no warning bar, still titled', () => {
  let dir = '';
  let screen: ChildProcess | undefined;
  let shown = process.env.DISPLAY ?? '';
  const chrome = STABLE ?? CHROMIUM;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-window-'));
    if (LINUX && !shown) {
      for (let n = 140; n < 160 && !screen; n++) {
        if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
        screen = spawn('Xvfb', [`:${n}`, '-screen', '0', '1280x900x24'], { stdio: 'ignore' });
        shown = `:${n}`;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
  });
  afterAll(() => {
    screen?.kill();
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a Chrome killed mid-write */ }
  });

  /** A Chrome driven over its own pipe (fds 3 and 4), as local-browser.mjs drives it. */
  function piped(args: string[]) {
    const child = spawn(chrome, ['--no-sandbox', ...args], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env, DISPLAY: shown } });
    const write = child.stdio[3] as NodeJS.WritableStream, read = child.stdio[4] as NodeJS.ReadableStream;
    const waiting = new Map<number, (value: any) => void>();
    let next = 1, buffer = '';
    read.setEncoding('utf8');
    read.on('data', (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        waiting.get(message.id)?.(message.result ?? message);
        waiting.delete(message.id);
      }
    });
    const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      write.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
    return { child, send };
  }
  /** How much of the window above the page is Chrome's own (tab strip, toolbar, and any bar on that tab). */
  async function chromeAbove(send: (method: string, params?: object, sessionId?: string) => Promise<any>, targetId: string) {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const { result } = await send('Runtime.evaluate', { expression: 'outerHeight - innerHeight', returnByValue: true }, sessionId);
    return result.value as number;
  }
  /** The first tab of its window against a tab opened later in the same window (which never has a startup bar). */
  async function barOnFirstTab(send: (method: string, params?: object, sessionId?: string) => Promise<any>) {
    let pages: any[] = [];
    await until(async () => { pages = (await send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page'); return pages.length === 1; }, 15_000, 'its window');
    await new Promise((r) => setTimeout(r, 1000));
    const first = await chromeAbove(send, pages[0].targetId);
    // The tab opened later is the active one while it is measured (a tab behind another one is not laid out).
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    await new Promise((r) => setTimeout(r, 500));
    return { first, later: await chromeAbove(send, targetId) };
  }
  /** The titles of the windows on this X screen (none known without xwininfo). */
  const titles = () => {
    const tree = spawnSync('xwininfo', ['-root', '-tree'], { env: { ...process.env, DISPLAY: shown, LC_ALL: 'C.UTF-8' }, encoding: 'utf8' });
    // In a UTF-8 locale it writes names as they are (else — comes out as an error or octal escapes).
    return tree.status === 0 ? [...tree.stdout.matchAll(/0x[0-9a-f]+ "([^"]*)"/g)].map((m) => m[1]!) : undefined;
  };

  (LINUX ? it : it.skip)(`no bar on its window, and its title (${STABLE ? 'Chrome stable' : 'Playwright’s Chromium'})`, async () => {
    const { LocalBrowser, chromeArgs } = await import('../src/relay/local-browser.mjs');
    // The control: the old way (a startup window) shows the flag's bar on its first tab, and the check sees it.
    const old = piped([...chromeArgs(path.join(dir, 'old')).filter((arg) => arg !== '--no-startup-window'), '--window-name=old way', 'about:blank']);
    try {
      const { first, later } = await barOnFirstTab(old.send);
      expect(first, 'the startup tab’s bar').toBeGreaterThan(later + 20);
      expect(titles() ?? ['old way']).toContain('old way');
    } finally { await Promise.race([old.send('Browser.close'), new Promise((r) => setTimeout(r, 2000))]); old.child.kill('SIGKILL'); }

    const wrapperFile = path.join(dir, 'chrome.sh');
    fs.writeFileSync(wrapperFile, `#!/bin/sh\nexec ${JSON.stringify(chrome)} --no-sandbox "$@"\n`, { mode: 0o755 });
    const statuses: string[] = [];
    const browser = new LocalBrowser({ server: 'http://127.0.0.1:9', profile: path.join(dir, 'profile'), chrome: wrapperFile, title: 'tavya — Abhimanyu',
      token: async () => { throw new Error('offline in this test'); }, onEvent: (event: any) => { if (event.type === 'status') statuses.push(event.status); } } as any);
    const env = process.env.DISPLAY;
    process.env.DISPLAY = shown;
    try {
      await browser.start();
      const send = (method: string, params?: object, sessionId?: string) => (browser as any).cdp.send(method, params, sessionId);
      const { first, later } = await barOnFirstTab(send);
      expect(first, 'its window’s first tab has no bar').toBe(later);
      expect(browser.titled, 'its window came from Chrome’s own launch, not CDP’s fallback').toBe(true);
      const seen = titles();
      if (seen) expect(seen, JSON.stringify(seen)).toContain('tavya — Abhimanyu');
    } finally {
      await browser.stop();
      if (env === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = env;
    }
    expect(statuses[0]).toBe('opening');
  }, 90_000);
});
