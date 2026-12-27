import { describe, expect, it } from 'vitest';
import { fillReportAsk, paymentPlace } from '../src/domain/fill-reports.js';

/**
 * A reported payment's question (wiki features/payments § Payments that didn't go
 * through): where it was paid as a card statement names it — the site, not the
 * checkout's processor — and the agent's words under it.
 */
describe('paymentPlace', () => {
  it('names the site a processor’s checkout sold for, from the request’s description', () => {
    expect(paymentPlace('checkout.stripe.com', 'Buy $20 of fal.ai credits')).toBe('at fal.ai');
    expect(paymentPlace('https://checkout.stripe.com/c/pay/cs_live_x', 'Top up at https://www.fal.ai/dashboard/billing')).toBe('at fal.ai');
    expect(paymentPlace('pay.paddle.com', 'Pro plan for app.example.co.uk')).toBe('at example.co.uk');
    // A processor named in the description is not the site; "e.g." is no domain.
    expect(paymentPlace('www.paypal.com', 'e.g. via paypal.com for replicate.com credits')).toBe('at replicate.com');
  });
  it('falls back to the processor when the description names no site', () => {
    expect(paymentPlace('checkout.stripe.com', 'Image credits')).toBe('via Stripe');
    expect(paymentPlace('checkout.stripe.com', null)).toBe('via Stripe');
    expect(paymentPlace('buy.lemonsqueezy.com', 'Licence')).toBe('via Lemon Squeezy');
  });
  it('names any other merchant by its site', () => {
    expect(paymentPlace('billing.hetzner.com', 'Server for stripe.com webhooks')).toBe('at hetzner.com');
    expect(paymentPlace('rapidformations.co.uk', 'Filing fee')).toBe('at rapidformations.co.uk');
    expect(paymentPlace('localhost', undefined)).toBe('at localhost');
    expect(paymentPlace(undefined, 'fal.ai')).toBe('');
  });
});

describe('fillReportAsk', () => {
  it('asks whether the card was charged, the agent’s words and where to look under it', () => {
    expect(fillReportAsk({ amount: '$20.00', merchant: 'checkout.stripe.com', why: 'fal.ai credits', card: 'Company Visa', reason: 'Stripe couldn’t authenticate the card.' }))
      .toEqual({ title: 'Was “Company Visa” charged $20.00 at fal.ai?', line: 'The agent says it failed: “Stripe couldn’t authenticate the card”. Check your statement.' });
    expect(fillReportAsk({ amount: '€9.00', reason: '3-D Secure\n failed' }))
      .toEqual({ title: 'Was the card charged €9.00?', line: 'The agent says it failed: “3-D Secure failed”. Check your statement.' });
  });
});
