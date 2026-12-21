// tavya in your browser (wiki features/browser-extension): the extension's
// service worker. It keeps one outbound WebSocket to tavya (nothing listens on
// this computer), runs agents' commands in tabs it opened for them — each task
// in a tab group of its own, in an agents' window — and refuses anything
// outside them: other tabs, sites the person has not allowed, and actions that
// ask the person first until tavya says they agreed.
import { siteAccess, siteRule, hostOf, refusedSignIn, actionAsks } from './lib/policy.js';
import { classifyAction, CONSEQUENCES, RULES } from './lib/classify.js';
import * as cdp from './driver.js';
import { MAX_SESSION_BYTES, fitSession, fromChromeCookies, sessionInPage, storageOf } from './lib/session.js';
import { seal } from './lib/seal.js';

const DEFAULT_SERVER = 'https://tavya.io';
const CLIENT_ID = 'tavya-browser';
const PROTOCOL = 'tavya-browser.v1';
const GROUP_COLOR = 'yellow';
const IDLE_DETACH_MS = 120_000;
const LOG_KEPT = 300;
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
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
const sensitiveSites = () => sitesList ??= fetch(chrome.runtime.getURL('lib/sites.json')).then((r) => r.json());

// ── stored state ──────────────────────────────────────────────────────────
const local = (keys) => chrome.storage.local.get(keys);
const setLocal = (values) => chrome.storage.local.set(values);
/** Which tabs are whose: {tabs: {<tabId>: {taskId, pageId}}, tasks: {<taskId>: {num, title, groupId, next, selected, lastAt}}, windowId}. */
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
      const { stopped = false, resumed } = await local(['stopped', 'resumed']);
      const map = await agents();
      // `policy.decide`: it asks tavya (decide()) before every action its rules flag, and acknowledges each policy it is sent.
      // `resumed`: the person let agents back in while tavya was out of reach; `of` names the stop they lifted (tavya's own time for it).
      ws.send(JSON.stringify({ type: 'hello', device: { id: await deviceId(), browser: browserName(), version: VERSION }, stopped,
        ...(!stopped && resumed ? { resumed } : {}), policy: { decide: 1 },
        // `credentials`: it types vault values tavya sends (fill_credential), checking the field's own frame first.
        // `receipts`: it keeps what each command did, and says so when asked (`result-of`) after a drop.
        capabilities: { credentials: 1, receipts: 1 },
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
    // tavya has spoken on stopping: a Resume made while away is settled (taken, or a newer stop made elsewhere wins).
    if (message.policy) await chrome.storage.local.remove('resumed');
    if (message.policy?.stopped && !(await local('stopped')).stopped) await stopAll('stopped from tavya', false);
    if (message.policy && !message.policy.stopped && (await local('stopped')).stopped) await setLocal({ stopped: false });
    // Held from now on: until tavya hears this, it treats every action from this browser as one to ask about.
    if (message.policy?.policyVersion !== undefined) reply(ws, { type: 'policy-ack', version: message.policy.policyVersion });
    return badge();
  }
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

// ── policy ────────────────────────────────────────────────────────────────
async function access(url) {
  const { policy, consoleHosts = [], server } = await local(['policy', 'consoleHosts', 'server']);
  const hosts = [...consoleHosts, ...(server ? [new URL(server).port ? `${hostOf(server)}:${new URL(server).port}` : hostOf(server)] : [])];
  return siteAccess(await sensitiveSites(), policy, url, { consoleHosts: hosts });
}

const refuse = (message, extra = {}) => Object.assign(new Error(message), { extra });

/** Refuse a page (or a navigation's target) agents may not use; name what the agent may do about it.
 * `acted`: the command already did what it was asked (a click whose page then went there); else nothing happened.
 * A site the person has not decided on is `needs_site`: tavya asks them on a card, then sends the command again. */
function refusal(verdict, url, { acted = false, method } = {}) {
  const extra = { site: verdict.site, url, acted, ...(method ? { method } : {}), ...(verdict.category ? { category: verdict.category } : {}) };
  if (verdict.access === 'ask') return refuse(`${verdict.site} isn't allowed yet.`, { code: 'needs_site', ...extra });
  const why = verdict.category === 'tavya' ? 'tavya itself is never open to agents.'
    : verdict.rule ? `the person blocked ${verdict.rule} for agents; only they can allow it again.` : `${verdict.why ?? 'not a web page'}.`;
  return refuse(`${verdict.site || url} is blocked: ${why}`, { code: 'blocked', ...extra });
}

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

async function groupTab(task, tabId, windowId) {
  const title = `tavya #${task.num ?? '?'}`;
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
  const tabId = firstTab ?? (await chrome.tabs.create({ windowId, url: 'about:blank', active: true })).id;
  const groupId = await groupTab(task, tabId, windowId);
  const pageId = await changeAgents((value) => {
    const entry = value.tasks[task.id] ??= { num: task.num, title: task.title, next: 1 };
    entry.groupId = groupId; entry.num = task.num; entry.title = task.title;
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
  cdp.tabs.delete(tabId);
  await changeAgents((value) => { delete value.tabs[tabId]; });
  void badge();
}
/** Give a tab back: detach, forget. */
async function release(tabId) { await cdp.detach(tabId); await forget(tabId); }

async function releaseAll(reason) {
  const map = await agents();
  for (const id of Object.keys(map.tabs)) await cdp.detach(Number(id));
  for (const task of Object.values(map.tasks)) if (task.groupId !== undefined)
    await chrome.tabGroups.update(task.groupId, { title: `tavya #${task.num ?? '?'} · ${reason}` }).catch(() => {});
}

async function stopAll(reason, tell = true) {
  await setLocal({ stopped: true });
  await chrome.storage.local.remove('resumed');
  await releaseAll('stopped');
  await record({ action: 'stop', outcome: reason });
  if (tell && socket?.readyState === 1) socket.send(JSON.stringify({ type: 'stop' }));
  await badge();
}

async function resume() {
  // Away from tavya, the Resume is kept and said in the next hello, naming the stop it lifts.
  const { policy } = await local('policy');
  await setLocal({ stopped: false, ...(live() ? {} : { resumed: { of: policy?.stoppedAt ?? null, at: Date.now() } }) });
  const map = await agents();
  for (const task of Object.values(map.tasks)) if (task.groupId !== undefined)
    await chrome.tabGroups.update(task.groupId, { title: `tavya #${task.num ?? '?'}` }).catch(() => {});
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

// ── commands ──────────────────────────────────────────────────────────────
async function pageInfo(tabId, pageId) {
  const { url, title } = await cdp.location(tabId);
  return { page_id: pageId, url, title };
}

/** Refuse a page that is now on a site agents may not use, before acting on it. A navigation
 * tavya stopped on the way to a site the person has allowed since goes on first (a GET: a form's
 * POST is not sent again), so the action happens on the page it was going to. */
async function checkPage(tabId) {
  const entry = cdp.state(tabId);
  const blocked = entry.blocked;
  let { url } = await cdp.location(tabId);
  const target = blocked?.url ?? url;
  const verdict = await access(target);
  if (verdict.access !== 'allowed') throw refusal(verdict, target, { method: blocked?.method });
  if (blocked) {
    entry.blocked = undefined;
    if (blocked.method === 'GET') {
      entry.loading = true;
      await cdp.send(tabId, 'Page.navigate', { url: blocked.url });
      await cdp.settle(tabId);
      // It may be stopped again on the way (a redirect to another site): asked about in turn.
      ({ url } = await cdp.location(tabId));
      const next = entry.blocked?.url ?? url;
      const now = await access(next);
      if (now.access !== 'allowed') throw refusal(now, next, { method: entry.blocked?.method });
      return { url, site: now.site };
    }
  }
  return { url, site: verdict.site };
}

/** After an action: where the page went, and what tavya stopped on the way (a blocked navigation, a download). */
async function outcome(tabId, pageId) {
  await cdp.settle(tabId);
  const entry = cdp.state(tabId);
  const notes = entry.notes.splice(0);
  if (entry.blocked) {
    const { url, method } = entry.blocked;
    entry.blocked = undefined;
    const verdict = await access(url);
    if (verdict.access !== 'allowed') {
      const error = refusal(verdict, url, { acted: true, method });
      throw Object.assign(error, { extra: { ...error.extra, notes } });
    }
  }
  return { ...(await pageInfo(tabId, pageId)), ...(notes.length ? { notes } : {}) };
}

/** Is `verdict` (a consequential action) the one tavya says the person approved? */
const approves = (approved, verdict, site) => approved && approved.kind === verdict.kind && approved.label === verdict.label && approved.site === site;

/** Does `verdict` ask the person first here (policy.js `actionAsks`, the same rule tavya applies), and has it not been approved? */
async function unapproved(verdict, site, approved) {
  if (!verdict || approves(approved, verdict, site)) return false;
  const { policy } = await local('policy');
  return actionAsks(await sensitiveSites(), policy, verdict, site);
}

/** What a flagged action did, for tavya's audit (it checks what ran without its approval). */
const did = (verdict, site) => verdict ? { did: { kind: verdict.kind, label: verdict.label, site } } : {};

/** `rules`: these rules judged it (tavya re-judges an older extension's). A payment says what totals the page shows, for a spend the person approved. */
async function needsApproval(verdict, site, extra = {}, tabId) {
  const totals = verdict.kind === 'purchase' && tabId !== undefined
    ? await cdp.evaluate(tabId, `(${cdp.PAGE_TOTAL.toString()})()`).catch(() => undefined) : undefined;
  return refuse(`Asks the person first: this ${CONSEQUENCES[verdict.kind]} (${verdict.why}).`,
    { code: 'needs_approval', kind: verdict.kind, label: verdict.label, site, rules: RULES, ...(Array.isArray(totals) ? { totals } : {}), ...extra });
}

/** What an action would land on (DESCRIBE), with a value tavya filled from the vault never among its words (a card or the log shows them). */
async function describe(tabId, backendNodeId) {
  const described = await cdp.callOn(tabId, backendNodeId, cdp.DESCRIBE);
  if (described?.label) described.label = await cdp.shown(tabId, described.label);
  if (described?.form?.submitLabel) described.form.submitLabel = await cdp.shown(tabId, described.form.submitLabel);
  return described;
}

async function node(tabId, uid) {
  const id = cdp.state(tabId).uids.get(String(uid ?? ''));
  if (!id) throw refuse(`No element uid=${uid} in the last snapshot: take_snapshot again.`, { code: 'stale_uid' });
  return id;
}

async function run({ name, args = {}, task, approved }) {
  const { stopped } = await local('stopped');
  if (stopped) throw refuse('The person stopped agents in this browser.', { code: 'stopped' });
  if (!task?.id) throw refuse('No task', { code: 'bad_request' });
  const logged = async (site, outcomeText = 'done', kind) => record({ taskId: task.id, num: task.num, site, action: name, ...(kind ? { kind } : {}), outcome: outcomeText });
  try {
    const result = await act(name, args, task, approved, logged);
    return result;
  } catch (error) {
    const code = error?.extra?.code;
    if (code === 'needs_approval' || code === 'needs_site' || code === 'blocked') await logged(error.extra.site ?? '', code === 'needs_approval' ? 'asked' : code === 'needs_site' ? 'asked for site' : 'refused', error.extra.kind);
    throw error;
  }
}

async function act(name, args, task, approved, logged) {
  switch (name) {
    case 'list_pages': {
      const map = await agents();
      const pages = [];
      for (const [tabId, entry] of Object.entries(map.tabs)) {
        if (entry.taskId !== task.id) continue;
        const tab = await chrome.tabs.get(Number(tabId)).catch(() => undefined);
        if (!tab) { await forget(Number(tabId)); continue; }
        const info = await cdp.attach(Number(tabId)).then(() => pageInfo(Number(tabId), entry.pageId)).catch(() => ({ page_id: entry.pageId }));
        pages.push({ ...info, selected: map.tasks[task.id]?.selected === entry.pageId });
      }
      return { pages };
    }
    case 'new_page': {
      const url = String(args.url ?? 'about:blank');
      const verdict = await access(url);
      if (verdict.access !== 'allowed') throw refusal(verdict, url);
      const { tabId, pageId } = await openPage(task);
      if (url !== 'about:blank') {
        cdp.state(tabId).loading = true;
        await cdp.send(tabId, 'Page.navigate', { url });
      }
      const result = await outcome(tabId, pageId);
      await logged(verdict.site);
      return result;
    }
    case 'navigate_page': {
      const { tabId, pageId } = await page(task, args.page_id);
      const state = cdp.state(tabId);
      let type = args.type ?? (args.url ? 'url' : 'reload');
      let target;
      // A navigation tavya stopped after its command returned (a page that went on by itself): reloading goes
      // on to it (a GET; a form's POST is not sent again), going anywhere else leaves it behind.
      const stopped = state.blocked;
      state.blocked = undefined;
      const resuming = type === 'reload' && stopped?.method === 'GET';
      if (resuming) { type = 'url'; target = stopped.url; }
      else if (type === 'url') target = String(args.url ?? '');
      else if (type === 'back' || type === 'forward') {
        const { history } = await cdp.location(tabId);
        const entry = history.entries[history.currentIndex + (type === 'back' ? -1 : 1)];
        if (!entry) throw refuse(`Nothing to go ${type} to.`, { code: 'bad_request' });
        target = entry.url;
        const verdict = await access(target);
        if (verdict.access !== 'allowed') throw refusal(verdict, target);
        state.loading = true;
        await cdp.send(tabId, 'Page.navigateToHistoryEntry', { entryId: entry.id });
        const result = await outcome(tabId, pageId);
        await logged(verdict.site);
        return result;
      } else target = (await cdp.location(tabId)).url;
      const verdict = await access(target);
      // Not allowed yet: nothing happened, and the stopped navigation still waits for the person's answer.
      if (verdict.access !== 'allowed') {
        if (resuming) state.blocked = stopped;
        throw refusal(verdict, target, resuming ? { method: stopped.method } : {});
      }
      state.loading = true;
      if (type === 'reload') await cdp.send(tabId, 'Page.reload', {});
      else await cdp.send(tabId, 'Page.navigate', { url: target });
      const result = await outcome(tabId, pageId);
      await logged(verdict.site);
      return result;
    }
    case 'close_page': {
      const { tabId, pageId } = await page(task, args.page_id);
      await cdp.detach(tabId);
      await chrome.tabs.remove(tabId).catch(() => {});
      await forget(tabId);
      await logged('');
      return { closed: pageId };
    }
    case 'take_snapshot': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      const text = await cdp.snapshot(tabId);
      await logged(site);
      return { ...(await pageInfo(tabId, pageId)), site, snapshot: text };
    }
    case 'click': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      const target = await node(tabId, args.uid);
      const described = await describe(tabId, target);
      const verdict = classifyAction('click', described, args.consequence);
      if (verdict && verdict.kind === 'upload') throw refuse('That is a file input: use upload_file with this uid.', { code: 'bad_request' });
      if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, {}, tabId);
      await cdp.click(tabId, target, args.dbl_click ? 2 : 1);
      const result = await outcome(tabId, pageId);
      await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
      return { ...result, clicked: described.label || described.tag, ...did(verdict, site) };
    }
    case 'fill': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      const elements = Array.isArray(args.elements) ? args.elements : [{ uid: args.uid, value: args.value }];
      const targets = [];
      for (const element of elements) {
        const target = await node(tabId, element.uid);
        const described = await describe(tabId, target);
        // Ticking a box is a click on it.
        const verdict = classifyAction('fill', described, undefined)
          ?? (/^(checkbox|radio)$/.test(described.inputType ?? '') || /checkbox|switch|radio/.test(described.role ?? '') ? classifyAction('click', described, undefined) : undefined);
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, {}, tabId);
        targets.push([target, element.value ?? '']);
      }
      for (const [target, value] of targets) await cdp.fill(tabId, target, value);
      await logged(site, 'done');
      return { ...(await pageInfo(tabId, pageId)), filled: targets.length };
    }
    case 'fill_credential': {
      // A vault value tavya sends (never the agent): typed only into a text field whose own frame is on one of the
      // item's domains, checked in that frame at the moment of writing. Refused → the value is dropped, nothing typed.
      // Without `value`, only checked (tavya then resolves the value and sends it).
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      const target = await node(tabId, args.uid);
      const domains = Array.isArray(args.domains) ? args.domains.map(String).filter(Boolean) : [];
      if (!domains.length) throw refuse('No domains to check the field against.', { code: 'bad_request' });
      const described = await describe(tabId, target).catch(() => undefined);
      if (!described) throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
      // Asked about as typing it would be: a sign-in form's password never asks, a change-password form does.
      const verdict = classifyAction('fill', described, undefined);
      if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, {}, tabId);
      const value = typeof args.value === 'string' ? args.value : null;
      const written = await cdp.writeSecret(tabId, target, domains, value, args.secret === true);
      if (written?.error === 'page_changed') throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
      if (written?.error === 'not_text') throw refuse('That element is not a text field.', { code: 'bad_request' });
      if (written?.error === 'insecure') throw refuse(`Refused: the field's page (${written.origin}) is not https.`, { code: 'origin_mismatch', origin: written.origin });
      if (written?.error || !written?.origin) {
        throw refuse(`Refused: the field is on ${written?.origin ?? 'another page'}, which is not one of the credential's sites (${domains.join(', ')}).`,
          { code: 'origin_mismatch', origin: written?.origin ?? '' });
      }
      if (value === null) return { ...(await pageInfo(tabId, pageId)), checked: true, origin: written.origin };
      if (args.secret === true) await cdp.remember(tabId, target, value);
      await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
      return { ...(await pageInfo(tabId, pageId)), filled: true, origin: written.origin, ...(written.masked ? { masked: true } : {}), ...did(verdict, site) };
    }
    case 'type_text': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      if (args.text) await cdp.send(tabId, 'Input.insertText', { text: String(args.text) });
      if (args.key) {
        const { key, modifiers } = cdp.parseKey(args.key);
        const active = await cdp.activeNode(tabId);
        const described = active ? await describe(tabId, active) : { tag: 'body' };
        const verdict = classifyAction('key', { ...described, key, modifiers }, args.consequence);
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, args.text ? { typed: true } : {}, tabId);
        await cdp.press(tabId, args.key);
        const result = await outcome(tabId, pageId);
        await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
        return { ...result, ...did(verdict, site) };
      }
      await logged(site);
      return await pageInfo(tabId, pageId);
    }
    case 'take_screenshot': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      // Only the active tab of a window is painted: activate it in the agents' window (the person's own window keeps its focus).
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 150));
      const png = await cdp.screenshot(tabId, args.full_page === true);
      await logged(site);
      return { ...(await pageInfo(tabId, pageId)), site, png };
    }
    case 'list_console_messages': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      await logged(site);
      return { ...(await pageInfo(tabId, pageId)), site, messages: cdp.state(tabId).console.slice(-100) };
    }
    case 'wait_for': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      const until = Date.now() + Math.min(Number(args.timeout_ms) || 10_000, 60_000);
      const text = String(args.text ?? '');
      for (;;) {
        const found = await cdp.evaluate(tabId, `(document.body?.innerText ?? '').includes(${JSON.stringify(text)})`).catch(() => false);
        if (found) break;
        if (Date.now() > until) throw refuse(`“${text}” did not appear on the page.`, { code: 'timeout' });
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await checkPage(tabId);
      await logged(site);
      return { ...(await pageInfo(tabId, pageId)), found: true };
    }
    case 'upload_file': {
      const { tabId, pageId } = await page(task, args.page_id);
      const { site } = await checkPage(tabId);
      const target = await node(tabId, args.uid);
      const name = String(args.name ?? 'file').slice(0, 200);
      if (String(args.data ?? '').length * 0.75 > UPLOAD_MAX_BYTES) throw refuse('Files up to 10 MB can be uploaded.', { code: 'bad_request' });
      const verdict = { kind: 'upload', label: name, why: 'a file from the agent' };
      if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site);
      await cdp.upload(tabId, target, name, String(args.type ?? ''), String(args.data ?? ''));
      await logged(site, approved ? 'done (approved)' : 'done', 'upload');
      return { ...(await pageInfo(tabId, pageId)), uploaded: name, ...did(verdict, site) };
    }
    default:
      throw refuse(`Unknown action ${name}`, { code: 'bad_request' });
  }
}

// ── what happens in the agents' tabs ──────────────────────────────────────
const recentDownloads = new Map();
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined || !cdp.tabs.has(tabId)) return;
  const entry = cdp.state(tabId);
  if (method === 'Fetch.requestPaused') {
    void (async () => {
      const main = params.frameId === entry.mainFrameId;
      const verdict = main ? await access(params.request.url) : { access: 'allowed' };
      if (verdict.access === 'allowed') return cdp.send(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
      entry.blocked = { url: params.request.url, method: params.request.method };
      return cdp.send(tabId, 'Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' });
    })().catch(() => {});
  } else if (method === 'Page.windowOpen') {
    // The page itself opens a tab (a link to a new tab, window.open): tabs.onCreated claims it for the agent.
    entry.openedAt = Date.now();
    for (const waiter of entry.openWaiters.splice(0)) waiter();
  } else if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
    // Another document in the tab (a reload too): what was filled there is gone with it.
    cdp.forgetSecrets(tabId);
  } else if (method === 'Page.frameStartedLoading' && params.frameId === entry.mainFrameId) {
    entry.loading = true;
  } else if ((method === 'Page.loadEventFired') || (method === 'Page.frameStoppedLoading' && params.frameId === entry.mainFrameId)) {
    entry.loading = false;
    for (const waiter of entry.waiters.splice(0)) waiter();
  } else if (method === 'Runtime.consoleAPICalled') {
    const text = (params.args ?? []).map((a) => a.value !== undefined ? String(a.value) : a.description ?? a.type).join(' ').slice(0, 1000);
    entry.console.push({ type: params.type, text });
    if (entry.console.length > 200) entry.console.shift();
  } else if (method === 'Runtime.exceptionThrown') {
    entry.console.push({ type: 'error', text: String(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'error').slice(0, 1000) });
    if (entry.console.length > 200) entry.console.shift();
  } else if (method === 'Page.downloadWillBegin') {
    void (async () => {
      const { site } = await checkPage(tabId).catch(() => ({ site: '' }));
      const { policy } = await local('policy');
      // `downloads: 'allow'`: tavya's decide() lets every task here download, on any site it may open.
      if (site && (policy?.downloads === 'allow' || siteRule(policy, site).downloads)) return;
      entry.notes.push(`A download (${params.suggestedFilename || 'a file'}) was stopped: downloads are off for ${site || 'this site'}. The person can turn them on for it in the extension.`);
      blockDownload(params.url);
    })();
  } else if (method === 'Page.fileChooserOpened') {
    entry.notes.push('A file chooser opened and was dismissed: use upload_file with the file input’s uid.');
  }
});

/** Cancel a download an agent's page started (matched by address, either order of the two events). */
function blockDownload(url) {
  const known = recentDownloads.get(url);
  if (known) { void chrome.downloads.cancel(known.id).then(() => chrome.downloads.erase({ id: known.id })).catch(() => {}); recentDownloads.delete(url); return; }
  recentDownloads.set(url, { block: true, at: Date.now() });
  setTimeout(() => { if (recentDownloads.get(url)?.block) recentDownloads.delete(url); }, 10_000);
}
chrome.downloads.onCreated.addListener((item) => {
  const known = recentDownloads.get(item.url);
  if (known?.block) { recentDownloads.delete(item.url); void chrome.downloads.cancel(item.id).then(() => chrome.downloads.erase({ id: item.id })).catch(() => {}); return; }
  recentDownloads.set(item.url, { id: item.id, at: Date.now() });
  setTimeout(() => { if (recentDownloads.get(item.url)?.id === item.id) recentDownloads.delete(item.url); }, 10_000);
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
    const task = map.tasks[opener.taskId];
    await cdp.attach(tab.id);
    const pageId = await changeAgents((value) => {
      const entry = value.tasks[opener.taskId];
      const id = entry.next++;
      value.tabs[tab.id] = { taskId: opener.taskId, pageId: id };
      return id;
    });
    if (task?.groupId !== undefined) await chrome.tabs.group({ groupId: task.groupId, tabIds: [tab.id] }).catch(() => {});
    // It may already be loading a site agents may not use: its next command is refused (checkPage).
    cdp.state(tab.id).lastAt = Date.now();
    void pageId;
    void badge();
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
    const refused = refusedSignIn(await sensitiveSites(), site);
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
        const here = message.url ? await access(message.url) : undefined;
        return { signedIn: !!auth?.refresh, user, server: server ?? DEFAULT_SERVER, online: live(), link: (await chrome.storage.session.get('link')).link ?? null, stopped: !!stopped,
          tabs: Object.keys(map.tabs).length, tasks: Object.values(map.tasks).map((t) => ({ num: t.num, title: t.title })),
          policy: policy ?? { sites: {}, otherSites: 'allow' }, here, log: log.slice(0, 30) };
      }
      case 'sign-in': await signIn(message.server); return { ok: true };
      case 'sign-out': await signOut(); return { ok: true };
      case 'stop': await stopAll('stopped in the extension'); return { ok: true };
      case 'resume': await resume(); return { ok: true };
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
      case 'set-site': case 'set-other-sites': {
        if (!live()) throw new Error('Not connected to tavya');
        socket.send(JSON.stringify(message.type === 'set-site' ? { type: 'set-site', site: message.site, rule: message.rule } : { type: 'set-other-sites', value: message.value }));
        return { ok: true };
      }
      default: throw new Error('unknown');
    }
  })().then(respond, (error) => respond({ error: String(error?.message ?? error) }));
  return true;
});

void connect();
void badge();
