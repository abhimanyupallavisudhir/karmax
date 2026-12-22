import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSecrets, redactionDir, registerBrowserSecrets, secretForms } from '../src/autonomy/browser-secrets.mjs';
import { fillViaCdp } from '../src/autonomy/fill.js';
import { fillInWorld } from '../src/autonomy/world-fill.js';
import { SecretScrubber } from '../src/agent/activity.js';

// tavya-error c8c5f5dc052d5e08 (2026-12-22): fill_credential typed a password
// into a sign-in form without the agent seeing it, the form was submitted, and
// chrome-devtools get_network_request on that POST returned the body,
// `password=…` in plain text, in the agent's context. Whatever the page does
// with a filled value, no browser tool answer may carry it.

const launcher = fileURLToPath(new URL('../src/autonomy/chrome-cdp-launcher.mjs', import.meta.url));
// A space, `!` and `&`: an HTML form encodes these unlike encodeURIComponent.
const PASSWORD = 'Tr0ub4dor&3 !x';
const FORM_ENCODED = 'Tr0ub4dor%263+%21x';

const freePort = async () => {
  const reservation = http.createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return port;
};

describe('the forms a filled value takes', () => {
  it('include an HTML form body\'s encoding, for archived text too', () => {
    expect(secretForms(PASSWORD)).toContain(FORM_ENCODED);
    const scrubber = new SecretScrubber();
    scrubber.add(PASSWORD);
    expect(scrubber.scrub(`body: user=ada&password=${FORM_ENCODED}&next=%2F`)).toBe('body: user=ada&password=[redacted]&next=%2F');
  });

  it('are scrubbed from every string of a tool answer, but not from an image\'s bytes', () => {
    const secrets = new BrowserSecrets();
    secrets.add(['short', 'hunter22']);
    const answer = { content: [{ type: 'text', text: 'pw=hunter22 and "short"' }, { type: 'image', data: 'aHVudGVyMjI=', mimeType: 'image/png' }],
      structuredContent: { body: '{"password":"hunter22"}' } };
    expect(secrets.scrubMessage(answer)).toEqual({ content: [{ type: 'text', text: 'pw=[redacted] and "short"' },
      { type: 'image', data: 'aHVudGVyMjI=', mimeType: 'image/png' }], structuredContent: { body: '{"password":"[redacted]"}' } });
  });
});

describe('the channel a fill tells launchers on', () => {
  it('reaches every launcher of the port, and only through a directory no one else may enter', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-redaction-'));
    const port = await freePort();
    try {
      expect(await registerBrowserSecrets(port, ['nobody-listens'], { root })).toBe(0);
      // Two agents of one task drive one browser, each through a launcher of its own.
      const [first, second] = [new BrowserSecrets(), new BrowserSecrets()];
      const closers = [await first.listen(port, root), await second.listen(port, root)];
      expect(closers.every((close) => typeof close === 'function')).toBe(true);
      expect(fs.statSync(redactionDir(port, root)).mode & 0o777).toBe(0o700);
      // Values shorter than a password's floor are ordinary text.
      expect(await registerBrowserSecrets(port, ['s3cret-value', 'tiny'], { root })).toBe(2);
      for (const launcher of [first, second]) expect(launcher.scrub('x s3cret-value tiny')).toBe('x [redacted] tiny');
      for (const close of closers) close!();
      expect(fs.readdirSync(redactionDir(port, root))).toEqual([]);
      // A launcher killed without closing leaves a socket no one answers: skipped, and cleared.
      fs.writeFileSync(path.join(redactionDir(port, root), '1-dead.sock'), '');
      expect(await registerBrowserSecrets(port, ['s3cret-value'], { root })).toBe(0);
      // A directory others may write is never trusted with a secret, nor listened in.
      const third = new BrowserSecrets();
      const closeThird = await third.listen(port, root);
      fs.chmodSync(redactionDir(port, root), 0o777);
      expect(await registerBrowserSecrets(port, ['other-secret'], { root })).toBe(0);
      expect(third.size).toBe(0);
      closeThird?.();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(fs.existsSync(chromium.executablePath()))('a password filled into the agent\'s browser', () => {
  let dir = '';
  let site: http.Server;
  let child: ChildProcess | undefined;
  let base = '';
  let port = 0;
  const posted: string[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-redaction-browser-'));
    site = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.method === 'POST') posted.push(body);
        res.setHeader('content-type', 'text/html');
        res.end(req.method === 'POST' ? '<title>Check your email</title><p>We sent you a code.</p>'
          : '<title>Sign in</title><form method="post" action="/signin"><input name="user" value="ada"><input id="pw" name="password" type="password"><button>Sign in</button></form>');
      });
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
    port = await freePort();
  });
  afterAll(async () => {
    child?.kill('SIGTERM');
    await new Promise<void>((resolve) => site.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('never comes back in what the browser tools answer, though the site receives it', async () => {
    // Stands in for chrome-devtools-mcp: it watches the page's requests over
    // CDP and answers with them as get_network_request does (the POST body).
    const mcp = path.join(dir, 'mcp.mjs');
    fs.writeFileSync(mcp, `#!${process.execPath}
import readline from 'node:readline';
const port = process.env.KARMAX_CDP_PORT;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const requests = [];
let socket; let next = 0; const waiting = new Map();
const cdp = (method, params = {}) => new Promise((resolve) => { const id = ++next; waiting.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
const attach = async () => {
  const page = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find((t) => t.type === 'page' && t.url.includes('/signin'));
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve) => { socket.onopen = resolve; });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) waiting.get(message.id)?.(message.result);
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request);
  };
  await cdp('Network.enable');
};
const tools = {
  async attach() { await attach(); return 'attached'; },
  async click() { await cdp('Runtime.evaluate', { expression: 'document.querySelector("form").requestSubmit()' }); await new Promise((r) => setTimeout(r, 1000)); return 'clicked'; },
  async list_network_requests() { return requests.map((r) => r.method + ' ' + r.url).join('\\n'); },
  async get_network_request() { const r = requests.filter((r) => r.method === 'POST').at(-1); return '## Request ' + r.url + '\\n### Request body\\n' + r.postData; },
  async navigate_page() { await cdp('Page.navigate', { url: requests[0].url }); await new Promise((r) => setTimeout(r, 800)); return 'navigated'; },
};
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.method !== 'tools/call') return;
  send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: await tools[message.params.name]() }] } });
});
`, { mode: 0o700 });
    child = spawn(process.execPath, [launcher], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env,
      KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chromium.executablePath(), KARMAX_CDP_MCP_BIN: mcp,
      KARMAX_CDP_NO_SANDBOX: '1', KARMAX_CDP_KEEP_ALIVE: '0' } });
    const answers = new Map<number, (text: string) => void>();
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      const message = JSON.parse(line);
      answers.get(message.id)?.(message.result.content.map((part: any) => part.text).join('\n'));
    });
    let next = 0;
    const call = (name: string) => new Promise<string>((resolve) => {
      const id = ++next;
      answers.set(id, resolve);
      child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }) + '\n');
    });
    await expect.poll(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);
    await fetch(`http://127.0.0.1:${port}/json/new?${base}/signin`, { method: 'PUT' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await call('attach')).toBe('attached');

    // fill_credential's local path, as the gateway runs it for a password.
    const filled = await fillViaCdp({ cdpUrl: `http://127.0.0.1:${port}`, selector: '#pw', expectDomains: ['127.0.0.1'],
      resolveText: () => PASSWORD, secret: true });
    expect(filled.origin).toBe(base);
    expect(await call('click')).toBe('clicked');

    // The site signed in with it…
    expect(posted).toEqual([`user=ada&password=${FORM_ENCODED}`]);
    // …and the agent sees the request, not the password.
    const request = await call('get_network_request');
    expect(request).toContain('user=ada&password=[redacted]');
    expect(request).not.toContain(FORM_ENCODED);
    expect(request).not.toContain('Tr0ub4dor');
    expect(await call('list_network_requests')).toContain(`POST ${base}/signin`);

    // The same through the helper a remote world's fill runs beside its browser (cdp-fill.mjs).
    const root = path.join(dir, 'world');
    const world = {
      handle: { root },
      writeFile: async (rel: string, content: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), content); },
      exec: (cmd: string, args: string[], opts: { cwd?: string; input?: string }) => new Promise((resolve) => {
        const run = spawn(process.execPath, args, { cwd: opts.cwd });
        let stdout = ''; let stderr = '';
        run.stdout.on('data', (chunk) => { stdout += chunk; });
        run.stderr.on('data', (chunk) => { stderr += chunk; });
        run.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
        run.stdin.end(opts.input ?? '');
      }),
    };
    expect(await call('navigate_page')).toBe('navigated');
    const other = 'An0ther (pass) phrase';
    await fillInWorld(world as any, { selector: '#pw', expectDomains: ['127.0.0.1'], cdpUrl: `http://127.0.0.1:${port}`,
      resolveText: () => other, secret: true });
    expect(await call('click')).toBe('clicked');
    expect(posted.at(-1)).toBe(`user=ada&password=${new URLSearchParams([['', other]]).toString().slice(1)}`);
    expect(await call('get_network_request')).toContain('user=ada&password=[redacted]');
  }, 60_000);
});
