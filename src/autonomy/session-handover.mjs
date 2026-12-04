#!/usr/bin/env node
/**
 * A person's sign-in, handed to a task (wiki features/browser-extension
 * § Sign-in handover), on the task's own computer. tavya runs this helper in
 * the task's world (`world.exec`, src/autonomy/world-handover.ts); it is the
 * only place a sealed sign-in is ever opened.
 *
 *   key <taskId>     The task computer's key pair for sealed sign-ins: made
 *                    once, kept in `key.json` beside this file (mode 600, under
 *                    `.karmax-injection/`, which Git and checkpoints leave
 *                    out). Prints `{kid, publicKey}`; the private half never
 *                    leaves this computer.
 *   restore          stdin: `{taskId, site, domains, cdpUrl, envelope? | session?,
 *                    route?, relayPort?}`. Opens the envelope (or takes the
 *                    session tavya decrypted from a person's vault), routes the
 *                    site through the person's computer when asked, restores
 *                    the session into the page on the site (the same code as
 *                    every restore: lib/session.js) and reloads it, then judges
 *                    whether the site turned it away. Prints counts, never values.
 *   clear            stdin: `{domains, cdpUrl}`, or `--pending <cdpUrl>`: signs
 *                    the browser out of those sites (their cookies and their
 *                    origins' storage). With no browser running, the sites are
 *                    kept in `sign-outs.json`, which the browser launcher clears
 *                    as soon as it starts one (chrome-cdp-launcher.mjs).
 *
 * Uses only Node built-ins and the files shipped beside it: cdp-fill.mjs (its
 * CDP client: the default E2B template's Node 20 has no global WebSocket),
 * session.mjs and seal.mjs (browser-extension/lib, shared with the extension).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';

globalThis.crypto ??= webcrypto;
globalThis.KARMAX_CDP_FILL_LIBRARY = true;
const here = path.dirname(fileURLToPath(import.meta.url));
const { wsClient, findPage, assertLoopback } = await import('./cdp-fill.mjs');
const { restoreWith, cookieBelongs, domainMatches, rejectedAfterRestore, sessionState, inIsolatedWorld } = await import('./session.mjs');
const { newRecipientKey, keyId, open } = await import('./seal.mjs');

const KEY_FILE = path.join(here, 'key.json');
const SIGN_OUTS = path.join(here, 'sign-outs.json');

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const failWith = (code, message) => { print({ error: message, code }); process.exit(1); };

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(text || '{}'); } catch { return failWith('bad_request', 'stdin must be JSON'); }
}

function readKey() {
  try { return JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')); } catch { return undefined; }
}

async function key(taskId) {
  if (!taskId) failWith('bad_request', 'name the task');
  let stored = readKey();
  if (!stored || stored.taskId !== taskId || !stored.privateJwk?.d) {
    const made = await newRecipientKey();
    stored = { taskId, kid: made.kid, privateJwk: made.privateJwk, publicJwk: made.publicJwk, createdAt: Date.now() };
    fs.mkdirSync(here, { recursive: true, mode: 0o700 });
    const temp = `${KEY_FILE}.${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
    fs.renameSync(temp, KEY_FILE);
  }
  print({ kid: stored.kid, publicKey: stored.publicJwk });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The page after a reload: wait for it to finish loading (at most 10 s). */
async function settled(call) {
  const until = Date.now() + 10_000;
  await wait(150);
  for (;;) {
    const state = await call('Runtime.evaluate', { expression: 'document.readyState + " " + location.href', returnByValue: true }).catch(() => undefined);
    const [ready, href] = String(state?.result?.value ?? '').split(' ');
    if (ready === 'complete' || Date.now() > until) return href ?? '';
    await wait(200);
  }
}

/** Route the site's connections through the person's computer (src/relay/world-proxy.mjs `/route`). */
async function routeThroughRelay(site, port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/route`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site, through: 'relay' }), signal: AbortSignal.timeout(5_000) });
    const answer = await response.json().catch(() => ({}));
    return { routed: response.ok, ...(answer?.relay?.state ? { relay: answer.relay.state } : {}), ...(answer?.note ? { note: String(answer.note) } : {}) };
  } catch { return { routed: false, relay: 'no proxy' }; }
}

async function restore() {
  const input = await readStdin();
  const domains = Array.isArray(input.domains) ? input.domains.map(String).filter(Boolean) : [];
  if (!domains.length || !input.site || !input.taskId) failWith('bad_request', 'restore needs the task, the site and its domains');
  if (!domains.every((d) => domainMatches(d, input.site))) failWith('bad_request', 'the domains are not the site’s');
  let session = input.session;
  if (input.envelope) {
    const stored = readKey();
    if (!stored || stored.taskId !== input.taskId) failWith('no_key', 'this computer holds no key for the sealed sign-in (the task’s computer was replaced since it was given)');
    if (stored.kid !== input.envelope.kid || stored.kid !== await keyId(stored.publicJwk)) failWith('no_key', 'the sign-in was sealed to another key of this task (its computer was replaced since it was given)');
    let opened;
    try { opened = await open(stored.privateJwk, input.envelope, { taskId: input.taskId, site: input.site, kid: stored.kid }); }
    catch (e) { failWith('bad_seal', e?.message ?? String(e)); }
    if (opened?.taskId !== input.taskId || opened?.site !== input.site) failWith('bad_seal', 'the sealed sign-in is for another task or site');
    session = opened.session;
  }
  if (!session || session.version !== 1 || !Array.isArray(session.cookies) || !Array.isArray(session.storage)) failWith('bad_request', 'no session to restore');
  // Only the site's own cookies and storage, whatever the envelope held.
  session = { ...session, cookies: session.cookies.filter((c) => typeof c?.domain === 'string' && cookieBelongs(c.domain, domains)),
    storage: session.storage.filter((s) => { try { return domains.some((d) => domainMatches(new URL(s.origin).hostname, d)); } catch { return false; } }) };
  if (!sessionState(session, domains).usable) { print({ status: 'expired' }); return; }
  const cdpUrl = String(input.cdpUrl ?? '');
  let page;
  try { assertLoopback(cdpUrl); page = await findPage(cdpUrl, domains); }
  catch (e) { failWith('no_page', e?.message ?? String(e)); }
  const browser = await wsClient(page.webSocketDebuggerUrl);
  try {
    const call = (method, params) => browser.call(method, params);
    const before = (await inIsolatedWorld(call, domains, 'probe')).origin;
    const beforeHref = await call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).then((r) => String(r?.result?.value ?? before)).catch(() => before);
    const route = input.route ? await routeThroughRelay(input.site, Number(input.relayPort) || 18233) : undefined;
    const restored = await restoreWith(call, domains, session);
    const after = await settled(call);
    const now = (await call('Network.getAllCookies'))?.cookies ?? [];
    const { live } = sessionState(session, domains);
    const rejected = rejectedAfterRestore({ restored: live, now, before: beforeHref, after, domains });
    print({ status: 'restored', ...restored, capturedAt: session.capturedAt, ...(route ? { route } : {}), ...(rejected ? { rejected } : {}) });
  } finally { browser.close(); }
}

/** The origins of `domains` a browser may hold storage for: each cookie's host and each open page's, plus the site and www. */
function originsOf(domains, cookies, pages) {
  const origins = new Set();
  for (const d of domains) for (const scheme of ['https', 'http']) { origins.add(`${scheme}://${d}`); origins.add(`${scheme}://www.${d}`); }
  for (const c of cookies) origins.add(`https://${String(c.domain).replace(/^\./, '')}`);
  for (const p of pages) { try { const url = new URL(p.url); if (domains.some((d) => domainMatches(url.hostname, d))) origins.add(url.origin); } catch {} }
  return [...origins];
}

function pendingSignOuts() {
  try { const value = JSON.parse(fs.readFileSync(SIGN_OUTS, 'utf8')); return Array.isArray(value) ? value.map(String) : []; } catch { return []; }
}

async function clear(argv) {
  const pendingMode = argv[0] === '--pending';
  const input = pendingMode ? { domains: pendingSignOuts(), cdpUrl: argv[1] } : await readStdin();
  const domains = [...new Set((Array.isArray(input.domains) ? input.domains : []).map(String).filter(Boolean))];
  if (!domains.length) { print({ cleared: 0, pending: false }); return; }
  const keep = () => {
    fs.mkdirSync(here, { recursive: true, mode: 0o700 });
    fs.writeFileSync(SIGN_OUTS, JSON.stringify([...new Set([...pendingSignOuts(), ...domains])]), { mode: 0o600 });
  };
  let base, pages;
  try {
    base = assertLoopback(String(input.cdpUrl ?? ''));
    pages = (await (await fetch(new URL('/json/list', base), { signal: AbortSignal.timeout(3_000) })).json()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  } catch { keep(); print({ cleared: 0, pending: true }); return; }
  if (!pages.length) { keep(); print({ cleared: 0, pending: true }); return; }
  const browser = await wsClient(pages[0].webSocketDebuggerUrl);
  try {
    const call = (method, params) => browser.call(method, params);
    const cookies = ((await call('Network.getAllCookies'))?.cookies ?? []).filter((c) => cookieBelongs(c.domain, domains));
    for (const c of cookies) await call('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path });
    for (const origin of originsOf(domains, cookies, pages))
      await call('Storage.clearDataForOrigin', { origin, storageTypes: 'local_storage,indexeddb,cache_storage,service_workers,websql' }).catch(() => undefined);
    // Pages on the site reload signed out.
    for (const p of pages) {
      try { if (!domains.some((d) => domainMatches(new URL(p.url).hostname, d))) continue; } catch { continue; }
      const tab = p.id === pages[0].id ? browser : await wsClient(p.webSocketDebuggerUrl).catch(() => undefined);
      await tab?.call('Page.reload', {}).catch(() => undefined);
      if (tab !== browser) tab?.close();
    }
    const left = pendingSignOuts().filter((d) => !domains.includes(d));
    if (left.length) fs.writeFileSync(SIGN_OUTS, JSON.stringify(left), { mode: 0o600 }); else fs.rmSync(SIGN_OUTS, { force: true });
    print({ cleared: cookies.length, pending: false });
  } finally { browser.close(); }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'key') await key(rest[0]);
  else if (command === 'restore') await restore();
  else if (command === 'clear') await clear(rest);
  else failWith('bad_request', 'usage: session-handover.mjs key <taskId> | restore | clear [--pending <cdpUrl>]');
  process.exit(0);
} catch (e) { failWith('failed', e?.message ?? String(e)); }
