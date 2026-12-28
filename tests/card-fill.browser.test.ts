// #1456: paying Google's Chrome Web Store fee, fill_payment_card typed 2030 into
// Google Payments' two-digit year box (maxlength=2), which kept "20", an expired
// card; and the form moved focus to the next box by itself once the number was
// complete, so the fill's own Tab skipped a box and every later value landed one
// field late. Both card fill paths (the helper that runs inside a remote world,
// and the host's field-by-field fill) are driven against a real Chromium whose
// host names all resolve to local servers, through a checkout that validates
// what it holds the way a payment form does.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Browser, Frame, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillCardInWorld, fillCardViaCdp, type CardFillDetails, type CardFillResult, type CardFillSelectors } from '../src/autonomy/card-fill.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { launchChromium } from './helpers/browser.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-card-fill-'));
let browser: Browser, devtools: string, port: number;
let server: https.Server;

const card: CardFillDetails = { number: '4242424242424242', cvc: '123', expMonth: 3, expYear: 2031,
  billing: { line1: '1 Main St' } };

// A card form like Google Payments': MM and YY boxes that take two digits, and
// (unless ?advance=0) focus moving on by itself once the number is complete
// (at once), the year (at once) and the CVC (after a render, as React forms do).
// check() is the form's own validation of what it holds.
const FORM = `<form id="card" onsubmit="return false">
  <input id="number" autocomplete="cc-number" inputmode="numeric" aria-label="Card number" data-next="month" data-len="16" data-delay="-1">
  <input id="month" placeholder="MM" maxlength="2" aria-label="Month">
  <input id="year" placeholder="YY" maxlength="2" aria-label="Year" data-next="cvc" data-len="2" data-delay="-1">
  <input id="cvc" maxlength="4" aria-label="Security code" data-next="street" data-len="3" data-delay="60">
  <input id="street" aria-label="Street">
  <button>Pay</button>
</form>
<script>
  if (new URLSearchParams(location.search).get('advance') !== '0')
    for (const el of document.querySelectorAll('[data-next]')) el.addEventListener('input', () => {
      if (el.value.replace(/\\D/g, '').length < Number(el.dataset.len)) return;
      const next = () => document.getElementById(el.dataset.next).focus();
      Number(el.dataset.delay) < 0 ? next() : setTimeout(next, Number(el.dataset.delay));
    });
  window.check = () => {
    const v = (id) => document.getElementById(id).value;
    const digits = v('number').replace(/\\D/g, '');
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i]);
      if (i % 2) { d *= 2; if (d > 9) d -= 9; }
      sum += d;
    }
    const errors = [];
    if (digits.length !== 16 || sum % 10) errors.push('number');
    if (!/^(0[1-9]|1[0-2])$/.test(v('month'))) errors.push('month');
    if (!/^\\d\\d$/.test(v('year')) || 2000 + Number(v('year')) < new Date().getFullYear()) errors.push('expired');
    if (!/^\\d{3,4}$/.test(v('cvc'))) errors.push('cvc');
    return { errors, values: { number: v('number'), month: v('month'), year: v('year'), cvc: v('cvc'), street: v('street') } };
  };
</script>`;

// tavya-error 94a3a037240a7e17: Tello's checkout, whose expiry is two native dropdowns (Month 01…12 with values
// 1…12, Year 2026…2046) and whose billing country is one too.
const SELECTS = `<form id="card" onsubmit="return false">
  <input id="number" autocomplete="cc-number" aria-label="Card number">
  <select id="month" aria-label="Month"><option value="">Month</option>${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${String(i + 1).padStart(2, '0')}</option>`).join('')}</select>
  <select id="year" aria-label="Year"><option value="">Year</option>${Array.from({ length: 21 }, (_, i) => `<option>${2026 + i}</option>`).join('')}</select>
  <input id="cvc" maxlength="4" aria-label="Security code">
  <select id="country" aria-label="Country"><option value="">Country</option><option value="CA">Canada</option><option value="US">United States</option></select>
</form>
<p id="changed"></p>
<script>
  for (const id of ['month', 'year', 'country']) document.getElementById(id).addEventListener('change', (e) => { changed.textContent += id + ' '; });
  window.check = () => Object.fromEntries(['number', 'month', 'year', 'cvc', 'country'].map((id) => [id, document.getElementById(id).value]).concat([['changed', changed.textContent.trim()]]));
</script>`;

const pages: Record<string, string> = {
  'shop.example.test/form': FORM,
  'shop.example.test/selects': SELECTS,
  // The card form inside a payment provider's frame from another site, out of process.
  'shop.example.test/checkout': `<h1>Checkout</h1><iframe id="pay" src="https://pay.vendor.test:PORT/form" width="600" height="200"></iframe>`,
  'pay.vendor.test/form': FORM,
  // …and from another origin of the same site, which shares the page's process.
  'shop.example.test/same-site': `<h1>Checkout</h1><iframe id="pay" src="https://pay.shop.example.test:PORT/form" width="600" height="200"></iframe>`,
  'pay.shop.example.test/form': FORM,
};

beforeAll(async () => {
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=example.test',
    '-keyout', path.join(dir, 'tls.key'), '-out', path.join(dir, 'tls.crt')], { stdio: 'ignore' });
  server = https.createServer({ key: fs.readFileSync(path.join(dir, 'tls.key')), cert: fs.readFileSync(path.join(dir, 'tls.crt')) }, (req, res) => {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    const page = pages[`${host}${new URL(req.url ?? '/', 'https://local').pathname}`];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
    res.end(page ? `<!doctype html><title>${host}</title>${page.replaceAll('PORT', String(port))}` : 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const debugPort = await findFreePortFrom(49500);
  devtools = `http://127.0.0.1:${debugPort}`;
  browser = await launchChromium({ args: [`--remote-debugging-port=${debugPort}`, '--host-resolver-rules=MAP *.test 127.0.0.1',
    // Cross-site frames out of process, as in a desktop Chrome.
    '--ignore-certificate-errors', '--site-per-process'] });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function open(url: string): Promise<Page> {
  const context = browser.contexts()[0] ?? await browser.newContext();
  for (const page of context.pages()) await page.close();
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

/** A world that runs the helper as a process on this host, next to the browser, as a sandbox does. */
const hostWorld = {
  exec: (cmd: string, argv: string[], options: { env?: Record<string, string>; input?: string; timeoutMs?: number }) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(cmd === 'node' ? process.execPath : cmd, argv, { env: { ...process.env, ...options.env }, timeout: options.timeoutMs });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.end(options.input ?? '');
    }),
};

const paths: Record<'world' | 'host', (selectors: CardFillSelectors) => Promise<CardFillResult>> = {
  world: (selectors) => fillCardInWorld(hostWorld as any, { cdpUrl: devtools, domain: 'shop.example.test', selectors, details: card }),
  host: (selectors) => fillCardViaCdp({ cdpUrl: devtools, domain: 'shop.example.test', selectors, details: card }),
};

const tabbing: CardFillSelectors = { number: '@focused', expMonth: '@tab', expYear: '@tab', cvc: '@tab', line1: '@tab' };
const expected = { number: '4242424242424242', month: '03', year: '31', cvc: '123', street: '1 Main St' };

async function check(frame: Frame | Page) {
  return frame.evaluate('window.check()') as Promise<{ errors: string[]; values: Record<string, string> }>;
}

/** What a screenshot and an accessibility snapshot of the form show. */
async function exposed(frame: Frame | Page, page: Page) {
  const masks = await frame.evaluate(`Object.fromEntries(['number', 'cvc', 'month', 'year'].map((id) =>
    [id, getComputedStyle(document.getElementById(id)).getPropertyValue('-webkit-text-security')]))`);
  // An out-of-process frame has a session of its own; one in the page's process is named in the page's.
  const own = frame === page ? undefined : await page.context().newCDPSession(frame as Frame).catch(() => undefined);
  const session = own ?? await page.context().newCDPSession(page);
  const frameId = own || frame === page ? undefined
    : (await session.send('Page.getFrameTree')).frameTree.childFrames?.find((child) => child.frame.url === (frame as Frame).url())?.frame.id;
  const tree = JSON.stringify(await session.send('Accessibility.getFullAXTree', frameId ? { frameId } : {}));
  await session.detach();
  return { masks, tree, aria: await frame.locator('body').ariaSnapshot() };
}

describe.each(Object.keys(paths) as Array<keyof typeof paths>)('the %s card fill path', (name) => {
  const fill = paths[name];

  it('types a two-digit year into a YY box and never Tabs past a box the form moved to by itself', async () => {
    const page = await open(`https://shop.example.test:${port}/form`);
    await page.click('#number');
    expect(await fill(tabbing)).toEqual({ origin: `https://shop.example.test:${port}`, masked: true });
    // The checkout's own validation accepts what it holds, masked or not.
    expect(await check(page)).toEqual({ errors: [], values: expected });
  });

  it('still Tabs between boxes that do not move focus by themselves', async () => {
    const page = await open(`https://shop.example.test:${port}/form?advance=0`);
    await page.click('#number');
    await fill(tabbing);
    expect(await check(page)).toEqual({ errors: [], values: expected });
  });

  it('fills boxes named by selector, the year as the box takes it', async () => {
    const page = await open(`https://shop.example.test:${port}/form`);
    await fill({ number: '#number', expMonth: '#month', expYear: '#year', cvc: '#cvc', line1: '#street' });
    expect(await check(page)).toEqual({ errors: [], values: expected });
    // A year box that takes four digits gets all four.
    await page.evaluate(`{ const year = document.getElementById('year'); year.removeAttribute('maxlength'); year.placeholder = 'YYYY'; year.value = ''; }`);
    await fill({ number: '#number', expMonth: '#month', expYear: '#year', cvc: '#cvc' });
    expect((await check(page)).values.year).toBe('2031');
  });

  it('masks the number and CVC from screenshots and snapshots, and nothing else', async () => {
    const page = await open(`https://shop.example.test:${port}/form`);
    await page.click('#number');
    await fill(tabbing);
    const { masks, tree, aria } = await exposed(page, page);
    expect(masks).toEqual({ number: 'disc', cvc: 'disc', month: 'none', year: 'none' });
    for (const text of [tree, aria]) {
      expect(text).not.toContain('4242');
      expect(text).not.toMatch(/"value":"123"|: 123\b/);
    }
    expect(aria).toContain('textbox "Street": 1 Main St');
  });

  it('picks the card’s month, year and country in native dropdowns (Tello), with the change events a choice fires', async () => {
    const page = await open(`https://shop.example.test:${port}/selects`);
    const withCountry = { ...card, billing: { country: 'US' } };
    const selectors = { number: '#number', expMonth: '#month', expYear: '#year', cvc: '#cvc', country: '#country' };
    if (name === 'world') await fillCardInWorld(hostWorld as any, { cdpUrl: devtools, domain: 'shop.example.test', selectors, details: withCountry });
    else await fillCardViaCdp({ cdpUrl: devtools, domain: 'shop.example.test', selectors, details: withCountry });
    expect(await page.evaluate('window.check()')).toEqual({ number: card.number, month: '3', year: '2031', cvc: card.cvc, country: 'US', changed: 'month year country' });
  });

  it('refuses a dropdown with no option for the card, leaving it as it was', async () => {
    const page = await open(`https://shop.example.test:${port}/selects`);
    const expired = { ...card, expYear: 2020 };
    const selectors = { number: '#number', expMonth: '#month', expYear: '#year', cvc: '#cvc' };
    const run = name === 'world' ? fillCardInWorld(hostWorld as any, { cdpUrl: devtools, domain: 'shop.example.test', selectors, details: expired })
      : fillCardViaCdp({ cdpUrl: devtools, domain: 'shop.example.test', selectors, details: expired });
    await expect(run).rejects.toThrow(/None of that dropdown’s options is the card’s expiry year/);
    expect(await page.evaluate('window.check()')).toMatchObject({ year: '', cvc: '' });
  });
});

describe.each([
  ['another site, out of process', 'checkout', 'https://pay.vendor.test'],
  ['another origin of the same site, in process', 'same-site', 'https://pay.shop.example.test'],
])('inside a payment provider\'s frame from %s', (_name, checkout, provider) => {
  it('follows focus into the frame, and the form moving it on, from the world\'s helper', async () => {
    const page = await open(`https://shop.example.test:${port}/${checkout}`);
    const frame = page.frames().find((f) => f.url().startsWith(provider))!;
    await page.frameLocator('#pay').locator('#number').click();
    expect(await paths.world(tabbing)).toEqual({ origin: `https://shop.example.test:${port}`, masked: true });
    expect(await check(frame)).toEqual({ errors: [], values: expected });
    const { masks, tree, aria } = await exposed(frame, page);
    expect(masks).toMatchObject({ number: 'disc', cvc: 'disc', month: 'none' });
    expect(tree).toContain('Street');
    for (const text of [tree, aria]) expect(text).not.toContain('4242');
  });

  it('is refused by the host path, which never types into a frame (AU-38)', async () => {
    const page = await open(`https://shop.example.test:${port}/${checkout}`);
    const frame = page.frames().find((f) => f.url().startsWith(provider))!;
    await page.frameLocator('#pay').locator('#number').click();
    await expect(paths.host(tabbing)).rejects.toThrow(/another frame/);
    expect((await check(frame)).values.number).toBe('');
  });
});

// tavya-error c8c5f5dc052d5e08: whatever the checkout then does with the card
// (its POST body, a log line), the agent's browser tools never show the number.
describe.each(Object.keys(paths) as Array<keyof typeof paths>)('the %s card fill path', (name) => {
  it('tells the browser\'s tool launcher the number before typing it', async () => {
    const { BrowserSecrets } = await import('../src/autonomy/browser-secrets.mjs');
    const launcher = new BrowserSecrets();
    const close = await launcher.listen(new URL(devtools).port);
    try {
      const page = await open(`https://shop.example.test:${port}/form?advance=0`);
      await page.focus('#number');
      await paths[name]({ number: '@focused', expMonth: '@tab', expYear: '@tab', cvc: '@tab' });
      expect(launcher.scrub(`number=${card.number}&cvc=${card.cvc}`)).toBe(`number=[redacted]&cvc=${card.cvc}`);
    } finally { close?.(); }
  });
});
