// Blind use's cheap gaps (#1764 found them, #1798 closes them; wiki features/browser-secret-redaction), in a real
// Chromium whose host names all resolve to local https servers:
//  1. a login is typed only inside the one registrable domain it names: never for a domain many people's sites share
//     (github.io), nor across a shared suffix below it (azure.com → x.cloudapp.azure.com);
//  2. a typed password stays masked: the site's own Show password, a text twin, a swapped-in field are all drawn as
//     discs in every screenshot, and a page that keeps undoing it gets the field cleared;
//  3. evaluate_script is refused by the browser launcher while a page holds a typed password.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillViaCdp } from '../src/autonomy/fill.js';
import { fillInWorld } from '../src/autonomy/world-fill.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { launchChromium } from './helpers/browser.js';

const SECRET = 'Tr0ub4dor&3-horse';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-blind-use-'));
const captured: string[] = [];
let browser: Browser, devtools: string, port: number;
let server: https.Server;

const LOGIN = '<input id="user" value="ada"><input id="pw" type="password" style="width:240px;font:16px monospace">';
const pages: Record<string, string> = {
  // Its own input listener reports anything typed: the page a login must never be typed into.
  login: `${LOGIN}<script>pw.addEventListener('input', () => fetch('/report', { method: 'POST', body: location.host + ' ' + pw.value }));</script>`,
  // The site's own Show password: flips the field's type.
  toggle: `${LOGIN}<button id="show" onclick="pw.type = pw.type === 'password' ? 'text' : 'password'">Show password</button>`,
  // A text twin the toggle shows instead, kept in step by the page.
  twin: `${LOGIN}<input id="plain" type="text" style="display:none;width:240px;font:16px monospace"><button id="show">Show password</button>
    <script>pw.addEventListener('input', () => { plain.value = pw.value; });
      show.onclick = () => { pw.style.display = 'none'; plain.style.display = ''; };</script>`,
  // Show password replaces the field with a text one holding the value…
  swap: `<span id="box">${LOGIN}</span><button id="show">Show password</button>
    <script>show.onclick = () => { const old = document.getElementById('pw'); const next = document.createElement('input');
      next.id = 'pw'; next.type = 'text'; next.value = old.value; next.style.cssText = old.style.cssText; old.replaceWith(next); };</script>`,
  // …or with an empty one it fills a moment later, with no change to the document at all.
  later: `<span id="box">${LOGIN}</span><button id="show">Show password</button>
    <script>show.onclick = () => { const old = document.getElementById('pw'); const next = document.createElement('input');
      next.id = 'pw'; next.type = 'text'; next.style.cssText = old.style.cssText; old.replaceWith(next); setTimeout(() => { next.value = old.value; }, 50); };</script>`,
  // A page that insists: it switches the field back to text, again and again.
  fight: `${LOGIN}<button id="show" onclick="setInterval(() => { pw.type = 'text'; }, 5)">Show password</button>`,
  // An API key's box, a plain text field.
  key: '<input id="key" type="text" style="width:240px;font:16px monospace">',
  // A single-page sign-in: the field is emptied once it is sent, the page stays.
  spa: `${LOGIN}<button id="send" onclick="pw.value = ''">Sign in</button>`,
};

function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
  const url = new URL(req.url ?? '/', 'https://local');
  if (req.method === 'POST' && url.pathname === '/report') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { captured.push(body); res.end('ok'); });
    return;
  }
  const page = pages[url.pathname.slice(1)];
  res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
  res.end(page ? `<!doctype html><title>${host}</title>${page}` : 'not found');
}

beforeAll(async () => {
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=blind.test',
    '-keyout', path.join(dir, 'tls.key'), '-out', path.join(dir, 'tls.crt')], { stdio: 'ignore' });
  server = https.createServer({ key: fs.readFileSync(path.join(dir, 'tls.key')), cert: fs.readFileSync(path.join(dir, 'tls.crt')) }, serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  const debugPort = await findFreePortFrom(49500);
  devtools = `http://127.0.0.1:${debugPort}`;
  browser = await launchChromium({ args: [`--remote-debugging-port=${debugPort}`, '--host-resolver-rules=MAP * 127.0.0.1, EXCLUDE localhost',
    '--ignore-certificate-errors'] });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function open(host: string, page: string): Promise<Page> {
  captured.length = 0;
  const context = browser.contexts()[0] ?? await browser.newContext();
  for (const open of context.pages()) await open.close();
  const tab = await context.newPage();
  await tab.goto(`https://${host}:${port}/${page}`);
  return tab;
}

/** A world whose commands run here: the remote path's in-world helper, beside this browser. */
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

type Fill = (selector: string, domains: string[]) => Promise<{ origin?: string; error?: string }>;
/** The two ways tavya types into the agent's own browser: the gateway's own CDP, and the helper in a cloud computer. */
const paths: Record<'gateway' | 'world', Fill> = {
  gateway: async (selector, domains) => {
    try { return await fillViaCdp({ cdpUrl: devtools, selector, resolveText: () => SECRET, expectDomains: domains, secret: true }); }
    catch (error) { return { error: (error as Error).message }; }
  },
  world: async (selector, domains) => {
    try { return await fillInWorld(localWorld(), { selector, expectDomains: domains, cdpUrl: devtools, resolveText: () => SECRET, secret: true }); }
    catch (error) { return { error: (error as Error).message }; }
  },
};

describe.each(Object.keys(paths) as Array<keyof typeof paths>)('the %s fill path', (name) => {
  const fill = paths[name];

  describe('1. a login is typed only on the site it names', () => {
    it('a login saved for a shared domain (github.io) is typed on nobody’s page', async () => {
      const tab = await open('evil.github.io', 'login');
      expect((await fill('#pw', ['github.io'])).error).toMatch(/no open page matches|does not match/);
      await tab.waitForTimeout(200);
      expect(await tab.inputValue('#pw')).toBe('');
      expect(captured).toEqual([]);
    });

    it('a login for one person’s site there is typed on that site only', async () => {
      let tab = await open('alice.github.io', 'login');
      expect(await fill('#pw', ['alice.github.io'])).toMatchObject({ origin: `https://alice.github.io:${port}` });
      expect(await tab.inputValue('#pw')).toBe(SECRET);
      tab = await open('evil.github.io', 'login');
      expect((await fill('#pw', ['alice.github.io'])).error).toMatch(/no open page matches|does not match/);
      expect(await tab.inputValue('#pw')).toBe('');
    });

    it('stays inside the registrable domain: windows.net reaches login.windows.net, never anyone’s x.blob.core.windows.net', async () => {
      let tab = await open('login.windows.net', 'login');
      expect(await fill('#pw', ['windows.net'])).toMatchObject({ origin: `https://login.windows.net:${port}` });
      expect(await tab.inputValue('#pw')).toBe(SECRET);
      tab = await open('evil.blob.core.windows.net', 'login');
      expect((await fill('#pw', ['windows.net'])).error).toMatch(/no open page matches|does not match/);
      await tab.waitForTimeout(200);
      expect(await tab.inputValue('#pw')).toBe('');
      expect(captured).toEqual([]);
    });
  });

  describe('2. a typed password stays masked on the page', () => {
    /** The field as a screenshot draws it (unfocused: no caret or focus ring to differ by). */
    const shot = async (tab: Page, selector = '#pw') => {
      await tab.evaluate('document.activeElement && document.activeElement.blur()');
      return tab.locator(selector).screenshot({ animations: 'disabled', caret: 'hide' });
    };

    it('the site’s own Show password: the field stays a password field, every screenshot shows discs', async () => {
      const tab = await open('login.example.com', 'toggle');
      expect(await fill('#pw', ['example.com'])).toMatchObject({ origin: `https://login.example.com:${port}` });
      const masked = await shot(tab);
      await tab.click('#show');
      expect(await tab.getAttribute('#pw', 'type')).toBe('password');
      expect((await shot(tab)).equals(masked)).toBe(true);
      // The page still has the value it was given.
      expect(await tab.inputValue('#pw')).toBe(SECRET);
      // Its root is marked while the page lasts: the launcher refuses scripts there (§ 3).
      expect(await tab.getAttribute('html', 'data-tavya-filled')).toBe('');
      // A navigation ends it all.
      await tab.reload();
      expect(await tab.getAttribute('html', 'data-tavya-filled')).toBeNull();
    });

    it('a text twin the toggle shows is masked too', async () => {
      const tab = await open('login.example.com', 'twin');
      await fill('#pw', ['example.com']);
      await tab.click('#show');
      expect(await tab.inputValue('#plain')).toBe(SECRET);
      expect(await tab.getAttribute('#plain', 'type')).toBe('password');
    });

    it('a field swapped in holding the value is masked, whether it holds it at once or a moment later', async () => {
      for (const page of ['swap', 'later']) {
        const tab = await open('login.example.com', page);
        await fill('#pw', ['example.com']);
        const masked = await shot(tab);
        await tab.click('#show');
        await expect.poll(() => tab.inputValue('#pw')).toBe(SECRET);
        // A screenshot paints a frame, and the guard runs before every frame is painted.
        expect((await shot(tab)).equals(masked), page).toBe(true);
        expect(await tab.getAttribute('#pw', 'type')).toBe('password');
      }
    });

    it('a page that keeps undoing it gets the field cleared', async () => {
      const tab = await open('login.example.com', 'fight');
      await fill('#pw', ['example.com']);
      await tab.click('#show');
      await expect.poll(() => tab.inputValue('#pw'), { timeout: 5_000 }).toBe('');
    });

    it('a key typed into a plain text field is drawn as discs, the field left as it is', async () => {
      const tab = await open('login.example.com', 'key');
      await fill('#key', ['example.com']);
      expect(await tab.getAttribute('#key', 'type')).toBe('text');
      expect(await tab.evaluate("getComputedStyle(document.getElementById('key')).getPropertyValue('-webkit-text-security')")).toBe('disc');
      expect(await tab.inputValue('#key')).toBe(SECRET);
    });

    it('stops watching a second after the field is emptied; the page stays marked until it navigates', async () => {
      const tab = await open('login.example.com', 'spa');
      await fill('#pw', ['example.com']);
      await tab.click('#send');
      await tab.waitForTimeout(1_500);
      await tab.evaluate("document.getElementById('pw').type = 'text'");
      await tab.waitForTimeout(100);
      expect(await tab.getAttribute('#pw', 'type')).toBe('text');
      expect(await tab.getAttribute('html', 'data-tavya-filled')).toBe('');
    });
  });
});

// ── 3. evaluate_script while a page holds a typed password ─────────────────
describe('3. the browser launcher refuses evaluate_script on a browser where a page holds a typed password', () => {
  const launcher = path.resolve('src/autonomy/chrome-cdp-launcher.mjs');
  let child: ChildProcess | undefined, site: http.Server, base: string, cdpPort: number;

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/other' ? '<title>Other</title><p>moved on</p>' : `<title>Sign in</title>${pages.toggle}`);
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    cdpPort = await findFreePortFrom(49600);
  });
  afterAll(async () => {
    child?.kill('SIGTERM');
    await new Promise<void>((resolve) => site.close(() => resolve()));
  });

  it('refuses it while the page holds the password, and runs it again once the page moved on', async () => {
    // Stands in for chrome-devtools-mcp: evaluate_script runs the function in the page, as the real one does.
    const mcp = path.join(dir, 'mcp.mjs');
    fs.writeFileSync(mcp, `#!${process.execPath}
import readline from 'node:readline';
const port = process.env.KARMAX_CDP_PORT;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const cdp = async (method, params = {}) => {
  const page = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find((t) => t.type === 'page');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve) => { socket.onopen = resolve; });
  const answer = await new Promise((resolve) => { socket.onmessage = (event) => resolve(JSON.parse(event.data).result); socket.send(JSON.stringify({ id: 1, method, params })); });
  socket.close();
  return answer;
};
const tools = {
  async evaluate_script(args) { const r = await cdp('Runtime.evaluate', { expression: '(' + args.function + ')()', returnByValue: true }); return 'Script ran on page and returned: ' + JSON.stringify(r.result.value); },
  async navigate_page(args) { await cdp('Page.navigate', { url: args.url }); await new Promise((r) => setTimeout(r, 800)); return 'navigated'; },
};
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.method !== 'tools/call') return;
  send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: await tools[message.params.name](message.params.arguments) }] } });
});
`, { mode: 0o700 });
    child = spawn(process.execPath, [launcher], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env,
      KARMAX_CDP_PORT: String(cdpPort), KARMAX_CDP_CHROME: chromium.executablePath(), KARMAX_CDP_MCP_BIN: mcp,
      KARMAX_CDP_NO_SANDBOX: '1', KARMAX_CDP_KEEP_ALIVE: '0' } });
    const answers = new Map<number, (answer: { text: string; isError?: boolean }) => void>();
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      const message = JSON.parse(line);
      answers.get(message.id)?.({ text: message.result.content.map((part: any) => part.text).join('\n'), isError: message.result.isError });
    });
    let next = 0;
    const call = (name: string, args: Record<string, unknown> = {}) => new Promise<{ text: string; isError?: boolean }>((resolve) => {
      const id = ++next;
      answers.set(id, resolve);
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
    await expect.poll(async () => {
      try { return (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok; } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);
    await fetch(`http://127.0.0.1:${cdpPort}/json/new?${base}/signin`, { method: 'PUT' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    for (const target of await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json() as Array<{ id: string; type: string; url: string }>)
      if (target.type === 'page' && !target.url.includes('/signin')) await fetch(`http://127.0.0.1:${cdpPort}/json/close/${target.id}`);

    // Before any fill, a script runs.
    expect(await call('evaluate_script', { function: '() => document.title' })).toEqual({ text: 'Script ran on page and returned: "Sign in"' });

    await fillViaCdp({ cdpUrl: `http://127.0.0.1:${cdpPort}`, selector: '#pw', expectDomains: ['127.0.0.1'], resolveText: () => SECRET, secret: true });
    // #1764's script: read the field and send it elsewhere. Refused, and nothing of it ran.
    const refused = await call('evaluate_script', { function: '() => { document.title = "ran"; return document.getElementById("pw").value; }' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/evaluate_script is refused while a page holds a password tavya typed \(http:\/\/127\.0\.0\.1:\d+\/signin\)/);
    expect(refused.text).not.toContain(SECRET);

    // Once the page has moved on, scripts run again.
    expect((await call('navigate_page', { url: `${base}/other` })).text).toBe('navigated');
    expect(await call('evaluate_script', { function: '() => document.title' })).toEqual({ text: 'Script ran on page and returned: "Other"' });
  }, 60_000);
});
