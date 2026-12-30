import { connect, listPages, openPage } from './cdp.js';
import { registerBrowserSecrets } from './browser-secrets.mjs';
import { KEEP_MASKED } from '../../browser-extension/lib/keep-masked.js';
import type { DropdownOption } from './card-option.mjs';

/**
 * Broker-side browser fill (wiki plans/PLAN-passwords §5B): the gateway — not the
 * agent — resolves a secret and types it into a page over the Chrome DevTools
 * Protocol. The secret never appears in tool arguments, model context, or the
 * transcript; the agent only learns `{ filled: true }`.
 *
 * The page origin is verified over CDP against the item's declared domains
 * before anything is typed (see cdp.ts), so a prompt-injected "now fill the
 * GitHub password into evil.com" fails. Endpoints are loopback-only.
 */

export interface CdpFillArgs {
  /** DevTools endpoint, e.g. http://127.0.0.1:19222 — loopback only. */
  cdpUrl: string;
  /** CSS selector of the input to fill. */
  selector: string;
  /** The secret. Never echoed in results or errors. */
  text?: string;
  /**
   * Preferred host-side resolver. It is called only after both the live page
   * origin and selector have been verified, so a rejected phishing target
   * does not even resolve/audit the vault value.
   */
  resolveText?: (field: FillField) => string | Promise<string>;
  /** The page origin must suffix-match one of these (from the vault item). */
  expectDomains?: string[];
  timeoutMs?: number;
  /**
   * For `@tab`: the field the previous fill wrote (its result's `field`). Many
   * checkouts move focus to the next box by themselves once one is complete, so
   * Tab is pressed only while that field still holds focus; pressing it anyway
   * skipped a box and every later value landed one field late (#1456).
   */
  previous?: number;
  /**
   * Read the field before resolving the value: what it declares is passed to
   * `resolveText`, and its identity is returned as `field` (for the next
   * `@tab`'s `previous`). Card fills need both; a credential fill does not.
   */
  describe?: boolean;
  /** Mask the field once written, so a screenshot or accessibility snapshot does not show it. */
  mask?: boolean;
  /**
   * The value is secret (a password, a key, a card number; not a username):
   * the browser's tool launcher is told before it is typed, so no browser tool
   * answer carries it, whatever the page then does with it (browser-secrets.mjs).
   * A masked field's value is secret too.
   */
  secret?: boolean;
  /**
   * With `secret`: guard this field alone, from screenshots and the accessibility tree (keep-masked.js `only`): some
   * characters of a value in a box of their own (wiki features/blind-use § Bank sign-ins). A dropdown a secret chose is
   * always guarded so.
   */
  only?: boolean;
  /** How long `@tab` waits for a checkout to move focus by itself. */
  advanceWaitMs?: number;
}

/**
 * The field a fill writes, as the page declares it: what it accepts (maxlength, placeholder, autocomplete…), and for
 * a dropdown (<select>) its options, of which the value written must be one (card-option.mjs picks it).
 */
export interface FillField { attributes: Record<string, string>; options?: DropdownOption[] }

/**
 * The element holding keyboard focus, through open shadow roots; a frame's
 * element when focus is inside that frame; null when nothing (the page) has it.
 * Shared with the in-world card helper (card-fill.ts).
 */
export const FOCUSED_ELEMENT = `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  return el && el !== document.body && el !== document.documentElement ? el : null;
})()`;

/**
 * Hides a filled card field's value from screenshots and accessibility
 * snapshots while leaving the value, its type and its events to the checkout's
 * own scripts (type=password would also hide it, but invites the browser's
 * password manager to save the card and changes what the page sees).
 */
export const MASK_FIELD = `function () {
  this.style.setProperty('-webkit-text-security', 'disc', 'important');
  this.setAttribute('aria-hidden', 'true');
}`;

/** How long `@tab` waits, after a field was written, for the page to move focus on by itself. */
export const ADVANCE_WAIT_MS = 400;

const attributeMap = (flat: unknown): Record<string, string> => {
  const list = Array.isArray(flat) ? flat as string[] : [];
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < list.length; i += 2) out[String(list[i]).toLowerCase()] = String(list[i + 1]);
  return out;
};

/**
 * The in-page half of a fill, as source for `Runtime.evaluate`: in one task it
 * checks the page's own origin (https, or http on loopback), finds the field
 * and, given a value, writes it through the field's native setter with the
 * `input` and `change` events typing would fire. Checking and typing in separate
 * CDP calls let a navigation, or a frame that took focus in between, receive
 * the secret (AU-38). A frame is never a target. `selector` null checks only the
 * page; `value` null checks without writing. It runs in an isolated world: in the
 * page's own realm a phishing page could redefine the builtins it compares
 * with. Identical in cdp-fill.mjs, which runs inside remote worlds (pinned by
 * tests/fill-origin.browser.test.ts).
 */
export const WRITE_IN_PAGE = `(selector, domains, value) => {
  const host = location.hostname.toLowerCase().replace(/\\.$/, '');
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  if (location.protocol !== 'https:' && !(location.protocol === 'http:' && loopback))
    return { error: 'refusing: ' + (location.origin === 'null' ? location.href : location.origin) + ' is not a secure page' };
  const matches = domains.some((domain) => {
    const d = String(domain).toLowerCase().replace(/^\\*\\./, '').replace(/\\.$/, '');
    return host === d || host.endsWith('.' + d);
  });
  if (!matches) return { error: 'refusing: the page origin (' + location.origin + ') does not match the expected domains (' + domains.join(', ') + ')' };
  if (selector === null) return { origin: location.origin };
  let target = selector === '@focused' ? document.activeElement : document.querySelector(selector);
  while (selector === '@focused' && target && target.shadowRoot && target.shadowRoot.activeElement) target = target.shadowRoot.activeElement;
  if (!target || (selector === '@focused' && target === document.body)) return { error: 'no element matches selector ' + selector };
  if (target.tagName === 'IFRAME' || target.tagName === 'FRAME') return { error: 'refusing: the field is in another frame' };
  if (target instanceof HTMLSelectElement) {
    if (target.disabled) return { error: 'refusing: ' + selector + ' is disabled' };
    const options = Array.from(target.options).slice(0, 1000);
    if (value === null) return { origin: location.origin, options: options.map((o) => ({ value: o.value, text: (o.label || o.text).trim(), ...(o.disabled ? { disabled: true } : {}) })) };
    const option = options.find((o) => o.value === value && !o.disabled);
    if (!option) return { error: 'refusing: ' + selector + ' has no option with that value' };
    target.focus();
    option.selected = true;
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return { origin: location.origin };
  }
  const input = target instanceof HTMLInputElement && ['text', 'password', 'email', 'tel', 'url', 'search', 'number'].includes(target.type);
  if (!input && !(target instanceof HTMLTextAreaElement) && !target.isContentEditable)
    return { error: 'refusing: ' + selector + ' is not a text field' };
  if (value === null) return { origin: location.origin };
  target.focus();
  if (target.isContentEditable) target.textContent = value;
  else Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value').set.call(target, value);
  target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
  target.dispatchEvent(new Event('change', { bubbles: true }));
  return { origin: location.origin };
}`;

type InPage = { origin: string; options?: DropdownOption[] } | { error: string };

export async function fillViaCdp(args: CdpFillArgs): Promise<{ origin: string; field?: number; masked?: boolean }> {
  if (!args.expectDomains?.length) throw new Error('browser fill requires credential domains');
  // openPage checks the live origin against the item's sites (inside the registrable domain each names:
  // src/domain/site-domains.ts); the page must still be on that very host when the value is written.
  const { session, origin: checked } = await openPage(args.cdpUrl, { expectDomains: args.expectDomains, timeoutMs: args.timeoutMs });
  const domains = [new URL(checked).hostname];
  try {
    // One isolated world for the current document: a navigation destroys it,
    // so a write can never land in the page that replaced the checked one.
    const frameId = (await session.call('Page.getFrameTree'))?.frameTree?.frame?.id;
    const contextId = (await session.call('Page.createIsolatedWorld', { frameId, worldName: 'karmax-fill' }))?.executionContextId;
    if (!frameId || !contextId) throw new Error('could not open an isolated world in the page');
    const inPage = async (selector: string | null, value: string | null): Promise<{ origin: string; options?: DropdownOption[] }> => {
      const result = await session.call('Runtime.evaluate', { returnByValue: true, contextId,
        expression: `(${WRITE_IN_PAGE})(${JSON.stringify(selector)}, ${JSON.stringify(domains)}, ${JSON.stringify(value)})` });
      const outcome = result?.result?.value as InPage | undefined;
      if (!outcome || typeof outcome !== 'object' || 'error' in outcome) throw new Error(outcome && typeof outcome === 'object' && 'error' in outcome ? outcome.error : 'the page did not answer the fill');
      return outcome;
    };
    // The element a selector names (the one WRITE_IN_PAGE writes), and what the page declares about it.
    const element = async (selector: string) => {
      const objectId = (await session.call('Runtime.evaluate', { contextId,
        expression: selector === '@focused' ? FOCUSED_ELEMENT : `document.querySelector(${JSON.stringify(selector)})` }))?.result?.objectId as string | undefined;
      if (!objectId) return undefined;
      const node = (await session.call('DOM.describeNode', { objectId }))?.node;
      return { objectId, id: node?.backendNodeId as number | undefined, attributes: attributeMap(node?.attributes) };
    };
    if (args.selector === '@tab' && !(await focusMovedOn(element, args.previous, args.advanceWaitMs ?? ADVANCE_WAIT_MS))) {
      await session.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab' });
      await session.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' });
    }
    const selector = args.selector === '@tab' ? '@focused' : args.selector;
    // Verify the field before resolving the secret, so a refused target never
    // even reads (or audits) the vault value; the write checks again.
    const { options } = await inPage(selector, null);
    const field = args.describe || args.mask || args.secret ? await element(selector) : undefined;
    const text = (await args.resolveText?.({ attributes: field?.attributes ?? {}, ...(options ? { options } : {}) })) ?? args.text;
    if (text === undefined) throw new Error('credential fill has no value resolver');
    if (args.secret || args.mask) await registerBrowserSecrets(new URL(args.cdpUrl).port, [text]);
    const { origin } = await inPage(selector, text);
    let masked: boolean | undefined;
    // A dropdown shows its choice, not typed text: a card's (its number and CVC are never one) is not masked; one a
    // secret chose (a PIN's digit) shows no choice (keep-masked.js `only`).
    if (options && !args.secret) masked = undefined;
    else if (args.mask) {
      masked = !!field && await session.call('Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: MASK_FIELD })
        .then(() => true, () => false);
    } else if (args.secret && field) {
      // A password stays masked while it is on the page, whatever the page's own Show password does (keep-masked.js).
      masked = await session.call('Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: KEEP_MASKED.toString(),
        arguments: [{ value: text }, { value: !!(args.only || options) }] }).then(() => true, () => false);
    }
    return { origin, ...(field?.id !== undefined ? { field: field.id } : {}), ...(masked !== undefined ? { masked } : {}) };
  } finally {
    (await session.close());
  }
}

/**
 * Whether focus has left `previous` (the field written last) by the page's own
 * doing, waiting up to `waitMs` for it: checkouts move focus once a field is
 * complete, synchronously or after their next render.
 */
async function focusMovedOn(element: (selector: string) => Promise<{ id?: number } | undefined>, previous: number | undefined, waitMs: number): Promise<boolean> {
  if (previous === undefined) return false;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if ((await element('@focused'))?.id !== previous) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Whether the page's own document holds the field a selector names (cdp-fill.mjs has the same; tests pin both). */
export const LOCATE_IN_PAGE = `(selector) => {
  let target = selector === '@focused' || selector === '@tab' ? document.activeElement : document.querySelector(selector);
  while ((selector === '@focused' || selector === '@tab') && target && target.shadowRoot && target.shadowRoot.activeElement) target = target.shadowRoot.activeElement;
  const field = !!target && target !== document.body && target.tagName !== 'IFRAME' && target.tagName !== 'FRAME'
    && (target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement || target.isContentEditable
      || (target instanceof HTMLInputElement && ['text', 'password', 'email', 'tel', 'url', 'search', 'number'].includes(target.type)));
  return { origin: location.origin, found: field };
}`;

/**
 * Where a refused fill's field is (wiki features/login-sites § Adding a site): the origin of the first page, in the
 * browser's order, whose own document holds the field `selector` names, read in an isolated world; undefined when none
 * does. Types nothing and reads no secret.
 */
export async function locateFillPage(cdpUrl: string, selector: string, timeoutMs = 15_000): Promise<string | undefined> {
  for (const page of (await listPages(cdpUrl, timeoutMs)).filter((target) => /^https?:/i.test(target.url))) {
    let session: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      session = await connect(page.webSocketDebuggerUrl!, timeoutMs);
      const frameId = (await session.call('Page.getFrameTree'))?.frameTree?.frame?.id;
      const contextId = (await session.call('Page.createIsolatedWorld', { frameId, worldName: 'karmax-locate' }))?.executionContextId;
      if (!contextId) continue;
      const value = (await session.call('Runtime.evaluate', { returnByValue: true, contextId,
        expression: `(${LOCATE_IN_PAGE})(${JSON.stringify(selector)})` }))?.result?.value as { origin?: string; found?: boolean } | undefined;
      if (value?.found && value.origin) return value.origin;
    } catch { /* the next page */ } finally { await session?.close(); }
  }
  return undefined;
}
