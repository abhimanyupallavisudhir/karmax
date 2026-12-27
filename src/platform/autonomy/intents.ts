/**
 * decide()'s intent step (wiki features/autonomy § decide()): an ask the person already agreed to stands for its next steps,
 * so one intent is one card. Moved here unchanged from #1597's browser code,
 * kv keys included:
 *
 * - checkout: a payment card's fields approved opens
 *   `person-browser:intent:<owner>:<task>:<site>:checkout` for 15 minutes; the
 *   click that commits it runs under it and closes it.
 * - an account flow (wiki features/time-limited-asks § One approval per flow): the person's own Allow of a
 *   step that changes account or security settings on a site (a verification dialog) opens
 *   `person-browser:intent:<owner>:<task>:<registrable site>:account`; this task's next such steps on that site
 *   run under it while each follows the last within 15 minutes, for an hour at most (#1519: each click of
 *   Google's verification dialog waited on its own card, and the SMS code lapsed meanwhile).
 * - a spend the person approved themselves (`resolvedBy user:<owner>`) for this
 *   task, on the same registrable site, asked within 2 hours, unused
 *   (`person-browser:spend-used:<id>`), covers one committing click when the
 *   page's totals all fit it (≤ amount + 10%, same currency).
 * - a spend whose card tavya typed into this task's checkout on that site
 *   itself (fill_payment_card in the person's browser,
 *   `person-browser:spend-filled:<id>`, within 15 minutes of the fill) covers
 *   it the same way, whoever approved it: the card on the page is that spend's,
 *   granted by whoever decides payments on it, and the totals still must fit.
 */
import { getDomain } from 'tldts';
import type { Store } from '../../store/db.js';

export const CHECKOUT_MS = 15 * 60_000;
export const SPEND_COVERS_MS = 2 * 60 * 60_000;
export const SPEND_MARGIN = 1.1;
export const intentKey = (owner: string, taskId: string, site: string, intent: 'checkout' | 'account') => `person-browser:intent:${owner}:${taskId}:${site}:${intent}`;
/** An account flow lasts while its steps follow each other within this… */
export const FLOW_GAP_MS = 15 * 60_000;
/** …and never longer than this from the Allow that opened it. */
export const FLOW_MAX_MS = 60 * 60_000;
export const spendUsedKey = (spendId: string) => `person-browser:spend-used:${spendId}`;
export const spendFilledKey = (spendId: string) => `person-browser:spend-filled:${spendId}`;

/** fill_payment_card typed this spend's card into a checkout of `site` for this task (its Pay may then go under it). */
export async function markSpendFilled(store: Pick<Store, 'kvSet'>, spendId: string, taskId: string, site: string): Promise<void> {
  await store.kvSet(spendFilledKey(spendId), JSON.stringify({ taskId, site: registrable(site), at: Date.now() }));
}

type IntentStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvCompareAndSet' | 'taskSpendRequests'>;

/** Open a checkout: its card fields were approved. */
export async function openCheckout(store: IntentStore, owner: string, taskId: string, site: string): Promise<void> {
  await store.kvSet(intentKey(owner, taskId, site, 'checkout'), JSON.stringify({ at: Date.now() }));
}

/** Open an account flow on `site` for this task: the person allowed one of its steps themselves. */
export async function openAccountFlow(store: IntentStore, owner: string, taskId: string, site: string, now = Date.now()): Promise<void> {
  const here = registrable(site) || site;
  await store.kvSet(intentKey(owner, taskId, here, 'account'), JSON.stringify({ opened: now, at: now }));
}

/**
 * Is this account or security step on `site` the next of a flow the person allowed (openAccountFlow)?
 * Within FLOW_GAP_MS of its last step and FLOW_MAX_MS of its Allow: yes, and it becomes the flow's last step.
 */
export async function approvedAccountFlow(store: IntentStore, owner: string, taskId: string, site: string, now = Date.now()): Promise<{} | undefined> {
  const key = intentKey(owner, taskId, registrable(site) || site, 'account');
  const raw = await store.kvGet(key);
  if (!raw) return undefined;
  let flow: { opened?: unknown; at?: unknown };
  try { flow = JSON.parse(raw); } catch { return undefined; }
  const opened = Number(flow.opened ?? 0), at = Number(flow.at ?? 0);
  if (!(now - at < FLOW_GAP_MS && now - opened < FLOW_MAX_MS)) { await store.kvDelete(key); return undefined; }
  await store.kvCompareAndSet(key, raw, JSON.stringify({ opened, at: now }));
  return {};
}

/**
 * Is this payment step part of a checkout or a spend the person already
 * agreed to? `commits`: the click that pays (it closes the checkout; a card
 * field does not). `totals` (only an extension that reads them, `current`):
 * the page's totals, for a spend to cover. Returns how, else undefined.
 */
export async function approvedIntent(store: IntentStore, owner: string, taskId: string, step: { site: string; commits: boolean; totals?: unknown[]; current?: boolean }): Promise<{ spend?: string } | undefined> {
  const checkout = intentKey(owner, taskId, step.site, 'checkout');
  const open = await store.kvGet(checkout);
  if (open && Date.now() - Number(JSON.parse(open).at ?? 0) < CHECKOUT_MS) {
    if (step.commits) await store.kvDelete(checkout);
    return {};
  }
  if (!step.commits || !step.current || !Array.isArray(step.totals)) return undefined;
  const spend = await coveringSpend(store, owner, taskId, step.site, step.totals as PageTotal[]);
  return spend ? { spend } : undefined;
}

/**
 * A spend the browser's person approved themselves (not their Authorizer, not automatically)
 * for this task, on this registrable site, asked within 2 hours and not used by a click yet,
 * when the page shows a total that does not pass its amount by more than 10% (in its
 * currency; no total shown asks): used now, once. Its id, else undefined.
 */
export async function coveringSpend(store: IntentStore, owner: string, taskId: string, site: string, totals: PageTotal[]): Promise<string | undefined> {
  const here = registrable(site);
  if (!here) return undefined;
  const spends = await store.taskSpendRequests(taskId);
  for (const spend of spends.reverse()) {
    if (!['approved', 'authorized', 'settled'].includes(spend.status)) continue;
    const filled = spend.resolvedBy === `user:${owner}` ? undefined : await filledHere(store, spend.id, taskId, here);
    if (spend.resolvedBy !== `user:${owner}` && !filled) continue;
    if ((!filled && Date.now() - spend.createdAt > SPEND_COVERS_MS) || registrable(spend.merchant ?? '') !== here) continue;
    if (!totalsFit(totals, spend)) return undefined;
    if (!(await store.kvCompareAndSet(spendUsedKey(spend.id), undefined, JSON.stringify({ taskId, at: Date.now() })))) continue;
    return spend.id;
  }
  return undefined;
}

/** tavya typed this spend's card into this task's checkout on this registrable site within CHECKOUT_MS. */
async function filledHere(store: IntentStore, spendId: string, taskId: string, here: string): Promise<boolean> {
  try {
    const filled = JSON.parse(await store.kvGet(spendFilledKey(spendId)) ?? 'null') as { taskId?: string; site?: string; at?: number } | null;
    return !!filled && filled.taskId === taskId && filled.site === here && Date.now() - Number(filled.at ?? 0) < CHECKOUT_MS;
  } catch { return false; }
}

/** A total a checkout page shows, as the extension read it (driver.js PAGE_TOTAL). */
export type PageTotal = { currency?: unknown; value?: unknown };
const DOLLARS = ['usd', 'cad', 'aud', 'nzd', 'sgd', 'hkd', 'mxn'];
const SYMBOLS: Record<string, string[]> = { '$': DOLLARS, 'us$': ['usd'], 'ca$': ['cad'], 'au$': ['aud'], 'nz$': ['nzd'], 's$': ['sgd'], 'hk$': ['hkd'], 'mx$': ['mxn'], 'r$': ['brl'],
  '€': ['eur'], '£': ['gbp'], '₹': ['inr'], '¥': ['jpy', 'cny'] };
const NO_MINOR_UNITS = ['jpy', 'krw'];
/**
 * The page shows a total, and every total it shows is in the spend's currency and passes its
 * amount by at most 10%. No total read (a page that hides it, a label the extension misses) is
 * an unknown amount: it does not fit, so the card asks.
 */
export function totalsFit(totals: PageTotal[], spend: { amount: number; currency: string }): boolean {
  if (!totals.length) return false;
  const currency = spend.currency.toLowerCase();
  for (const total of totals) {
    const written = String(total.currency ?? '').trim().toLowerCase();
    const means = SYMBOLS[written] ?? [written];
    const value = Number(total.value);
    if (!means.includes(currency) || !Number.isFinite(value)) return false;
    if (Math.round(value * (NO_MINOR_UNITS.includes(currency) ? 1 : 100)) > spend.amount * SPEND_MARGIN) return false;
  }
  return true;
}

/** The page's largest total in minor units and its currency, when it names one currency plainly (for Money's budget check). */
export function pageAmount(totals: unknown[] | undefined, prefer?: string): { minor: number; currency: string } | undefined {
  if (!Array.isArray(totals) || !totals.length) return undefined;
  let best: { minor: number; currency: string } | undefined;
  for (const total of totals as PageTotal[]) {
    const written = String(total.currency ?? '').trim().toLowerCase();
    const means = SYMBOLS[written] ?? (/^[a-z]{3}$/.test(written) ? [written] : []);
    const currency = prefer && means.includes(prefer.toLowerCase()) ? prefer.toLowerCase() : means.length === 1 ? means[0]! : undefined;
    if (!currency) return undefined;
    const minor = Math.round(Number(total.value) * (NO_MINOR_UNITS.includes(currency) ? 1 : 100));
    if (!Number.isFinite(minor)) return undefined;
    if (best && best.currency !== currency) return undefined;
    if (!best || minor > best.minor) best = { minor, currency };
  }
  return best;
}

/** The registrable domain of a site key, host or URL (a merchant as an agent wrote it); '' for a name that is none. */
export function registrable(value: string): string {
  let host = String(value ?? '').trim().toLowerCase();
  if (/^[a-z]+:\/\//.test(host)) { try { host = new URL(host).hostname; } catch { return ''; } }
  host = host.replace(/[/:].*$/, '').replace(/\.$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? (getDomain(host, { allowPrivateDomains: true }) ?? host) : '';
}
