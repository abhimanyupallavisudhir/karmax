// tavya's cloud browser (chrome-devtools-mcp behind src/autonomy/chrome-cdp-launcher.mjs, #1786): upload_file on a
// "Select file" button over a hidden input is chrome-devtools-mcp's own; a page that asks with showOpenFilePicker()
// and a drop zone that takes files only when dropped are not (it answers "clicking it did not trigger a file
// chooser"), so the launcher arms the pages first and finishes the upload. With the real chrome-devtools-mcp when this
// computer has it (tavya's task computers do: /opt/karmax/bin), else a stand-in that clicks and fails as it does.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const launcher = fileURLToPath(new URL('../src/autonomy/chrome-cdp-launcher.mjs', import.meta.url));
const REAL_MCP = process.env.KARMAX_TEST_STAND_IN ? undefined : ['/opt/karmax/bin/chrome-devtools-mcp'].find((file) => fs.existsSync(file));

const PAGES: Record<string, string> = {
  '/hidden': `<input type="file" id="f" hidden onchange="document.title = 'got ' + this.files[0].name + ' ' + this.files[0].size">
    <button id="open" onclick="document.getElementById('f').click()">Select file</button>`,
  '/picker': `<button id="open" onclick="showOpenFilePicker().then(async ([h]) => { const f = await h.getFile(); document.title = 'picked ' + f.name + ' ' + (await f.text()).trim() }, (e) => { document.title = 'error ' + e.name })">Open</button>`,
  '/drop': `<div id="open" style="width: 300px; height: 120px; border: 2px dashed" ondragover="event.preventDefault()"
    ondrop="event.preventDefault(); const f = event.dataTransfer.files[0]; f.text().then((t) => { document.title = 'dropped ' + f.name + ' ' + t.trim() })">Drop your package here</div>`,
  '/nothing': `<button id="open">Pay now</button>`,
};

// A stand-in for chrome-devtools-mcp's upload_file on an element that is no file input: it clicks it and waits for a
// file chooser, as 1.6.0 does (puppeteer's waitForFileChooser), and fails with its words when none opens.
const STAND_IN = `#!${process.execPath}
import readline from 'node:readline';
const port = process.env.KARMAX_CDP_PORT;
let socket; let next = 0; const waiting = new Map(); const events = [];
const cdp = (method, params = {}) => new Promise((resolve) => { const id = ++next; waiting.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
const page = async () => {
  const target = (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find((t) => t.type === 'page' && t.url.startsWith('http'));
  socket?.close();
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => { socket.onopen = resolve; });
  socket.onmessage = (event) => { const m = JSON.parse(event.data); if (m.id) waiting.get(m.id)?.(m.result); else events.push(m); };
  await cdp('Page.enable');
};
const tools = {
  async take_snapshot() { await page(); return 'uid=1_1 the element'; },
  async upload_file(args) {
    events.length = 0;
    await cdp('Page.setInterceptFileChooserDialog', { enabled: true });
    const { result } = await cdp('Runtime.evaluate', { expression: 'JSON.stringify(document.getElementById("open").getBoundingClientRect())' });
    const box = JSON.parse(result.value);
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2, button: 'left', clickCount: 1 };
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await cdp('Page.setInterceptFileChooserDialog', { enabled: false });
    const chooser = events.find((m) => m.method === 'Page.fileChooserOpened');
    if (chooser) { await cdp('DOM.setFileInputFiles', { files: [args.filePath], backendNodeId: chooser.params.backendNodeId }); return { text: 'File uploaded from ' + args.filePath + '.' }; }
    return { text: 'Failed to upload file. The element could not accept the file directly, and clicking it did not trigger a file chooser.', isError: true };
  },
};
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') return process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '0' } } }) + '\\n');
  if (message.method !== 'tools/call') return;
  const answer = await tools[message.params.name](message.params.arguments);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: answer.text }], ...(answer.isError ? { isError: true } : {}) } }) + '\\n');
});
`;

let dir: string;
let site: http.Server;
let base: string;
let port: number;
let child: ChildProcess | undefined;
let call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>;

const free = async () => {
  const reservation = http.createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const at = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return at;
};

/** The page's title, read over CDP as the agent's evaluate_script would. */
const title = async () => {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; url: string; title: string }>;
  return targets.find((target) => target.type === 'page' && target.url.startsWith(base))?.title ?? '';
};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-cloud-upload-'));
  fs.writeFileSync(path.join(dir, 'extension.zip'), 'zip bytes\n');
  site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Page</title>${PAGES[req.url ?? ''] ?? ''}`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  port = await free();
  const mcp = REAL_MCP ?? path.join(dir, 'mcp.mjs');
  if (!REAL_MCP) fs.writeFileSync(mcp, STAND_IN, { mode: 0o700 });
  child = spawn(process.execPath, [launcher], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env,
    KARMAX_CDP_PORT: String(port), KARMAX_CDP_CHROME: chromium.executablePath(), KARMAX_CDP_MCP_BIN: mcp,
    KARMAX_CDP_NO_SANDBOX: '1', KARMAX_CDP_KEEP_ALIVE: '0', KARMAX_CDP_USER_DATA_DIR: path.join(dir, 'profile') } });
  const answers = new Map<number, (answer: { text: string; isError?: boolean }) => void>();
  readline.createInterface({ input: child.stdout! }).on('line', (line) => {
    const message = JSON.parse(line);
    answers.get(message.id)?.({ text: (message.result?.content ?? []).map((part: any) => part.text ?? '').join('\n'), isError: message.result?.isError });
  });
  let next = 0;
  const rpc = (method: string, params: unknown) => new Promise<{ text: string; isError?: boolean }>((resolve) => {
    const id = ++next;
    answers.set(id, resolve);
    child!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  call = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
}, 120_000);

afterAll(async () => {
  // The launcher removes its browser's profile as it exits: only then is the folder ours to remove.
  const exited = child && child.exitCode === null ? new Promise((resolve) => child!.once('exit', resolve)) : undefined;
  child?.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  site?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Open `page` in the browser and give upload_file the element "#open" (by its snapshot uid with the real MCP). */
async function upload(page: string) {
  if (REAL_MCP) {
    await call('navigate_page', { type: 'url', url: `${base}${page}` });
    const snapshot = (await call('take_snapshot')).text;
    const uid = snapshot.split('\n').find((line) => /button|generic "Drop|StaticText "Drop/.test(line))?.match(/uid=(\S+)/)?.[1];
    return call('upload_file', { uid, filePath: path.join(dir, 'extension.zip') });
  }
  await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } }, { timeout: 20_000 }).toBe(true);
  for (const target of await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ id: string; type: string }>) {
    if (target.type === 'page') await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`);
  }
  await fetch(`http://127.0.0.1:${port}/json/new?${base}${page}`, { method: 'PUT' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await call('take_snapshot');
  return call('upload_file', { uid: '1_1', filePath: path.join(dir, 'extension.zip') });
}

describe(`the cloud browser’s upload_file (${REAL_MCP ? 'chrome-devtools-mcp' : 'a stand-in for it'})`, () => {
  it('a "Select file" button over a hidden input: the MCP’s own chooser', async () => {
    const answer = await upload('/hidden');
    expect(answer.isError).toBeFalsy();
    await expect.poll(title).toBe('got extension.zip 10');
  }, 60_000);

  it('a page that asks with showOpenFilePicker gets the file from it', async () => {
    const answer = await upload('/picker');
    expect(answer).toEqual({ text: `File uploaded from ${path.join(dir, 'extension.zip')}: the page asked for it with its file picker (showOpenFilePicker), which tavya answered.`, isError: undefined });
    await expect.poll(title).toBe('picked extension.zip zip bytes');
  }, 60_000);

  it('a drop zone that takes files only when they are dropped gets them dropped', async () => {
    const answer = await upload('/drop');
    expect(answer.text).toMatch(/dropped on the element \(it takes files only by drag and drop\)/);
    await expect.poll(title).toBe('dropped extension.zip zip bytes');
  }, 60_000);

  it('an element that takes no file keeps the MCP’s own refusal', async () => {
    const answer = await upload('/nothing');
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/clicking it did not trigger a file chooser/);
  }, 60_000);
});
