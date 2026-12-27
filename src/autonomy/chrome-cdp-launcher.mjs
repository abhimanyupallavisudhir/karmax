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
 *   KARMAX_CDP_PORT         loopback debug port (default 19222: tavya's own, never Chrome's
 *                           conventional 9222, which agents' own browsers take by habit;
 *                           src/autonomy/cdp-endpoint.ts DEFAULT_CDP_PORT)
 *   KARMAX_CDP_PREFLIGHT=1  only say whether the browser could start, as one JSON line on stdout:
 *                           {"ok":true}, or {"blocked":{"reason":"port"|"profile","message":…}} for
 *                           a cause no retry fixes (another process holds the port or the profile);
 *                           starts and stops nothing
 *   KARMAX_CDP_MCP_VERSION  chrome-devtools-mcp version to run via npx
 *   KARMAX_CDP_CHROME       explicit Chrome executable (else auto-detected)
 *   KARMAX_CDP_USER_DATA_DIR  Chrome profile dir (default a temp dir)
 *   KARMAX_CDP_KEEP_ALIVE=1  keep Chrome until its isolated world is stopped
 *   KARMAX_CDP_HEADFUL=1     launch a visible browser, else headless (default headless=new)
 *   KARMAX_RELAY_PROXY      the task computer's relay proxy (src/relay/world-proxy.mjs): when
 *                           set, the browser goes through it (wiki features/browsing-relay)
 *   KARMAX_RELAY_PORT       its loopback port (default 18233)
 *   KARMAX_RELAY_SESSION    the turn's relay session file it reads
 *   KARMAX_HANDOVER_DIR     where sign-in handovers live (session-handover.mjs): sites whose
 *                           sign-in was taken back are cleared from a new browser first
 * Any extra argv is forwarded to chrome-devtools-mcp.
 */
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { BrowserSecrets } from './browser-secrets.mjs';

const PORT = Number(process.env.KARMAX_CDP_PORT) || 19222;
// Never `latest`: an unreviewed release would run with the agent's browser.
// Keep in step with CHROME_DEVTOOLS_MCP_VERSION (src/autonomy/config-homes.ts).
const VERSION = process.env.KARMAX_CDP_MCP_VERSION || '1.6.0';
// In a remote sandbox the chrome-devtools-mcp binary is already baked/installed;
// point at it directly instead of resolving through npx.
const MCP_BIN = process.env.KARMAX_CDP_MCP_BIN || '';
const KEEP_ALIVE = process.env.KARMAX_CDP_KEEP_ALIVE === '1';
const EXTRA = process.argv.slice(2);
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const RELAY_PROXY = process.env.KARMAX_RELAY_PROXY || '';
const RELAY_PORT = Number(process.env.KARMAX_RELAY_PORT) || 18233;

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

const readSafely = (fn) => { try { return fn(); } catch { return undefined; } };
/** A process's arguments. One that rewrote its title (setproctitle) shows them as one string, joined by spaces:
 * Chrome's browser process did on every VM world (AWS, Google Cloud, Hetzner), its child processes do everywhere. */
const cmdline = (pid) => (readSafely(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')) ?? []).filter(Boolean);

/** Whether `pid` was started with `flag` (`--user-data-dir=<profile>`): one of its arguments, or, when its
 * title was rewritten into one string, one of that string's space-separated words. */
function startedWith(pid, flag) {
  const args = cmdline(pid);
  return args.includes(flag) || (args.length === 1 && ` ${args[0]} `.includes(` ${flag} `));
}

/**
 * One process for good, as the owner record keeps it: this boot's id and the
 * process's start time (clock ticks after boot, /proc/<pid>/stat field 22). A
 * pid alone is not: a VM world boots afresh on every wake and hands the same
 * pids to other processes (d0faa6506). Empty where /proc is not.
 */
function identity(pid) {
  const boot = readSafely(() => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
  const stat = readSafely(() => fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  const start = stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return boot && start ? { boot, start } : {};
}

/**
 * Linux processes that hold the socket a connection to 127.0.0.1:`port`
 * reaches. Elsewhere this finds nothing.
 */
function portListeners(port) {
  if (process.platform !== 'linux') return [];
  const reachable = new Set(['0100007F', '00000000', '0000000000000000FFFF00000100007F', '00000000000000000000000000000000']);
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
  return fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).map(Number).filter((pid) => {
    const fds = readSafely(() => fs.readdirSync(`/proc/${pid}/fd`)) ?? [];
    return fds.some((fd) => inodes.has(/^socket:\[(\d+)\]$/.exec(readSafely(() => fs.readlinkSync(`/proc/${pid}/fd/${fd}`)) ?? '')?.[1]));
  });
}

/** The durable job (src/world/jobs.ts) a process belongs to: every process a job starts carries KARMAX_JOB. */
function jobOf(pid) {
  const environ = readSafely(() => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) ?? [];
  return environ.find((entry) => entry.startsWith('KARMAX_JOB='))?.slice('KARMAX_JOB='.length) || undefined;
}

/**
 * Whether `pid` is a process of a browser an earlier launcher opened on
 * `profile`: the browser or one of its child processes (renderer, GPU,
 * utility: each carries the browser's --user-data-dir), alive now, that no job
 * of the agent's started. An agent's own shells end with their turn, so
 * nothing else runs on the world's profile; an agent's job that does is its
 * own, and is named instead (blocker).
 */
const leftover = (pid, profile) => !!profile && pid !== process.pid && startedWith(pid, `--user-data-dir=${profile}`) && !jobOf(pid);

/** Every process left by a browser of `profile` (leftover), on Linux; elsewhere none. */
function profileLeftovers(profile) {
  if (process.platform !== 'linux' || !profile) return [];
  return fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).map(Number).filter((pid) => leftover(pid, profile));
}

/** "your job job-1 (chrome, pid 7)" / "process 7 (chrome)", for the agent. */
function holderWords(pid) {
  const [first = 'process', ...rest] = cmdline(pid);
  const command = path.basename(rest.length ? first : first.split(' ')[0]);
  const job = jobOf(pid);
  return job ? `your job ${job} (${command}, pid ${pid})` : `process ${pid} (${command})`;
}

/**
 * Whether `pid` is a process running on `profile` now. The lock and the owner
 * record outlive the boot that wrote them: a VM world keeps its disk across a
 * park and boots afresh on every wake, handing out the same pids, so a pid they
 * name may be any process now (the agent itself, SIGTERMed 1–2 s into its turn:
 * exit 143, DharmaArtha's VM worlds, 2026-12-16). Only one started on the
 * profile is a browser of it.
 */
function onProfile(pid, profile) {
  return Number.isSafeInteger(pid) && pid > 0 && alive(pid) && startedWith(pid, `--user-data-dir=${profile}`);
}

/** The process holding `profile`'s Chrome lock on this machine (Chrome
 * writes `<host>-<pid>` as SingletonLock's target), if any still runs on it. */
function profileLockHolder(profile) {
  const target = readSafely(() => fs.readlinkSync(path.join(profile, 'SingletonLock')));
  const match = /^(.*)-(\d+)$/.exec(target ?? '');
  if (!match || match[1] !== os.hostname()) return undefined;
  const pid = Number(match[2]);
  return onProfile(pid, profile) ? pid : undefined;
}

/**
 * Whether the process the owner record names still runs: the very process, by
 * its boot and start time (identity), whatever its arguments look like now.
 * A record from before identities were kept falls back to its pid running on
 * the profile.
 */
function recordedProcess(owner, profile) {
  if (!profile || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return false;
  if (!owner.boot) return onProfile(owner.pid, profile);
  const now = identity(owner.pid);
  return now.boot === owner.boot && now.start === owner.start;
}

/** The browser the owner record names on this port, while it runs (recordedProcess). */
const recordedBrowser = (owner, profile) => KEEP_ALIVE && owner?.port === PORT && recordedProcess(owner, profile);

/** A process holding the world profile that is this launcher's to replace: the
 * browser its record names, or (no record) a browser on the profile that no
 * job of the agent's started: an agent's own shells end with their turn, so it
 * is a browser an earlier launcher opened, on this or the old port (9222). */
function ownBrowser(pid, owner, profile) {
  return (KEEP_ALIVE && owner?.pid === pid && recordedProcess(owner, profile)) || leftover(pid, profile);
}

/**
 * Why the browser cannot start, when no retry would change it: another
 * process listens on the port (an agent's own Chrome, which takes 9222 by habit),
 * or holds the world's profile. One line the agent is told as it is, naming
 * the process and what to do. Reads only; starts and stops nothing.
 */
async function blocker(profile, owner) {
  // Anything listening keeps Chrome from binding, a browser or not.
  const listeners = portListeners(PORT);
  if (listeners.length || await cdpUp(PORT)) {
    const recorded = recordedBrowser(owner, profile);
    // tavya's own browser, or what is left of one, is the launcher's to reuse or replace, never a blocker.
    const ours = (pid) => KEEP_ALIVE && ((recorded && pid === owner.pid) || leftover(pid, profile));
    const holders = listeners.filter((pid) => !ours(pid));
    if (holders.length || (!listeners.length && !recorded)) {
      const who = holders.length ? holders.map(holderWords).join(', ') : 'a browser they did not open';
      const fix = holders.some(jobOf) ? 'stop it (stop_job) or start your own browser on another port' : 'stop it or start it on another port';
      return { reason: 'port', message: `port ${PORT}, which your browser tools' browser uses, is held by ${who}: ${fix}` };
    }
  }
  if (KEEP_ALIVE && profile) {
    const holder = profileLockHolder(profile);
    if (holder !== undefined && !ownBrowser(holder, owner, profile))
      return { reason: 'profile', message: `your browser tools' profile is in use by ${holderWords(holder)}: stop it, or give your own browser another --user-data-dir` };
  }
  return undefined;
}

/** Whether nothing holds the port: no listener (Linux), and no endpoint answers. */
const portFree = async () => !portListeners(PORT).length && !await cdpUp(PORT);

/** SIGTERM (Chrome flushes its profile), SIGKILL after 5s; true once they have
 * exited, releasing the port and the profile lock, or false after 10s. */
async function stop(pids) {
  for (const [signal, waits] of [['SIGTERM', 20], ['SIGKILL', 20]]) {
    for (const pid of pids) { try { process.kill(pid, signal); } catch { /* already gone */ } }
    for (let i = 0; i < waits; i++) {
      if (!pids.some(alive) && await portFree()) return true;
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

// ── browsing through the person's computer (wiki features/browsing-relay) ──

/** The relay proxy's loopback control API; undefined when it does not answer. */
async function relayCall(pathname, body) {
  try {
    const response = await fetch(`http://127.0.0.1:${RELAY_PORT}${pathname}`, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(body ? 25_000 : 800),
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return await response.json();
  } catch { return undefined; }
}

/**
 * The task computer's relay proxy, running: started here when it is not. It
 * outlives this launcher exactly when the browser does (KEEP_ALIVE), since the
 * browser was opened pointing at it. Without it the browser still works: its
 * proxy setting falls back to a direct connection.
 */
async function ensureRelayProxy() {
  if (!RELAY_PROXY) return false;
  if (await relayCall('/status')) return true;
  try {
    const child = spawn(process.execPath, [RELAY_PROXY], { stdio: ['ignore', 'ignore', 'inherit'], detached: KEEP_ALIVE,
      env: { ...process.env, KARMAX_RELAY_PORT: String(RELAY_PORT) } });
    if (KEEP_ALIVE) child.unref(); else process.on('exit', () => { try { child.kill(); } catch { /* gone */ } });
  } catch (error) { log(`relay proxy did not start: ${error?.message ?? error}`); return false; }
  for (let i = 0; i < 40; i++) {
    if (await relayCall('/status')) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  log('relay proxy did not answer; the browser connects directly');
  return false;
}

/** Chrome's proxy setting: the relay proxy, else (it is not running) a direct connection. */
function relayProxyArgs() {
  if (!RELAY_PROXY) return [];
  const pac = `function FindProxyForURL(url, host) { return "SOCKS5 127.0.0.1:${RELAY_PORT}; DIRECT"; }`;
  return [`--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac).toString('base64')}`];
}

/** A main-frame answer that is a site turning a datacenter browser away. */
function blockedAnswer(response) {
  const headers = Object.fromEntries(Object.entries(response.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  if (headers['cf-mitigated']) return `${response.status}, a challenge`;
  if (response.status === 403 || response.status === 429) return String(response.status);
  if (response.status === 503 && (headers['cf-ray'] || /cloudflare|akamai/i.test(headers.server ?? ''))) return '503, a challenge';
  return undefined;
}

/**
 * Watch the browser's pages: when a site answers a page load with a block
 * (403/429/a challenge), ask the relay proxy whether to route that site
 * through the person's computer ("When blocked"), and reload the page if so.
 * Each site is reported once per launcher.
 */
async function watchBlocks() {
  if (!RELAY_PROXY || typeof WebSocket !== 'function') return;
  let socket;
  try {
    const version = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
    socket = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  } catch (error) { log(`block watch unavailable: ${error?.message ?? error}`); return; }
  let next = 0;
  const pending = new Map();
  const sessions = new Map(); // sessionId → targetId
  const attached = new Set();
  const reported = new Set();
  const send = (method, params = {}, sessionId) => new Promise((resolve) => {
    const id = ++next;
    pending.set(id, resolve);
    try { socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); } catch { pending.delete(id); resolve(undefined); }
    setTimeout(() => { if (pending.delete(id)) resolve(undefined); }, 10_000).unref?.();
  });
  const attach = async (info) => {
    if (info.type !== 'page' || attached.has(info.targetId)) return;
    attached.add(info.targetId);
    const sessionId = (await send('Target.attachToTarget', { targetId: info.targetId, flatten: true }))?.result?.sessionId;
    if (!sessionId) { attached.delete(info.targetId); return; }
    sessions.set(sessionId, info.targetId);
    await send('Network.enable', {}, sessionId);
  };
  socket.onmessage = (event) => {
    const message = parse(String(event.data));
    if (!message) return;
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); return; }
    if (message.method === 'Target.targetCreated' || message.method === 'Target.targetInfoChanged') void attach(message.params.targetInfo);
    if (message.method === 'Target.detachedFromTarget') { attached.delete(sessions.get(message.params.sessionId)); sessions.delete(message.params.sessionId); }
    if (message.method === 'Network.responseReceived' && message.params?.type === 'Document' && message.sessionId) {
      const targetId = sessions.get(message.sessionId);
      if (message.params.frameId !== targetId) return; // main frame only (its id is the target's)
      const why = blockedAnswer(message.params.response ?? {});
      let host;
      try { host = new URL(message.params.response.url).hostname; } catch { return; }
      if (!why || reported.has(host)) return;
      reported.add(host);
      void relayCall('/blocked', { host, status: why }).then((answer) => {
        // Load the blocked address again (a reload of Chrome's error page for it would not fetch anything).
        if (answer?.retry) { log(`${host} answered ${why}; loading it again through the person's computer`); void send('Page.navigate', { url: message.params.response.url }, message.sessionId); }
      });
    }
  };
  socket.onclose = () => { for (const resolve of pending.values()) resolve(undefined); pending.clear(); };
  await send('Target.setDiscoverTargets', { discover: true });
  for (const info of (await send('Target.getTargets'))?.result?.targetInfos ?? []) void attach(info);
}

/** The browser tool the launcher adds beside chrome-devtools-mcp's own. */
const RELAY_TOOL = {
  name: 'use_person_computer',
  description: 'Load a site through the computer of the person this task acts for, so it reaches the site over their home connection. '
    + 'Use it when a site turns this cloud computer away (403, 429, "access denied", a captcha or bot check): many sites block datacenter addresses. '
    + 'The site then sees their IP address, so act as they would. Sites that turned the browser away are switched automatically when their computer is online; '
    + 'this tool switches one yourself (stop: true switches it back), and says whether their computer is online. '
    + 'Their computer offline and you need it: `ask: "person"` gives them a step to turn it on, which ticks itself and resumes this task when it is online; '
    + 'end your turn after asking, and never ask them in a message. If the answer lists other people’s computers, `ask` (a userId from it) asks that person to let this task use theirs.',
  inputSchema: { type: 'object', properties: {
    site: { type: 'string', description: 'The site or a URL on it, e.g. "example.com".' },
    stop: { type: 'boolean', description: 'Load the site through the task’s own computer again.' },
    ask: { type: 'string', description: '"person": ask the person this task acts for to turn their computer on (or allow it). A userId: ask that person to let this task use theirs.' },
    why: { type: 'string', description: 'With ask: why, in a sentence they will read.' },
  }, required: ['site'] },
};

async function relayToolCall(args = {}) {
  const text = (value) => ({ content: [{ type: 'text', text: value }] });
  if (!await ensureRelayProxy()) return { ...text('Routing through the person’s computer is not available in this browser.'), isError: true };
  if (args.ask) {
    const answer = await relayCall('/ask', { owner: String(args.ask), why: args.why ? String(args.why) : undefined });
    if (!answer) return { ...text('Could not reach tavya to ask.'), isError: true };
    if (answer.status !== 'pending' && answer.status !== 'allowed') return { ...text(answer.error ?? answer.message ?? 'The ask failed.'), isError: true };
    const routed = await relayCall('/route', { site: args.site, through: 'relay' });
    if (answer.status === 'allowed') return text(`${answer.message} ${routed?.message ?? ''}`.trim());
    return text(`${answer.message} ${String(args.site)} goes through their computer once it serves this task; until then it loads through the task’s own connection.`);
  }
  const answer = await relayCall('/route', { site: String(args.site ?? ''), through: args.stop ? 'direct' : 'relay' });
  if (!answer) return { ...text('The relay proxy did not answer.'), isError: true };
  const status = await relayCall('/status');
  const others = status?.relay?.others?.length && status.relay.state !== 'online'
    ? ` Other people’s computers this task may ask to use: ${status.relay.others.map((o) => `${o.name} (ask: "${o.userId}")`).join(', ')}.` : '';
  return { ...text(`${answer.message}${others}`.replace(/\s+/g, ' ').trim()), ...(answer.ok ? {} : { isError: true }) };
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
  if (browserUrl) {
    // Fills of this browser tell us what they type, so no answer below carries it.
    const channel = filled.listen(PORT).catch(() => undefined);
    process.on('exit', () => { void channel.then((close) => close?.()); });
    channel.then((close) => { if (!close) log('filled secrets cannot be redacted from browser answers: no private directory for their channel'); });
    watchCalls(mcp);
  }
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

/*
 * Filled secrets (browser-secrets.mjs, wiki features/browser-secret-redaction).
 * A password fill_credential typed, or a card number fill_payment_card did,
 * comes back in what the page then does: the form's POST body, a GET form's
 * URL, a log line. Every answer and notification the MCP sends the agent is
 * scrubbed of each value filled into this browser while this launcher runs.
 */
const filled = new BrowserSecrets();

/** A line of the MCP's for the agent, without any filled value. */
function scrubbedLine(line, message) {
  if (!filled.size) return line;
  return message ? JSON.stringify(filled.scrubMessage(message)) : filled.scrub(line);
}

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

/*
 * Scripts on a page holding a fill (wiki features/browser-secret-redaction § Scripts). evaluate_script runs the
 * agent's JavaScript in the page, where a password tavya typed can be read: one script sent it to another host
 * (#1764), and the answer's redaction does not stop that. Each page a secret was typed into carries keep-masked.js's
 * mark on its root element until it navigates, so evaluate_script is refused while any open page carries it (which
 * page the MCP has selected is its own). The mark is read from the pages over CDP's DOM domain (no page script runs
 * or can answer for it), not remembered: a browser kept across turns outlives this launcher.
 */
const FILLED_MARK = 'data-tavya-filled';

/** The addresses of open pages whose document holds a typed secret (or did not say); undefined when the browser
 *  cannot be asked. */
async function pagesHoldingFills() {
  if (typeof WebSocket !== 'function') return undefined;
  let socket;
  try {
    const version = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(PROBE_MS) }).then((r) => r.json());
    socket = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  } catch {
    try { socket?.close(); } catch { /* ignore */ }
    return undefined;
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
    const holding = await Promise.all(targets.map(async (target) => {
      const sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }))?.result?.sessionId;
      if (!sessionId) return target.url;
      const root = (await send('DOM.getDocument', { depth: 1 }, sessionId))?.result?.root;
      void send('Target.detachFromTarget', { sessionId });
      if (!root) return target.url; // it did not answer: it may hold one
      const element = root.children?.find((child) => child.nodeType === 1);
      return element?.attributes?.some((name, index) => index % 2 === 0 && name === FILLED_MARK) ? target.url : undefined;
    }));
    return holding.filter((url) => url !== undefined);
  } finally {
    try { socket.close(); } catch { /* ignore */ }
  }
}

/** evaluate_script's answer on a browser where a page holds a typed secret, or undefined to run it. */
async function scriptRefusal(message) {
  const held = await pagesHoldingFills();
  // Not asked (no WebSocket, the browser did not answer): refused only once this launcher knows of a fill.
  const pages = held ?? (filled.size ? ['a page of this browser'] : []);
  if (!pages.length) return undefined;
  const text = `evaluate_script is refused while a page holds a password tavya typed (${pages.join(', ')}): a script there could read it. `
    + 'Carry on with the other browser tools (click, fill, take_snapshot…), or run the script once that page has moved on or is closed.';
  return { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }], isError: true } };
}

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

// ── upload_file where chrome-devtools-mcp gives up (#1786) ────────────────
// Its upload_file sets an <input type=file>'s files, or clicks the element and answers the file chooser that opens
// (a "Select file" button over a hidden input works). It cannot answer showOpenFilePicker() (the File System Access
// API: CDP's chooser names no input) nor a drop zone that takes files only when they are dropped. So before each
// upload_file is passed on, every page is armed with the same page-side code tavya's browser on a person's computer
// uses (browser-extension/lib/page-files.js, shipped beside this file): its showOpenFilePicker gives the file for
// that one call, and the element the MCP clicks is noted. When the MCP then says nothing took the file, the page
// either got it from its picker, or it is dropped on the clicked element; the answer says which.
const UPLOAD_ARMED_MS = 20_000;
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const UPLOAD_TYPES = { zip: 'application/zip', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', csv: 'text/csv', txt: 'text/plain', json: 'application/json', mp4: 'video/mp4', webm: 'video/webm',
  mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', crx: 'application/x-chrome-extension', md: 'text/markdown', html: 'text/html' };

let pageFiles;
async function pageFilesModule() {
  if (pageFiles !== undefined) return pageFiles;
  for (const at of ['./page-files.mjs', '../../browser-extension/lib/page-files.js']) {
    try { pageFiles = await import(new URL(at, import.meta.url).href); return pageFiles; } catch { /* the next place */ }
  }
  pageFiles = null;
  return pageFiles;
}

/** One CDP connection to the browser: send(method, params, sessionId) → result (undefined after `ms`), close(). */
async function browserSocket(ms = PROBE_MS) {
  const version = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(ms) }).then((r) => r.json());
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let next = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = parse(String(event.data));
    pending.get(message?.id)?.(message);
    pending.delete(message?.id);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve) => {
    const id = ++next;
    pending.set(id, (message) => resolve(message?.result));
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    setTimeout(() => { if (pending.delete(id)) resolve(undefined); }, ms);
  });
  return { send, close: () => { try { socket.close(); } catch { /* gone */ } } };
}

/** Arm every page for an upload of `filePath`; `finish(failed)` says how the page took it ({via}) or undefined, and disarms. */
export async function armUpload(filePath) {
  const files = await pageFilesModule();
  if (!files || typeof WebSocket !== 'function' || typeof filePath !== 'string') return undefined;
  let bytes;
  try { bytes = fs.readFileSync(filePath); } catch { return undefined; }
  if (bytes.length > UPLOAD_MAX_BYTES) return undefined;
  const name = path.basename(filePath);
  const made = [{ name, type: UPLOAD_TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? '', data: bytes.toString('base64') }];
  const arm = `function (files, ms) {
    const made = (${files.FILES_OF})(files);
    const picker = (${files.ARM_PICKER}).call(this, made, ms);
    const armed = { made, picker, target: null };
    const noted = (event) => { armed.target = event.composedPath()[0] || event.target; };
    this.document.addEventListener('click', noted, { capture: true, once: true });
    armed.stop = () => { picker.restore?.(); this.document.removeEventListener('click', noted, { capture: true }); };
    setTimeout(armed.stop, ms);
    return armed;
  }`;
  let cdp;
  try { cdp = await browserSocket(); } catch { return undefined; }
  const armed = [];
  const targets = (await cdp.send('Target.getTargets'))?.targetInfos?.filter((target) => target.type === 'page') ?? [];
  await Promise.all(targets.map(async (target) => {
    const sessionId = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }))?.sessionId;
    const global = sessionId && (await cdp.send('Runtime.evaluate', { expression: 'globalThis' }, sessionId))?.result?.objectId;
    const object = global && (await cdp.send('Runtime.callFunctionOn', { objectId: global, functionDeclaration: arm,
      arguments: [{ value: made }, { value: UPLOAD_ARMED_MS }] }, sessionId))?.result?.objectId;
    if (object) armed.push({ sessionId, object });
  }));
  const call = (one, fn) => cdp.send('Runtime.callFunctionOn', { objectId: one.object, functionDeclaration: fn, returnByValue: true }, one.sessionId)
    .then((answer) => answer?.result?.value);
  return {
    async finish(failed) {
      try {
        if (!failed) return undefined;
        // The page may still be writing the picked file: give it a moment.
        for (let tries = 0; tries < 20; tries++) {
          const states = await Promise.all(armed.map((one) => call(one, 'function () { return { used: this.picker.used, done: this.picker.done, clicked: !!this.target }; }')));
          if (states.some((state) => state?.done)) return { via: 'picker' };
          if (!states.some((state) => state?.used)) {
            for (const one of armed) {
              const dropped = await call(one, `function () { return this.target ? (${files.DROP_FILES}).call(this.target, this.made) : undefined; }`);
              if (dropped?.took) return { via: 'drop' };
            }
            return undefined;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return undefined;
      } finally {
        await Promise.all(armed.map((one) => call(one, 'function () { this.stop(); }')));
        await Promise.all(armed.map((one) => cdp.send('Target.detachFromTarget', { sessionId: one.sessionId })));
        cdp.close();
      }
    },
  };
}

/** The answer to an upload_file the page took another way. */
export function uploadedAnswer(message, filePath, via) {
  const how = via === 'picker' ? 'the page asked for it with its file picker (showOpenFilePicker), which tavya answered'
    : 'dropped on the element (it takes files only by drag and drop)';
  return { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: `File uploaded from ${filePath}: ${how}.` }] } };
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
  const reply = (message) => process.stdout.write(`${JSON.stringify(filled.scrubMessage(message))}\n`);

  /** tools/list requests whose answers get the relay tool. */
  const lists = new Set();
  let lastNote;
  /** What happened with the relay since the agent last heard (a site switched, the relay went offline). */
  const withNotes = async (message) => {
    if (!RELAY_PROXY || !message?.result || !Array.isArray(message.result.content)) return message;
    const answer = await relayCall(`/notes?after=${lastNote ?? 0}`);
    if (!answer) return message;
    const fresh = lastNote === undefined ? [] : answer.notes ?? [];
    lastNote = answer.last;
    if (!fresh.length) return message;
    return { ...message, result: { ...message.result, content: [...message.result.content,
      { type: 'text', text: `Browsing: ${fresh.map((n) => n.text).join(' ')}` }] } };
  };
  if (RELAY_PROXY) void relayCall('/notes?after=0').then((answer) => { if (answer && lastNote === undefined) lastNote = answer.last; });

  let forward = Promise.resolve();
  eachLine(process.stdin, (line) => {
    const message = parse(line);
    if (RELAY_PROXY && message?.method === 'tools/list' && message.id !== undefined) lists.add(JSON.stringify(message.id));
    if (RELAY_PROXY && message?.method === 'tools/call' && message.params?.name === RELAY_TOOL.name && message.id !== undefined) {
      void relayToolCall(message.params.arguments ?? {}).then(async (result) => reply(await withNotes({ jsonrpc: '2.0', id: message.id, result })));
      return;
    }
    const call = message?.method === 'tools/call' && message.id !== undefined && message.id !== null;
    const pass = (extra = {}) => {
      if (call) {
        if (!calls.length) headSince = Date.now();
        calls.push({ key: JSON.stringify(message.id), id: message.id, tool: message.params?.name ?? 'browser call', probedAt: 0, answered: false, ...extra });
      }
      mcp.stdin.write(`${line}\n`);
    };
    // In order: a script waits for the check of every page (§ Scripts on a page holding a fill), and what follows it waits too.
    if (call && message.params?.name === 'evaluate_script') {
      forward = forward.then(async () => {
        const refused = await scriptRefusal(message).catch(() => undefined);
        if (refused) reply(refused);
        else pass();
      });
    } else if (call && message.params?.name === 'upload_file') {
      // An upload_file is passed on once its pages are armed (§ upload_file where chrome-devtools-mcp gives up).
      const filePath = message.params?.arguments?.filePath;
      forward = forward.then(async () => pass({ upload: await armUpload(filePath).catch(() => undefined), filePath }));
    } else forward = forward.then(() => pass());
  });
  process.stdin.on('end', () => { forward = forward.then(() => mcp.stdin.end()); });
  mcp.stdin.on('error', () => { /* the MCP exited; its exit ends the launcher */ });

  eachLine(mcp.stdout, (line) => {
    const message = parse(line);
    const isAnswer = message && message.id !== undefined && message.id !== null && !message.method;
    if (isAnswer && lists.delete(JSON.stringify(message.id)) && Array.isArray(message.result?.tools)) {
      reply({ ...message, result: { ...message.result, tools: [...message.result.tools, RELAY_TOOL] } });
      return;
    }
    const index = isAnswer ? calls.findIndex((call) => call.key === JSON.stringify(message.id)) : -1;
    if (index < 0) { process.stdout.write(`${scrubbedLine(line, message)}\n`); return; }
    const [call] = calls.splice(index, 1);
    if (index === 0) headSince = Date.now();
    if (call.answered) return; // answered already, when its page was closed
    const answered = async () => {
      if (!call.upload) return explained(message);
      const took = await call.upload.finish(Boolean(message.result?.isError)).catch(() => undefined);
      return took ? uploadedAnswer(message, call.filePath, took.via) : explained(message);
    };
    void answered().then(async (answer) => reply(RELAY_PROXY ? await withNotes(answer) : answer));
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
  let owner;
  try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { /* unowned endpoint */ }
  // A cause no retry fixes ends here, saying why, before anything is started or stopped.
  const blocked = await blocker(profile, owner);
  if (blocked) throw Object.assign(new Error(blocked.message), { blocked });
  // A port held without an answer is one too: a child process of a browser that is gone can keep its socket.
  if (!await portFree()) {
    const recorded = recordedBrowser(owner, profile);
    // A browser opened before relays (or with another proxy port) is replaced once, keeping its profile:
    // its proxy setting is fixed at launch.
    const proxied = !RELAY_PROXY || owner?.relay === RELAY_PORT;
    if (recorded && proxied) {
      log(`reusing existing CDP browser on :${PORT}`);
      await ensureRelayProxy();
      const mcp = runMcp(`http://127.0.0.1:${PORT}`);
      void watchBlocks().catch(() => {});
      mcp.on('close', (code) => process.exit(code ?? 0));
      return;
    }
    if (recorded && !proxied) {
      log(`replacing the browser on :${PORT} (pid ${owner.pid}) so it browses through the relay proxy; its profile stays`);
      if (!await stop([owner.pid])) throw new Error(`CDP port ${PORT} is still held by a browser that would not stop`);
    } else {
      // What holds this port from the world's own profile is this world's: a
      // browser opened by a launcher that predates the owner record or whose
      // record was lost, or the child processes of one that is gone, one of them
      // keeping its socket. Reusing a browser it does not know would keep that
      // launcher's flags (it allowed any Origin), so stop all of them and open a
      // fresh one below; the profile, and its logins, stay. (Any other holder is `blocker`'s.)
      const stale = profileLeftovers(profile);
      log(`replacing what is left of an unrecorded browser on :${PORT} (pid ${stale.join(', ')})`);
      if (!await stop(stale)) throw new Error(`CDP port ${PORT} is still held by a browser that would not stop`);
    }
  }

  // The world's browser still open on another port (9222 before tavya moved
  // to its own port), or one that stopped answering: it holds the profile, so
  // a new Chrome on it would hand itself over to the old one and exit. Stop it;
  // the profile, and its sign-ins, stay.
  const holder = KEEP_ALIVE && profile ? profileLockHolder(profile) : undefined;
  if (holder !== undefined) {
    log(`replacing the browser holding this world's profile (pid ${holder}) so it serves :${PORT}; its profile stays`);
    if (!await stop([holder])) throw new Error(`the browser holding this world's profile (pid ${holder}) would not stop`);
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
  const relayed = await ensureRelayProxy();
  const baseArgs = [
    `--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate', ...relayProxyArgs(), 'about:blank',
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

  if (KEEP_ALIVE && ownerFile) fs.writeFileSync(ownerFile, JSON.stringify({ port: PORT, pid: browser.pid, ...identity(browser.pid),
    ...(RELAY_PROXY ? { relay: RELAY_PORT } : {}) }), { mode: 0o600 });
  signOutPending();
  log(`Chrome ready on :${PORT}${RELAY_PROXY ? `, through the relay proxy on :${RELAY_PORT}${relayed ? '' : ' (not answering yet: direct until it does)'}` : ''}; attaching chrome-devtools-mcp`);
  const mcp = runMcp(`http://127.0.0.1:${PORT}`);
  void watchBlocks().catch(() => {});
  const killChrome = () => { try { browser.kill('SIGKILL'); } catch { /* ignore */ } };
  if (!KEEP_ALIVE) process.on('exit', killChrome);
  mcp.on('close', (code) => { if (!KEEP_ALIVE) killChrome(); process.exit(code ?? 0); });
}

/** Sign-ins a person took back while no browser ran (wiki features/browser-extension
 * § Sign-in handover): the profile still holds them, so the new browser is signed
 * out of those sites before the agent gets it. */
function signOutPending() {
  const dir = process.env.KARMAX_HANDOVER_DIR;
  if (!dir || !fs.existsSync(path.join(dir, 'sign-outs.json')) || !fs.existsSync(path.join(dir, 'session-handover.mjs'))) return;
  const done = spawnSync(process.execPath, [path.join(dir, 'session-handover.mjs'), 'clear', '--pending', `http://127.0.0.1:${PORT}`], { encoding: 'utf8', timeout: 30_000 });
  log(`signed out of sites whose sign-in was taken back: ${(done.stdout || done.stderr || '').trim().split('\n').at(-1)}`);
}

if (process.env.KARMAX_CDP_PREFLIGHT === '1') {
  const profile = process.env.KARMAX_CDP_USER_DATA_DIR;
  let owner;
  try { owner = JSON.parse(fs.readFileSync(path.join(profile, '.karmax-browser-owner.json'), 'utf8')); } catch { /* none */ }
  Promise.resolve(profile ? blocker(profile, owner) : undefined).then((blocked) => process.stdout.write(`${JSON.stringify(blocked ? { blocked } : { ok: true })}\n`),
    (e) => { log(`preflight: ${e?.message ?? e}`); process.stdout.write('{"ok":true}\n'); });
} else main().catch((e) => { log(`fatal: ${e?.message ?? e}`); process.exit(e?.blocked ? 3 : 1); });
