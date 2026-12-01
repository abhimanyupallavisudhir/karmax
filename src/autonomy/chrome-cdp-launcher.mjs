#!/usr/bin/env node
/**
 * Browser MCP launcher (wiki plans/PLAN-passwords §5B, finding: browser↔fill wiring).
 *
 * `chrome-devtools-mcp` launches its own Chrome over a DevTools *pipe*, which
 * has no loopback HTTP endpoint — so karmax's host-side `fill_credential`
 * (which types secrets into the page over CDP at http://127.0.0.1:PORT) cannot
 * reach the very browser the agent is driving. Chrome also ignores
 * `--remote-debugging-port` whenever a pipe is requested, so the two halves of
 * the zero-exposure fill can never meet under the default config.
 *
 * This wrapper closes the gap: it opens ONE Chrome with a real
 * `--remote-debugging-port`, then runs `chrome-devtools-mcp` in `--browserUrl`
 * attach mode against it. The agent drives that browser through the MCP and
 * karmax fills into the same browser over the same port. Chrome normally lives
 * only for the MCP's lifetime. Task-isolated remote worlds opt into keeping it
 * alive across turns, including human approvals. If Chrome can't be found or
 * launched, we fall back to the plain pipe MCP
 * so the browser tools still work (fill just won't reach it — today's behavior;
 * never a regression).
 *
 * Config via env (set by config-homes.mcpServerMap):
 *   KARMAX_CDP_PORT         loopback debug port (default 9222)
 *   KARMAX_CDP_MCP_VERSION  chrome-devtools-mcp version to run via npx
 *   KARMAX_CDP_CHROME       explicit Chrome executable (else auto-detected)
 *   KARMAX_CDP_USER_DATA_DIR  Chrome profile dir (default a temp dir)
 *   KARMAX_CDP_KEEP_ALIVE=1  keep Chrome until its isolated world is stopped
 *   KARMAX_CDP_HEADFUL=1     launch a visible browser, else headless (default headless=new)
 * Any extra argv is forwarded to chrome-devtools-mcp.
 */
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const PORT = Number(process.env.KARMAX_CDP_PORT) || 9222;
// Never `latest`: an unreviewed release would run with the agent's browser.
// Keep in step with CHROME_DEVTOOLS_MCP_VERSION (src/autonomy/config-homes.ts).
const VERSION = process.env.KARMAX_CDP_MCP_VERSION || '1.6.0';
// In a remote sandbox the chrome-devtools-mcp binary is already baked/installed;
// point at it directly instead of resolving through npx.
const MCP_BIN = process.env.KARMAX_CDP_MCP_BIN || '';
const KEEP_ALIVE = process.env.KARMAX_CDP_KEEP_ALIVE === '1';
const EXTRA = process.argv.slice(2);
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function log(msg) { process.stderr.write(`[chrome-cdp-launcher] ${msg}\n`); }

function cdpUp(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 800 }, (r) => {
      r.resume(); resolve(r.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Linux processes that hold the socket a connection to 127.0.0.1:`port` reaches
 * and were started on `profile` (`--user-data-dir`). Naming the profile is not
 * proof on its own; holding the port's listening socket as well is. Elsewhere
 * this finds nothing, so an unrecorded browser stays refused.
 */
function profileBrowsers(port, profile) {
  if (process.platform !== 'linux') return [];
  const reachable = new Set(['0100007F', '00000000', '0000000000000000FFFF00000100007F']);
  const inodes = new Set();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(table, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      const [address, hexPort] = fields[1]?.split(':') ?? [];
      if (fields[3] === '0A' && parseInt(hexPort ?? '', 16) === port && reachable.has(address ?? '')) inodes.add(fields[9]);
    }
  }
  if (!inodes.size) return [];
  const read = (fn) => { try { return fn(); } catch { return undefined; } };
  return fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).map(Number).filter((pid) => {
    const fds = read(() => fs.readdirSync(`/proc/${pid}/fd`)) ?? [];
    const listens = fds.some((fd) => inodes.has(/^socket:\[(\d+)\]$/.exec(read(() => fs.readlinkSync(`/proc/${pid}/fd/${fd}`)) ?? '')?.[1]));
    return listens && (read(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')) ?? []).includes(`--user-data-dir=${profile}`);
  });
}

/** SIGTERM (Chrome flushes its profile), SIGKILL after 5s; true once they have
 * exited, releasing the port and the profile lock, or false after 10s. */
async function stop(pids) {
  for (const [signal, waits] of [['SIGTERM', 20], ['SIGKILL', 20]]) {
    for (const pid of pids) { try { process.kill(pid, signal); } catch { /* already gone */ } }
    for (let i = 0; i < waits; i++) {
      if (!pids.some(alive) && !await cdpUp(PORT)) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return false;
}

function findChrome() {
  if (process.env.KARMAX_CDP_CHROME) return process.env.KARMAX_CDP_CHROME;
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'google-chrome', 'chromium']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { stdio: 'ignore' });
      if (r.status === 0) return c;
    } catch { /* try next */ }
  }
  return undefined;
}

/**
 * Chrome's V8 renderer reserves a large *virtual* CodeRange at startup. In a
 * memory-constrained sandbox with vm.overcommit_memory=0 (heuristic overcommit,
 * e.g. the default ~512MB E2B sandbox) the kernel refuses that reservation and
 * the renderer dies with "V8 process OOM (CodeRange)", so any page-level CDP
 * hangs. Setting vm.overcommit_memory=1 (always overcommit — the reservation is
 * virtual, not committed) fixes it. Best-effort and remote-only: gated on
 * KARMAX_CDP_SET_OVERCOMMIT so we never touch a developer's local host sysctl.
 */
function ensureOvercommit() {
  if (process.env.KARMAX_CDP_SET_OVERCOMMIT !== '1') return;
  const already = (() => { try { return fs.readFileSync('/proc/sys/vm/overcommit_memory', 'utf8').trim(); } catch { return ''; } })();
  if (already === '1') return;
  let isRoot = false;
  try { isRoot = typeof process.getuid === 'function' && process.getuid() === 0; } catch { /* non-posix */ }
  try {
    if (isRoot) fs.writeFileSync('/proc/sys/vm/overcommit_memory', '1');
    else spawnSync('sudo', ['-n', 'sysctl', '-w', 'vm.overcommit_memory=1'], { stdio: 'ignore' });
  } catch { /* best-effort; Chrome may still fail and the launcher falls back */ }
  const now = (() => { try { return fs.readFileSync('/proc/sys/vm/overcommit_memory', 'utf8').trim(); } catch { return '?'; } })();
  log(`vm.overcommit_memory now ${now} (was ${already || '?'})`);
}

/** Its 'close' (not 'exit') ends the launcher: output still in the relay is sent first. */
function runMcp(browserUrl) {
  // Baked bin (remote sandbox) → exec directly; otherwise resolve via npx.
  const command = MCP_BIN || npx;
  const args = MCP_BIN ? [] : ['-y', `chrome-devtools-mcp@${VERSION}`];
  if (browserUrl) args.push('--browserUrl', browserUrl);
  args.push(...EXTRA);
  // Usage statistics add a resident watchdog process (~80 MB, a real share of
  // a 2 GB sandbox) and would report tenants' browser-tool use to Google.
  // With a port of our own, calls pass through the hung-page watchdog below.
  const mcp = spawn(command, args, { stdio: browserUrl ? ['pipe', 'pipe', 'inherit'] : 'inherit',
    env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1' } });
  if (browserUrl) watchCalls(mcp);
  const forward = (sig) => { try { mcp.kill(sig); } catch { /* already gone */ } };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));
  return mcp;
}

/*
 * Hung pages. chrome-devtools-mcp runs one tool call at a time (one lock), and
 * a page whose scripts never yield (a bot check, a broken or very heavy page)
 * leaves a call on it waiting for Puppeteer's 180 s protocol timeout. MCP
 * clients give up after 60 s (OpenCode, Codex), so the call failed with
 * "Request timed out", and so did every call made after it, queued behind the
 * lock, for three minutes (admin_docs #8: take_snapshot, select_page, new_page).
 *
 * So the launcher relays the MCP's stdio. When the running call has taken
 * CALL_DEADLINE_MS, every page is asked to evaluate `1`; one that cannot within
 * PROBE_MS is hung, and is closed, which ends the call holding the lock. The
 * call is answered with what hung, well before the client's own timeout, and
 * the calls queued behind it run. A slow call on responsive pages (a
 * Lighthouse audit, a long wait_for) is left alone.
 */
const CALL_DEADLINE_MS = Number(process.env.KARMAX_CDP_CALL_DEADLINE_MS) || 25_000;
const PROBE_MS = Number(process.env.KARMAX_CDP_PROBE_MS) || 5_000;

/** Calls lines of a stream, as MCP's stdio transport frames messages. */
function eachLine(stream, onLine) {
  let buffered = '';
  stream.setEncoding('utf8');
  stream.on('data', (data) => {
    buffered += data;
    let end;
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      onLine(line);
    }
  });
  stream.on('end', () => { if (buffered) onLine(buffered); });
}

function parse(line) { try { return JSON.parse(line); } catch { return undefined; } }

/** Pages that cannot evaluate `1` within PROBE_MS, closed; [{ url, title }]. */
async function closeHungPages() {
  if (typeof WebSocket !== 'function') return [];
  let socket;
  try {
    const version = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(PROBE_MS) }).then((r) => r.json());
    socket = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  } catch (error) {
    log(`could not reach the browser to look for hung pages: ${error?.message ?? error}`);
    try { socket?.close(); } catch { /* ignore */ }
    return [];
  }
  let next = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = parse(String(event.data));
    pending.get(message?.id)?.(message);
    pending.delete(message?.id);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve) => {
    const id = ++next;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    setTimeout(() => { if (pending.delete(id)) resolve(undefined); }, PROBE_MS);
  });
  try {
    const targets = (await send('Target.getTargets'))?.result?.targetInfos?.filter((target) => target.type === 'page') ?? [];
    const hung = [];
    await Promise.all(targets.map(async (target) => {
      const sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }))?.result?.sessionId;
      if (!sessionId) return;
      const answer = await send('Runtime.evaluate', { expression: '1' }, sessionId);
      if (answer) { void send('Target.detachFromTarget', { sessionId }); return; }
      hung.push({ url: target.url, title: target.title });
      await send('Target.closeTarget', { targetId: target.targetId });
    }));
    return hung;
  } finally {
    try { socket.close(); } catch { /* ignore */ }
  }
}

function hungMessage(tool, hung) {
  const pages = hung.map((page) => (page.title && page.title !== page.url ? `"${page.title}" (${page.url})` : page.url));
  const which = pages.length === 1 ? `the page ${pages[0]} stopped responding` : `these pages stopped responding: ${pages.join(', ')}`;
  return `${tool} did not finish: ${which} (scripts keeping a page busy: a bot check, or a broken or very heavy page), `
    + `so ${pages.length === 1 ? 'it was' : 'they were'} closed. The browser works again; list_pages shows what is open. `
    + 'Opening the same page again will likely hang again: prefer another source for it.';
}

/** Network errors that are a site turning the browser away, in plain words. */
const SITE_REFUSALS = [
  [/net::ERR_HTTP2_PROTOCOL_ERROR/, 'The site broke off the connection; sites with bot protection (Akamai, Cloudflare) do this to automated browsers, so retrying will not help: use another source.'],
];

function explained(message) {
  if (!message?.result?.isError || !Array.isArray(message.result.content)) return message;
  const text = message.result.content.map((part) => part?.text ?? '').join('\n');
  const hint = SITE_REFUSALS.find(([pattern]) => pattern.test(text))?.[1];
  if (!hint) return message;
  return { ...message, result: { ...message.result, content: [...message.result.content, { type: 'text', text: hint }] } };
}

function watchCalls(mcp) {
  /** tools/call requests the MCP has not answered, in the order it runs them. */
  const calls = [];
  let headSince = Date.now();
  let probing = false;
  const reply = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

  eachLine(process.stdin, (line) => {
    const message = parse(line);
    if (message?.method === 'tools/call' && message.id !== undefined && message.id !== null) {
      if (!calls.length) headSince = Date.now();
      calls.push({ key: JSON.stringify(message.id), id: message.id, tool: message.params?.name ?? 'browser call', probedAt: 0, answered: false });
    }
    mcp.stdin.write(`${line}\n`);
  });
  process.stdin.on('end', () => mcp.stdin.end());
  mcp.stdin.on('error', () => { /* the MCP exited; its exit ends the launcher */ });

  eachLine(mcp.stdout, (line) => {
    const message = parse(line);
    const isAnswer = message && message.id !== undefined && message.id !== null && !message.method;
    const index = isAnswer ? calls.findIndex((call) => call.key === JSON.stringify(message.id)) : -1;
    if (index < 0) { process.stdout.write(`${line}\n`); return; }
    const [call] = calls.splice(index, 1);
    if (index === 0) headSince = Date.now();
    if (call.answered) return; // answered already, when its page was closed
    reply(explained(message));
  });

  setInterval(async () => {
    const head = calls[0];
    // Again every CALL_DEADLINE_MS while it runs: a page can hang mid-call.
    if (!head || probing || Date.now() - Math.max(headSince, head.probedAt) < CALL_DEADLINE_MS) return;
    head.probedAt = Date.now();
    probing = true;
    try {
      const hung = await closeHungPages();
      if (!hung.length) return;
      log(`${head.tool} held the browser ${Math.round((Date.now() - headSince) / 1000)}s; closed hung page(s): ${hung.map((page) => page.url).join(', ')}`);
      if (calls.includes(head) && !head.answered) {
        head.answered = true;
        reply({ jsonrpc: '2.0', id: head.id, result: { content: [{ type: 'text', text: hungMessage(head.tool, hung) }], isError: true } });
      }
    } finally { probing = false; }
  }, 1000).unref();
}

async function main() {
  // Keep local launchers exclusive for their whole lifetime. Remote worlds
  // have their own network namespace and may deliberately retain one browser.
  if (!KEEP_ALIVE) {
    const lock = path.join(os.tmpdir(), `karmax-cdp-${PORT}.lock`);
    if (process.platform === 'linux') {
      // flock shares the parent's open file description; process death releases
      // it automatically, including SIGKILL. Never unlink a kernel lock file.
      const fd = fs.openSync(lock, 'a', 0o600);
      const acquired = spawnSync('flock', ['--exclusive', '--nonblock', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000,
      });
      if (acquired.status !== 0) {
        fs.closeSync(fd);
        throw new Error(`CDP port ${PORT} is already in use or its lock is unavailable`);
      }
      process.on('exit', () => fs.closeSync(fd));
    } else {
      try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
      catch { throw new Error(`CDP port ${PORT} is already in use; if its launcher has exited, remove ${lock}`); }
      process.on('exit', () => fs.rmSync(lock, { force: true }));
    }
  }
  const profile = process.env.KARMAX_CDP_USER_DATA_DIR;
  const ownerFile = profile ? path.join(profile, '.karmax-browser-owner.json') : undefined;
  if (await cdpUp(PORT)) {
    let owner;
    try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { /* unowned endpoint */ }
    const recorded = KEEP_ALIVE && owner?.port === PORT && Number.isSafeInteger(owner?.pid) && alive(owner.pid);
    if (recorded) {
      log(`reusing existing CDP browser on :${PORT}`);
      const mcp = runMcp(`http://127.0.0.1:${PORT}`);
      mcp.on('close', (code) => process.exit(code ?? 0));
      return;
    }
    // A browser serving this port from the world's own profile is this world's,
    // opened by a launcher that predates the owner record or whose record was
    // lost. Reusing it would keep that launcher's flags (it allowed any Origin),
    // so stop it and open a fresh one below; the profile, and its logins, stay.
    const stale = KEEP_ALIVE && profile ? profileBrowsers(PORT, profile) : [];
    if (!stale.length) throw new Error(`CDP port ${PORT} is already in use by an unowned browser`);
    log(`replacing the unrecorded browser on :${PORT} (pid ${stale.join(', ')})`);
    if (!await stop(stale)) throw new Error(`CDP port ${PORT} is still held by a browser that would not stop`);
  }

  const chrome = findChrome();
  if (!chrome) {
    log('no Chrome executable found — falling back to chrome-devtools-mcp pipe mode (fill_credential will be unavailable)');
    const mcp = runMcp(undefined);
    mcp.on('close', (code) => process.exit(code ?? 0));
    return;
  }

  ensureOvercommit(); // remote sandboxes: let Chrome's V8 renderer reserve its CodeRange
  const userDataDir = process.env.KARMAX_CDP_USER_DATA_DIR
    || fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-cdp-'));
  const createdProfile = !profile || !fs.existsSync(userDataDir);
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  if (!KEEP_ALIVE && createdProfile) process.on('exit', () => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const baseArgs = [
    `--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate', 'about:blank',
  ];
  // --no-sandbox is required when running as root (common in containers/sandboxes)
  // or when the caller forces it (remote worlds pass KARMAX_CDP_NO_SANDBOX=1).
  let isRoot = false;
  try { isRoot = typeof process.getuid === 'function' && process.getuid() === 0; } catch { /* non-posix */ }
  if (isRoot || process.env.KARMAX_CDP_NO_SANDBOX === '1') baseArgs.unshift('--no-sandbox');

  // A visible browser that cannot open its display gives way to a headless
  // one on the same port: the pipe fallback has no port for fills to reach.
  const attempts = process.env.KARMAX_CDP_HEADFUL === '1' ? [[], ['--headless=new']] : [['--headless=new']];
  let browser;
  for (const mode of attempts) {
    let candidate;
    try {
      candidate = spawn(chrome, [...mode, ...baseArgs], { stdio: 'ignore', detached: KEEP_ALIVE });
      if (KEEP_ALIVE) candidate.unref();
    } catch (e) {
      log(`failed to spawn Chrome (${e?.message ?? e})`);
      break;
    }
    let browserDead = false;
    candidate.on('exit', () => { browserDead = true; });
    candidate.on('error', (e) => { browserDead = true; log(`Chrome failed: ${e?.message ?? e}`); });
    // Wait for the DevTools endpoint (up to ~12s).
    for (let i = 0; i < 48 && !browserDead; i++) {
      if (await cdpUp(PORT)) { browser = candidate; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (browser) break;
    log(`Chrome${mode.length ? '' : ' (visible)'} did not expose its DevTools port in time`);
    try { candidate.kill('SIGKILL'); } catch { /* ignore */ }
  }
  if (!browser) {
    log('falling back to pipe mode');
    const mcp = runMcp(undefined);
    mcp.on('close', (code) => process.exit(code ?? 0));
    return;
  }

  if (KEEP_ALIVE && ownerFile) fs.writeFileSync(ownerFile, JSON.stringify({ port: PORT, pid: browser.pid }), { mode: 0o600 });
  log(`Chrome ready on :${PORT}; attaching chrome-devtools-mcp`);
  const mcp = runMcp(`http://127.0.0.1:${PORT}`);
  const killChrome = () => { try { browser.kill('SIGKILL'); } catch { /* ignore */ } };
  if (!KEEP_ALIVE) process.on('exit', killChrome);
  mcp.on('close', (code) => { if (!KEEP_ALIVE) killChrome(); process.exit(code ?? 0); });
}

main().catch((e) => { log(`fatal: ${e?.message ?? e}`); process.exit(1); });
