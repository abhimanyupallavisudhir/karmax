// The browser extension's page-side code (browser-extension/driver.js) in a real
// Chromium, through the same CDP calls chrome.debugger makes: DESCRIBE and fill
// run in an isolated world on nodes of the page.
//
// A <form> lets its fields' names shadow its own properties and methods
// (<input name="method"> makes form.method that input, for every world): a page
// must not be able to break or steer what the extension reads about a form.
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { chromium, type Browser, type CDPSession, type Page } from 'playwright';
// @ts-expect-error plain ES module of the extension, no types
import * as driver from '../browser-extension/driver.js';

const TAB = 1;
let browser: Browser, page: Page, cdp: CDPSession;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  cdp = await page.context().newCDPSession(page);
  (globalThis as any).chrome = { debugger: { sendCommand: (_target: unknown, method: string, params: object) => cdp.send(method as any, params) } };
  // The driver's debugger is the module's own: a tavya browser launched earlier in this process (computer-browser's) set its own.
  driver.useDebugger((globalThis as any).chrome.debugger);
});
afterAll(async () => { await browser?.close(); driver.useDebugger(undefined); delete (globalThis as any).chrome; });

beforeEach(() => { driver.tabs.clear(); });

/** Load `html` and point the driver's tab at its main frame. */
async function load(html: string) {
  await page.setContent(html);
  driver.state(TAB).mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
}

/** The backend node id of what `expression` (evaluated in the page) returns. */
async function node(expression: string): Promise<number> {
  const { result } = await cdp.send('Runtime.evaluate', { expression });
  if (!result.objectId) throw new Error(`no node for ${expression}`);
  return (await cdp.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
}

const describe = async (expression: string) => driver.callOn(TAB, await node(expression), driver.DESCRIBE);

// The reported page (an MFA form with a hidden field named "method"), reduced.
const MFA = `<form action="https://client.example/mfa/" method="post">
  Enter the code from your app
  <input type="hidden" name="user-token" value="u"><input type="hidden" name="id" value="7">
  <label>Code <input name="token" autocomplete="one-time-code"></label>
  <input type="hidden" name="method" value="totp">
  <button>Verify</button>
</form>`;

it('describes a field, a text node and the submit button of a form whose fields shadow method and id', async () => {
  await load(MFA);
  const form = { action: 'https://client.example/mfa/', method: 'post', hasPassword: false, passwordFields: 0, hasCard: false,
    hasRecipients: false, hasMessage: false, hasFile: false, submitLabel: 'Verify' };
  expect(await describe(`document.querySelector('[name=token]')`)).toMatchObject({ tag: 'input', inputType: 'text', autocomplete: 'one-time-code', form });
  // A Text node directly in the form: its element is the <form> itself.
  expect(await describe(`document.querySelector('form').firstChild`)).toMatchObject({ tag: 'form', form });
  expect(await describe(`document.querySelector('button')`)).toMatchObject({ tag: 'button', label: 'Verify', form });
});

it('reads a form the same whatever its fields are named, so a page cannot break or steer what it says', async () => {
  // Every property and method DESCRIBE reads off a form or its target, as field names.
  const shadows = ['action', 'method', 'elements', 'querySelector', 'getAttribute', 'closest', 'tagName', 'nodeType', 'parentElement',
    'form', 'innerText', 'isContentEditable', 'checked', 'href', 'type', 'value', 'name', 'id'];
  const page = (names: string[]) => `<form action="https://shop.example/pay" method="post">Pay now
    <input name="cc-number" autocomplete="cc-number"><input type="password" name="pin"><textarea name="note"></textarea>
    ${names.map((name) => `<input type="hidden" name="${name}" value="x">`).join('')}
    <button type="submit">Pay £24.50</button></form>`;
  const plain = (names: string[]) => names.map((_, i) => `field${i}`);

  for (const target of [`document.querySelector('[name=cc-number]')`, `document.querySelector('form').firstChild`, `document.querySelector('button')`]) {
    await load(page(plain(shadows)));
    const expected = await describe(target);
    expect(expected.form).toMatchObject({ action: 'https://shop.example/pay', method: 'post', hasCard: true, hasPassword: true, hasMessage: true, submitLabel: 'Pay £24.50' });
    await load(page(shadows));
    expect(await describe(target)).toEqual(expected);
  }
});

it('tells a change-password form from a sign-up form, whatever their fields are named', async () => {
  const form = (current: string, extra = '') => `<form method="post">${extra}
    <label>${current} password <input type="password" name="pw0" autocomplete="${current === 'Current' ? 'current-password' : 'new-password'}"></label>
    <label>New password <input type="password" name="pw1" autocomplete="new-password"></label>
    <button>Save</button></form>`;
  const shadows = ['labels', 'placeholder', 'type', 'name', 'id', 'elements', 'getAttribute'].map((name) => `<input type="hidden" name="${name}">`).join('');
  for (const extra of ['', shadows]) {
    await load(form('Current', extra));
    expect((await describe(`document.querySelector('button')`)).form).toMatchObject({ hasPassword: true, passwordFields: 2, changesPassword: true });
    await load(form('Choose a', extra));
    expect((await describe(`document.querySelector('button')`)).form).toMatchObject({ hasPassword: true, passwordFields: 2, changesPassword: false });
  }
});

it('reads the totals a checkout page shows (PAGE_TOTAL), even when the page names an element "body"', async () => {
  const totals = async (lines: string, extra = '') => {
    await page.setContent(`${extra}${lines.split('\n').map((line) => `<div>${line}</div>`).join('')}`);
    return page.evaluate(`(${driver.PAGE_TOTAL.toString()})()`);
  };
  const amazon = 'Items: $25.98\nShipping &amp; handling: $0.00\nTotal before tax: $25.98\nEstimated tax: $1.89\nOrder total: $27.87';
  for (const extra of ['', '<form name="body"></form><img name="body">']) expect(await totals(amazon, extra)).toEqual([{ currency: '$', value: 27.87 }]);
  expect(await totals('Subtotal\n€10,00\nTotal\n€12,50')).toEqual([{ currency: '€', value: 12.5 }]);
  expect(await totals('Amount due: USD 1,234.50')).toEqual([{ currency: 'USD', value: 1234.5 }]);
  expect(await totals('Total 1.234,56 €')).toEqual([{ currency: '€', value: 1234.56 }]);
  expect(await totals('Free shipping on orders over $25')).toEqual([]);
});

it('fills a field of a form whose fields shadow its properties', async () => {
  await load(MFA);
  await driver.fill(TAB, await node(`document.querySelector('[name=token]')`), '123456');
  expect(await page.inputValue('[name=token]')).toBe('123456');
});

it('fills a select and a checkbox in such a form', async () => {
  await load(`<form method="post"><input type="hidden" name="method"><input type="hidden" name="tagName"><input type="hidden" name="select">
    <select name="plan"><option value="a">Basic</option><option value="b">Pro</option></select>
    <input type="checkbox" name="terms"></form>`);
  await driver.fill(TAB, await node(`document.querySelector('[name=plan]')`), 'Pro');
  await driver.fill(TAB, await node(`document.querySelector('[name=terms]')`), 'true');
  expect(await page.inputValue('[name=plan]')).toBe('b');
  expect(await page.isChecked('[name=terms]')).toBe(true);
});

// A screenshot is a screencast frame (it comes for a tab behind others too: driver.js § A focused window), unless its
// person is watching the tab live (Show tab): the tab is shown then, and the live view's own screencast stays theirs.
it('takes a screenshot from a screencast frame, and from Chrome’s picture while its person watches the tab live', async () => {
  await load('<body style="margin:0;background:#3a6"><h1>Shot</h1><div style="height:3000px"></div></body>');
  const frames = (params: any) => driver.screencastFrame(TAB, params);
  cdp.on('Page.screencastFrame', frames);
  await cdp.send('Page.enable');
  const png = (data: string) => Buffer.from(data, 'base64').subarray(1, 4).toString();
  const size = (data: string) => { const bytes = Buffer.from(data, 'base64'); return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) }; };
  try {
    const cast = await driver.screenshot(TAB, false);
    expect(png(cast)).toBe('PNG');
    const whole = await driver.screenshot(TAB, true);
    expect(size(whole).h).toBeGreaterThan(size(cast).h);
    expect(driver.state(TAB).casting).toBe(0);
    driver.viewing(TAB, true);
    // A frame of the live view's screencast is the live view's to acknowledge, never the driver's.
    const sent: string[] = [];
    (globalThis as any).chrome.debugger.sendCommand = (_target: unknown, method: string, params: object) => { sent.push(method); return cdp.send(method as any, params); };
    driver.screencastFrame(TAB, { sessionId: 1, data: '' });
    expect(sent).not.toContain('Page.screencastFrameAck');
    const viewed = await driver.screenshot(TAB, false);
    expect(png(viewed)).toBe('PNG');
    expect(sent).toContain('Page.captureScreenshot');
    expect(sent).not.toContain('Page.startScreencast');
  } finally {
    driver.viewing(TAB, false);
    cdp.off('Page.screencastFrame', frames);
    (globalThis as any).chrome.debugger.sendCommand = (_target: unknown, method: string, params: object) => cdp.send(method as any, params);
  }
});

// ── where a press lands (tavya-error c088491cb43daf3e) ────────────────────
// Gmail's create-filter panel: its checkboxes are native inputs the page hides (1×1 px, 9,743 px off the left edge)
// and shows their <label>s instead, and the panel closes on any press outside it. A click at the input's own centre
// pressed outside the window, on <html>: the panel closed and nothing was ticked (#1839's focus fix did not help).
const PANEL = `<style>body{margin:0;height:2000px} .standin{position:absolute;left:-9743px;width:1px;height:1px;margin:0}
  #panel{position:absolute;top:60px;left:200px;width:400px;padding:12px;border:1px solid #888;background:#fff}
  label{display:flex;padding:4px}</style>
  <div id="panel">
    <div><input type="checkbox" class="standin" id="spam"><label for="spam">Never send it to Spam</label></div>
    <div><label><input type="checkbox" class="standin" id="star">Star it</label></div>
    <button id="create">Create filter</button>
  </div>
  <script>
    window.presses = [];
    document.addEventListener('mousedown', (event) => {
      window.presses.push(event.target.id || event.target.tagName);
      if (!document.getElementById('panel').contains(event.target)) document.getElementById('panel').remove();
    }, true);
  </script>`;

const presses = () => page.evaluate(() => (globalThis as any).presses as string[]);
const exists = (selector: string) => page.evaluate((s) => !!(globalThis as any).document.querySelector(s), selector);
const checked = (selector: string) => page.evaluate((s) => !!(globalThis as any).document.querySelector(s).checked, selector);

it('ticks a checkbox the page hides and shows a label for, where a person would click (its label), and the panel stays open', async () => {
  await load(PANEL);
  await driver.click(TAB, await node(`document.getElementById('spam')`));
  expect(await exists('#panel')).toBe(true);
  expect(await checked('#spam')).toBe(true);
  // An input inside its label: the label too.
  await driver.click(TAB, await node(`document.getElementById('star')`));
  expect(await exists('#panel')).toBe(true);
  expect(await checked('#star')).toBe(true);
  expect(await presses()).not.toContain('HTML');
});

it('fill ticks and unticks such a checkbox, and says so when the page keeps it as it was', async () => {
  await load(PANEL);
  const spam = await node(`document.getElementById('spam')`);
  await driver.fill(TAB, spam, 'true');
  expect(await checked('#spam')).toBe(true);
  expect(await exists('#panel')).toBe(true);
  await driver.fill(TAB, spam, 'false');
  expect(await checked('#spam')).toBe(false);
  // A page that refuses the change (its handler prevents it): never "done".
  await page.evaluate(() => (globalThis as any).document.getElementById('spam').addEventListener('click', (event: any) => event.preventDefault()));
  await expect(driver.fill(TAB, spam, 'true')).rejects.toThrow(/still unticked/);
  expect(await checked('#spam')).toBe(false);
});

it('never presses what covers an element: the click is refused, naming what is over it', async () => {
  await load(`<button id="buy" style="position:absolute;top:100px;left:100px;width:120px;height:40px">Buy</button>
    <div id="cookies" style="position:fixed;inset:0;background:rgba(0,0,0,.4)">We use cookies <button>Accept</button></div>
    <script>window.presses = []; document.addEventListener('mousedown', (e) => window.presses.push(e.target.id || e.target.tagName), true);</script>`);
  await expect(driver.click(TAB, await node(`document.getElementById('buy')`))).rejects.toThrow(/div “We use cookies Accept” is over it/);
  expect(await presses()).toEqual([]);
});

// tavya-error ea68dfa11ab29cda: NatWest's login buttons are web components, <ibank-button> with a shadow
// <button><slot></slot></button>, their words the host's own light children (<span>Continue</span>) the slot shows in
// the button. The press's hit test found the span, which is not a DOM descendant of the shadow button, only shown in
// it: the click was refused as "span “Continue” is over button". A press on slotted content goes through its slot
// (its event path), so it reaches the button, in an open shadow root or a closed one; what a slot outside the button
// shows over it still covers it.
const COMPONENTS = `<style>body{margin:0} ibank-button, x-closed, x-overlaid{display:inline-block;margin:20px}</style>
  <script>
    window.presses = [];
    const define = (name, mode, html) => customElements.define(name, class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode });
        root.innerHTML = html;
        root.querySelector('button')?.addEventListener('click', () => window.presses.push(this.id));
      }
    });
    define('ibank-button', 'open', '<button style="padding:12px 40px"><span style="position:absolute;width:1px;height:1px;overflow:hidden"></span><slot></slot></button>');
    define('ibank-link', 'open', '<a href="#next"><slot></slot></a>');
    define('x-closed', 'closed', '<button style="padding:12px 40px"><slot></slot></button>');
    define('x-overlaid', 'open', '<button style="padding:12px 40px">Go</button><slot name="over"></slot>');
  </script>
  <ibank-button id="continue"><span>Continue</span></ibank-button>
  <ibank-link><ibank-button id="nested"><span><b>Log in</b></span></ibank-button></ibank-link>
  <x-closed id="closed"><span>Next</span></x-closed>`;
const OVERLAID = `<x-overlaid id="overlaid"><div slot="over" style="position:fixed;inset:0;background:rgba(0,0,0,.4)">Please wait</div></x-overlaid>`;

/** The <button> in the shadow root of `#id` (a closed one too: the test reaches it through CDP, as the snapshot does). */
async function shadowButton(id: string): Promise<number> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (at: any, inHost: boolean): number | undefined => {
    if (inHost && at.nodeName === 'BUTTON') return at.backendNodeId;
    const host = at.attributes?.includes('id') && at.attributes[at.attributes.indexOf('id') + 1] === id;
    for (const child of [...(at.shadowRoots ?? []), ...(at.children ?? [])]) {
      const found = find(child, inHost || (host && (at.shadowRoots ?? []).includes(child)));
      if (found) return found;
    }
    return undefined;
  };
  const found = find(root, false);
  if (!found) throw new Error(`no shadow button in #${id}`);
  return found;
}

it('presses a web component’s button on its own slotted words, in an open or a closed shadow root, never through what a slot shows over it', async () => {
  await load(COMPONENTS);
  await driver.click(TAB, await shadowButton('continue'));
  await driver.click(TAB, await shadowButton('nested'));
  await driver.click(TAB, await shadowButton('closed'));
  expect(await presses()).toEqual(['continue', 'nested', 'closed']);
  await page.evaluate((html) => { (globalThis as any).presses = []; (globalThis as any).document.body.insertAdjacentHTML('beforeend', html); }, OVERLAID);
  await expect(driver.click(TAB, await shadowButton('overlaid'))).rejects.toThrow(/div “Please wait” is over it/);
  expect(await presses()).toEqual([]);
});

it('never presses outside the window: an element with no visible part is refused, nothing pressed', async () => {
  await load(`<input type="checkbox" id="lost" style="position:absolute;left:-9999px;width:1px;height:1px">
    <script>window.presses = []; document.addEventListener('mousedown', (e) => window.presses.push(e.target.id || e.target.tagName), true);</script>`);
  await expect(driver.click(TAB, await node(`document.getElementById('lost')`))).rejects.toThrow(/not visible/);
  expect(await presses()).toEqual([]);
});

it('presses the part of an element that is in view, scrolling a box it is clipped in, and inside a frame of the page', async () => {
  await load(`<div id="box" style="height:100px;overflow:hidden;margin-top:30px"><div style="height:400px"></div>
      <button id="deep" onclick="this.textContent='pressed'">Deep</button></div>
    <button id="wide" style="position:absolute;left:1000px;top:300px;width:900px" onclick="this.textContent='pressed'">Wide</button>
    <iframe style="position:absolute;left:300px;top:400px;width:300px;height:150px;border:7px solid #000"
      srcdoc="<body style='margin:0'><div style='height:60px'></div><button id=inner onclick=&quot;this.textContent='pressed'&quot;>Inner</button></body>"></iframe>`);
  await driver.click(TAB, await node(`document.getElementById('deep')`));
  expect(await page.textContent('#deep')).toBe('pressed');
  await driver.click(TAB, await node(`document.getElementById('wide')`));
  expect(await page.textContent('#wide')).toBe('pressed');
  const frame = (await cdp.send('Page.getFrameTree')).frameTree.childFrames![0]!.frame.id;
  await page.frames()[1]!.waitForSelector('#inner');
  const inner = await node(`document.querySelector('iframe').contentDocument.getElementById('inner')`);
  await driver.click(TAB, { node: inner, frame });
  expect(await page.frames()[1]!.textContent('#inner')).toBe('pressed');
});

// Google's sign-up birthday: Month and Gender are dropdowns the page makes (role=combobox, its options a listbox it
// shows on a click), not <select>s. fill typed into them, said done, and set nothing.
const DROPDOWN = `<div id="month" role="combobox" tabindex="0" aria-haspopup="listbox" aria-controls="months" aria-expanded="false"
    style="width:200px;border:1px solid #888;padding:8px"><span id="shown">Month</span></div>
  <ul id="months" role="listbox" hidden style="margin:0;padding:0;list-style:none;border:1px solid #888;width:200px">
    ${['January', 'February', 'March'].map((m, i) => `<li role="option" data-value="${i + 1}" style="padding:6px">${m}</li>`).join('')}
  </ul>
  <div id="plain">Just text</div>
  <script>
    const box = document.getElementById('month'), list = document.getElementById('months');
    box.addEventListener('click', () => { list.hidden = !list.hidden; box.setAttribute('aria-expanded', String(!list.hidden)); });
    for (const option of list.children) option.addEventListener('click', () => {
      document.getElementById('shown').textContent = option.textContent; list.hidden = true;
      for (const o of list.children) o.setAttribute('aria-selected', String(o === option));
    });
  </script>`;

it('fill chooses an option of a dropdown the page makes (a combobox and its listbox), as a person does: open it, click the option', async () => {
  await load(DROPDOWN);
  const month = await node(`document.getElementById('month')`);
  await driver.fill(TAB, month, 'February');
  expect(await page.textContent('#shown')).toBe('February');
  expect(await page.isHidden('#months')).toBe(true);
  await expect(driver.fill(TAB, month, 'Smarch')).rejects.toThrow(/No option “Smarch” \(it has January, February, March\)/);
  expect(await page.textContent('#shown')).toBe('February');
});

it('fill refuses what takes no typed text, instead of saying done', async () => {
  await load(DROPDOWN);
  await expect(driver.fill(TAB, await node(`document.getElementById('plain')`), 'hello')).rejects.toThrow(/takes no typed text/);
});

it('names a checkbox by its label, not its form value ("on")', async () => {
  await load(PANEL);
  expect(await describe(`document.getElementById('spam')`)).toMatchObject({ tag: 'input', inputType: 'checkbox', label: 'Never send it to Spam' });
});

// A bank sign-in in a person's browser (wiki features/blind-use § Bank sign-ins): some characters of a secret, each in
// a box or a dropdown of its own. The extension guards that box alone (keep-masked.js `only`): a plain text box becomes
// a password box, a dropdown draws no choice and leaves the accessibility tree.
it('guards a character box and a character dropdown a secret wrote, on a bank-style page', async () => {
  const fs = await import('node:fs');
  const http = await import('node:http');
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(fs.readFileSync('tests/fixtures/bank/sign-in.html')); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/sign-in`);
    driver.state(TAB).mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
    expect(await driver.writeSecret(TAB, await node(`document.getElementById('pass-1')`), ['127.0.0.1'], '5', true, true)).not.toHaveProperty('error');
    expect(await page.inputValue('#pass-1')).toBe('5');
    expect(await page.getAttribute('#pass-1', 'type')).toBe('password');
    const chosen = await driver.writeSecret(TAB, await node(`document.getElementById('mw-1')`), ['127.0.0.1'], 'k', true, true);
    expect(chosen).toMatchObject({ chosen: true });
    expect(await page.inputValue('#mw-1')).toBe('k');
    expect(await page.evaluate(`getComputedStyle(document.getElementById('mw-1')).color`)).toBe('rgba(0, 0, 0, 0)');
    expect(await page.getAttribute('#mw-1', 'aria-hidden')).toBe('true');
    expect(await page.getAttribute('html', 'data-tavya-filled')).toBe('');
    // A card's month, which a payment fill chooses, is no secret's character: drawn as it is.
    expect(await driver.writeSecret(TAB, await node(`document.getElementById('mw-3')`), ['127.0.0.1'], 'n', true, false)).toMatchObject({ chosen: true });
    expect(await page.getAttribute('#mw-3', 'aria-hidden')).toBeNull();
  } finally { server.close(); }
});
