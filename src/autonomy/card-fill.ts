import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { World } from '../world/types.js';
import { ADVANCE_WAIT_MS, FOCUSED_ELEMENT, MASK_FIELD, fillViaCdp, type FillField } from './fill.js';

/** Billing fields a checkout may ask for alongside the card itself (no state or region yet). */
export const BILLING_FIELDS = ['line1', 'city', 'postalCode', 'country'] as const;
export type BillingField = (typeof BILLING_FIELDS)[number];

export interface CardFillDetails {
  number: string;
  cvc: string;
  expMonth: number;
  expYear: number;
  billing?: Partial<Record<BillingField, string>>;
}

export type CardFillSelectors = {
  number: string;
  cvc: string;
  expiry?: string;
  expMonth?: string;
  expYear?: string;
} & Partial<Record<BillingField, string>>;

/** What a fill reports: the verified checkout origin, and whether the number and CVC were masked once typed. */
export interface CardFillResult { origin: string; masked: boolean }

/**
 * The year as a separate expiry-year field takes it: two digits where the field
 * says so (maxlength 2 or 3, or a YY placeholder), else four. Google Payments'
 * YY box has maxlength=2, so typing 2030 there left "20", an expired card
 * (#1456). Same rule as `yearFor` in REMOTE_CARD_FILL below.
 */
export function yearFor(year: number, field: FillField): string {
  const max = Number(field.attributes.maxlength);
  const twoDigits = (max >= 1 && max <= 3) || /^\s*(yy|aa|jj)\s*$/i.test(field.attributes.placeholder ?? '');
  return twoDigits ? String(year).slice(-2) : String(year);
}

/**
 * The year for a separate expiry-year field of a person's browser, where tavya
 * sees the field's name, not its attributes: `digits` when the agent says (2
 * or 4), else two when its name asks for two (YY, AA, JJ), else four.
 */
export function yearForName(year: number, name: string | undefined, digits?: number): string {
  const two = digits === 2 || (digits !== 4 && /(^|[^a-z])(yy|aa|jj)([^a-z]|$)/i.test(name ?? '') && !/(yyyy|aaaa|jjjj)/i.test(name ?? ''));
  return two ? String(year).slice(-2) : String(year);
}

/**
 * Fill a card into the host browser this task's agent launched (a local
 * world), field by field through fillViaCdp: every field's page origin is
 * checked in the same step that writes it (AU-38), so this path never types
 * into a frame. `@tab` advances only when the checkout did not already move
 * focus on by itself, and the number and CVC are masked once written.
 */
export async function fillCardViaCdp(args: {
  cdpUrl: string;
  domain: string;
  selectors: CardFillSelectors;
  details: CardFillDetails;
  advanceWaitMs?: number;
}): Promise<CardFillResult> {
  const { selectors, details } = args;
  const month = String(details.expMonth).padStart(2, '0');
  const steps: Array<{ selector: string; text: (field: FillField) => string; mask?: boolean }> = [
    { selector: selectors.number, text: () => details.number, mask: true },
    ...(selectors.expiry
      ? [{ selector: selectors.expiry, text: () => `${month}/${String(details.expYear).slice(-2)}` }]
      : [{ selector: selectors.expMonth!, text: () => month }, { selector: selectors.expYear!, text: (field: FillField) => yearFor(details.expYear, field) }]),
    { selector: selectors.cvc, text: () => details.cvc, mask: true },
    // Billing fields, where the card carries one and the form asks.
    ...BILLING_FIELDS.flatMap((name) => selectors[name] && details.billing?.[name]
      ? [{ selector: selectors[name]!, text: () => details.billing![name]! }] : []),
  ];
  let origin = '';
  let previous: number | undefined;
  let masked = true;
  for (const step of steps) {
    const filled = await fillViaCdp({ cdpUrl: args.cdpUrl, selector: step.selector, expectDomains: [args.domain],
      resolveText: step.text, previous, describe: true, mask: step.mask, advanceWaitMs: args.advanceWaitMs });
    origin = filled.origin;
    previous = filled.field;
    if (step.mask && !filled.masked) masked = false;
  }
  return { origin, masked };
}

/**
 * Fill a card inside a container/remote world's own loopback browser.
 *
 * The card number, CVC, expiry and billing address travel on STDIN; only
 * non-secret routing config (CDP endpoint, expected domain, field selectors) goes
 * in the environment. The environment is NOT a safe channel for these:
 *  - `ContainerWorld.exec` turns `opts.env` into `-e KEY=VALUE` argv entries for
 *    `docker exec`, so the full PAN and CVC appeared in the HOST's process argv,
 *    readable by any local user via `ps` / `/proc/<pid>/cmdline`;
 *  - inside any world, a co-resident process (the agent itself, same uid) can read
 *    `/proc/<pid>/environ` of the helper for its whole lifetime.
 * This is the same stdin channel `world-fill.ts` uses for passwords, and the
 * container/E2B/Daytona providers all implement `ExecOptions.input`.
 */
export async function fillCardInWorld(world: World, args: {
  cdpUrl: string;
  domain: string;
  selectors: CardFillSelectors;
  details: CardFillDetails;
}): Promise<CardFillResult> {
  const result = await world.exec('node', ['--input-type=module', '-e', REMOTE_CARD_FILL], {
    timeoutMs: 30_000,
    input: JSON.stringify({
      number: args.details.number,
      cvc: args.details.cvc,
      month: String(args.details.expMonth).padStart(2, '0'),
      year: String(args.details.expYear),
      billing: args.details.billing ?? {},
    }),
    env: {
      KARMAX_CARD_CDP: args.cdpUrl,
      KARMAX_CARD_DOMAIN: args.domain,
      KARMAX_CARD_SELECTORS: JSON.stringify(args.selectors),
      KARMAX_CARD_ADVANCE_WAIT_MS: String(ADVANCE_WAIT_MS),
    },
  });
  if (result.code !== 0) throw new Error(`secure card fill failed in the task world: ${result.stderr.trim().slice(0, 500)}`);
  let value: any;
  try { value = JSON.parse(result.stdout); } catch { throw new Error('secure card fill returned an invalid result'); }
  if (typeof value?.origin !== 'string') throw new Error('secure card fill did not verify a browser origin');
  return { origin: value.origin, masked: value.masked === true };
}

/** browser-secrets.mjs, carried inside the helper: it needs no file of its own in the world. */
const BROWSER_SECRETS_MODULE = `data:text/javascript;base64,${fs.readFileSync(fileURLToPath(new URL('./browser-secrets.mjs', import.meta.url))).toString('base64')}`;

// Self-contained because a remote World does not have Karmax's source tree.
// Values beginning with @ are focus controls: @focused types into the field the
// browser tool already focused (including a cross-origin iframe); @tab advances
// once before typing, which covers common hosted checkout field sequences —
// unless the checkout already moved focus on by itself once the previous field
// was complete (Google Payments, Stripe- and Adyen-style forms do), which it
// follows through same- and cross-origin frames (#1456). The number and CVC are
// masked once typed, so a screenshot or snapshot of the form does not show them.
const REMOTE_CARD_FILL = String.raw`
const card = await new Promise((resolve, reject) => {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { buf += d; });
  process.stdin.on('end', () => resolve(buf));
  process.stdin.on('error', reject);
}).then(text => {
  // NEVER let a raw JSON parse error escape this process. V8 quotes a fragment of
  // the offending input in SyntaxError.message ("Unexpected token 'b',
  // \"ber\":\"4242\"... is not valid JSON") and prints the whole offending source
  // besides — and fillCardInWorld splices this process's stderr into the error it
  // throws, which karmax logs and shows in the UI. Stdin can arrive truncated or
  // partial (E2B streams sendStdin, Daytona uploads a file), so that fragment is
  // real PAN/CVC digits. The replacement message is fixed and input-independent.
  try { return JSON.parse(text || '{}'); }
  catch { throw new Error('card details on stdin were not valid JSON'); }
});
if (!card.number || !card.cvc) throw new Error('card details were not delivered on stdin');
const cdp = new URL(process.env.KARMAX_CARD_CDP);
const loopback = ['127.0.0.1', 'localhost', '[::1]'];
if (cdp.protocol !== 'http:' || !loopback.includes(cdp.hostname))
  throw new Error('CDP endpoint must be loopback inside the task world');
const pages = await fetch(new URL('/json/list', cdp)).then(r => {
  if (!r.ok) throw new Error('browser target discovery failed');
  return r.json();
});
const expected = process.env.KARMAX_CARD_DOMAIN.toLowerCase();
const merchant = host => host === expected || host.endsWith('.' + expected);
// The checkout need not be the first tab; pick it the way host-side cdp.ts
// pickPage does. Its live origin is still verified below.
const page = pages.find(p => {
  if (p.type !== 'page' || !p.webSocketDebuggerUrl) return false;
  try { return merchant(new URL(p.url).hostname.toLowerCase()); } catch { return false; }
});
if (!page) throw new Error('no browser page for the reserved merchant');
// Discovery can name any socket; the card may only go to this world's browser.
const socket = new URL(page.webSocketDebuggerUrl);
if (socket.protocol !== 'ws:' || !loopback.includes(socket.hostname))
  throw new Error('browser page target must be a loopback websocket');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', () => reject(new Error('browser websocket failed')), { once: true });
});
let seq = 0;
const pending = new Map();
// Out-of-process frames (cross-site iframes such as a payment provider's) are
// separate targets; auto-attach gives each a session on this socket, keyed here
// by its frame id, so the field holding focus can be found inside them.
const frames = new Map();
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
ws.addEventListener('message', event => {
  const msg = JSON.parse(String(event.data));
  if (msg.method === 'Target.attachedToTarget' && msg.params.targetInfo.type === 'iframe') {
    frames.set(msg.params.targetInfo.targetId, msg.params.sessionId);
    call('Target.setAutoAttach', AUTO_ATTACH, msg.params.sessionId).catch(() => {});
  }
  if (msg.method === 'Target.detachedFromTarget')
    for (const [frame, session] of frames) if (session === msg.params.sessionId) frames.delete(frame);
  if (!msg.id) return;
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  if (msg.error) waiter.reject(new Error(msg.error.message));
  else waiter.resolve(msg.result);
});
const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const originResult = await call('Runtime.evaluate', { expression: 'location.origin', returnByValue: true });
const origin = originResult?.result?.value;
if (!merchant(new URL(origin).hostname.toLowerCase())) throw new Error('checkout origin does not match reserved merchant');
const selectors = JSON.parse(process.env.KARMAX_CARD_SELECTORS);
const advanceWaitMs = Number(process.env.KARMAX_CARD_ADVANCE_WAIT_MS) || 400;
await call('Target.setAutoAttach', AUTO_ATTACH);
const mainFrame = (await call('Page.getFrameTree'))?.frameTree?.frame?.id;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const attributeMap = flat => {
  const out = {};
  for (let i = 0; i + 1 < (flat || []).length; i += 2) out[String(flat[i]).toLowerCase()] = String(flat[i + 1]);
  return out;
};
// The field holding keyboard focus, followed into the frame that has it: an
// isolated world per frame (the page cannot redefine what it reads), that
// frame's own session when it runs out of process. Null when nothing has focus.
const focusedField = async (session = undefined, frameId = mainFrame, depth = 0) => {
  const world = await call('Page.createIsolatedWorld', { frameId, worldName: 'karmax-card' }, session);
  const objectId = (await call('Runtime.evaluate', { contextId: world.executionContextId,
    expression: ${JSON.stringify(FOCUSED_ELEMENT)} }, session))?.result?.objectId;
  if (!objectId) return null;
  const node = (await call('DOM.describeNode', { objectId }, session)).node;
  if (node.nodeName === 'IFRAME' || node.nodeName === 'FRAME') {
    if (!node.frameId || depth > 8) return null;
    // A frame that has just appeared may not be attached yet.
    for (let tries = 0; !frames.has(node.frameId) && tries < 20; tries++) {
      const inProcess = await call('Page.createIsolatedWorld', { frameId: node.frameId, worldName: 'karmax-card' }, session).then(() => true, () => false);
      if (inProcess) return focusedField(session, node.frameId, depth + 1);
      await sleep(50);
    }
    return frames.has(node.frameId) ? focusedField(frames.get(node.frameId), node.frameId, depth + 1) : null;
  }
  return { session, node: node.backendNodeId, key: (session || '') + ':' + node.backendNodeId, attributes: attributeMap(node.attributes) };
};
// Same rule as yearFor in card-fill.ts: two digits where the field says so.
const yearFor = (year, attributes) => {
  const max = Number(attributes.maxlength);
  const twoDigits = (max >= 1 && max <= 3) || /^\s*(yy|aa|jj)\s*$/i.test(attributes.placeholder || '');
  return twoDigits ? year.slice(-2) : year;
};
let last = null;
// Where focus rests once the checkout has had its chance to move it on from the
// field typed last, by itself or after its next render.
const settled = async () => {
  const deadline = Date.now() + advanceWaitMs;
  for (;;) {
    const now = await focusedField();
    if (!now || now.key !== last.key || Date.now() >= deadline) return now;
    await sleep(25);
  }
};
const focus = async selector => {
  if (selector === '@tab') {
    const now = last ? await settled() : null;
    if (!last || (now && now.key === last.key)) {
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab' });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' });
    }
  } else if (selector !== '@focused') {
    const result = await call('Runtime.evaluate', {
      expression: '(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return false; el.focus(); return true; })()',
      returnByValue: true,
    });
    if (result?.result?.value !== true) throw new Error('checkout field selector did not match');
  }
  const field = await focusedField();
  if (!field) throw new Error('no checkout field has focus');
  return field;
};
const type = async (selector, text) => {
  const field = await focus(selector);
  await call('Input.insertText', { text: typeof text === 'function' ? text(field.attributes) : text });
  last = field;
  return field;
};
// The browser's tool launcher redacts the number from every answer, told before it is typed.
await import(${JSON.stringify(BROWSER_SECRETS_MODULE)}).then((secrets) => secrets.registerBrowserSecrets(cdp.port, [card.number, card.cvc]), () => 0);
const typed = [await type(selectors.number, card.number)];
if (selectors.expiry) await type(selectors.expiry, card.month + '/' + card.year.slice(-2));
else {
  await type(selectors.expMonth, card.month);
  await type(selectors.expYear, attributes => yearFor(card.year, attributes));
}
typed.push(await type(selectors.cvc, card.cvc));
const billing = card.billing || {};
for (const field of ['line1', 'city', 'postalCode', 'country'])
  if (selectors[field] && billing[field]) await type(selectors[field], billing[field]);
let masked = true;
for (const field of typed) {
  try {
    const { object } = await call('DOM.resolveNode', { backendNodeId: field.node }, field.session);
    await call('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: ${JSON.stringify(MASK_FIELD)} }, field.session);
  } catch { masked = false; }
}
ws.close();
process.stdout.write(JSON.stringify({ origin, masked }));
`;
