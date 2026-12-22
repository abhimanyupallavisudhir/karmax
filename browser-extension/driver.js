// The Chrome DevTools Protocol, through chrome.debugger, for the tabs an agent
// drives (wiki features/browser-extension § Mechanism). Only ever called with a
// tab the extension opened for a task: background.js checks that first.

/**
 * How CDP reaches a tab: `chrome.debugger` in the extension; in tavya's browser on a person's computer
 * (src/relay/local-browser.mjs), the relay's own pipe to that Chrome. Same calls, same tab ids.
 */
let debuggerApi;
export function useDebugger(api) { debuggerApi = api; }
const debuggerOf = () => debuggerApi ?? chrome.debugger;

export const send = (tabId, method, params = {}) => debuggerOf().sendCommand({ tabId }, method, params);

/** Per tab, in memory (a restarted service worker rebuilds it on the next command): frames, uids, console, waiters. */
export const tabs = new Map();
export function state(tabId) {
  let entry = tabs.get(tabId);
  if (!entry) tabs.set(tabId, entry = { attached: false, mainFrameId: '', uids: new Map(), frames: new Map(), console: [], notes: [], loading: false, waiters: [], openWaiters: [] });
  return entry;
}

// ── secrets typed into the page (fill_credential) ─────────────────────────
// Per tab, in memory only (never chrome.storage): the elements a vault value was
// written into and a SHA-256 of each value, so snapshots and the words a card or
// the log would show mask it. Forgotten when the tab navigates, is detached or closes.

const digest = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** A value written into `backendNodeId`: masked from now on, until the page navigates. */
export async function remember(tabId, backendNodeId, value) {
  const entry = state(tabId);
  entry.secrets ??= { nodes: new Set(), hashes: new Set(), lengths: new Set() };
  entry.secrets.nodes.add(backendNodeId);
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
  // A file input opens no dialog on the person's screen: upload_file sets files instead.
  await send(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
  // Every document request of the page pauses here first, so a blocked site never loads in it.
  await send(tabId, 'Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
  entry.mainFrameId = (await send(tabId, 'Page.getFrameTree')).frameTree.frame.id;
  return entry;
}

export async function detach(tabId) {
  const entry = tabs.get(tabId);
  if (entry) { entry.attached = false; entry.secrets = undefined; for (const waiter of entry.waiters.splice(0)) waiter(); }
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

/** An isolated world (its own JavaScript, the page's DOM) in a frame (default the page's): page scripts cannot change what tavya reads there. */
async function isolated(tabId, frameId) {
  const entry = state(tabId);
  return (await send(tabId, 'Page.createIsolatedWorld', { frameId: frameId ?? entry.mainFrameId, worldName: 'tavya', grantUniveralAccess: false })).executionContextId;
}

/** Call `fn` on a DOM node (by backend id) in the isolated world of its own frame (as the last snapshot found it); its result by value. */
export async function callOn(tabId, backendNodeId, fn, args = []) {
  const contextId = await isolated(tabId, state(tabId).frames.get(backendNodeId));
  const { object } = await send(tabId, 'DOM.resolveNode', { backendNodeId, executionContextId: contextId });
  const result = await send(tabId, 'Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'the page refused');
  return result.result.value;
}

/** Evaluate an expression in the isolated world. */
export async function evaluate(tabId, expression) {
  const contextId = await isolated(tabId);
  const result = await send(tabId, 'Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'the page refused');
  return result.result.value;
}

/** The focused element's backend node id, or undefined. */
export async function activeNode(tabId) {
  const contextId = await isolated(tabId);
  const result = await send(tabId, 'Runtime.evaluate', { expression: 'document.activeElement', contextId });
  if (!result.result?.objectId) return undefined;
  return (await send(tabId, 'DOM.describeNode', { objectId: result.result.objectId })).node.backendNodeId;
}

/**
 * What an action would land on, for classify.js (runs in the isolated world, as `this` = the node).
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
  const words = (e) => (attr(e, 'aria-label') || read(e, HTMLElement, 'innerText') || (input(e, 'type') !== 'password' && input(e, 'value')) || attr(e, 'title') || attr(e, 'alt') || '').replace(/\s+/g, ' ').trim();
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

/** The accessibility tree as text: one line per node, with the uids actions take. Passwords, card numbers and filled vault values never appear.
 * Frames in the page's own process (its own site's) are read too, under their iframe; another site's frame is a separate
 * process the tab's debugger does not reach, so it shows as an iframe with nothing in it. */
export async function snapshot(tabId) {
  const entry = state(tabId);
  const { frameTree } = await send(tabId, 'Page.getFrameTree');
  // Each frame's own tree: the page's, then its frames' (an unreachable one is left out).
  const trees = new Map();
  const read = async (frame) => {
    const { nodes } = await send(tabId, 'Accessibility.getFullAXTree', frame.parentId ? { frameId: frame.id } : {});
    return nodes;
  };
  const main = await read(frameTree.frame);
  const children = [];
  const collect = (tree) => { for (const child of tree.childFrames ?? []) { children.push(child.frame); collect(child); } };
  collect(frameTree);
  for (const frame of children.slice(0, 20)) {
    try {
      const nodes = await read(frame);
      const owner = (await send(tabId, 'DOM.getFrameOwner', { frameId: frame.id })).backendNodeId;
      if (nodes?.length && owner) trees.set(owner, { frameId: frame.id, nodes });
    } catch { /* another site's frame (its own process), or gone */ }
  }
  const masked = async (nodes) => {
    // Masked fields: what the person's password manager or they typed stays theirs, and what tavya filled from the vault.
    const out = new Set();
    for (const node of nodes) {
      if (node.ignored || !node.backendDOMNodeId) continue;
      if (entry.secrets?.nodes.has(node.backendDOMNodeId)) { out.add(node.nodeId); continue; }
      if (!node.value?.value || !['textbox', 'searchbox', 'combobox'].includes(node.role?.value)) continue;
      const described = await send(tabId, 'DOM.describeNode', { backendNodeId: node.backendDOMNodeId }).catch(() => undefined);
      const attributes = described?.node?.attributes ?? [];
      const attr = (name) => { const i = attributes.indexOf(name); return i >= 0 ? attributes[i + 1] : undefined; };
      if (attr('type') === 'password' || /^cc-(number|csc|exp)/.test(attr('autocomplete') ?? '')) out.add(node.nodeId);
    }
    return out;
  };
  entry.uids = new Map();
  entry.frames = new Map();
  const lines = [];
  const clip = (text) => { const value = String(text).replace(/\s+/g, ' ').trim(); return value.length > 160 ? `${value.slice(0, 159)}…` : value; };
  let next = 0;
  const walkTree = async (nodes, frameId, depth) => {
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const root = nodes.find((node) => !node.parentId) ?? nodes[0];
    const hidden = await masked(nodes);
    const walk = async (node, depth, parentName) => {
      if (!node || lines.length > 4000) return;
      const role = node.role?.value ?? '';
      let name = node.name?.value ?? '';
      const kids = (node.childIds ?? []).map((id) => byId.get(id));
      const frame = node.backendDOMNodeId ? trees.get(node.backendDOMNodeId) : undefined;
      const flat = !frame && (node.ignored || role === 'InlineTextBox' || ((role === 'generic' || role === 'none' || role === 'LineBreak') && !name)
        || (role === 'StaticText' && clip(name) === clip(parentName ?? '')));
      if (flat) { if (role !== 'InlineTextBox') for (const child of kids) await walk(child, depth, parentName); return; }
      if (name) name = await shown(tabId, name);
      const uid = String(++next);
      if (node.backendDOMNodeId) {
        entry.uids.set(uid, node.backendDOMNodeId);
        if (frameId) entry.frames.set(node.backendDOMNodeId, frameId);
      }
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
      if (frame) { trees.delete(node.backendDOMNodeId); await walkTree(frame.nodes, frame.frameId, depth + 1); }
    };
    await walk(root, depth, '');
  };
  await walkTree(main, undefined, 0);
  return lines.join('\n');
}

/**
 * Write a vault value into a text field, in its own frame's isolated world and one JavaScript task (`this` = the field):
 * the field is still in that frame's document, the frame's own page is https (or http on loopback) on one of `domains`
 * (the item's: a host or its subdomains), and it is a text field. A navigation or a frame that took over cannot come
 * between the check and the write: no other task runs in the frame meanwhile. `value` null checks only. A secret in a
 * field that is not type=password is shown as discs (`mask`), so a screenshot does not show it. Never returns the value.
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

/** WRITE_SECRET on a node of the last snapshot (by backend id): its answer, or `page_changed` when the node or its frame is gone. */
export async function writeSecret(tabId, backendNodeId, domains, value, mask) {
  try { return await callOn(tabId, backendNodeId, WRITE_SECRET, [domains, value, mask]); }
  catch { return { error: 'page_changed' }; }
}

/** A trusted click at the node's centre (scrolled into view first). */
export async function click(tabId, backendNodeId, clickCount = 1) {
  await send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
  const { quads } = await send(tabId, 'DOM.getContentQuads', { backendNodeId });
  if (!quads?.length) throw new Error('That element is not visible on the page');
  const q = quads[0];
  const x = (q[0] + q[2] + q[4] + q[6]) / 4, y = (q[1] + q[3] + q[5] + q[7]) / 4;
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let i = 1; i <= clickCount; i++) {
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: i });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: i });
  }
}

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Space: [32, 'Space', ' '],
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
  const code = named ? named[1] : /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : '';
  const keyCode = named ? named[0] : key.toUpperCase().charCodeAt(0);
  const text = bits & (MODIFIERS.Control | MODIFIERS.Meta | MODIFIERS.Alt) ? undefined : named ? named[2] : key;
  const base = { key: named ? (key === 'Space' ? ' ' : key) : key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: bits };
  await send(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
  await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Set a field: a select's option, a checkbox's state, else its text (selected and replaced, as typing does). */
export async function fill(tabId, backendNodeId, value) {
  const kind = await callOn(tabId, backendNodeId, function () {
    // instanceof, not tagName/nodeType: a <form>'s fields can shadow those (DESCRIBE).
    const el = this instanceof Element ? this : this.parentElement;
    if (el instanceof HTMLSelectElement) return 'select';
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return 'check';
    return 'text';
  });
  if (kind === 'select') {
    const ok = await callOn(tabId, backendNodeId, function (wanted) {
      const option = [...this.options].find((o) => o.value === wanted || o.label.trim() === wanted || o.text.trim() === wanted);
      if (!option) return false;
      this.value = option.value;
      this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, [String(value)]);
    if (!ok) throw new Error(`No option “${value}”`);
    return;
  }
  if (kind === 'check') {
    const checked = await callOn(tabId, backendNodeId, function () { return this.checked; });
    if (checked !== /^(true|on|yes|1|checked)$/i.test(String(value))) await click(tabId, backendNodeId);
    return;
  }
  await send(tabId, 'DOM.focus', { backendNodeId });
  await callOn(tabId, backendNodeId, function () {
    const el = this instanceof Element ? this : this.parentElement;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
    else { const range = document.createRange(); range.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(range); }
  });
  if (value === '') await press(tabId, 'Delete');
  else await send(tabId, 'Input.insertText', { text: String(value) });
}

/** Put a file into a file input (no dialog; the page sees an ordinary choice). */
export async function upload(tabId, backendNodeId, name, type, base64) {
  return callOn(tabId, backendNodeId, function (data, fileName, mime) {
    if (!(this instanceof HTMLInputElement) || this.type !== 'file') throw new Error('That element is not a file input');
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], fileName, { type: mime || 'application/octet-stream' }));
    this.files = transfer.files;
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return this.files.length;
  }, [base64, name, type]);
}

export async function screenshot(tabId, fullPage) {
  const params = { format: 'png' };
  if (fullPage) {
    const metrics = await send(tabId, 'Page.getLayoutMetrics');
    const size = metrics.cssContentSize ?? metrics.contentSize;
    Object.assign(params, { captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.min(size.width, 4000), height: Math.min(size.height, 16000), scale: 1 } });
  }
  return (await send(tabId, 'Page.captureScreenshot', params)).data;
}
