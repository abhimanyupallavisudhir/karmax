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
