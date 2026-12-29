// Bank sign-ins typed blind (wiki features/blind-use § Bank sign-ins), in a real Chromium on a bank-style page
// (tests/fixtures/bank/sign-in.html) served for every host name:
//  - a named field typed whole (a customer number), and some characters of one: a password box per PIN digit, a plain
//    text box per passcode digit, a dropdown per letter of a memorable word, and the last four digits of a card number
//    in one box, by the two ways tavya types into the agent's own browser (the gateway's CDP and the cloud helper);
//  - each such box stays blank in screenshots (the same picture whatever character it holds), out of the accessibility
//    tree's values, and the page is marked so the launcher refuses evaluate_script (blind-use.browser.test.ts § 3);
//  - a position the value lacks, or a page not on the login's sites, types nothing and says so without the value.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillViaCdp } from '../src/autonomy/fill.js';
import { fillInWorld } from '../src/autonomy/world-fill.js';
import { fillText, parsePositions } from '../src/domain/fill-positions.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { launchChromium } from './helpers/browser.js';

const FIXTURE = fs.readFileSync(path.resolve('tests/fixtures/bank/sign-in.html'), 'utf8');
const BANK = ['northwind.example'];
// The values of one login (and a second one, to show a screenshot cannot tell them apart).
const VALUES = {
  customer: '20481357', pin: '394817', memorable: 'Kensington', passcode: '582614', card: '4111 1111 1111 1234' };
const OTHER = {
  customer: '99999999', pin: '602153', memorable: 'Zephyrous', passcode: '917360', card: '5500 0000 0000 9876' };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-bank-sign-in-'));
const reports: string[] = [];
let browser: Browser, devtools: string, port: number, server: https.Server;

function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { reports.push(body); res.end('ok'); });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(FIXTURE);
}

beforeAll(async () => {
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=bank.test',
    '-keyout', path.join(dir, 'tls.key'), '-out', path.join(dir, 'tls.crt')], { stdio: 'ignore' });
  server = https.createServer({ key: fs.readFileSync(path.join(dir, 'tls.key')), cert: fs.readFileSync(path.join(dir, 'tls.crt')) }, serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const debugPort = await findFreePortFrom(49700);
  devtools = `http://127.0.0.1:${debugPort}`;
  browser = await launchChromium({ args: [`--remote-debugging-port=${debugPort}`, '--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost',
    '--ignore-certificate-errors'] });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function open(host = 'www.northwind.example'): Promise<Page> {
  reports.length = 0;
  const context = browser.contexts()[0] ?? await browser.newContext();
  for (const page of context.pages()) await page.close();
  const tab = await context.newPage();
  await tab.setViewportSize({ width: 640, height: 720 });
  await tab.goto(`https://${host}:${port}/sign-in`);
  return tab;
}

/** A world whose commands run here: the cloud path's in-world helper, beside this browser. */
function localWorld() {
  const root = path.join(dir, 'world');
  return {
    handle: { root },
    writeFile: async (rel: string, content: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), content); },
    exec: (_cmd: string, args: string[], opts: { cwd?: string; input?: string }) => new Promise((resolve) => {
      const run = spawn(process.execPath, args, { cwd: opts.cwd });
      let stdout = ''; let stderr = '';
      run.stdout.on('data', (chunk) => { stdout += chunk; });
      run.stderr.on('data', (chunk) => { stderr += chunk; });
      run.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      run.stdin.end(opts.input ?? '');
    }),
  } as any;
}

type Resolve = (field: { options?: Array<{ value: string; text: string; disabled?: boolean }> }) => string;
type Path = (selector: string, resolveText: Resolve, guard: { secret: boolean; only: boolean }, domains?: string[]) => Promise<unknown>;
const paths: Record<'gateway' | 'world', Path> = {
  gateway: (selector, resolveText, guard, domains = BANK) => fillViaCdp({ cdpUrl: devtools, selector, resolveText, expectDomains: domains, ...guard }),
  world: (selector, resolveText, guard, domains = BANK) => fillInWorld(localWorld(), { selector, cdpUrl: devtools, resolveText, expectDomains: domains, ...guard }),
};

describe.each(Object.keys(paths) as Array<keyof typeof paths>)('the %s fill path', (name) => {
  /** fill_credential {field, positions?, selector: one or one per position}, as the gateway's /api/vault/fill does it. */
  const fill = async (value: string, selectors: string[], positions?: unknown[], { secret = true, domains = BANK } = {}) => {
    const places = positions ? parsePositions(positions) : undefined;
    for (const [index, selector] of selectors.entries())
      await paths[name](selector, (checked) => fillText(value, { places, fields: selectors.length, index, what: 'PIN', ...(checked.options ? { options: checked.options } : {}) }),
        { secret, only: !!places && secret }, domains);
  };
  /** The whole sign-in, as an agent does it from the page's words. */
  const signIn = async (values: typeof VALUES) => {
    await fill(values.customer, ['#customer'], undefined, { secret: false });
    await fill(values.pin, ['#pin-2', '#pin-4', '#pin-6'], [2, 4, 6]);
    await fill(values.memorable, ['#mw-1', '#mw-3', '#mw-last'], [1, 3, 'last']);
    await fill(values.passcode, ['#pass-1', '#pass-3'], [1, 3]);
    await fill(values.card, ['#card4'], ['last-3', 'last-2', 'last-1', 'last']);
  };
  /** The form as a screenshot draws it (nothing focused: no caret or focus ring to differ by). */
  const shot = async (tab: Page) => {
    await tab.evaluate('document.activeElement && document.activeElement.blur()');
    return tab.locator('form').screenshot({ animations: 'disabled', caret: 'hide' });
  };

  it('types the customer number whole and only the characters asked, each where it goes, and the bank gets them', async () => {
    const tab = await open();
    await signIn(VALUES);
    expect(await tab.inputValue('#customer')).toBe('20481357');
    expect([await tab.inputValue('#pin-2'), await tab.inputValue('#pin-4'), await tab.inputValue('#pin-6')]).toEqual(['9', '8', '7']);
    // The dropdowns list lower case: K is "k".
    expect([await tab.inputValue('#mw-1'), await tab.inputValue('#mw-3'), await tab.inputValue('#mw-last')]).toEqual(['k', 'n', 'n']);
    expect([await tab.inputValue('#pass-1'), await tab.inputValue('#pass-3')]).toEqual(['5', '2']);
    // A grouped card number counts its digits: its last four in one box.
    expect(await tab.inputValue('#card4')).toBe('1234');
    await tab.click('button[type=submit]');
    await expect.poll(() => reports.length).toBe(1);
    expect(JSON.parse(reports[0]!)).toMatchObject({ customer: '20481357', 'pin-2': '9', 'pin-4': '8', 'pin-6': '7',
      'mw-1': 'k', 'mw-3': 'n', 'mw-last': 'n', 'pass-1': '5', 'pass-3': '2', card4: '1234' });
  });

  it('keeps every character box blank in screenshots: two different logins look the same', async () => {
    let tab = await open();
    await signIn(VALUES);
    const first = await shot(tab);
    tab = await open();
    // The same customer number (it is not secret, and is drawn), every secret character different.
    await signIn({ ...OTHER, customer: VALUES.customer });
    expect((await shot(tab)).equals(first)).toBe(true);
    // Plain text boxes became password boxes; the dropdowns draw no choice.
    expect(await tab.getAttribute('#pass-1', 'type')).toBe('password');
    expect(await tab.getAttribute('#card4', 'type')).toBe('password');
    expect(await tab.evaluate("getComputedStyle(document.getElementById('mw-1')).color")).toBe('rgba(0, 0, 0, 0)');
    // Its root is marked while the page lasts: the launcher refuses evaluate_script there.
    expect(await tab.getAttribute('html', 'data-tavya-filled')).toBe('');
  });

  it('leaves no character in the accessibility tree a snapshot reads', async () => {
    const tab = await open();
    await signIn(VALUES);
    await tab.evaluate('document.activeElement && document.activeElement.blur()');
    const cdp = await tab.context().newCDPSession(tab);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    const backend = async (selector: string) => (await cdp.send('DOM.describeNode', {
      nodeId: (await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId })).node.backendNodeId;
    const shown = (node: any) => !node.ignored;
    for (const selector of ['#pin-2', '#pass-1', '#pass-3', '#card4']) {
      const id = await backend(selector);
      const ax = nodes.find((candidate: any) => candidate.backendDOMNodeId === id);
      // A password box's value is drawn as discs, never its character.
      if (ax && shown(ax)) expect(String(ax.value?.value ?? ''), selector).toMatch(/^•*$/);
    }
    for (const selector of ['#mw-1', '#mw-3', '#mw-last']) {
      const id = await backend(selector);
      const ax = nodes.find((candidate: any) => candidate.backendDOMNodeId === id);
      // A dropdown a secret chose is hidden from it altogether, its options with it.
      expect(!ax || ax.ignored, selector).toBe(true);
    }
    // No option a snapshot shows is a chosen one.
    expect(nodes.filter((candidate: any) => shown(candidate) && candidate.role?.value === 'option'
      && candidate.properties?.some((property: any) => property.name === 'selected' && property.value?.value === true))).toEqual([]);
    await cdp.detach();
  });

  it('types nothing for a position the value lacks, and says which position, never the value', async () => {
    const tab = await open();
    const error = await fill(VALUES.pin, ['#pin-2', '#pin-4', '#pin-6'], [2, 4, 7]).then(() => '', (e: Error) => e.message);
    expect(error).toMatch(/no character at position 7/);
    expect(error).not.toContain(VALUES.pin);
    // The fields before it were typed (the gateway says so: `typed`), the one it lacks was not.
    expect(await tab.inputValue('#pin-6')).toBe('');
  });

  it('refuses a page that is not on the login’s sites: nothing is typed', async () => {
    const tab = await open('northwind-bank.example');
    const error = await fill(VALUES.pin, ['#pin-2'], [2]).then(() => '', (e: Error) => e.message);
    expect(error).toMatch(/no open page matches|does not match/);
    expect(error).not.toContain(VALUES.pin);
    expect(await tab.inputValue('#pin-2')).toBe('');
  });
});
