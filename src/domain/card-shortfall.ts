import { formatMinorUnits, minorUnitDigits } from '../util/currency.js';

/**
 * A payment its card can't cover yet (`needs_funding`; wiki features/payments
 * § A card's limit too low), in words that say what to do. What "funding"
 * means depends on the rail:
 * - `limit`: a saved card (vault-card). tavya keeps its own limit for it, a
 *   mirror of the one set at the bank; nothing moves money, someone raises
 *   tavya's limit (POST /api/cards/:id/fund raises it and what is left).
 * - `balance`: an issuing rail (Stripe Issuing). Its cards draw on the
 *   organization's balance there: someone adds money in Stripe.
 * - `test`: the mock rail's test funds.
 * Shared by the Status card, For you, the inbox, a push and the agent's answer.
 */
export type FundingRail = 'limit' | 'balance' | 'test';

export function fundingRail(provider: string | undefined): FundingRail {
  return provider === 'vault-card' ? 'limit' : provider === 'mock' ? 'test' : 'balance';
}

/** Whether "Raise limit and pay" can do it in one step: a rail whose funds are tavya's own record. */
export const raisesInOneStep = (rail: FundingRail): boolean => rail !== 'balance';

/** A card as its ask names it: "••8390", else its name in quotes. */
export function cardShortName(card: { label: string; last4?: string | null }): string {
  return card.last4 ? `••${card.last4}` : `“${card.label}”`;
}

/** `amount` in minor units of `currency`, as every ask words it ($6.85, ¥1,250). */
export function shortfallMoney(amount: number, currency: string): string {
  const digits = minorUnitDigits(currency);
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount / 10 ** digits);
  } catch { return `${formatMinorUnits(amount, currency)} ${currency.toUpperCase()}`; }
}

export interface ShortfallInput {
  card: { label: string; last4?: string | null; provider?: string; cap: number; available: number };
  amount: number;
  currency: string;
  merchant?: string | null;
  /** What is missing now (minor units); 0 or less: covered since (someone raised it). */
  shortfall: number;
  /** Who approved it ("Ada", "the Authorizer"), when someone did; absent = within the task's budget, nobody had to. */
  approvedBy?: string;
}

/** What the Status item says: its title (the question) and one line under it (who approved it; what it waits on). */
export function shortfallAsk(input: ShortfallInput): { title: string; line: string } {
  const { card, currency } = input;
  const m = (minor: number) => shortfallMoney(minor, currency);
  const pay = `${m(input.amount)}${input.merchant ? ` at ${input.merchant}` : ''}`;
  const rail = fundingRail(card.provider);
  const name = cardShortName(card);
  const approved = input.approvedBy ? `Approved by ${input.approvedBy}` : 'Within budget';
  const left = m(Math.max(0, card.available));
  // Covered since: on a card whose funds tavya keeps it is granted by itself (BudgetService.grantHeld) and is no
  // longer asked; on an issuing rail only a person's Pay notices the balance grew.
  if (input.shortfall <= 0) return { title: `Pay ${pay}`, line: `${approved} · ${name} covers it now` };
  const short = m(input.shortfall);
  if (rail === 'limit') return { title: `Raise ${name}’s limit by ${short} to pay ${pay}`, line: `${approved} · waiting for ${name}’s limit (${left} left)` };
  if (rail === 'test') return { title: `Add ${short} of test funds to ${name} to pay ${pay}`, line: `${approved} · waiting for test funds on ${name} (${left} left)` };
  return { title: `Add ${short} in Stripe to pay ${pay} with ${name}`, line: `${approved} · ${left} in the Stripe balance` };
}

/** The tip on "Raise limit and pay": what changes, in figures. */
export function raiseTip(input: Pick<ShortfallInput, 'card' | 'currency' | 'shortfall'>): string {
  const m = (minor: number) => shortfallMoney(minor, input.currency);
  const name = cardShortName(input.card);
  return fundingRail(input.card.provider) === 'test'
    ? `Test funds on ${name}: ${m(input.card.available)} → ${m(input.card.available + input.shortfall)}`
    : `tavya’s limit for ${name}: ${m(input.card.cap)} → ${m(input.card.cap + input.shortfall)}`;
}

/**
 * What the decider whose approval left it short is told: which card, by how much, who may raise it, and that it
 * pays by itself once the card has room.
 */
export function shortfallForDecider(input: ShortfallInput & { cardId: string; requestId: string; raisers?: string }): string {
  const m = (minor: number) => shortfallMoney(minor, input.currency);
  const name = `“${input.card.label}”${input.card.last4 ? ` (••${input.card.last4})` : ''}`;
  const approved = input.approvedBy ? `It is approved (by ${input.approvedBy}), but ` : '';
  const who = input.raisers ? `${input.raisers} may` : 'Whoever manages payments here (payment:write) may';
  if (input.shortfall <= 0) return `${approved}${name} covers it now: POST /api/payments/requests/${input.requestId}/approve pays it.`;
  const short = m(input.shortfall);
  if (fundingRail(input.card.provider) === 'balance')
    return `${approved}the Stripe Issuing balance behind ${name} is ${short} short of ${m(input.amount)}. ${who} add funds in Stripe, then approve it. It stays open.`;
  return `${approved}${name} is ${short} short: tavya’s limit for it has ${m(Math.max(0, input.card.available))} left of ${m(input.card.cap)}, and nothing failed. `
    + `It is paid by itself as soon as the card has room (a payment on it released, or its limit raised). ${who} raise the limit and pay in one step now: `
    + `“Raise limit and pay” on the task’s Status card, or POST /api/payments/requests/${input.requestId}/approve {"raiseLimit": true} (it raises the limit by exactly ${short}).`;
}

/**
 * What the asking agent is told of a payment that waits only for its card (request_spend, fill_payment_card, the
 * message when an approval leaves it short): it is approved (or within budget), it activates by itself, and nobody
 * is to be asked again. Whoever may raise the limit was asked once already (KarmaxApi.askToRaiseCardLimit).
 */
export function shortfallForAgent(input: ShortfallInput & { requestId: string; raisers?: string }): string {
  const m = (minor: number) => shortfallMoney(minor, input.currency);
  const name = `“${input.card.label}”${input.card.last4 ? ` (••${input.card.last4})` : ''}`;
  const approved = input.approvedBy ? `is approved (by ${input.approvedBy})` : 'is within the task’s budget';
  const short = m(Math.max(0, input.shortfall));
  if (fundingRail(input.card.provider) === 'balance')
    return `Payment request ${input.requestId} ${approved}, but the Stripe Issuing balance behind ${name} is ${short} short of ${m(input.amount)}. `
      + `${input.raisers ? `${input.raisers} may` : 'Whoever manages payments here may'} add funds in Stripe and pay it. It stays open: don’t request it again; you are told once it is paid.`;
  const what = fundingRail(input.card.provider) === 'test' ? `test funds on ${name}` : `${name}’s limit`;
  return `Payment request ${input.requestId} ${approved} and waits only for ${what}: ${m(Math.max(0, input.card.available))} left, ${m(input.amount)} needed (${short} short); nothing failed. `
    + `It activates by itself as soon as the card has room (a payment on it released, or its limit raised), and you are resumed then`
    + `${input.raisers ? `; ${input.raisers} ${input.raisers.includes(' or ') ? 'were' : 'was'} asked to raise it` : ''}. `
    + 'Don’t ask anyone to approve, pay or raise it, and don’t request it again.';
}
