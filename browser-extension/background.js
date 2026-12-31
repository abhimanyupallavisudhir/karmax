// tavya in your browser (wiki features/browser-extension): the extension's
// service worker. It keeps one outbound WebSocket to tavya (nothing listens on
// this computer), runs agents' commands in tabs it opened for them — each task
// in a tab group of its own, in an agents' window — and refuses anything
// outside them: other tabs, and a site the person is signed in to (or a sign-in
// with Google/GitHub… into one) until they lend it to their agents.
import { refusedSignIn, signInCookies, NOT_SIGN_IN_COOKIES } from './lib/policy.js';
import { agentCommands, openedNote, refuse } from './lib/commands.js';
import { liveViews } from './lib/live-view.js';
import * as cdp from './driver.js';
import { MAX_SESSION_BYTES, fitSession, fromChromeCookies, sessionInPage, storageOf } from './lib/session.js';
import { seal } from './lib/seal.js';

const DEFAULT_SERVER = 'https://tavya.io';
const CLIENT_ID = 'tavya-browser';
const PROTOCOL = 'tavya-browser.v1';
const GROUP_COLOR = 'yellow';
/** A tab group's title names the task's project when it fits (Chrome elides a longer one): `admin-docs #12`, else `tavya #12`. */
const GROUP_TITLE_MAX = 16;
const IDLE_DETACH_MS = 120_000;
const LOG_KEPT = 300;
// The connection's own checks (wiki features/browser-extension § Connection). tavya pings every 20 s:
// nothing at all heard for this long and the socket is dead, however "open" Chrome says it is (a VPN
// switched, the Wi-Fi changed: tavya #1644). Two missed pings and a half, so one late ping is no reconnect.
const HEARD_WITHIN_MS = 50_000;
/** After Chrome says the network changed: an answer to our own ping within this, or the socket is dead. */
const PROBE_MS = 5_000;
/** A socket that has not opened by then is given up (a handshake into a dead route can hang for minutes). */
const OPEN_WITHIN_MS = 15_000;
/** A token request that has not answered by then is given up (it held every later reconnect hostage). */
const TOKEN_MS = 15_000;
/** How often the heartbeat looks, while the service worker runs (the 30 s alarm looks too when it was asleep). */
const CHECK_MS = 10_000;
const VERSION = chrome.runtime.getManifest().version;
/** Receipts kept of the commands it ran (wiki features/person-devices § 3): tavya asks for one after a drop. */
const RECEIPTS_KEPT = 50;
/** Commands that only read: tavya sends them again after a drop, so they need no receipt (and a screenshot would fill storage). */
const READS = new Set(['list_pages', 'take_snapshot', 'take_screenshot', 'list_console_messages', 'wait_for']);
/** Closed by tavya restarting or updating (1001, 1012) or asking to come back later (1013): the first return is spread wider. */
const BUSY_CODES = new Set([1001, 1012, 1013]);
const BUSY_RETRY_MS = 8_000;
/** How long a sign-in being given waits for tavya to come back before it is sent again (once, same giveId). */
const GIVE_RECONNECT_MS = 90_000;

let sitesList;
/** lib/sites.json: the sign-ins never given to an agent (refusedSignIn). */
const sitesJson = () => sitesList ??= fetch(chrome.runtime.getURL('lib/sites.json')).then((r) => r.json());

// ── stored state ──────────────────────────────────────────────────────────
const local = (keys) => chrome.storage.local.get(keys);
const setLocal = (values) => chrome.storage.local.set(values);
/** Which tabs are whose: {tabs: {<tabId>: {taskId, pageId}}, tasks: {<taskId>: {num, title, project, groupId, next, selected, lastAt}}, windowId}. */
async function agents() {
  const { agents: value } = await chrome.storage.session.get('agents');
  return value ?? { tabs: {}, tasks: {}, windowId: undefined };
}
let agentsWrite = Promise.resolve();
/** Change the map one writer at a time. */
function changeAgents(change) {
  const next = agentsWrite.then(async () => { const value = await agents(); const result = await change(value); await chrome.storage.session.set({ agents: value }); return result; });
  agentsWrite = next.catch(() => {});
  return next;
}

async function deviceId() {
  let { deviceId: id } = await local('deviceId');
  if (!id) { id = crypto.randomUUID(); await setLocal({ deviceId: id }); }
  return id;
}

function browserName() {
  const brands = navigator.userAgentData?.brands?.map((b) => b.brand) ?? [];
  const brand = brands.find((b) => /Edge|Opera|Brave|Vivaldi/.test(b)) ?? brands.find((b) => /Chrome|Chromium/.test(b)) ?? 'Chromium';
  const platform = navigator.userAgentData?.platform || '';
  return `${brand.replace('Microsoft ', '').replace('Google ', '')}${platform ? ` on ${platform}` : ''}`;
}

// ── the log: which task did what where (no page contents) ────────────────
async function record(entry) {
  const { log = [] } = await local('log');
  log.unshift({ ts: Date.now(), ...entry });
  await setLocal({ log: log.slice(0, LOG_KEPT) });
}

// ── sign-in (OAuth with PKCE through the browser's own sign-in window) ─────
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function signIn(server) {
  server = (server || DEFAULT_SERVER).replace(/\/+$/, '');
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(server)) throw new Error('Use an https address');
  const redirect = chrome.identity.getRedirectURL('signed-in');
  const verifier = random(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = random(16);
  const url = `${server}/oauth/authorize?${new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: redirect, response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', state })}`;
  const back = new URL(await chrome.identity.launchWebAuthFlow({ url, interactive: true }));
  if (back.searchParams.get('state') !== state) throw new Error('Sign-in was interrupted; try again');
  if (back.searchParams.get('error')) throw new Error(back.searchParams.get('error') === 'access_denied' ? 'Sign-in was denied' : back.searchParams.get('error'));
  const tokens = await tokenRequest(server, { grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', redirect_uri: redirect, code_verifier: verifier });
  await setLocal({ server, auth: tokens, stopped: false });
  connect(true);
}

async function tokenRequest(server, params) {
  const response = await fetch(`${server}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }), signal: AbortSignal.timeout(TOKEN_MS) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error_description || body.error || `HTTP ${response.status}`), { code: body.error });
  return { access: body.access_token, refresh: body.refresh_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 - 60_000 };
}

let refreshing;
/** A live access token, refreshed one at a time (a refresh token is single-use). */
async function accessToken() {
  const { auth, server } = await local(['auth', 'server']);
  if (!auth?.refresh) return undefined;
  if (auth.access && auth.expiresAt > Date.now()) return auth.access;
  refreshing ??= tokenRequest(server, { grant_type: 'refresh_token', refresh_token: auth.refresh })
    .then(async (tokens) => { await setLocal({ auth: { ...auth, ...tokens } }); return tokens.access; })
    .catch(async (error) => { if (error.code === 'invalid_grant') await signedOut(); throw error; })
    .finally(() => { refreshing = undefined; });
  return refreshing;
}

async function signedOut() {
  // remove(), not set({auth: undefined}): chrome.storage skips undefined values, which kept the tokens.
  await chrome.storage.local.remove(['auth', 'user']);
  if (socket) drop(socket, 1000, 'signed out', false);
  await releaseAll('signed out');
  await badge();
}

async function signOut() {
  const { auth, server } = await local(['auth', 'server']);
  if (auth?.refresh) await fetch(`${server}/oauth/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: auth.refresh, client_id: CLIENT_ID }) }).catch(() => {});
  await signedOut();
}

// ── the connection to tavya ───────────────────────────────────────────────
// One socket, reconnected with a backoff (1 s doubling to 60 s). Chrome's
// `readyState` says OPEN for a socket whose route died (a VPN or network
// change closes nothing): so the connection counts as live only while tavya
// is heard from (`lastHeard`), and a socket that goes quiet, does not open in
// time, or does not answer our ping after Chrome reports a network change is
// dropped here and replaced through the same backoff.
let socket, connecting, retryMs = 1000, retryTimer, lastHeard = 0, probing;
/** Whether tavya is really there: an open socket heard from within HEARD_WITHIN_MS (the popup, the badge and the requests read this). */
const live = () => socket?.readyState === 1 && Date.now() - lastHeard <= HEARD_WITHIN_MS;

/** What the popup shows (it re-renders on every storage change): connected, or since when not, and why. */
async function linkState(online, why) {
  const { link } = await chrome.storage.session.get('link');
  if (online === !!link?.online && (online || link?.why === why)) return;
  await chrome.storage.session.set({ link: online ? { online, since: Date.now() } : { online, since: link?.online === false ? link.since : Date.now(), why } });
}

/** The next try at a random moment within the backoff (full jitter, at least 0.5 s): browsers dropped together (a tavya deploy) do not all come back at once. */
function retry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryTimer = undefined; void connect(); }, 500 + Math.random() * (retryMs - 500));
  retryMs = Math.min(retryMs * 2, 60_000);
}

/**
 * Give up on this socket now: its handlers go first, so a dead socket that
 * finishes closing minutes later changes nothing, and the next one is tried
 * through the backoff (unless signed out). What waited on it fails at once.
 */
function drop(ws, code, why, again = true) {
  if (socket !== ws) return;
  socket = undefined;
  ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  try { ws.close(code, why); } catch {}
  // Show tab's live views were tavya's to show: they end with the socket (tavya starts them again on the next).
  void views.stopAll();
  for (const [id, waiting] of asked) { clearTimeout(waiting.timer); waiting.reject(new Error('Not connected to tavya')); asked.delete(id); }
  void linkState(false, why);
  void badge();
  if (again) retry();
}

/** The heartbeat: a socket open but silent past HEARD_WITHIN_MS, or still opening past OPEN_WITHIN_MS, is dead. */
function check() {
  const ws = socket;
  // None: the backoff's next try is pending (or, the worker having slept, gone with it).
  if (!ws) { if (!retryTimer) void connect(); return; }
  if (ws.readyState === 0 && Date.now() - ws.startedAt > OPEN_WITHIN_MS) drop(ws, 4000, 'did not open');
  else if (ws.readyState === 1 && Date.now() - lastHeard > HEARD_WITHIN_MS) drop(ws, 4000, 'no heartbeat');
  else if (ws.readyState > 1) drop(ws, 4000, 'closed');
}

/**
 * Chrome says the network changed (back online, another connection type): the
 * old route may be gone. Our own ping must be answered within PROBE_MS, or the
 * socket is replaced. A socket that still works is kept (a false alarm costs
 * one round trip, not a reconnect).
 */
function networkChanged() {
  const ws = socket;
  if (!ws || ws.readyState !== 1) return void connect(true);
  if (probing) return;
  const sent = Date.now();
  probing = setTimeout(() => { probing = undefined; if (socket === ws && lastHeard < sent) drop(ws, 4000, 'network changed'); }, PROBE_MS);
  try { ws.send(JSON.stringify({ type: 'ping' })); } catch { drop(ws, 4000, 'network changed'); }
}

async function connect(now = false) {
  if (connecting || (socket && socket.readyState <= 1)) return;
  connecting = true;
  try {
    const { server } = await local('server');
    const token = await accessToken().catch(() => undefined);
    if (!server) return;
    // Signed in, but no token now (no network, tavya unreachable): tried again through the backoff.
    if (!token) { if ((await local('auth')).auth?.refresh) { void linkState(false, 'unreachable'); retry(); } return; }
    if (socket && socket.readyState <= 1) return;
    const url = `${server.replace(/^http/, 'ws')}/ws/browser`;
    const ws = new WebSocket(url, [PROTOCOL, token]);
    ws.startedAt = Date.now();
    socket = ws;
    ws.onopen = async () => {
      lastHeard = Date.now();
      const map = await agents();
      // `policy.identity`: agents act freely; it asks (needs_site) before a site it holds sign-in data for, or a single
      // sign-on into one, unless the person lent it.
      // `extension`: which copy it is (the store's updates itself; the first listing's and the unpacked zip's never do), so
      // tavya can tell an outdated one's person how to move (wiki features/person-devices § Outdated browsers).
      ws.send(JSON.stringify({ type: 'hello', device: { id: await deviceId(), browser: browserName(), version: VERSION }, policy: { identity: 1 },
        extension: { id: chrome.runtime.id },
        // `credentials`: it types vault values tavya sends (fill_credential), checking the field's own frame first.
        // `receipts`: it keeps what each command did, and says so when asked (`result-of`) after a drop.
        // `reveal`: it brings a task's tab to the front when its person asks from tavya (Show tab), and says when one closes (`page-closed`).
        // `files`: upload_file gives files through any door (a button's chooser, showOpenFilePicker, a drop zone), several at once.
        // `drive`: Show tab's live view streams a tab and takes its person's clicks and typing there (lib/live-view.js).
        // `focused`: its tabs act as in a focused window, and a click says what followed it (driver.js § A focused window).
        // `characters`: fill_credential `only` guards one field alone, a dropdown included (some characters of a PIN).
        capabilities: { credentials: 1, receipts: 1, reveal: 1, files: 1, selects: 1, drive: 1, focused: 1, characters: 1 },
        pages: Object.values(map.tabs).map(({ taskId, pageId }) => ({ taskId, pageId })) }));
    };
    ws.onmessage = (event) => {
      lastHeard = Date.now();
      // tavya's first answer: connected for real (and the backoff starts over).
      if (retryMs !== 1000) retryMs = 1000;
      void linkState(true);
      void onMessage(ws, event.data);
    };
    ws.onclose = (event) => {
      // tavya restarting (a deploy): every browser comes back, spread over the first few seconds.
      if (BUSY_CODES.has(event.code) && socket === ws) retryMs = Math.max(retryMs, BUSY_RETRY_MS);
      drop(ws, 1000, event.code === 1000 ? 'closed' : `closed (${event.code})`);
    };
  } finally { connecting = false; if (now) void badge(); }
}

const reply = (ws, message) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };

/** Ask tavya something over the socket and wait for its answer. */
const asked = new Map();
function request(op, args = {}, ms = 30_000) {
  if (!live()) return Promise.reject(new Error('Not connected to tavya'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { asked.delete(id); reject(new Error('tavya did not answer in time')); }, ms);
    asked.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ type: 'request', id, op, ...args }));
  });
}

/** A request sent again once, with the same arguments, if tavya dropped before answering it (it must be one tavya answers once). */
async function requestAgain(op, args, ms) {
  try { return await request(op, args, ms); } catch (error) {
    if (!/Not connected|did not answer/.test(String(error?.message))) throw error;
    const until = Date.now() + GIVE_RECONNECT_MS;
    while (!live() && Date.now() < until) { if (!socket && !retryTimer) void connect(); await new Promise((resolve) => setTimeout(resolve, 1000)); }
    return await request(op, args, ms);
  }
}

async function onMessage(ws, data) {
  let message;
  try { message = JSON.parse(data); } catch { return; }
  if (message.type === 'ping') return reply(ws, { type: 'pong' });
  if (message.type === 'pong') return;
  if (message.type === 'response' && asked.has(message.id)) {
    const waiting = asked.get(message.id);
    asked.delete(message.id);
    clearTimeout(waiting.timer);
    return message.ok ? waiting.resolve(message.data) : waiting.reject(new Error(message.error || 'failed'));
  }
  if (message.type === 'result-of') {
    // Storage failing to read is no receipt: tavya then says "check the page" (the safe side).
    const data = await receiptOf(String(message.of ?? '')).catch((error) => { console.warn('[tavya] receipt unreadable', error); return { receipt: 'unknown' }; });
    return reply(ws, { type: 'result', id: message.id, ok: true, data });
  }
  if (message.type === 'welcome' || message.type === 'policy') {
    await setLocal({ user: message.user ?? (await local('user')).user, policy: message.policy, consoleHosts: message.consoleHosts ?? [] });
    // A tab held on its way to a site just lent goes on by itself (lib/commands.js resumeHeld).
    void commands.resumeHeld().catch(() => {});
    return badge();
  }
  if (message.type === 'reveal') {
    // The person's own Show tab in tavya (never an agent's command): no receipt, nothing the policy judges.
    let answer;
    try {
      answer = { type: 'result', id: message.id, ok: true, data: await reveal(String(message.task?.id ?? ''), message.page_id ?? undefined) };
    } catch (error) {
      answer = { type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), ...error?.extra };
    }
    return reply(ws, answer);
  }
  // Show tab's live view (its person's own look and input, never an agent's command: no receipt, nothing the policy judges).
  if (message.type === 'view-start') {
    let answer;
    try { answer = { type: 'result', id: message.id, ok: true, data: await views.start(message) }; }
    catch (error) { answer = { type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), ...error?.extra }; }
    return reply(ws, answer);
  }
  if (message.type === 'view-input') return views.input(String(message.view ?? ''), message.events);
  if (message.type === 'view-ack') return views.ack(String(message.view ?? ''), Number(message.seq));
  if (message.type === 'view-stop') return views.stop(String(message.view ?? ''));
  if (message.type === 'command') {
    const started = Date.now();
    const kept = typeof message.id === 'string' && !READS.has(message.name) && message.task?.id;
    if (kept) await keepReceiptOrSay(message.id, { state: 'running' });
    let answer;
    try {
      answer = { type: 'result', id: message.id, ok: true, data: await run(message) };
    } catch (error) {
      answer = { type: 'result', id: message.id, ok: false, error: String(error?.message ?? error), ...error?.extra };
    } finally {
      if (Date.now() - started > 0) void badge();
    }
    if (kept) await keepReceiptOrSay(message.id, { state: 'done', answer });
    // On the socket it came on: if that one died meanwhile, tavya asks the one that is back (`result-of`).
    reply(ws, answer);
  }
}

// ── receipts (wiki features/person-devices § 3) ─────────────────────────────
// What each command that acts did, kept in session storage (it outlives the
// service worker, not the browser): after a drop, tavya asks for a command's
// receipt instead of sending a click twice. A command still running is waited
// for; one whose run this service worker never finished (it was stopped) has no
// receipt, and the agent checks the page.
const running = new Map();
let receiptsWrite = Promise.resolve();
function keepReceipt(id, receipt) {
  if (receipt.state === 'running') { let done; running.set(id, { promise: new Promise((resolve) => { done = resolve; }), done }); }
  else { running.get(id)?.done(); running.delete(id); }
  const next = receiptsWrite.then(async () => {
    const { receipts = {} } = await chrome.storage.session.get('receipts');
    receipts[id] = { ...receipt, at: Date.now() };
    const ids = Object.keys(receipts).sort((a, b) => receipts[a].at - receipts[b].at);
    for (const old of ids.slice(0, Math.max(0, ids.length - RECEIPTS_KEPT))) delete receipts[old];
    await chrome.storage.session.set({ receipts });
  });
  receiptsWrite = next.catch(() => {});
  return next;
}

// A receipt that cannot be written (session storage full, a storage error) never
// keeps a command from running or its answer from being sent. 'running' not kept =
// no receipt: a later result-of says 'unknown' and the agent checks the page;
// 'done' not kept leaves 'running' = 'interrupted', the same. Neither sends a click twice.
async function keepReceiptOrSay(id, receipt) {
  try { await keepReceipt(id, receipt); }
  catch (error) { console.warn(`[tavya] receipt ${receipt.state} of ${id} not kept`, error); }
}

async function receiptOf(id) {
  await receiptsWrite;
  const read = async () => (await chrome.storage.session.get('receipts')).receipts?.[id];
  let receipt = await read();
  if (receipt?.state === 'running' && running.has(id)) { await running.get(id).promise; receipt = await read(); }
  if (receipt?.state === 'done') return { receipt: 'done', answer: receipt.answer };
  return { receipt: receipt ? 'interrupted' : 'unknown' };
}

// ── sign-in data (whether agents would borrow the person's identity on a site) ──
/** How long a site's answer is kept. */
const SIGNED_IN_MS = 60_000;
/**
 * How long localStorage is looked at. The tab's renderer answers DOMStorage, and it holds every answer while the page's
 * navigation waits in Fetch, which waits on this very look (a click on a link to a site not looked at yet): it never
 * answered, and every later command on the tab waited behind it (found releasing 1.7.0; fixed in 1.7.1). No answer: nothing stored.
 */
const LOCAL_STORAGE_MS = 500;
const signInSeen = new Map();

/**
 * Does Chrome hold sign-in data for the site of `url`: cookies it would send there that are not analytics or consent
 * (Network.getCookies, through the debugger on the agents' tab `tabId`: no cookies permission needed), or data the
 * origin stored (its quota usage: IndexedDB, caches…; and localStorage). Kept a minute per origin. An error looking
 * counts as signed in.
 */
async function signedIn(url, tabId) {
  let origin;
  try { origin = new URL(url).origin; } catch { return true; }
  const known = signInSeen.get(origin);
  if (known && Date.now() - known.at < SIGNED_IN_MS) return known.yes;
  let yes;
  try { yes = await storedSignIn(url, origin, tabId); } catch { return true; }
  signInSeen.set(origin, { at: Date.now(), yes });
  return yes;
}

async function storedSignIn(url, origin, tabId) {
  const { cookies = [] } = await cdp.send(tabId, 'Network.getCookies', { urls: [url] });
  if (signInCookies(cookies).length) return true;
  const { usage = 0 } = await cdp.send(tabId, 'Storage.getUsageAndQuota', { origin });
  if (usage > 0) return true;
  // localStorage is not in the quota's usage. Best effort: a page never opened has none to read, and a renderer that
  // holds its answer (LOCAL_STORAGE_MS) has none to give.
  const { entries = [] } = await Promise.race([
    cdp.send(tabId, 'DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: true } }),
    new Promise((resolve) => setTimeout(() => resolve({}), LOCAL_STORAGE_MS)),
  ]).catch(() => ({}));
  return entries.some(([key]) => !NOT_SIGN_IN_COOKIES.test(String(key)));
}

// ── policy and commands (lib/commands.js: the same for tavya's browser on a person's computer) ──
const commands = agentCommands({
  cdp,
  settings: () => local(['policy', 'consoleHosts', 'server']),
  signedIn,
  stopped: async () => !!(await local('stopped')).stopped,
  record,
  pages: {
    open: openPage,
    get: page,
    async list(task) {
      const map = await agents();
      const pages = [];
      for (const [tabId, entry] of Object.entries(map.tabs)) {
        if (entry.taskId !== task.id) continue;
        const tab = await chrome.tabs.get(Number(tabId)).catch(() => undefined);
        if (!tab) { await forget(Number(tabId)); continue; }
        pages.push({ tabId: Number(tabId), pageId: entry.pageId, selected: map.tasks[task.id]?.selected === entry.pageId });
      }
      return pages;
    },
    async close(tabId) {
      await cdp.detach(tabId);
      await chrome.tabs.remove(tabId).catch(() => {});
      await forget(tabId);
    },
  },
  taskOf: async (tabId) => (await agents()).tabs[tabId]?.taskId,
  openForPerson,
});
const { access, run } = commands;

/** A held page's link (the task's Status in tavya): in a window of the person's own, never the agents' (whose tabs
 *  agents drive, and where tavya is closed to them). */
async function openForPerson(url) {
  const { windowId: agentsWindow } = await agents();
  const theirs = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter((window) => window.id !== agentsWindow && !window.incognito);
  const window = theirs.find((candidate) => candidate.focused) ?? theirs[0];
  if (!window) return void await chrome.windows.create({ url, focused: true });
  await chrome.tabs.create({ windowId: window.id, url, active: true });
  await chrome.windows.update(window.id, { focused: true }).catch(() => {});
}
// Show tab's live view (lib/live-view.js): the tab's frames to tavya, its person's input to the tab.
const views = liveViews({ cdp, pages: { get: page, show: (tabId) => chrome.tabs.update(tabId, { active: true }).then(() => undefined, () => undefined),
  unhide: async (tabId) => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const window = tab ? await chrome.windows.get(tab.windowId).catch(() => undefined) : undefined;
    if (window?.state === 'minimized') await chrome.windows.update(window.id, { state: 'normal' }).catch(() => {});
  } },
post: (message) => { if (live()) socket.send(JSON.stringify(message)); } });

// ── tabs, groups and the agents' window ────────────────────────────────────
async function agentWindow() {
  const map = await agents();
  if (map.windowId !== undefined) {
    const existing = await chrome.windows.get(map.windowId).catch(() => undefined);
    if (existing) return { windowId: existing.id };
  }
  const made = await chrome.windows.create({ focused: false, url: 'about:blank', width: 1280, height: 900 });
  await changeAgents((value) => { value.windowId = made.id; });
  return { windowId: made.id, firstTab: made.tabs?.[0]?.id };
}

/** A task's tab group title: its project and number when that fits, else `tavya #N` (the popup names the project then). */
function groupTitle(task) {
  const named = task?.project && task.num != null ? `${task.project} #${task.num}` : '';
  return named && named.length <= GROUP_TITLE_MAX ? named : `tavya #${task?.num ?? '?'}`;
}

async function groupTab(task, tabId, windowId) {
  const title = groupTitle(task);
  const map = await agents();
  const known = map.tasks[task.id]?.groupId;
  const group = known !== undefined ? await chrome.tabGroups.get(known).catch(() => undefined) : undefined;
  const groupId = group ? await chrome.tabs.group({ groupId: group.id, tabIds: [tabId] })
    : await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
  await chrome.tabGroups.update(groupId, { title, color: GROUP_COLOR, collapsed: false });
  return groupId;
}

async function openPage(task) {
  const { windowId, firstTab } = await agentWindow();
  // Behind the tab the agents' window shows (driver.js § A focused window): agents work there as in a focused window, and
  // a mouse press there never brings the agents' window in front of the person's.
  const tabId = firstTab ?? (await chrome.tabs.create({ windowId, url: 'about:blank', active: false })).id;
  const groupId = await groupTab(task, tabId, windowId);
  const pageId = await changeAgents((value) => {
    const entry = value.tasks[task.id] ??= { num: task.num, title: task.title, next: 1 };
    entry.groupId = groupId; entry.num = task.num; entry.title = task.title; entry.project = task.project;
    const id = entry.next++;
    entry.selected = id;
    value.tabs[tabId] = { taskId: task.id, pageId: id };
    return id;
  });
  await cdp.attach(tabId);
  return { tabId, pageId };
}

/** This task's page (its id, else the one it used last), checked to still be its own. */
async function page(task, pageId) {
  const map = await agents();
  const wanted = pageId ?? map.tasks[task.id]?.selected;
  const found = Object.entries(map.tabs).find(([, entry]) => entry.taskId === task.id && entry.pageId === Number(wanted));
  if (!found) throw refuse(wanted === undefined ? 'This task has no page open in the browser: open one with new_page.' : `No page ${wanted} of this task (closed?). list_pages shows its pages.`, { code: 'no_page' });
  const tabId = Number(found[0]);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) { await forget(tabId); throw refuse(`Page ${wanted} was closed.`, { code: 'no_page' }); }
  // A tab the person moved out of the task's group is theirs again.
  if (tab.groupId !== map.tasks[task.id]?.groupId) { await release(tabId); throw refuse(`Page ${wanted} was taken out of the agent's tab group, so it is the person's again.`, { code: 'no_page' }); }
  await changeAgents((value) => { if (value.tasks[task.id]) { value.tasks[task.id].selected = Number(wanted); value.tasks[task.id].lastAt = Date.now(); } });
  const entry = await cdp.attach(tabId);
  entry.lastAt = Date.now();
  return { tabId, pageId: Number(wanted), tab };
}

async function forget(tabId) {
  views.tabGone(tabId);
  cdp.tabs.delete(tabId);
  const gone = await changeAgents((value) => { const entry = value.tabs[tabId]; delete value.tabs[tabId]; return entry; });
  // tavya stops offering to show it (Show tab).
  if (gone && live()) socket.send(JSON.stringify({ type: 'page-closed', taskId: gone.taskId, pageId: gone.pageId }));
  void badge();
}

/**
 * Show tab (wiki features/browser-extension § Show tab): its person asked, from the task's ask or Status card in
 * tavya (or a chip in this popup), to see a task's page: its window comes to the front, the tab is made active and
 * its group expanded. `pageId` absent: the page the task used last. Nothing is attached or read.
 */
async function reveal(taskId, pageId) {
  const map = await agents();
  const task = map.tasks[taskId];
  const mine = Object.entries(map.tabs).filter(([, entry]) => entry.taskId === taskId);
  const wanted = pageId ?? task?.selected;
  const found = mine.find(([, entry]) => entry.pageId === Number(wanted)) ?? (pageId === undefined ? mine[0] : undefined);
  if (!found) throw refuse('That tab was closed.', { code: 'no_page' });
  const tabId = Number(found[0]);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) { await forget(tabId); throw refuse('That tab was closed.', { code: 'no_page' }); }
  if (tab.groupId !== undefined && tab.groupId !== -1) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
  await chrome.tabs.update(tabId, { active: true });
  const shown = await chrome.windows.get(tab.windowId).catch(() => undefined);
  await chrome.windows.update(tab.windowId, { focused: true, ...(shown?.state === 'minimized' ? { state: 'normal' } : {}) });
  // Whether the desktop let Chrome take the focus (Wayland and Windows' foreground lock may not): tavya names the group if not.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const raised = !!(await chrome.windows.get(tab.windowId).catch(() => undefined))?.focused;
  await record({ taskId, num: task?.num, action: 'show_tab', outcome: 'done' });
  return { page_id: found[1].pageId, raised, ...(task ? { group: groupTitle(task) } : {}) };
}
/** Give a tab back: detach, forget. */
async function release(tabId) { await cdp.detach(tabId); await forget(tabId); }

async function releaseAll(reason) {
  const map = await agents();
  for (const id of Object.keys(map.tabs)) await cdp.detach(Number(id));
  for (const task of Object.values(map.tasks)) if (task.groupId !== undefined)
    await chrome.tabGroups.update(task.groupId, { title: `${groupTitle(task)} · ${reason}` }).catch(() => {});
}

async function stopAll(reason, tell = true) {
  await setLocal({ stopped: true });
  await releaseAll('stopped');
  await record({ action: 'stop', outcome: reason });
  if (tell && socket?.readyState === 1) socket.send(JSON.stringify({ type: 'stop' }));
  await badge();
}

async function resume() {
  await setLocal({ stopped: false });
  const map = await agents();
  for (const task of Object.values(map.tasks)) if (task.groupId !== undefined)
    await chrome.tabGroups.update(task.groupId, { title: groupTitle(task) }).catch(() => {});
  if (live()) socket.send(JSON.stringify({ type: 'resume' }));
  await badge();
}

async function badge() {
  const { auth, stopped } = await local(['auth', 'stopped']);
  const map = await agents();
  const count = Object.keys(map.tabs).length;
  const online = live();
  let text = '', color = '#7A6A3A', title = 'tavya';
  if (!auth?.refresh) title = 'tavya — signed out';
  else if (stopped) { text = '■'; color = '#B3261E'; title = 'tavya — agents stopped'; }
  else if (count) { text = String(count); color = '#B8860B'; title = `tavya — agents have ${count} tab${count === 1 ? '' : 's'}. Click to stop them.`; }
  else if (!online) { text = '…'; title = 'tavya — connecting'; }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({ title });
}

// ── what happens in the agents' tabs ──────────────────────────────────────
// `source.sessionId`: one of the tab's other sites' frames (driver.js § Other sites' frames; Chrome 125+).
chrome.debugger.onEvent.addListener((source, method, params) => {
  commands.onEvent(source.tabId, method, params, source.sessionId);
  views.onEvent(source.tabId, method, params, source.sessionId);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  const entry = cdp.tabs.get(source.tabId);
  if (entry) entry.attached = false;
  // "Cancel" on Chrome's "tavya started debugging this browser" bar: the person wants it to stop.
  if (reason === 'canceled_by_user') void stopAll('cancelled from the debugging bar');
});

chrome.tabs.onRemoved.addListener((tabId) => { void agents().then((map) => map.tabs[tabId] && forget(tabId)); });
// A tab the person drags out of an agent's group is theirs again.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.groupId === undefined) return;
  void agents().then((map) => {
    const entry = map.tabs[tabId];
    if (entry && map.tasks[entry.taskId]?.groupId !== change.groupId) return release(tabId);
  });
});
/**
 * Whether the agent's page in `tabId` just opened a tab itself (CDP's Page.windowOpen, now or within `ms`). Chrome
 * also names the active tab as the opener of any tab opened beside it (Ctrl+T, a bookmark, another program's new
 * tab), which stays the person's.
 */
async function pageOpenedTab(tabId, ms = 1000) {
  const entry = cdp.state(tabId);
  const fresh = () => entry.openedAt !== undefined && Date.now() - entry.openedAt < 5000;
  if (!fresh() && entry.attached) await new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    entry.openWaiters.push(() => { clearTimeout(timer); resolve(); });
  });
  const opened = fresh();
  if (opened) entry.openedAt = undefined;
  return opened;
}

// A tab an agent's page opens (a link to a new tab, window.open) is the agent's too, in its group.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId === undefined) return;
  void (async () => {
    const map = await agents();
    const opener = map.tabs[tab.openerTabId];
    if (!opener || !(await pageOpenedTab(tab.openerTabId))) return;
    // The opener's answer waits for this one to be its page (commands.js outcome), to say which page it is.
    const openerState = cdp.state(tab.openerTabId);
    openerState.opening = (openerState.opening ?? 0) + 1;
    try {
      const task = map.tasks[opener.taskId];
      await cdp.attach(tab.id);
      const pageId = await changeAgents((value) => {
        const entry = value.tasks[opener.taskId];
        const id = entry.next++;
        value.tabs[tab.id] = { taskId: opener.taskId, pageId: id };
        return id;
      });
      openerState.notes.push(openedNote(pageId, tab.pendingUrl ?? tab.url));
      if (task?.groupId !== undefined) await chrome.tabs.group({ groupId: task.groupId, tabIds: [tab.id] }).catch(() => {});
      // It may already be loading a site agents may not use: its next command is refused (checkPage).
      cdp.state(tab.id).lastAt = Date.now();
      void badge();
    } finally { openerState.opening -= 1; }
  })().catch(() => {});
});
chrome.windows.onRemoved.addListener((windowId) => { void changeAgents((value) => { if (value.windowId === windowId) value.windowId = undefined; }); });

// Idle tabs are detached, so Chrome's debugging bar shows only while an agent is at work.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'tick') return;
  check();
  for (const [tabId, entry] of cdp.tabs) if (entry.attached && Date.now() - (entry.lastAt ?? 0) > IDLE_DETACH_MS) void cdp.detach(tabId);
});
chrome.alarms.create('tick', { periodInMinutes: 0.5 });
chrome.runtime.onStartup.addListener(() => { void connect(); void badge(); });
// The heartbeat while the worker runs (tavya's pings every 20 s keep it running while connected; the alarm wakes it otherwise).
setInterval(check, CHECK_MS);
// Chrome noticed the network change (back online; another network, or a VPN switched): check the socket now.
self.addEventListener('online', networkChanged);
navigator.connection?.addEventListener?.('change', networkChanged);
chrome.runtime.onInstalled.addListener(() => { void connect(); void badge(); });

// ── giving a site's sign-in to a task (wiki features/browser-extension § Sign-in handover) ──
// The person clicks "Give sign-in" on a site in the popup. Chrome asks them to
// let tavya read that one site (cookies + that site's pages); with that, its
// cookies are read through chrome.cookies, which hands out only cookies the
// extension may read, and its storage by a script in this extension's own
// world on the person's tab (chrome.scripting) — no debugger on their tab.
// For one task, the copy is sealed to a key its computer made, so tavya only
// ever holds ciphertext. The permissions are given back at once.
const SEALED_MAX = 60 * 1024;
const siteOrigins = (site) => [`*://*.${site}/*`];
let giving;

/** Read, seal and send the sign-in the popup prepared: once, whichever of the popup or Chrome's grant comes first. */
function giveSignIn() {
  return giving ??= giveOnce().finally(() => { giving = undefined; });
}

async function giveOnce() {
  const { handover: pending } = await chrome.storage.session.get('handover');
  if (!pending || Date.now() - pending.at > 5 * 60_000) return { error: 'Nothing to give: choose the task again.' };
  if (pending.done) return pending.done;
  const { site, taskId, num, scope, tabId } = pending;
  const finish = async (outcome) => {
    await chrome.storage.session.set({ handover: { ...pending, done: outcome } });
    await record({ taskId, num, site, action: 'give_sign_in', outcome: outcome.error ? 'failed' : 'given' });
    return outcome;
  };
  try {
    // Never copied (Google): the copy would be signed out, and maybe the person here too.
    const refused = refusedSignIn(await sitesJson(), site);
    if (refused) return await finish({ error: refused });
    const origins = siteOrigins(site);
    if (!(await chrome.permissions.contains({ permissions: ['cookies', 'scripting'], origins })))
      return await finish({ error: `Allow tavya to read ${site} to give its sign-in.` });
    const now = Date.now();
    const cookies = fromChromeCookies(await chrome.cookies.getAll({ domain: site }), [site], now);
    let read = { origin: '', localStorage: [], skipped: [] };
    const omitted = [];
    try {
      const [injected] = await chrome.scripting.executeScript({ target: { tabId }, func: sessionInPage, args: [[site], 'read', null, null, MAX_SESSION_BYTES] });
      if (injected?.result?.error) omitted.push(`this page’s storage (${injected.result.error})`);
      else if (injected?.result) read = injected.result;
    } catch (error) { omitted.push(`this page’s storage (${error?.message ?? error})`); }
    for (const s of read.skipped ?? []) omitted.push(`IndexedDB "${s.name}" (${s.reason})`);
    let limit = MAX_SESSION_BYTES;
    let fitted = fitSession({ version: 1, capturedAt: now, cookies, storage: read.origin ? storageOf(read) : [] }, { limit });
    if (!fitted.saved.cookies.length && !fitted.saved.storage.length) return await finish({ error: `You are not signed in to ${site} in this browser.` });
    let body;
    if (scope === 'mine') body = { session: fitted.saved };
    else {
      const key = await request('handover-key', { taskId }, 120_000);
      for (;;) {
        const sealed = await seal(key.publicKey, { session: fitted.saved, site, taskId }, { taskId, site, kid: key.kid });
        if (JSON.stringify(sealed).length <= SEALED_MAX) { body = { sealed }; break; }
        limit = Math.floor(limit * 0.75);
        fitted = fitSession(fitted.saved, { limit });
      }
    }
    // Sent again once after a drop, under the same giveId: tavya answers it once (never a second sign-in).
    const answer = await requestAgain('handover-give', { taskId, site, scope, giveId: crypto.randomUUID(), ...body }, 60_000);
    return await finish({ given: answer.given, omitted: [...omitted, ...fitted.omitted], cookies: fitted.saved.cookies.length });
  } catch (error) {
    return await finish({ error: String(error?.message ?? error) });
  } finally {
    // Nothing stays granted: the next sign-in asks Chrome again.
    await chrome.permissions.remove({ permissions: ['cookies', 'scripting'], origins: siteOrigins(site) }).catch(() => {});
  }
}
// Chrome's prompt can close the popup on some systems: the grant itself carries the sign-in on.
chrome.permissions.onAdded.addListener(() => { void giveSignIn(); });

// ── the popup ─────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  // The extension's own pages only (the popup). Web pages cannot message it at all: it declares no externally_connectable and no content scripts.
  if (sender.id !== chrome.runtime.id || !String(sender.url ?? '').startsWith(chrome.runtime.getURL(''))) return false;
  void (async () => {
    switch (message.type) {
      case 'state': {
        const { auth, user, server, stopped, policy, log = [] } = await local(['auth', 'user', 'server', 'stopped', 'policy', 'log']);
        const map = await agents();
        // This tab's site: whether it is lent (a key of the policy's sites), and never tavya itself.
        const verdict = message.url ? await access(message.url, undefined, undefined, { quick: true }) : undefined;
        const here = verdict?.site ? { site: verdict.site, lent: verdict.access === 'allowed' && policy?.sites?.[verdict.site]?.access === 'allowed',
          tavya: verdict.category === 'tavya' } : undefined;
        return { signedIn: !!auth?.refresh, user, server: server ?? DEFAULT_SERVER, online: live(), link: (await chrome.storage.session.get('link')).link ?? null, stopped: !!stopped,
          tabs: Object.keys(map.tabs).length,
          // Each task with a tab here: its chip shows it (Show tab), named by its group's title (its project too when two share a number).
          tasks: Object.entries(map.tasks).filter(([id]) => Object.values(map.tabs).some((tab) => tab.taskId === id))
            .map(([id, t]) => ({ id, num: t.num, title: t.title, project: t.project, group: groupTitle(t) })),
          lent: Object.entries(policy?.sites ?? {}).filter(([, rule]) => rule?.access === 'allowed').map(([site]) => site).sort(), here, log: log.slice(0, 30) };
      }
      case 'sign-in': await signIn(message.server); return { ok: true };
      case 'sign-out': await signOut(); return { ok: true };
      case 'stop': await stopAll('stopped in the extension'); return { ok: true };
      case 'resume': await resume(); return { ok: true };
      case 'show-task': return await reveal(String(message.taskId ?? ''));
      case 'show-window': {
        const { windowId } = await agents();
        if (windowId !== undefined) await chrome.windows.update(windowId, { focused: true }).catch(() => {});
        return { ok: true };
      }
      case 'handover-options': return await request('handover-options', { url: message.url });
      case 'handover-prepare': {
        // What the person chose; the tab is theirs, read only once Chrome's grant comes.
        await chrome.storage.session.set({ handover: { id: crypto.randomUUID(), at: Date.now(), site: message.site, taskId: message.taskId,
          num: message.num, scope: message.scope === 'mine' ? 'mine' : 'task', tabId: message.tabId } });
        return { ok: true };
      }
      case 'handover-give': return await giveSignIn();
      case 'handover-list': return await request('handover-list');
      case 'handover-revoke': {
        const answer = await request('handover-revoke', { itemId: message.itemId }, 90_000);
        await record({ site: message.site ?? '', action: 'take_back_sign_in', outcome: 'done' });
        return answer;
      }
      case 'revoke-site': {
        // The person takes a lent site back: tavya forgets it for all their tasks (and sends the new policy).
        const site = String(message.site ?? '');
        if (!site) throw new Error('No site');
        await request('revoke-site', { site });
        // Gone here at once (tavya's next policy says the same).
        const { policy } = await local('policy');
        if (policy?.sites?.[site]) { delete policy.sites[site]; await setLocal({ policy }); }
        await record({ site, action: 'revoke_site', outcome: 'done' });
        return { ok: true };
      }
      default: throw new Error('unknown');
    }
  })().then(respond, (error) => respond({ error: String(error?.message ?? error) }));
  return true;
});

void connect();
void badge();
