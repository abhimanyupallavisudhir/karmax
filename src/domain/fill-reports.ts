import { parse } from 'tldts';

/**
 * A payment its agent reported didn't go through (`report_payment_failed`; wiki
 * features/payments § Failed fills): kept until whoever decides payments on
 * its card voids it. Shared by the payments service, the Status card and the gateway.
 */
/** How many of a task's payments may wait reported as failed, unanswered, at once (wiki features/payments § Failed fills). */
export const MAX_OPEN_FILL_REPORTS = 2;
/** Where an agent's report that a payment didn't go through is kept, until its decider voids it or keeps it. */
export const fillReportKey = (requestId: string) => `spend-fill-report:${requestId}`;
export interface FillReport { reason: string; at: number; by: string }
/** An agent's report on a payment, if it made one. */
export async function fillReportOf(store: { kvGet(key: string): Promise<string | undefined | null> }, requestId: string): Promise<FillReport | undefined> {
  const raw = await store.kvGet(fillReportKey(requestId)).catch(() => undefined);
  if (!raw) return undefined;
  try { return JSON.parse(raw) as FillReport; } catch { return undefined; }
}

/**
 * Hosted checkouts that sell for someone else: a card statement names the site
 * that sold (fal.ai), never the page the card was typed into (checkout.stripe.com).
 * Registrable domain → the processor's name.
 */
const PROCESSORS: Record<string, string> = {
  'stripe.com': 'Stripe', 'link.com': 'Stripe', 'paddle.com': 'Paddle', 'paddle.net': 'Paddle', 'paypal.com': 'PayPal', 'paypal.me': 'PayPal',
  'adyen.com': 'Adyen', 'checkout.com': 'Checkout.com', 'braintreegateway.com': 'Braintree', 'braintreepayments.com': 'Braintree',
  'squareup.com': 'Square', 'square.link': 'Square', 'lemonsqueezy.com': 'Lemon Squeezy', 'fastspring.com': 'FastSpring', 'onfastspring.com': 'FastSpring',
  'chargebee.com': 'Chargebee', 'recurly.com': 'Recurly', 'razorpay.com': 'Razorpay', 'rzp.io': 'Razorpay', 'mollie.com': 'Mollie',
  '2checkout.com': '2Checkout', 'klarna.com': 'Klarna', 'gumroad.com': 'Gumroad', 'polar.sh': 'Polar', 'xsolla.com': 'Xsolla', 'authorize.net': 'Authorize.net',
};

/** A host's registrable domain (`billing.fal.ai` → `fal.ai`), or undefined for anything that is not a public site. */
function siteOf(raw: string): string | undefined {
  const info = parse(raw.includes('://') ? raw : `https://${raw}`);
  return info.isIcann && !info.isIp && info.domain ? info.domain.toLowerCase() : undefined;
}

/**
 * Where a payment was made, as a statement would say it: "at fal.ai". A
 * request's merchant is the checkout's host (the card is typed only there), so
 * for a processor's checkout the site is the first other one its description
 * names ("Buy $20 of fal.ai credits"), else the processor itself ("via Stripe").
 */
export function paymentPlace(merchant: string | null | undefined, why?: string | null): string {
  const host = merchant ? siteOf(merchant.trim()) : undefined;
  if (!host) return merchant?.trim() ? `at ${merchant.trim()}` : '';
  const processor = PROCESSORS[host];
  if (!processor) return `at ${host}`;
  for (const [candidate] of String(why ?? '').matchAll(/(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]/gi)) {
    const site = siteOf(candidate);
    if (site && !PROCESSORS[site]) return `at ${site}`;
  }
  return `via ${processor}`;
}

/**
 * The question a reported payment asks whoever decides payments on its card
 * (wiki features/payments § Payments that didn't go through): one about the real
 * world, its title, and one line under it — the agent's words, and where to look.
 * The same words on For you, the Status card, the inbox and a notification.
 */
export function fillReportAsk(input: { amount: string; merchant?: string | null; why?: string | null; card?: string; reason: string }): { title: string; line: string } {
  const place = paymentPlace(input.merchant, input.why);
  const reason = input.reason.replace(/\s+/g, ' ').trim().replace(/[.。]+$/, '');
  return {
    title: `Was ${input.card ? `“${input.card}”` : 'the card'} charged ${input.amount}${place ? ` ${place}` : ''}?`,
    line: `The agent says it failed: “${reason}”. Check your statement.`,
  };
}
