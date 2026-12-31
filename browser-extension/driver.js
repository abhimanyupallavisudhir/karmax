// The Chrome DevTools Protocol, through chrome.debugger, for the tabs an agent
// drives (wiki features/browser-extension § Mechanism). Only ever called with a
// tab the extension opened for a task: background.js checks that first.

import { KEEP_MASKED } from './lib/keep-masked.js';
import { ARM_PICKER, DROP_FILES, FILE_INPUT_OF, FILES_OF, SET_FILES, withFiles } from './lib/page-files.js';

/**
 * How CDP reaches a tab: `chrome.debugger` in the extension; in tavya's browser on a person's computer
 * (src/relay/local-browser.mjs), the relay's own pipe to that Chrome. Same calls, same tab ids.
 */
let debuggerApi;
export function useDebugger(api) { debuggerApi = api; }
const debuggerOf = () => debuggerApi ?? chrome.debugger;

/** A command to the tab, or with `session` to one of its frames another site's process runs (§ Other sites' frames). */
export const send = (tabId, method, params = {}, session) => debuggerOf().sendCommand(session ? { tabId, sessionId: session } : { tabId }, method, params);

/** Per tab, in memory (a restarted service worker rebuilds it on the next command): uids, other sites' frames, console, waiters. */
export const tabs = new Map();
export function state(tabId) {
  let entry = tabs.get(tabId);
  if (!entry) tabs.set(tabId, entry = { attached: false, mainFrameId: '', uids: new Map(), children: new Map(), console: [], notes: [], loading: false, waiters: [], openWaiters: [], choosers: [], dialog: undefined, downloads: [], capturing: 0, frameWaiters: [], casting: 0, viewers: 0, watch: undefined });
  return entry;
}

// ── a focused window ──────────────────────────────────────────────────────
// A person types and clicks in the window they are using: it is focused and shown. An agent's tab seldom is: a tab
// behind others of its window (a later page, the person's own tab), or a window behind the person's other windows.
// There Chrome draws nothing and fires no focus or blur: a click on a tab not shown reached nothing at all (each mouse
// event waited 5 s for a hit test that never came, then CDP answered as if done), and a checkout that checks its card
// fields when the last one loses focus (hosted card fields) never let its Pay button work (admin-docs #12: Tello's
// Finalize Order "did nothing"; the person's own click went through). So every tab agents drive has focus emulation
// (Emulation.setFocusEmulationEnabled, as Puppeteer and Playwright do): to the page and its frames the window is
// focused and shown (document.hasFocus(), focus and blur, visibilityState, rendering), whatever is in front on the
// person's screen. Nothing else changes for sites (navigator.webdriver stays false). It never raises a window:
// agents' tabs open behind (src/relay/local-browser.mjs, background.js), and a tab not shown takes input without
// Chrome activating its window (a mouse press in the tab a window shows activates that window, on Linux at least).
// Screenshots come from a screencast frame: Page.captureScreenshot never answers for an emulated tab not shown.

// ── other sites' frames ───────────────────────────────────────────────────
// With Site Isolation, a frame of another site (a payment form, a sign-in widget) runs in a process of its own: a
// CDP target of its own, which the tab's session neither reads (its accessibility tree, its DOM) nor hears (the
// popups it opens: Page.windowOpen comes on its own session). So every frame target is attached too, flat (its
// commands go to `send(…, session)`, its events come with that session), and so are its own other-site frames.
// Not paused at start (waitForDebuggerOnStart false): a frame is never held up by tavya; what it does before its
// session is ready is not heard. tavya-error 1e384b0e56bc63fa: Google's payment frame's "Verify it's you" popup.
//
// A node of a snapshot is a ref, `{node, frame?, session?}`: its backend id (unique per process only), its frame
// (absent: the page's main frame) and the session of the process its document is in (absent: the tab's own). A bare
// backend id is a node of the tab's own process.
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
const refOf = (ref) => (typeof ref === 'object' && ref !== null ? ref : { node: ref });
const keyOf = (ref) => `${ref.session ?? ''}:${ref.node}`;
/** At most this many frames are read (pages full of ads have dozens). */
const MAX_FRAMES = 30;

/** A frame target attached (Target.attachedToTarget, heard on `parent`: a session, absent for the tab's own). Anything
 *  else auto-attached (a worker) is let go. */
export function frameAttached(tabId, { sessionId, targetInfo } = {}, parent) {
  const entry = state(tabId);
  if (!sessionId) return;
  if (targetInfo?.type !== 'iframe') { void send(tabId, 'Target.detachFromTarget', { sessionId }, parent).catch(() => {}); return; }
  const frame = { id: targetInfo.targetId, session: sessionId, parent };
  frame.ready = (async () => {
    // Page: what it opens, downloads and file choosers; DOM: its nodes; its own other-site frames too.
    for (const [method, params] of [['Page.enable', {}], ['DOM.enable', {}], ['Page.setInterceptFileChooserDialog', { enabled: true }], ['Target.setAutoAttach', AUTO_ATTACH]])
      await send(tabId, method, params, sessionId).catch(() => {});
  })();
  entry.children.set(frame.id, frame);
}

/** A frame target's session ended (Target.detachedFromTarget): it and the frames attached under it are gone. */
export function frameDetached(tabId, sessionId) {
  const entry = tabs.get(tabId);
  if (!entry || !sessionId) return;
  const gone = new Set([sessionId]);
  for (let more = true; more;) {
    more = false;
    for (const [id, frame] of entry.children) if (gone.has(frame.session) || gone.has(frame.parent)) { gone.add(frame.session); entry.children.delete(id); more = true; }
  }
}

/** The other-site frame whose session this is. */
const frameOfSession = (entry, session) => [...entry.children.values()].find((frame) => frame.session === session);

/**
 * Every document of the page, main first: the frames of its own process, then each other site's frame and the frames
 * of that one's process. Each `{id, url, session, root, host}`: `root` a document its session runs at the top, `host`
 * the session whose document holds its <iframe> (DOM.getFrameOwner there).
 */
export async function documents(tabId) {
  const entry = state(tabId);
  await Promise.all([...entry.children.values()].map((frame) => frame.ready));
  const out = [];
  const walk = (tree, session, host, root) => {
    out.push({ id: tree.frame.id, parentId: tree.frame.parentId, url: `${tree.frame.url ?? ''}${tree.frame.urlFragment ?? ''}`, session, root, host });
    for (const child of tree.childFrames ?? []) walk(child, session, session, false);
  };
  walk((await send(tabId, 'Page.getFrameTree')).frameTree, undefined, undefined, true);
  for (const frame of entry.children.values()) {
    const tree = await send(tabId, 'Page.getFrameTree', {}, frame.session).catch(() => undefined);
    if (tree) walk(tree.frameTree, frame.session, frame.parent, true);
  }
  return out.slice(0, MAX_FRAMES);
}

// ── secrets typed into the page (fill_credential) ─────────────────────────
// Per tab, in memory only (never chrome.storage): the elements a vault value was
// written into and a SHA-256 of each value, so snapshots and the words a card or
// the log would show mask it. Forgotten when the tab navigates, is detached or closes.

const digest = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** A value written into the node `ref`: masked from now on, until the page navigates. */
export async function remember(tabId, ref, value) {
  const entry = state(tabId);
  entry.secrets ??= { nodes: new Set(), hashes: new Set(), lengths: new Set() };
  entry.secrets.nodes.add(keyOf(refOf(ref)));
  if (value.length >= 4) { entry.secrets.hashes.add(await digest(value)); entry.secrets.lengths.add(value.length); }
}

/** Forget what was filled (a navigation of the tab, a detach, a close). */
export function forgetSecrets(tabId) {
  const entry = tabs.get(tabId);
  if (entry) entry.secrets = undefined;
}

/** Is `text` a value filled into this tab (exactly)? */
export async function isSecret(tabId, text) {
  const secrets = tabs.get(tabId)?.secrets;
  const value = String(text ?? '').trim();
  if (!secrets || !secrets.lengths.has(value.length)) return false;
  return secrets.hashes.has(await digest(value));
}

/** `text`, or •••• when it is a filled value. */
export async function shown(tabId, text) { return (await isSecret(tabId, text)) ? '••••' : text; }

/** Attach and turn on what the commands need. `onRequest(url)` decides each main-frame navigation: true continues it. */
export async function attach(tabId) {
  const entry = state(tabId);
  if (entry.attached) return entry;
  try { await debuggerOf().attach({ tabId }, '1.3'); }
  catch (error) { if (!/already attached/i.test(String(error?.message ?? error))) throw error; }
  entry.attached = true;
  // Events were missed while detached: what was filled is not known to be on the page any more, nor gone.
  entry.secrets = undefined;
  await send(tabId, 'Page.enable');
  await send(tabId, 'Page.setLifecycleEventsEnabled', { enabled: true });
  await send(tabId, 'Runtime.enable');
  await send(tabId, 'DOM.enable');
  // § A focused window: the page (its other sites' frames too) is drawn and works as in the window a person is using,
  // behind another tab or in a minimised window too, without switching tabs or raising the window (tavya-error
  // 6d3025f74d9cbea9, #1839: Tello's Finalize Order did nothing). document.hasFocus() is true there.
  await send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // A file input opens no dialog on the person's screen: upload_file sets files instead.
  await send(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
  // Every document request of the page pauses here first, so a blocked site never loads in it; and its response, so
  // a file it downloads (or a PDF it opens) reaches the agent too when the person lets agents download there.
  await send(tabId, 'Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' },
    { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }] });
  entry.mainFrameId = (await send(tabId, 'Page.getFrameTree')).frameTree.frame.id;
  // Other sites' frames (§ Other sites' frames): those already there are attached before this answers.
  entry.children = new Map();
  await send(tabId, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => {});
  return entry;
}

export async function detach(tabId) {
  const entry = tabs.get(tabId);
  if (entry) { entry.attached = false; entry.secrets = undefined; entry.children = new Map(); for (const waiter of entry.waiters.splice(0)) waiter(); }
  await debuggerOf().detach({ tabId }).catch(() => {});
}

/** The page's current address and title (from its history: no page script runs). */
export async function location(tabId) {
  const history = await send(tabId, 'Page.getNavigationHistory');
  const entry = history.entries[history.currentIndex] ?? {};
  return { url: entry.url ?? '', title: entry.title ?? '', history };
}

/** Wait until a navigation that started settles (load, or `ms`). */
export async function settle(tabId, ms = 15_000) {
  const entry = state(tabId);
  await new Promise((resolve) => setTimeout(resolve, 350));
  if (!entry.loading) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    entry.waiters.push(() => { clearTimeout(timer); resolve(); });
  });
}

/** An isolated world (its own JavaScript, the page's DOM) in a frame (default the page's) of a process (default the tab's
 *  own): page scripts cannot change what tavya reads there. */
async function isolated(tabId, frameId, session) {
  const entry = state(tabId);
  return (await send(tabId, 'Page.createIsolatedWorld', { frameId: frameId ?? entry.mainFrameId, worldName: 'tavya', grantUniveralAccess: false }, session)).executionContextId;
}

/** Call `fn` on a node (a ref of the last snapshot, or a backend id of the tab's own process) in the isolated world of
 *  its own frame; its result by value. */
export async function callOn(tabId, ref, fn, args = []) {
  const { node, frame, session } = refOf(ref);
  const contextId = await isolated(tabId, frame, session);
  const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: node, executionContextId: contextId }, session);
  const result = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true }, session);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'the page refused');
  return result.result.value;
}

/** Evaluate an expression in the isolated world of a frame (`where`: {frame, session}; default the page's own). */
export async function evaluate(tabId, expression, where = {}) {
  const contextId = await isolated(tabId, where.frame, where.session);
  const result = await send(tabId, 'Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true }, where.session);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'the page refused');
  return result.result.value;
}

/**
 * The focused element as a ref, or undefined: inside the frame that has focus (Tab can move it into another site's
 * frame, and keys go there). `judge(url)`: may agents use a frame there (false: its <iframe> is what is focused).
 */
export async function activeNode(tabId, judge) {
  const entry = state(tabId);
  let where = {};
  let docs;
  for (let depth = 0; depth < 10; depth++) {
    const contextId = await isolated(tabId, where.frame, where.session);
    const result = await send(tabId, 'Runtime.evaluate', { expression: 'document.activeElement', contextId }, where.session);
    if (!result.result?.objectId) return undefined;
    const { node } = await send(tabId, 'DOM.describeNode', { objectId: result.result.objectId }, where.session);
    const ref = { node: node.backendNodeId, ...(where.frame ? { frame: where.frame } : {}), ...(where.session ? { session: where.session } : {}) };
    const inner = /^i?frame$/i.test(node.nodeName ?? '') ? node.frameId : undefined;
    if (!inner) return ref;
    if (judge) {
      docs ??= await documents(tabId);
      const url = docs.find((doc) => doc.id === inner)?.url;
      if (!url || !(await judge(url))) return ref;
    }
    const child = entry.children.get(inner);
    where = { frame: inner, ...(child ? { session: child.session } : where.session ? { session: where.session } : {}) };
  }
  return undefined;
}

/**
 * The frames of `docs` agents may not use: those `judge(url)` refuses, and every frame inside one. The page itself
 * (the first) is not judged here: every command checks it first.
 */
export async function leftOut(docs, judge) {
  const out = new Set();
  if (!judge) return out;
  for (const doc of docs.slice(1)) if (!(await judge(doc.url))) out.add(doc.id);
  for (let more = true; more;) {
    more = false;
    for (const doc of docs) if (!out.has(doc.id) && doc.parentId && out.has(doc.parentId)) { out.add(doc.id); more = true; }
  }
  return out;
}

/** The text of every document of the page, its frames too (but those `judge(url)` leaves out). */
export async function texts(tabId, judge) {
  const docs = await documents(tabId);
  const left = await leftOut(docs, judge);
  const out = [];
  for (const [index, doc] of docs.entries()) {
    if (left.has(doc.id)) continue;
    const text = await evaluate(tabId, `document.body?.innerText ?? ''`, index ? { frame: doc.id, session: doc.session } : {}).catch(() => '');
    if (text) out.push(String(text));
  }
  return out;
}

/**
 * What an action would land on: its label for the answer, a file input for upload_file (runs in the isolated world, as `this` = the node).
 *
 * A <form> lets its fields' names shadow its own properties and methods, in every world
 * (`<input name="method">` makes `form.method` that input): so everything here is read through
 * its interface's prototype, never off a node, and a page can neither break nor steer it.
 */
export function DESCRIBE() {
  const read = (node, Type, key) => (node instanceof Type ? Reflect.get(Type.prototype, key, node) : undefined);
  const attr = (e, name) => Element.prototype.getAttribute.call(e, name) || '';
  const tagOf = (e) => read(e, Element, 'tagName') || '';
  const element = this instanceof Element ? this : read(this, Node, 'parentElement');
  if (!element) return { tag: '', url: location.href };
  const target = Element.prototype.closest.call(element, 'button, a, input, select, textarea, summary, label, [role=button], [role=link], [role=menuitem], [role=tab], [role=checkbox], [role=switch], [contenteditable=""], [contenteditable=true]') || element;
  const input = (e, key) => read(e, HTMLInputElement, key);
  // A checkbox's or radio's value is a form's word ("on"), not what a person reads: its label is.
  const ticks = (e) => /^(checkbox|radio)$/.test(input(e, 'type') ?? '') ? read(input(e, 'labels')?.[0], HTMLElement, 'innerText') : '';
  const words = (e) => (attr(e, 'aria-label') || read(e, HTMLElement, 'innerText') || ticks(e) || (input(e, 'type') !== 'password' && input(e, 'value')) || attr(e, 'title') || attr(e, 'alt') || '').replace(/\s+/g, ' ').trim();
  // The form a control belongs to (its form="…" attribute included), else the one it is in.
  const owner = [HTMLInputElement, HTMLButtonElement, HTMLSelectElement, HTMLTextAreaElement].find((Type) => target instanceof Type);
  const form = (owner && read(target, owner, 'form')) || Element.prototype.closest.call(target, 'form');
  // Its controls have no named properties of their own (only forms, documents and windows do).
  const fields = form ? [...read(form, HTMLFormElement, 'elements')] : [];
  const named = (f) => `${attr(f, 'name')} ${attr(f, 'id')} ${attr(f, 'autocomplete')}`;
  const find = (e, selector) => Element.prototype.querySelector.call(e, selector);
  const submit = form && find(form, '[type=submit], button:not([type])');
  // A form that changes a password asks for the current one and a new one; a sign-up's two are both new.
  const passwords = fields.filter((f) => input(f, 'type') === 'password');
  const says = (f) => `${attr(f, 'autocomplete')} ${attr(f, 'name')} ${attr(f, 'id')} ${attr(f, 'aria-label')} ${attr(f, 'placeholder')} ${read(input(f, 'labels')?.[0], HTMLElement, 'innerText') || ''}`;
  return {
    tag: tagOf(target).toLowerCase(), role: attr(target, 'role').toLowerCase(), label: words(target).slice(0, 200),
    inputType: input(target, 'type')?.toLowerCase(),
    autocomplete: attr(target, 'autocomplete'), href: read(target, HTMLAnchorElement, 'href') ?? '',
    editable: read(target, HTMLElement, 'isContentEditable') ?? false, checked: input(target, 'checked'), url: location.href,
    form: form ? {
      action: read(form, HTMLFormElement, 'action'), method: read(form, HTMLFormElement, 'method'),
      hasPassword: passwords.length > 0, passwordFields: passwords.length,
      hasCard: fields.some((f) => /\bcc-|card.?num|cc.?num|cvc|cvv|security.?code/i.test(named(f))),
      hasRecipients: fields.some((f) => /\b(to|cc|bcc|recipients?)\b/i.test(named(f))),
      hasMessage: fields.some((f) => f instanceof HTMLTextAreaElement) || !!find(form, '[contenteditable=""], [contenteditable=true]'),
      hasFile: fields.some((f) => f.type === 'file'), submitLabel: submit ? words(submit).slice(0, 120) : '',
      changesPassword: passwords.length >= 2 && passwords.some((f) => /current-password|\b(current|old|existing)\b|(old|current)_?pass/i.test(says(f)))
        && passwords.some((f) => /new-password|\bnew\b|new_?pass/i.test(says(f))),
    } : undefined,
  };
}

/**
 * The totals a checkout page shows (“Order total: $27.87”, “Total\n€12,50”), read in the
 * isolated world: [{currency, value}] (`currency` as written: a symbol or a code), at most
 * ten; none when the page shows no total. tavya compares them with the spend the person
 * approved (wiki features/browser-extension § Consequential actions).
 */
export function PAGE_TOTAL() {
  // Through the prototypes: <form name="body"> or <img name="body"> would shadow document.body (Document is [LegacyOverrideBuiltIns]).
  const body = Reflect.get(Document.prototype, 'body', document);
  const lines = String((body instanceof HTMLElement ? Reflect.get(HTMLElement.prototype, 'innerText', body) : '') ?? '').slice(0, 200000).split('\n').map((line) => line.trim()).filter(Boolean);
  const money = /((?:US|CA|AU|NZ|S|HK|R|MX)?\$|€|£|¥|₹|\b(?:USD|EUR|GBP|INR|JPY|CAD|AUD|NZD|CHF|SGD|HKD|SEK|NOK|DKK|PLN|BRL|MXN|CNY)\b)\s?(\d[\d.,\s]*\d|\d)|(\d[\d.,\s]*\d|\d)\s?(€|£|\b(?:USD|EUR|GBP|INR|JPY|CAD|AUD|NZD|CHF|SGD|HKD|SEK|NOK|DKK|PLN|BRL|MXN|CNY)\b)/i;
  const number = (text) => {
    const digits = text.replace(/\s/g, '');
    const decimal = /[.,](\d{1,2})$/.exec(digits);
    const whole = (decimal ? digits.slice(0, decimal.index) : digits).replace(/[.,]/g, '');
    return Number(`${whole}${decimal ? `.${decimal[1]}` : ''}`);
  };
  const totals = [];
  for (let i = 0; i < lines.length && totals.length < 10; i++) {
    if (!/\b(order total|grand total|total|amount due|amount to pay|you( will|'ll)? pay)\b/i.test(lines[i]) || /sub-?total|savings|before tax/i.test(lines[i])) continue;
    const found = money.exec(lines[i].replace(/^.*?\b(total|due|pay)\b/i, '')) ?? (lines[i].length < 40 ? money.exec(lines[i + 1] ?? '') : null);
    if (!found) continue;
    const value = number(found[2] ?? found[3]);
    if (Number.isFinite(value)) totals.push({ currency: found[1] ?? found[4], value });
  }
  return totals;
}

/**
 * The accessibility tree as text: one line per node, with the uids actions take. Passwords, card numbers and filled
 * vault values never appear. Every frame is read under its iframe: those of the page's own process (its own site's)
 * and those another site's process runs (§ Other sites' frames: a payment form, a sign-in widget), each through its
 * own session. A frame `judge(url)` refuses (a site the person blocked for agents) is left out, with a line saying so.
 */
export async function snapshot(tabId, judge) {
  const entry = state(tabId);
  const docs = await documents(tabId);
  const left = await leftOut(docs, judge);
  // Each frame's own tree, by its <iframe> (`<host session>|<backend id>`: backend ids are unique per process only).
  const trees = new Map();
  const main = (await send(tabId, 'Accessibility.getFullAXTree')).nodes;
  for (const doc of docs.slice(1)) {
    try {
      const owner = (await send(tabId, 'DOM.getFrameOwner', { frameId: doc.id }, doc.host)).backendNodeId;
      if (!owner) continue;
      const key = `${doc.host ?? ''}|${owner}`;
      if (left.has(doc.id)) { if (!left.has(doc.parentId)) trees.set(key, { refused: doc.url }); continue; }
      const { nodes } = await send(tabId, 'Accessibility.getFullAXTree', doc.root ? {} : { frameId: doc.id }, doc.session);
      if (nodes?.length) trees.set(key, { frameId: doc.id, session: doc.session, nodes });
    } catch { /* gone meanwhile */ }
  }
  const masked = async (nodes, session) => {
    // Masked fields: what the person's password manager or they typed stays theirs, and what tavya filled from the vault.
    const out = new Set();
    for (const node of nodes) {
      if (node.ignored || !node.backendDOMNodeId) continue;
      if (entry.secrets?.nodes.has(keyOf({ node: node.backendDOMNodeId, session }))) { out.add(node.nodeId); continue; }
      if (!node.value?.value || !['textbox', 'searchbox', 'combobox'].includes(node.role?.value)) continue;
      const described = await send(tabId, 'DOM.describeNode', { backendNodeId: node.backendDOMNodeId }, session).catch(() => undefined);
      const attributes = described?.node?.attributes ?? [];
      const attr = (name) => { const i = attributes.indexOf(name); return i >= 0 ? attributes[i + 1] : undefined; };
      if (attr('type') === 'password' || /^cc-(number|csc|exp)/.test(attr('autocomplete') ?? '')) out.add(node.nodeId);
    }
    return out;
  };
  entry.uids = new Map();
  const lines = [];
  const clip = (text) => { const value = String(text).replace(/\s+/g, ' ').trim(); return value.length > 160 ? `${value.slice(0, 159)}…` : value; };
  let next = 0;
  const walkTree = async (nodes, frameId, session, depth) => {
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const root = nodes.find((node) => !node.parentId) ?? nodes[0];
    const hidden = await masked(nodes, session);
    const walk = async (node, depth, parentName) => {
      if (!node || lines.length > 4000) return;
      const role = node.role?.value ?? '';
      let name = node.name?.value ?? '';
      const kids = (node.childIds ?? []).map((id) => byId.get(id));
      const key = node.backendDOMNodeId ? `${session ?? ''}|${node.backendDOMNodeId}` : undefined;
      const frame = key ? trees.get(key) : undefined;
      const flat = !frame && (node.ignored || role === 'InlineTextBox' || ((role === 'generic' || role === 'none' || role === 'LineBreak') && !name)
        || (role === 'StaticText' && clip(name) === clip(parentName ?? '')));
      if (flat) { if (role !== 'InlineTextBox') for (const child of kids) await walk(child, depth, parentName); return; }
      if (name) name = await shown(tabId, name);
      const uid = String(++next);
      if (node.backendDOMNodeId) entry.uids.set(uid, { node: node.backendDOMNodeId, ...(frameId ? { frame: frameId } : {}), ...(session ? { session } : {}) });
      const props = [];
      if (node.value?.value) props.push(`value="${hidden.has(node.nodeId) ? '••••' : clip(await shown(tabId, node.value.value))}"`);
      for (const property of node.properties ?? []) {
        const value = property.value?.value;
        if (['focused', 'disabled', 'required', 'selected', 'expanded', 'modal'].includes(property.name) && value === true) props.push(property.name);
        if (property.name === 'checked' && value !== undefined && value !== 'false') props.push(value === 'mixed' ? 'mixed' : 'checked');
        if (property.name === 'url' && value && role === 'link') props.push(`url="${clip(value)}"`);
      }
      lines.push(`${'  '.repeat(depth)}uid=${uid} ${role === 'StaticText' ? 'text' : role}${name ? ` "${clip(name)}"` : ''}${props.length ? ` ${props.join(' ')}` : ''}`);
      for (const child of kids) await walk(child, depth + 1, name);
      // The frame's own document, under its iframe.
      if (frame?.refused) lines.push(`${'  '.repeat(depth + 1)}(${hostOfUrl(frame.refused)}: not open to agents; left out)`);
      else if (frame) { trees.delete(key); await walkTree(frame.nodes, frame.frameId, frame.session, depth + 1); }
    };
    await walk(root, depth, '');
  };
  await walkTree(main, undefined, undefined, 0);
  return lines.join('\n');
}

const hostOfUrl = (url) => { try { return new URL(url).host || url; } catch { return url; } };

/**
 * Write a vault value into a text field, in its own frame's isolated world and one JavaScript task (`this` = the field):
 * the field is still in that frame's document, the frame's own page is https (or http on loopback) on one of `domains`
 * (the item's: a host or its subdomains), and it is a text field. A navigation or a frame that took over cannot come
 * between the check and the write: no other task runs in the frame meanwhile. `value` null checks only. A secret in a
 * field that is not type=password is shown as discs (`mask`), so a screenshot does not show it. Never returns the value.
 * A dropdown (<select>: a card's expiry month or year, a billing country) answers the check with its options, and
 * takes only the value of one of them (tavya picks which: src/autonomy/card-option.mjs), chosen with the events a
 * person's choice fires.
 */
export function WRITE_SECRET(domains, value, mask) {
  const el = this;
  if (!(el instanceof Element) || !el.isConnected || el.ownerDocument !== document) return { error: 'page_changed' };
  const host = location.hostname.toLowerCase().replace(/\.$/, '');
  const origin = location.origin;
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  if (location.protocol !== 'https:' && !(location.protocol === 'http:' && loopback)) return { error: 'insecure', origin: origin === 'null' ? location.protocol : origin };
  const matches = domains.some((domain) => {
    const d = String(domain).toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    return !!d && (host === d || host.endsWith(`.${d}`));
  });
  if (!matches) return { error: 'origin', origin };
  if (el instanceof HTMLSelectElement) {
    if (el.disabled) return { error: 'not_text', origin };
    const options = Array.from(el.options).slice(0, 1000);
    if (value === null) return { origin, options: options.map((o) => ({ value: o.value, text: (o.label || o.text).trim(), ...(o.disabled ? { disabled: true } : {}) })) };
    const option = options.find((o) => o.value === value && !o.disabled);
    if (!option) return { error: 'no_option', origin };
    el.focus();
    option.selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { origin, chosen: true };
  }
  const input = el instanceof HTMLInputElement && ['text', 'password', 'email', 'tel', 'url', 'search', 'number'].includes(el.type);
  if (!input && !(el instanceof HTMLTextAreaElement)) return { error: 'not_text', origin };
  if (el.disabled || el.readOnly) return { error: 'not_text', origin };
  const password = input && el.type === 'password';
  if (value === null) return { origin, password };
  el.focus();
  Object.getOwnPropertyDescriptor((input ? HTMLInputElement : HTMLTextAreaElement).prototype, 'value').set.call(el, value);
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  const masked = mask && !password;
  if (masked) el.style.setProperty('-webkit-text-security', 'disc', 'important');
  return { origin, password, ...(masked ? { masked: true } : {}) };
}

/**
 * WRITE_SECRET on a node of the last snapshot (a ref): its answer, or `page_changed` when the node or its frame is gone.
 * `only` (some characters of a PIN, one box or dropdown each): the field alone is guarded, a dropdown's choice too.
 */
export async function writeSecret(tabId, ref, domains, value, mask, only = false) {
  let written;
  try { written = await callOn(tabId, ref, WRITE_SECRET, [domains, value, mask]); }
  catch { return { error: 'page_changed' }; }
  // A secret stays masked while it is on the page, whatever the page's own Show password does (lib/keep-masked.js).
  if (mask && typeof value === 'string' && written && !written.error && (only || !written.chosen))
    await callOn(tabId, ref, KEEP_MASKED, [value, only]).catch(() => undefined);
  return written;
}

// ── where a press lands ──────────────────────────────────────────────────
// A click presses where a person would: on the part of the element the window shows, and only once the page's own hit
// test says that point is the element's (or its label's). A page often hides a native control and shows something
// else for it: Gmail's create-filter checkboxes are 1×1 px inputs 9,743 px off the left edge, each shown as its
// <label>. Pressed at the input's own centre, the press fell outside the window, on <html>, and Gmail closed its panel
// as for any press outside it (tavya-error c088491cb43daf3e). So a hidden control is pressed through its label, and a
// point something else covers (a banner, a dialog's backdrop) or no point at all is never pressed: the action says
// what is in the way instead, as Playwright's actionability checks do.

/**
 * Runs in the node's frame's isolated world (`this` the node): the point of its frame's viewport to press it at
 * `{x, y, via?}` (`via: 'label'`: its label stands for it), else `{covered}` (what the page's hit test found there
 * instead, with `x, y` of the first visible point) or `{hidden: true}` (no part of it is in view). `labels`: a control's
 * labels may stand for it (a click; never a hover or a drag). Each shown candidate is scrolled into view first, as a
 * person scrolls to it (its own scroll boxes too); a hidden stand-in never is (scrolling to it can shift the page).
 * Read through the prototypes, as DESCRIBE (a page cannot steer it).
 */
export function AIM(labels) {
  const el = this instanceof Element ? this : Reflect.get(Node.prototype, 'parentElement', this);
  if (!el) return { hidden: true };
  const doc = Reflect.get(Node.prototype, 'ownerDocument', el);
  const win = Reflect.get(Document.prototype, 'defaultView', doc);
  const root = Reflect.get(Document.prototype, 'documentElement', doc);
  const body = Reflect.get(Document.prototype, 'body', doc);
  // The shadow roots the element is in, by host: a closed one too (a page's script cannot reach it, but this can).
  const roots = new Map();
  for (let at = Node.prototype.getRootNode.call(el); at instanceof ShadowRoot;) {
    const host = Reflect.get(ShadowRoot.prototype, 'host', at);
    roots.set(host, at);
    at = Node.prototype.getRootNode.call(host);
  }
  // The slot that shows a host's light child in its shadow tree (a web component's words in its shadow <button>).
  const slotOf = (node, host) => {
    const root = Reflect.get(Element.prototype, 'shadowRoot', host) ?? roots.get(host);
    if (!root) return undefined;
    for (const slot of DocumentFragment.prototype.querySelectorAll.call(root, 'slot'))
      if (HTMLSlotElement.prototype.assignedNodes.call(slot).includes(node)) return slot;
    return undefined;
  };
  // Up the way a press's event goes (its composed path): a slotted node into its slot, a shadow root to its host.
  const parent = (node) => {
    const up = Reflect.get(Node.prototype, 'parentNode', node);
    if (up instanceof ShadowRoot) return Reflect.get(ShadowRoot.prototype, 'host', up);
    return (up instanceof Element && slotOf(node, up)) || up;
  };
  const inside = (node, of) => { for (let at = node; at; at = parent(at)) if (at === of) return true; return false; };
  const box = (e) => Element.prototype.getBoundingClientRect.call(e);
  // Shown: more than a pixel each way, and not hidden (a stand-in a page keeps for forms and screen readers is not).
  const shown = (e) => { const r = box(e); return r.width > 1 && r.height > 1 && win.getComputedStyle(e).visibility !== 'hidden'; };
  const point = (e) => {
    for (const r of Element.prototype.getClientRects.call(e)) {
      const left = Math.max(r.left, 0), right = Math.min(r.right, win.innerWidth), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, win.innerHeight);
      if (right - left >= 1 && bottom - top >= 1) return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }
    return undefined;
  };
  // The deepest element at a point: through open shadow roots, as the press itself goes.
  const hitAt = ({ x, y }) => {
    let hit = Document.prototype.elementFromPoint.call(doc, x, y);
    for (let depth = 0; hit && depth < 32; depth++) {
      const shadow = Reflect.get(Element.prototype, 'shadowRoot', hit);
      const inner = shadow && ShadowRoot.prototype.elementFromPoint.call(shadow, x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  // What a press there reaches: the candidate (or something in it, slotted words too), or an element it is part of (a
  // button its text is in, a host whose closed shadow it is in), but never just the page itself.
  const takes = (hit, e) => !!hit && (inside(hit, e) || (hit !== root && hit !== body && inside(e, hit)));
  const words = (e) => {
    const tag = Reflect.get(Element.prototype, 'tagName', e).toLowerCase();
    const said = (Element.prototype.getAttribute.call(e, 'aria-label') || (e instanceof HTMLElement ? Reflect.get(HTMLElement.prototype, 'innerText', e) : '') || '').replace(/\s+/g, ' ').trim();
    return `${tag}${said ? ` “${said.slice(0, 80)}”` : ''}`;
  };
  const labelled = [HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, HTMLButtonElement, HTMLMeterElement, HTMLOutputElement, HTMLProgressElement]
    .find((type) => el instanceof type);
  const own = labels && labelled ? [...(Reflect.get(labelled.prototype, 'labels', el) ?? [])].filter(shown) : [];
  const candidates = shown(el) ? [el, ...own] : [...own, el];
  let first;
  for (const candidate of candidates) {
    if (shown(candidate)) Element.prototype.scrollIntoView.call(candidate, { block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const at = point(candidate);
    if (!at) continue;
    const hit = hitAt(at);
    if (takes(hit, candidate)) return { ...at, ...(candidate === el ? {} : { via: 'label' }) };
    first ??= { ...at, covered: hit ? words(hit) : 'nothing' };
  }
  return first ?? { hidden: true };
}

/** How long a press waits for its element to come into view or out from under something (an animation, a page settling). */
const AIM_MS = 1500;

/**
 * Where to press a node on the tab's screen (§ Where a press lands): `{x, y, via?}` in the page's viewport, through the
 * frames it is in. `strict` (a click): only a point the page's hit test gives to it, waiting AIM_MS for one, else an
 * error saying what is in the way; otherwise (a hover, a drag) the point of its visible part, covered or not.
 */
export async function pointOf(tabId, ref, { strict = false } = {}) {
  const entry = state(tabId);
  const { frame, session } = refOf(ref);
  const owners = [];
  for (let at = session; at;) {
    const other = frameOfSession(entry, at);
    if (!other) throw new Error('That element’s frame is gone: take_snapshot again');
    owners.push({ node: (await send(tabId, 'DOM.getFrameOwner', { frameId: other.id }, other.parent)).backendNodeId, session: other.parent });
    at = other.parent;
  }
  for (const owner of [...owners].reverse()) await send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.node }, owner.session).catch(() => {});
  let aimed;
  for (const end = Date.now() + (strict ? AIM_MS : 0); ;) {
    aimed = await callOn(tabId, ref, AIM, [strict]);
    if ((aimed.x !== undefined && !aimed.covered) || Date.now() >= end) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (aimed.x === undefined) throw new Error('That element is not visible on the page (hidden, or outside the window): take_snapshot again');
  // Never pressed: what covers it would take the press (a banner's link, a dialog's backdrop that closes the dialog).
  if (strict && aimed.covered) throw Object.assign(new Error(`Not pressed: ${aimed.covered} is over it. Close or move that first (take_snapshot shows it).`), { covered: aimed.covered });
  // AIM's point is in its own frame's viewport. A frame of the same process inside the session's top document: add
  // where its <iframe>'s content box is (DOM's boxes are in that top document's viewport); each other site's frame on
  // the way up: its <iframe>'s, in its parent's.
  let { x, y } = aimed;
  const top = session ? frameOfSession(entry, session)?.id : entry.mainFrameId;
  if (frame && frame !== top) {
    const { backendNodeId } = await send(tabId, 'DOM.getFrameOwner', { frameId: frame }, session);
    const { model } = await send(tabId, 'DOM.getBoxModel', { backendNodeId }, session);
    x += model.content[0]; y += model.content[1];
  }
  for (const owner of owners) {
    const { model } = await send(tabId, 'DOM.getBoxModel', { backendNodeId: owner.node }, owner.session);
    x += model.content[0]; y += model.content[1];
  }
  return { x, y, ...(aimed.via ? { via: aimed.via } : {}) };
}

/**
 * A trusted click on the node (§ Where a press lands: scrolled into view, on its visible part or its label, never on
 * what covers it). Input goes to the page, which routes it to the frame under the point.
 */
export async function click(tabId, ref, clickCount = 1) {
  const { x, y } = await pointOf(tabId, ref, { strict: true });
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let i = 1; i <= clickCount; i++) {
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: i });
    // Held as a finger holds it: what the press set off (the blur of a card field in another site's frame, its check
    // and its message to the page) reaches the page before the click does, as it does for a person.
    await new Promise((resolve) => setTimeout(resolve, PRESS_MS));
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: i });
  }
}
/** How long a click holds the button down (a person's click lasts about 100 ms). */
const PRESS_MS = 80;

/** The mouse over the node's centre (a menu that opens on hover). */
export async function hover(tabId, ref) {
  const { x, y } = await pointOf(tabId, ref);
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
}

/**
 * Drag a node onto another, as a person's mouse does: pressed on the first, moved in steps, released on the second.
 * An HTML drag (draggable="true") is caught as Chrome starts it (Input.setInterceptDrags) and dropped with its own
 * data (dragenter, dragover, drop); a drag a page makes of mouse or pointer events (a sortable list, a board) gets
 * the moves themselves.
 */
export async function drag(tabId, from, to) {
  const entry = state(tabId);
  const a = await pointOf(tabId, from);
  const b = await pointOf(tabId, to);
  await send(tabId, 'Input.setInterceptDrags', { enabled: true }).catch(() => {});
  try {
    const intercepted = new Promise((resolve) => { entry.dragged = resolve; setTimeout(() => resolve(undefined), 600); });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 10; i++) {
      await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x + ((b.x - a.x) * i) / 10, y: a.y + ((b.y - a.y) * i) / 10, button: 'left', buttons: 1 });
    }
    const data = await intercepted;
    if (data) for (const type of ['dragEnter', 'dragOver', 'drop']) await send(tabId, 'Input.dispatchDragEvent', { type, x: b.x, y: b.y, data });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
    return { html: !!data };
  } finally {
    entry.dragged = undefined;
    await send(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
  }
}

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Space: [32, 'Space', ' '],
  Insert: [45, 'Insert'], Esc: [27, 'Escape'], ContextMenu: [93, 'ContextMenu'],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, [112 + i, `F${i + 1}`]])),
};
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** "Control+Shift+K" → {key, modifiers}. */
export function parseKey(combo) {
  const parts = String(combo).split('+').map((part) => part.trim()).filter(Boolean);
  const key = parts.pop() ?? '';
  const modifiers = parts.map((part) => ({ ctrl: 'Control', cmd: 'Meta', command: 'Meta', option: 'Alt' }[part.toLowerCase()] ?? part));
  for (const modifier of modifiers) if (!(modifier in MODIFIERS)) throw new Error(`Unknown modifier ${modifier}`);
  return { key, modifiers };
}

export async function press(tabId, combo) {
  const { key, modifiers } = parseKey(combo);
  const bits = modifiers.reduce((sum, modifier) => sum | MODIFIERS[modifier], 0);
  const named = KEYS[key];
  const single = !named && [...key].length === 1;
  if (!named && !single) throw new Error(`Unknown key ${key}`);
  const code = named ? named[1] : /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : '';
  const keyCode = named ? named[0] : key.toUpperCase().charCodeAt(0);
  const text = bits & (MODIFIERS.Control | MODIFIERS.Meta | MODIFIERS.Alt) ? undefined : named ? named[2] : key;
  const base = { key: named ? (key === 'Space' ? ' ' : key === 'Esc' ? 'Escape' : key) : key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: bits };
  await send(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Set a field (a ref): a select's option, a checkbox's state, else its text (selected and replaced, as typing does).
 *  Never "done" when nothing was set: what it did is read back, and an error says what the page kept instead. */
export async function fill(tabId, ref, value) {
  // A part of Chrome's own date or time field (its “Month” spinbutton is in the input's own shadow tree): the field itself.
  ref = (await nodeFrom(tabId, ref, function () {
    const root = Node.prototype.getRootNode.call(this);
    if (root instanceof ShadowRoot && root.host instanceof HTMLInputElement) return root.host;
    // A <label>: the field it names.
    return (this instanceof HTMLLabelElement && Reflect.get(HTMLLabelElement.prototype, 'control', this)) || this;
  }).catch(() => undefined)) ?? ref;
  const kind = await callOn(tabId, ref, function () {
    // instanceof, not tagName/nodeType: a <form>'s fields can shadow those (DESCRIBE).
    const el = this instanceof Element ? this : this.parentElement;
    if (el instanceof HTMLSelectElement) return 'select';
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return 'check';
    // Chrome's own pickers (a date, a time, a colour, a slider): no text to type, a value to set.
    if (el instanceof HTMLInputElement && /^(date|time|datetime-local|month|week|color|range)$/.test(el.type)) return 'value';
    if ((el instanceof HTMLInputElement && !/^(button|submit|reset|image|hidden|file)$/.test(el.type)) || el instanceof HTMLTextAreaElement
      || (el instanceof HTMLElement && Reflect.get(HTMLElement.prototype, 'isContentEditable', el))) return 'text';
    const role = (Element.prototype.getAttribute.call(el, 'role') ?? '').trim().toLowerCase();
    // A checkbox or switch a page makes of a <div> (aria-checked says its state).
    if (/^(checkbox|switch|radio|menuitemcheckbox|menuitemradio)$/.test(role)) return 'aria-check';
    // A dropdown a page makes (Google's sign-up Month and Gender): a combobox and the listbox it opens.
    const popup = (Element.prototype.getAttribute.call(el, 'aria-haspopup') ?? '').trim().toLowerCase();
    if (role === 'combobox' || role === 'listbox' || popup === 'listbox' || popup === 'true' || popup === 'menu') return 'dropdown';
    return 'none';
  });
  if (kind === 'none') {
    const tag = await callOn(tabId, ref, function () { const el = this instanceof Element ? this : this.parentElement; return el ? el.tagName.toLowerCase() : 'text'; });
    throw new Error(`That element takes no typed text (a <${tag}>): click it, or fill the field it belongs to (take_snapshot)`);
  }
  if (kind === 'value') {
    const set = await callOn(tabId, ref, function (wanted) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, wanted);
      if (this.value !== wanted) return false;
      this.dispatchEvent(new Event('input', { bubbles: true, composed: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, [String(value)]);
    if (!set) throw new Error(`“${value}” is not a value that field takes (a date is 2026-12-31, a time 14:30, a colour #ff0000)`);
    return;
  }
  if (kind === 'select') {
    const ok = await callOn(tabId, ref, function (wanted) {
      const option = [...this.options].find((o) => o.value === wanted || o.label.trim() === wanted || o.text.trim() === wanted);
      if (!option) return false;
      this.value = option.value;
      this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, [String(value)]);
    if (!ok) throw new Error(`No option “${value}”`);
    return;
  }
  if (kind === 'check' || kind === 'aria-check') {
    const want = /^(true|on|yes|1|checked)$/i.test(String(value));
    const now = () => callOn(tabId, ref, kind === 'check' ? function () { return this.checked; }
      : function () { return Element.prototype.getAttribute.call(this, 'aria-checked') === 'true'; });
    if ((await now()) === want) return;
    // Clicked as a person ticks it (§ Where a press lands: its label when the page hides the box itself).
    await click(tabId, ref);
    for (const end = Date.now() + SET_MS; (await now()) !== want && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
    if ((await now()) !== want) {
      throw new Error(`The click left it ${want ? 'still unticked' : 'still ticked'}: the page kept it as it was (take_snapshot${want ? '' : '; a radio button is unticked by choosing another'})`);
    }
    return;
  }
  if (kind === 'dropdown') return choose(tabId, ref, String(value));
  await send(tabId, 'DOM.focus', { backendNodeId: refOf(ref).node }, refOf(ref).session);
  await callOn(tabId, ref, function () {
    const el = this instanceof Element ? this : this.parentElement;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
    else { const range = document.createRange(); range.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(range); }
  });
  if (value === '') await press(tabId, 'Delete');
  else await send(tabId, 'Input.insertText', { text: String(value) });
  const kept = await callOn(tabId, ref, function () {
    const el = this instanceof Element ? this : this.parentElement;
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : Reflect.get(HTMLElement.prototype, 'innerText', el);
  });
  if (String(value) !== '' && !String(kept ?? '').trim()) throw new Error('The field is still empty: the page did not take the text (take_snapshot)');
}
/** How long a fill waits for the page to show what it set (a page that re-renders a box after its click). */
const SET_MS = 600;
/** How long a dropdown a page makes may take to show its options. */
const OPTIONS_MS = 2000;

/**
 * Runs in the dropdown's isolated world (`this` the combobox): its options shown now, in the listbox it controls or
 * owns (else anywhere in its document): `wanted` given, the one whose name (or data-value) is it, else null; without,
 * their names. Read through the prototypes, as DESCRIBE.
 */
export function OPTIONS(wanted) {
  const doc = Reflect.get(Node.prototype, 'ownerDocument', this);
  const win = Reflect.get(Document.prototype, 'defaultView', doc);
  const attr = (e, name) => Element.prototype.getAttribute.call(e, name);
  const ids = `${attr(this, 'aria-controls') ?? ''} ${attr(this, 'aria-owns') ?? ''}`.split(/\s+/).filter(Boolean);
  const scopes = ids.map((id) => Document.prototype.getElementById.call(doc, id)).filter(Boolean);
  if (!scopes.some((scope) => Element.prototype.querySelector.call(scope, '[role=option]'))) scopes.splice(0, scopes.length, doc);
  const shown = (e) => { const r = Element.prototype.getBoundingClientRect.call(e); return r.width > 0 && r.height > 0 && win.getComputedStyle(e).visibility !== 'hidden'; };
  const name = (e) => (attr(e, 'aria-label') || Reflect.get(HTMLElement.prototype, 'innerText', e) || '').replace(/\s+/g, ' ').trim();
  const options = scopes.flatMap((scope) => [...(scope instanceof Document ? Document.prototype.querySelectorAll : Element.prototype.querySelectorAll).call(scope, '[role=option]')])
    .filter((e) => e instanceof HTMLElement && shown(e));
  if (wanted === undefined) return options.map(name).filter(Boolean).slice(0, 30);
  const fold = (text) => text.toLowerCase();
  return options.find((e) => fold(name(e)) === fold(wanted)) ?? options.find((e) => attr(e, 'data-value') === wanted) ?? null;
}

/** Choose `value` in a dropdown a page makes, as a person does: open it (unless open), click the option, read it back. */
async function choose(tabId, ref, value) {
  let option = await nodeFrom(tabId, ref, OPTIONS, [value]);
  if (!option) {
    await click(tabId, ref);
    for (const end = Date.now() + OPTIONS_MS; !option && Date.now() < end;) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      option = await nodeFrom(tabId, ref, OPTIONS, [value]);
    }
  }
  if (!option) {
    const names = await callOn(tabId, ref, OPTIONS).catch(() => []);
    await press(tabId, 'Escape').catch(() => {});
    throw new Error(names.length ? `No option “${value}” (it has ${names.join(', ')})` : 'Clicking it showed no options to choose from: take_snapshot');
  }
  const name = await callOn(tabId, option, function () {
    return (Element.prototype.getAttribute.call(this, 'aria-label') || Reflect.get(HTMLElement.prototype, 'innerText', this) || '').replace(/\s+/g, ' ').trim();
  });
  await click(tabId, option);
  // Shown as chosen: the option says it is selected, or the dropdown's own text (or value) now names it.
  const selected = () => callOn(tabId, option, function () { return Element.prototype.getAttribute.call(this, 'aria-selected') === 'true'; }).catch(() => false);
  const named = () => callOn(tabId, ref, function (wanted) {
    const value = this instanceof HTMLInputElement ? Reflect.get(HTMLInputElement.prototype, 'value', this) : '';
    const text = this instanceof HTMLElement ? Reflect.get(HTMLElement.prototype, 'innerText', this) : '';
    return `${Element.prototype.getAttribute.call(this, 'aria-label') ?? ''} ${text} ${value}`.replace(/\s+/g, ' ').toLowerCase().includes(wanted.toLowerCase());
  }, [name]).catch(() => false);
  const shows = async () => (await selected()) || (await named());
  for (const end = Date.now() + SET_MS; !(await shows()) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
  if (!(await shows())) throw new Error(`Clicked the option “${name}”, but the dropdown does not show it: take_snapshot`);
}

// ── files (upload_file) ───────────────────────────────────────────────────
// The page-side functions are lib/page-files.js's: tavya's cloud browser answers its pickers with the same ones.
export { ARM_PICKER, DROP_FILES, FILE_INPUT_OF, FILES_OF, SET_FILES };

/** Call `fn` on a node (a ref) in its frame's isolated world; the node it returns, as a ref of the same frame, or undefined. */
export async function nodeFrom(tabId, ref, fn, args = []) {
  const { node, frame, session } = refOf(ref);
  const contextId = await isolated(tabId, frame, session);
  const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: node, executionContextId: contextId }, session);
  const result = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })), returnByValue: false }, session);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'the page refused');
  if (!result.result?.objectId || result.result.subtype !== 'node') return undefined;
  const { node: found } = await send(tabId, 'DOM.describeNode', { objectId: result.result.objectId }, session);
  return { node: found.backendNodeId, ...(frame ? { frame } : {}), ...(session ? { session } : {}) };
}

/** The file input behind a node of the last snapshot (FILE_INPUT_OF), as a ref, or undefined. */
export const fileInputOf = (tabId, ref) => nodeFrom(tabId, ref, FILE_INPUT_OF);

/**
 * Call a page-files function `fn(made, …rest)` on a node (a ref) with `files`, made into Files in the page (withFiles):
 * in its frame's isolated world, or (`main`) its own world. Files the agent sent travel as data ({name, type, data});
 * files on this computer ({path}: a large upload tavya's browser on a person's computer received first) are given by
 * path to a file input of that same world, as DOM.setFileInputFiles gives a person's choice, and the function gets that
 * input (FILES_OF reads its Files): Chrome reads them from disk as the page reads them, so their bytes never pass
 * through this process, the protocol or the page's memory. Its result by value, or (`main`) as a remote object.
 */
async function callWithFiles(tabId, ref, fn, files, rest = [], { main = false } = {}) {
  const { node, frame, session } = refOf(ref);
  const contextId = main ? undefined : await isolated(tabId, frame, session);
  const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: node, ...(contextId ? { executionContextId: contextId } : {}) }, session);
  let given = { value: files };
  if (files.some((file) => file.path)) {
    if (!files.every((file) => file.path)) throw new Error('files on this computer and files sent as data cannot go together');
    // A detached input of the node's own document in the same world: the page never sees it.
    const scratch = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: false,
      functionDeclaration: 'function () { const doc = this.ownerDocument || document; const input = doc.createElement("input"); input.type = "file"; input.multiple = true; return input; }' }, session);
    if (scratch.exceptionDetails || !scratch.result?.objectId) throw new Error('the page refused');
    await send(tabId, 'DOM.setFileInputFiles', { files: files.map((file) => file.path), objectId: scratch.result.objectId }, session);
    given = { objectId: scratch.result.objectId };
  }
  const result = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: withFiles(fn),
    arguments: [given, ...rest.map((value) => ({ value }))], returnByValue: !main, awaitPromise: !main }, session);
  if (main) return result.exceptionDetails || !result.result?.objectId ? undefined : { objectId: result.result.objectId, session };
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'the page refused');
  return result.result.value;
}

/** Set the files of a file input (a ref): {count, accept, multiple} or {error}. */
export const setFiles = (tabId, ref, files) => callWithFiles(tabId, ref, SET_FILES, files);

/** Drop the files on a node (a ref): {took, count}. */
export const dropFiles = (tabId, ref, files) => callWithFiles(tabId, ref, DROP_FILES, files);

/** Arm showOpenFilePicker in the node's own window for `ms` (ARM_PICKER): the remote object to read with pickerUsed. */
export async function armPicker(tabId, ref, files, ms) {
  // Its frame's own (main) world, where the page's showOpenFilePicker lives.
  return callWithFiles(tabId, ref, ARM_PICKER, files, [ms], { main: true });
}

/** What the page did with an armed picker: {used, error}; `disarm` puts its own function back now. */
export async function pickerUsed(tabId, armed, disarm = false) {
  if (!armed) return { used: false };
  const result = await send(tabId, 'Runtime.callFunctionOn', { objectId: armed.objectId, returnByValue: true, arguments: [{ value: disarm }],
    functionDeclaration: 'function (disarm) { if (disarm) this.restore?.(); return { used: this.used, done: this.done, error: this.error }; }' }, armed.session).catch(() => undefined);
  return result?.result?.value ?? { used: false };
}

/**
 * evaluate_script: the agent's function, in the page's own (main) world of its top frame, called with the elements
 * `refs` (of that frame) and with a user gesture, as chrome-devtools-mcp does; its JSON-able result, awaited for at
 * most `ms`. The page's CSP has no say (no eval in the page: a function declaration through the debugger).
 */
export async function script(tabId, fn, refs = [], ms = 10_000) {
  const objects = [];
  for (const ref of refs) {
    const { node, session } = refOf(ref);
    if (session || ref.frame) throw new Error('an element in another frame: a script gets only elements of the page itself');
    const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId: node });
    objects.push({ objectId: object.objectId });
  }
  const { result: global } = await send(tabId, 'Runtime.evaluate', { expression: 'globalThis' });
  const call = send(tabId, 'Runtime.callFunctionOn', { objectId: global.objectId, functionDeclaration: fn, arguments: objects,
    returnByValue: true, awaitPromise: true, userGesture: true });
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ late: true }), ms); });
  const out = await Promise.race([call, late]).finally(() => clearTimeout(timer));
  if (out.late) return { late: true };
  if (out.exceptionDetails) return { error: String(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? 'it threw').slice(0, 2000) };
  return { value: out.result?.value, type: out.result?.type };
}

/** A blob: or data: address a frame's page made (a file it built itself), read in that frame: {data: base64, type}. */
export async function readBlob(tabId, url, where = {}) {
  return evaluate(tabId, `(async () => {
    const blob = await (await fetch(${JSON.stringify(String(url))})).blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { data: btoa(binary), type: blob.type };
  })()`, where);
}

/** How long a screenshot waits for Chrome to paint the page (a locked or sleeping screen may paint nothing). */
const PAINT_MS = 15_000;

/**
 * A PNG of the page as its window shows it (§ A focused window: one screencast frame, which comes whether or not the
 * tab is the one its window shows, and never brings it forward). `fullPage`: the whole page, laid out for a moment
 * at its full height (as Page.captureScreenshot's captureBeyondViewport does). Base64.
 */
export async function screenshot(tabId, fullPage) {
  const entry = state(tabId);
  // Shown to its person live (viewing): the tab is its window's own then, so Chrome's picture of it comes, and the
  // live view's screencast stays theirs.
  if (entry.viewers) {
    const shot = await Promise.race([send(tabId, 'Page.captureScreenshot', { format: 'png', ...(fullPage ? { captureBeyondViewport: true } : {}) }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('The page is not being painted (the screen may be locked or off).')), PAINT_MS))]);
    return shot.data;
  }
  let tall = 0;
  if (fullPage) {
    const metrics = await send(tabId, 'Page.getLayoutMetrics');
    const size = metrics.cssContentSize ?? metrics.contentSize;
    tall = Math.max(1, Math.min(Math.ceil(size.height), 16000));
    await send(tabId, 'Emulation.setDeviceMetricsOverride', { width: Math.max(1, Math.min(Math.ceil(size.width), 4000)), height: tall, deviceScaleFactor: 0, mobile: false });
  }
  let waiter;
  try {
    const painted = new Promise((resolve, reject) => {
      // A full page: the first frame painted at its full height. One painted before the resize is passed over, also
      // when its metadata already gives the new size: the picture's own height (its PNG header) says.
      waiter = (frame) => { if (!tall || pngHeight(frame.data) >= tall - 1) resolve(frame.data); };
      entry.frameWaiters.push(waiter);
      setTimeout(() => reject(new Error('The page is not being painted (the screen may be locked or off).')), PAINT_MS);
    });
    if (entry.casting++ === 0) await send(tabId, 'Page.startScreencast', { format: 'png' });
    return await painted;
  } finally {
    entry.frameWaiters = entry.frameWaiters.filter((one) => one !== waiter);
    if (--entry.casting === 0) await send(tabId, 'Page.stopScreencast').catch(() => {});
    if (tall) await send(tabId, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
  }
}

/** Its person is watching the tab live (Show tab's live view, which streams it with a screencast of its own and shows
 *  the tab in its window): `on` when a view starts, off when it ends. */
export function viewing(tabId, on) {
  const entry = state(tabId);
  entry.viewers = Math.max(0, entry.viewers + (on ? 1 : -1));
}

/** The height of a base64 PNG, from its IHDR (bytes 20-23); 0 if it is none. */
function pngHeight(data) {
  try {
    const head = atob(String(data).slice(0, 44));
    return head.slice(1, 4) === 'PNG' ? ((head.charCodeAt(20) << 24) | (head.charCodeAt(21) << 16) | (head.charCodeAt(22) << 8) | head.charCodeAt(23)) >>> 0 : 0;
  } catch { return 0; }
}

/** A screencast frame of the tab (Page.screencastFrame): to the screenshots waiting for one, and acknowledged (only
 *  a screenshot's own: a live view's frames are paced by the live view). */
export function screencastFrame(tabId, params) {
  const entry = state(tabId);
  if (!entry.casting) return;
  void send(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
  for (const waiter of entry.frameWaiters) waiter(params);
}

// ── what followed a click ─────────────────────────────────────────────────
// A click answers what it did, never just "done": whether it reached the element (or what it landed on instead, an
// overlay over it), and what followed within a moment: a navigation, a new tab, a download, a request, a change on the
// page. Nothing at all says so, so an agent never presses a Pay button twice blind (admin-docs #12).
/** How long a click is watched for something to follow (it answers as soon as something does). */
export const FOLLOW_MS = 2000;
/** Requests that follow any page by themselves (pictures, fonts, beacons): not what a click did. */
const PASSIVE = new Set(['Image', 'Media', 'Font', 'Stylesheet', 'Manifest', 'TextTrack', 'Ping', 'CSPViolationReport', 'Preflight', 'Prefetch']);

/**
 * Runs in a frame's isolated world, `this` the clicked node (or a document: a frame watched around it): what reaches
 * and follows, until stop(). A press is the browser's own (isTrusted); the page's styling of the pressed element (its
 * class and style, and its ancestors') is not a change. Through the prototypes, as DESCRIBE (a page cannot steer it).
 */
export function WATCH() {
  const node = this instanceof Document ? null : this;
  const doc = node ? Node.prototype.getRootNode.call(node, { composed: true }) : this;
  const win = Reflect.get(Document.prototype, 'defaultView', doc);
  // A press on one of its labels reaches it too (§ Where a press lands: a control the page hides is pressed there).
  const labelled = node && [HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, HTMLButtonElement, HTMLMeterElement, HTMLOutputElement, HTMLProgressElement]
    .find((type) => node instanceof type);
  const labels = labelled ? [...(Reflect.get(labelled.prototype, 'labels', node) ?? [])] : [];
  const near = new Set();
  for (let at = node; at;) { near.add(at); at = Reflect.get(Node.prototype, 'parentNode', at) ?? (at instanceof ShadowRoot ? at.host : null); }
  const seen = { presses: 0, reached: false, landed: '', added: 0, removed: 0, text: 0, attributes: 0, fields: 0 };
  const words = (e) => {
    const el = e instanceof Element ? e : Reflect.get(Node.prototype, 'parentElement', e);
    if (!el) return '';
    const tag = Reflect.get(Element.prototype, 'tagName', el).toLowerCase();
    const said = (Element.prototype.getAttribute.call(el, 'aria-label') || (el instanceof HTMLElement ? Reflect.get(HTMLElement.prototype, 'innerText', el) : '') || '').replace(/\s+/g, ' ').trim();
    return `${tag}${said ? ` “${said.slice(0, 80)}”` : ''}`;
  };
  const press = (event) => {
    if (!event.isTrusted) return;
    seen.presses++;
    const path = event.composedPath();
    if (node && (path.includes(node) || labels.some((label) => path.includes(label)))) seen.reached = true;
    else if (!seen.landed) seen.landed = words(path[0]);
  };
  const field = () => { seen.fields++; };
  const listeners = [['mousedown', press], ['click', press], ['input', field], ['change', field]];
  for (const [type, fn] of listeners) win.addEventListener(type, fn, true);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') { seen.added += record.addedNodes.length; seen.removed += record.removedNodes.length; }
      else if (record.type === 'characterData') seen.text++;
      else if (!(near.has(record.target) && (record.attributeName === 'class' || record.attributeName === 'style'))) seen.attributes++;
    }
  });
  observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true });
  const editable = (el) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
    || (el instanceof HTMLElement && Reflect.get(HTMLElement.prototype, 'isContentEditable', el));
  return {
    read() {
      const active = Reflect.get(Document.prototype, 'activeElement', Reflect.get(Node.prototype, 'ownerDocument', node ?? doc) ?? doc);
      return { ...seen, focused: !!node && !!active && (active === node || Node.prototype.contains.call(node, active)) && editable(active) };
    },
    stop() { observer.disconnect(); for (const [type, fn] of listeners) win.removeEventListener(type, fn, true); },
  };
}

/** Arm WATCH in a frame (`ref` the node; `where` {frame, session} a document instead): its handle, or undefined. */
async function armIn(tabId, ref, where) {
  try {
    const { node, frame, session } = ref ? refOf(ref) : { frame: where.frame, session: where.session };
    const contextId = await isolated(tabId, frame, session);
    const target = ref
      ? (await send(tabId, 'DOM.resolveNode', { backendNodeId: node, executionContextId: contextId }, session)).object
      : (await send(tabId, 'Runtime.evaluate', { expression: 'document', contextId }, session)).result;
    const armed = await send(tabId, 'Runtime.callFunctionOn', { objectId: target.objectId, functionDeclaration: WATCH.toString(), returnByValue: false }, session);
    return armed.exceptionDetails || !armed.result?.objectId ? undefined : { objectId: armed.result.objectId, session };
  } catch { return undefined; }
}

/** Call a method of an armed WATCH: its value, or undefined (its frame went: it navigated). */
async function onArmed(tabId, armed, method) {
  if (!armed) return undefined;
  const out = await send(tabId, 'Runtime.callFunctionOn', { objectId: armed.objectId, returnByValue: true,
    functionDeclaration: `function () { return this.${method}(); }` }, armed.session).catch(() => undefined);
  return out && !out.exceptionDetails ? out.result?.value : undefined;
}

/** Watch what follows a click on `ref` (before it is pressed): its frame and the page's, the tab's events, its requests. */
export async function watch(tabId, ref) {
  const entry = state(tabId);
  const { session, frame } = refOf(ref);
  const sessions = [undefined, ...[...entry.children.values()].map((child) => child.session)];
  entry.watch = { navigated: '', requests: [], opened: entry.openedAt, notes: entry.notes.length, downloads: entry.downloads.length };
  // Requests of every frame of the page (their own processes too), heard only while it is watched.
  await Promise.all(sessions.map((at) => send(tabId, 'Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, at).catch(() => {})));
  const own = await armIn(tabId, ref);
  const page = session || frame ? await armIn(tabId, undefined, {}) : undefined;
  return { own, page, sessions };
}

/** A CDP event of a tab being watched (commands.js onEvent): a navigation of the page, a request of any of its frames. */
export function watched(tabId, method, params, session) {
  const seen = tabs.get(tabId)?.watch;
  if (!seen) return;
  const main = state(tabId).mainFrameId;
  if (session && method !== 'Network.requestWillBeSent') return;
  if ((method === 'Page.frameNavigated' && !params.frame?.parentId) || (method === 'Page.navigatedWithinDocument' && params.frameId === main)) seen.navigated = params.frame?.url ?? params.url ?? '';
  else if (method === 'Page.frameStartedLoading' && params.frameId === main) seen.navigated ||= 'loading';
  else if (method === 'Network.requestWillBeSent' && !PASSIVE.has(params.type) && seen.requests.length < 50) {
    let where = '';
    try { const url = new URL(params.request?.url ?? ''); if (!/^https?:$/.test(url.protocol)) return; where = `${url.host}${url.pathname}`; } catch { return; }
    seen.requests.push(`${params.request.method ?? 'GET'} ${where.slice(0, 160)}`);
  }
}

/**
 * What followed the click watch() armed, waiting up to `ms` for something to: {reached, landed?, after} where `after`
 * holds only what happened ({navigated, opened, download, chooser, requests, changed, fields, focused}): empty, nothing
 * did. `reached` false: no press reached the element (`landed`: what it fell on instead, when that is known).
 */
export async function followed(tabId, watching, ms = FOLLOW_MS) {
  const entry = state(tabId);
  const seen = entry.watch;
  const read = async () => {
    const own = await onArmed(tabId, watching.own, 'read');
    const page = await onArmed(tabId, watching.page, 'read');
    const sum = (key) => (own?.[key] ?? 0) + (page?.[key] ?? 0);
    const changed = Object.fromEntries(['added', 'removed', 'text', 'attributes'].map((key) => [key, sum(key)]).filter(([, n]) => n > 0));
    const after = {
      ...(seen.navigated ? { navigated: seen.navigated } : {}),
      ...(entry.openedAt !== seen.opened || entry.opening > 0 ? { opened: true } : {}),
      ...(entry.downloads.length > seen.downloads || entry.capturing > 0 ? { download: true } : {}),
      ...(entry.notes.length > seen.notes ? { chooser: true } : {}),
      ...(seen.requests.length ? { requests: [...new Set(seen.requests)].slice(0, 5) } : {}),
      ...(Object.keys(changed).length ? { changed } : {}),
      ...(sum('fields') ? { fields: sum('fields') } : {}),
      ...(own?.focused ? { focused: true } : {}),
    };
    return { own, page, after };
  };
  let now;
  try {
    for (const end = Date.now() + ms; ;) {
      now = await read();
      if (Object.keys(now.after).length || Date.now() >= end) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    entry.watch = undefined;
    await Promise.all([onArmed(tabId, watching.own, 'stop'), onArmed(tabId, watching.page, 'stop')]);
    for (const armed of [watching.own, watching.page]) if (armed) void send(tabId, 'Runtime.releaseObject', { objectId: armed.objectId }, armed.session).catch(() => {});
    await Promise.all(watching.sessions.map((at) => send(tabId, 'Network.disable', {}, at).catch(() => {})));
  }
  // Its frame gone (it navigated away, or was replaced): the press did its work. Else it reached the element, or not.
  const reached = !now.own || now.own.reached;
  const landed = now.own?.landed || now.page?.landed || '';
  return { reached, ...(!reached && landed ? { landed } : {}), after: now.after };
}
