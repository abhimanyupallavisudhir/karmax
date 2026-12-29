/**
 * A secret tavya typed into a page stays masked there (wiki features/browser-secret-redaction § Masked fields).
 *
 * fill_credential never gives the agent the value, but the agent sees the page: one click on the site's own
 * "Show password" turned the field into text, and the next screenshot showed the password (#1764). So, right after the
 * value is written, this guard runs in tavya's isolated world of the page (`this` = the field, `value` the secret; it
 * is called with Function.prototype.toString, so it references nothing outside itself):
 *
 * - a password field stays `type=password`: a page that switches it to text (a Show password toggle) is switched
 *   back before the next frame is painted (a MutationObserver runs before rendering, and so does a check on every
 *   animation frame, for a value set with no change to the document);
 * - any other field that comes to hold the value (a text twin the toggle shows, a field the page swaps in) is masked
 *   the same way: an input becomes `type=password`, a textarea or editable element is drawn as discs
 *   (`-webkit-text-security`);
 * - a page that keeps undoing it (more than MAX_UNDONE times for one field) gets that field cleared instead;
 * - the page's root element carries `data-tavya-filled` until the page navigates, so the agent's script tool is
 *   refused there (chrome-cdp-launcher.mjs § Scripts on a page holding a fill; the extension remembers its own fills).
 *
 * The page's own scripts still read and submit the value as typed. The guard stops watching once no field holds the
 * value for a second (signed in, or cleared), and a navigation ends it. What it does not cover: a page that copies the
 * value into ordinary text, and screenshots of another frame. Every screenshot of the field itself shows discs, from
 * any tool: the browser paints it masked.
 *
 * `only` (a character of a PIN or memorable word typed into a box of its own, or a dropdown a secret chose; wiki
 * features/blind-use § Bank sign-ins): one character is in far too many fields to look for, so only the filled field is
 * guarded, and so that the accessibility tree (an agent's snapshot) does not read it either: an input becomes
 * `type=password` (read as •), a dropdown shows no choice (its text transparent) and leaves the tree (`aria-hidden`,
 * after losing focus, which Chrome would otherwise keep it in for), a textarea or editable element is drawn as discs
 * and leaves the tree.
 *
 * Shared by tavya's fills: the agent's own browser (src/autonomy/fill.ts, and cdp-fill.mjs in a cloud computer, where
 * it is shipped beside it as keep-masked.mjs) and the person's (driver.js, the extension and tavya's browser on their
 * computer).
 */
export function KEEP_MASKED(value, only) {
  const field = this;
  if (typeof value !== 'string' || !value || !(field instanceof Element)) return { guarded: false };
  const isSelect = (el) => el instanceof HTMLSelectElement;
  const doc = field.ownerDocument;
  const MARK = 'data-tavya-filled';
  const MAX_UNDONE = 20;
  const wasPassword = field instanceof HTMLInputElement && field.type === 'password';
  const undone = new WeakMap();
  const isInput = (el) => el instanceof HTMLInputElement;
  const isControl = (el) => isInput(el) || el instanceof HTMLTextAreaElement;
  const held = (el) => {
    // A dropdown holds its choice while it is on the page.
    if (isSelect(el)) return el.selectedIndex >= 0;
    const text = isControl(el) ? el.value : el.isContentEditable ? el.textContent : '';
    return typeof text === 'string' && text.includes(value);
  };
  const clear = (el) => {
    if (isSelect(el)) el.selectedIndex = -1;
    else if (isControl(el)) Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, '');
    else el.textContent = '';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  // An input becomes (or stays) a password field, except the filled field when it was a plain text field to begin with
  // (an API key's box): that one, and a textarea or editable element, is drawn as discs.
  const important = (el, property, value) => el.style.getPropertyValue(property) === value && el.style.getPropertyPriority(property) === 'important';
  const masked = (el) => only
    ? (isSelect(el) ? important(el, 'color', 'transparent') && el.getAttribute('aria-hidden') === 'true'
      : isInput(el) ? el.type === 'password' : important(el, '-webkit-text-security', 'disc') && el.getAttribute('aria-hidden') === 'true')
    : (isInput(el) && (el !== field || wasPassword) ? el.type === 'password' : important(el, '-webkit-text-security', 'disc'));
  const mask = (el) => {
    if (only && isSelect(el)) el.style.setProperty('color', 'transparent', 'important');
    else if (isInput(el) && (only || el !== field || wasPassword)) { el.type = 'password'; return; }
    else el.style.setProperty('-webkit-text-security', 'disc', 'important');
    if (only) {
      // Chrome keeps a focused element in the accessibility tree whatever aria-hidden says.
      if (el.ownerDocument.activeElement === el || el.matches(':focus-within')) el.blur();
      el.setAttribute('aria-hidden', 'true');
    }
  };
  const roots = new Set([doc]);
  const root = field.getRootNode();
  if (root !== doc && root instanceof ShadowRoot) roots.add(root);
  const candidates = () => {
    const out = new Set([field]);
    if (only) return out;
    for (const at of roots) for (const el of at.querySelectorAll('input, textarea, [contenteditable]')) out.add(el);
    return out;
  };
  const IDLE_MS = 1000;
  let observer;
  let stopped = false;
  let lastHeld = performance.now();
  const check = () => {
    if (doc.documentElement && !doc.documentElement.hasAttribute(MARK)) doc.documentElement.setAttribute(MARK, '');
    let holding = 0;
    for (const el of candidates()) {
      if (!el.isConnected || !held(el)) continue;
      holding++;
      if (masked(el)) continue;
      const times = (undone.get(el) ?? 0) + 1;
      undone.set(el, times);
      // The first masking of a field is not the page undoing it.
      if (times > MAX_UNDONE + 1) clear(el);
      else mask(el);
    }
    // Nothing has held it for a while: signed in, or cleared (a field swapped out and back in comes back sooner).
    // The root keeps its mark until the page navigates.
    if (holding) lastHeld = performance.now();
    else if (performance.now() - lastHeld > IDLE_MS) { observer?.disconnect(); stopped = true; }
  };
  // Before every frame is painted too: a page can set a field's value with no change to the document at all.
  const frame = () => { if (stopped) return; check(); if (!stopped) requestAnimationFrame(frame); };
  check();
  requestAnimationFrame(frame);
  observer = new MutationObserver(check);
  const watch = { subtree: true, childList: true, attributes: true, attributeFilter: ['type', 'style', 'class', 'hidden', 'aria-hidden', MARK],
    characterData: field.isContentEditable === true };
  for (const at of roots) observer.observe(at === doc ? doc.documentElement : at, watch);
  return { guarded: true };
}
