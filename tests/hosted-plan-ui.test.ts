import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { publicSite } from '../src/gateway/public-pages.js';

const source = fs.readFileSync(path.resolve('web/app.js'), 'utf8');

function extractFunction(name: string): string {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index++) {
    if (source[index] === '{') depth++;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const GLOSSARY = new Map(publicSite(path.resolve('web')).glossary.map((entry) => [entry.id, entry.tip]));
const esc = (value: unknown) => String(value ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const uiState: any = { launch: { paidLaunch: true, ready: true } };
const markup = Function('esc', 'S', 'location', 'conceptText', `
  const policyTip = (text) => '<i title="' + esc(text) + '">ⓘ</i>';
  const siteName = () => 'tavya';
  const policyAcceptanceMarkup = () => '<label class="policy-acceptance"></label>';
  const checkoutTermsTip = () => policyTip('Plans renew monthly until canceled.');
  const COMPUTER_PROVIDERS = { e2b: { name: 'E2B' }, hetzner: { name: 'Hetzner' } };
  ${extractFunction('formatBytes')}
  const PLAN_ACTIVE = ['active', 'trialing', 'past_due'];
  ${extractFunction('planMoney')}; ${extractFunction('planDollars')}; ${extractFunction('planMeter')}; ${extractFunction('planPackName')}; ${extractFunction('planStepper')};
  ${extractFunction('planRow')}; ${extractFunction('planLines')}; ${extractFunction('planCreditUse')};
  ${source.match(/^const PLAN_TAX = .*;$/m)![0]}
  ${extractFunction('planCents')}; ${extractFunction('paymentProcessorNote')}; ${extractFunction('pastDueStops')}; ${extractFunction('planNextBillRow')};
  ${extractFunction('planBillingMarkup')}; return planBillingMarkup;`)(esc, uiState, { search: '' }, (id: string) => GLOSSARY.get(id) ?? '');
// The fold-out beneath a row (its ⓘ), as text.
const info = (html: string, key: string) => {
  const at = html.indexOf(`id="plan-info-${key}"`);
  if (at < 0) return '';
  return text(html.slice(html.lastIndexOf('<div', at), html.indexOf('</div>', at)));
};
const GB = 1024 ** 3;
const catalog = [
  { id: 'free', name: 'Free', monthlyBasePriceCents: 0, maxActiveAgentRuns: 5, storageBytes: 5 * GB, computeCreditMicros: 0 },
  { id: 'individual', name: 'Individual', monthlyBasePriceCents: 900, maxActiveAgentRuns: 10, storageBytes: 50 * GB, computeCreditMicros: 5_000_000 },
  { id: 'team', name: 'Team', monthlyBasePriceCents: 1_900, monthlyAdditionalActiveUserPriceCents: 500, maxActiveAgentRuns: 20,
    additionalActiveUserAgentRuns: 5, storageBytes: 100 * GB, additionalActiveUserStorageBytes: 10 * GB,
    computeCreditMicros: 10_000_000, additionalActiveUserComputeCreditMicros: 3_000_000 },
];
const entitlements = (overrides: Record<string, unknown> = {}) => ({ deployment: 'hosted', plan: 'free', planName: 'Free',
  currentMonthlyPriceCents: 0, maxMembers: 1, currentMemberCount: 1, overMemberLimit: false, maxActiveAgentRuns: 5,
  activeAgentRuns: 0, queuedAgentRuns: 0, storageQuotaBytes: 5 * GB, includedStorageBytes: 5 * GB, storageUsedBytes: 2 * GB,
  storagePacks: 0, giftedStoragePacks: 0, storagePackBytes: 100 * GB, computeCreditMicros: 0, includedComputeCreditMicros: 0,
  computePacks: 0, giftedComputePacks: 0, computePackCreditMicros: 10_000_000, compute: null, ...overrides });
const status = (overrides: Record<string, unknown> = {}): any => ({ managed: true, providerConfigured: true, plan: 'free', billedPlan: 'free',
  status: 'none', catalog, canManage: true, canGift: false, activeUsers: 1, storagePacks: 0, computePacks: 0,
  storagePack: { bytes: 100 * GB, monthlyPriceCents: 400, available: true }, computePack: { creditMicros: 10_000_000, priceCents: 1_000, expiryMonths: 12, available: true }, credit: { method: 'saved', maxPacks: 100 },
  ...overrides });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('Plan & billing', () => {
  it('shows each limit against its use, and plan choices on Free', () => {
    const html = markup(entitlements({ activeAgentRuns: 1, queuedAgentRuns: 2 }), status());
    expect(text(html)).toMatch(/^\s*Free\s+People/);
    expect(text(html)).toContain('100 GB storage (+10 GB/person)');
    expect(text(html)).toMatch(/People 1 of 1/);
    expect(text(html)).toMatch(/5 at once 1 working, 2 waiting/);
    expect(text(html)).toMatch(/2 GB of 5 GB/);
    expect(html).toContain('role="meter"');
    // Credits show only where the installation runs computers itself; storage is bought as storage credits.
    expect(html).not.toContain('data-limit="compute"');
    expect(text(html)).toMatch(/Storage credits ⓘ/);
    expect(html).toContain('data-plan="individual"');
    expect(html).toContain('Choose Team');
    expect(html).toContain('policy-acceptance');
    // No pack steppers without a paid plan.
    expect(html).not.toContain('billing-packs');
    // No stray provider usage: the organization's own E2B bill is not a plan fact.
    expect(text(html)).not.toMatch(/Usage|incurred|estimated/i);
  });

  it('shows the month\'s compute against its credit with pack steppers on a paid plan', () => {
    const html = markup(entitlements({ plan: 'individual', planName: 'Individual', currentMonthlyPriceCents: 2_300,
      storageQuotaBytes: 150 * GB, includedStorageBytes: 50 * GB, storagePacks: 1, storageUsedBytes: 60 * GB,
      computeCreditMicros: 15_000_000, includedComputeCreditMicros: 5_000_000, computePacks: 1,
      compute: { usedMicros: 13_000_000, creditMicros: 15_000_000, from: Date.UTC(2026, 9, 1), to: Date.UTC(2026, 10, 1), providers: ['e2b'] } }),
    status({ plan: 'individual', billedPlan: 'individual', status: 'active', storagePacks: 1, computePacks: 1, currentPeriodEnd: Date.UTC(2026, 10, 3) }));
    expect(text(html)).toMatch(/Individual \$23\/month \+ tax · renews/);
    expect(text(html)).toMatch(/tavya credits ⓘ .*\$13\.00 of \$15\.00 this month/);
    expect(html).toMatch(/plan-meter near/);
    // Where the figures come from, folded out beneath the row by its ⓘ.
    expect(info(html, 'storage')).toMatch(/50 GB with Individual 100 GB 1 × 100 GB pack/);
    expect(info(html, 'compute')).toMatch(/\$5\.00 with Individual \$10\.00 1 × monthly \$10 pack/);
    expect(html).toContain('data-kind="storage"');
    // Credit packs are bought once (no stepper): a Buy button, the price before tax.
    expect(html).not.toContain('data-kind="compute"');
    expect(text(html)).toContain('Buy $10 packs');
    expect(info(html, 'compute')).toContain('Credits bought once: $10 of them for $10 + tax. Used after the month’s credits, oldest first; each lasts until used or 12 months.');
    // Packs are named by what they give, on their buttons and beside their count.
    expect(html).toContain('aria-label="Add a 100 GB pack"');
    expect(text(html)).toMatch(/− 1 \+ 100 GB pack\b/);
    expect(html).toContain('Upgrade to Team');
    expect(html).toContain('billing-cancel');
    expect(html).not.toContain('data-plan="team" disabled');
  });

  it('adds top-up credit to the month\'s, counts what running computers hold, and offers auto top-up in one row', () => {
    const paid = { plan: 'individual', planName: 'Individual', currentMonthlyPriceCents: 900, computeCreditMicros: 5_000_000,
      includedComputeCreditMicros: 5_000_000, compute: { usedMicros: 4_000_000, heldMicros: 1_500_000, topUpMicros: 10_000_000,
        creditMicros: 5_000_000, from: Date.UTC(2026, 9, 1), to: Date.UTC(2026, 10, 1), providers: ['e2b'] } };
    const auto = { enabled: false, offered: true, capCents: 5_000, amountCents: 1_000, spentCents: 0 };
    const html = markup(entitlements(paid), status({ plan: 'individual', billedPlan: 'individual', status: 'active', autoTopUp: auto }));
    expect(text(html)).toMatch(/\$4\.00 of \$15\.00 this month/);
    expect(info(html, 'compute')).toContain('$10.00 $10 packs');
    expect(info(html, 'compute')).toContain('$1.50 held for work running now');
    expect(html).toMatch(/aria-valuenow="5500000"/);
    const row = html.slice(html.indexOf('data-limit="auto-top-up"'));
    expect(row).toMatch(/class="toggle billing-auto-topup" type="checkbox" aria-label="Auto top-up"\s+>/);
    expect(row).toMatch(/id="billing-auto-cap"[^>]*value="50"/);
    expect(info(row, 'auto-top-up')).toContain('Buys a $10 pack on the saved card when credits run low, up to a monthly limit you set. The limit is before tax.');
    // On, declined: says so; a member sees it but cannot change it.
    const declined = markup(entitlements(paid), status({ plan: 'individual', billedPlan: 'individual', status: 'active', canManage: false,
      autoTopUp: { ...auto, enabled: true, spentCents: 1_000, pausedUntil: Date.now() + 86_400_000, lastError: 'the payment was declined' } }));
    expect(text(declined)).toMatch(/\/month · \$10 this month\s*Card declined · retries/);
    expect(declined).toMatch(/billing-auto-topup"[^>]*checked disabled/);
    // Not offered (its billing terms not approved yet) and off: no row at all.
    expect(markup(entitlements(paid), status({ plan: 'individual', billedPlan: 'individual', status: 'active',
      autoTopUp: { ...auto, offered: false } }))).not.toContain('auto-top-up');
  });

  it('sells Free $10 packs where it shows its credits, and that an over-limit organization\'s agents are paused', () => {
    const html = markup(entitlements({ currentMemberCount: 3, overMemberLimit: true,
      compute: { usedMicros: 0, creditMicros: 0, from: 0, to: Date.UTC(2026, 10, 1), providers: ['hetzner'] } }), status({ credit: { method: 'checkout', maxPacks: 100 } }));
    expect(text(html)).toMatch(/tavya credits ⓘ None Buy \$10 packs/);
    expect(html).toContain('class="btn sm billing-credit"');
    // Not for sale (terms not yet approved) or not an owner: no button.
    const notSold = markup(entitlements({ compute: { usedMicros: 0, creditMicros: 0, from: 0, to: Date.UTC(2026, 10, 1), providers: ['hetzner'] } }),
      status({ credit: { method: null, reason: 'credit packs are not offered yet' } }));
    expect(text(notSold)).toMatch(/tavya credits ⓘ None/);
    expect(notSold).not.toContain('billing-credit');
    // Storage packs stay with a plan: no stepper on Free.
    expect(html).not.toContain('data-kind="storage"');
    expect(text(html)).toMatch(/3 of 1 over the limit: agents are paused/);
    expect(text(html)).toContain('$5 tavya credits a month');
  });

  it('shows Free\'s bought packs without a month\'s credit of $0 or a renewal', () => {
    const html = markup(entitlements({ compute: { usedMicros: 6_400_000, heldMicros: 0, topUpMicros: 20_000_000, from: Date.UTC(2026, 11, 1),
      to: Date.UTC(2027, 0, 1), providers: ['e2b'] } }), status({ credit: { method: 'checkout', maxPacks: 100 },
      prepaid: { balanceMicros: 13_600_000, grants: [{ id: 'topup_1', kind: 'manual', packs: 2, creditMicros: 20_000_000, settledAt: Date.UTC(2026, 11, 21),
        expiresAt: Date.UTC(2027, 11, 21), leftMicros: 13_600_000 }], upcoming: [] } }));
    expect(text(html)).toMatch(/tavya credits ⓘ \$6\.40 of \$20\.00 this month Buy \$10 packs/);
    const credits = info(html, 'compute');
    expect(credits).toMatch(/Packs \$13\.60 expires Dec 21, 2027/);
    expect(credits).not.toMatch(/with Free|Renews|This month/);
  });

  it('lets only an owner change the plan, and shows the operator\'s gifts folded away', () => {
    const member = markup(entitlements(), status({ canManage: false }));
    expect(member).toMatch(/billing-checkout" data-plan="individual" disabled/);
    const operator = markup(entitlements(), status({ canGift: true, gift: { plan: 'team' } }));
    expect(operator).toContain('<details class="plan-operator">');
    // $10 packs are gifted once: a count and a note, and each gift a new one.
    expect(operator).toMatch(/id="billing-gift-compute" type="number" min="1" max="1000" step="1" value="1" class="plan-gift-count" aria-label="\$10 packs to gift once"/);
    expect(operator).toContain('aria-label="Gift note"');
    expect(text(operator)).toContain('Gift once');
    expect(info(operator, 'gift-compute')).toMatch(/Given once, not monthly/);
    // A gifted plan is not for sale.
    expect(operator).not.toContain('billing-checkout');
    // The organization's compute markup: empty is the default, which the placeholder shows.
    const price = { markupPercent: null, multiplier: 2, defaultMarkupPercent: 100 };
    expect(markup(entitlements(), status({ canGift: true, computePrice: price })))
      .toMatch(/id="billing-compute-markup" type="number" min="0" max="1000" step="1" value="" placeholder="100"/);
    expect(markup(entitlements(), status({ canGift: true, computePrice: { ...price, markupPercent: 30, multiplier: 1.3 } })))
      .toMatch(/id="billing-compute-markup"[^>]*value="30"/);
    expect(member).not.toContain('billing-compute-markup');
  });

  it('lets a gifted plan buy packs at checkout, and a gifted Individual buy Team', () => {
    const giftedTeam = markup(entitlements({ plan: 'team', planName: 'Team', currentMonthlyPriceCents: 1_900, maxMembers: null,
      storageQuotaBytes: 100 * GB, includedStorageBytes: 100 * GB,
      compute: { usedMicros: 0, creditMicros: 10_000_000, from: 0, to: Date.UTC(2026, 10, 1), providers: ['e2b'] } }),
    status({ plan: 'team', gift: { plan: 'team' } }));
    expect(text(giftedTeam)).toMatch(/^\s*Team Gifted\s+People/);
    // The first pack opens checkout; there is nothing to remove yet.
    expect(giftedTeam).toMatch(/billing-buy" data-kind="storage" data-packs="1" data-add aria-label="Add a 100 GB pack"/);
    expect(giftedTeam).toContain('class="btn sm billing-credit"');
    expect(giftedTeam).toMatch(/billing-packs" data-kind="storage" data-packs="-1" aria-label="Remove a 100 GB pack" disabled/);
    // No plan choices or cancel on a gift; no seat counts without its seats.
    expect(giftedTeam).not.toContain('Upgrade to Team');
    expect(giftedTeam).not.toContain('billing-checkout');
    expect(giftedTeam).not.toContain('billing-cancel');

    const giftedIndividual = markup(entitlements({ plan: 'individual', planName: 'Individual' }), status({ plan: 'individual', gift: { plan: 'individual' } }));
    expect(giftedIndividual).toMatch(/class="btn sm billing-buy" data-plan="team"\s*>Upgrade to Team/);
    // A member sees no controls; neither does anyone while checkout is closed.
    expect(markup(entitlements({ plan: 'individual', planName: 'Individual' }), status({ plan: 'individual', gift: { plan: 'individual' }, canManage: false })))
      .not.toMatch(/billing-buy" data-kind/);
    expect(markup(entitlements({ plan: 'individual', planName: 'Individual' }), status({ plan: 'individual', gift: { plan: 'individual' }, providerConfigured: false })))
      .not.toContain('billing-buy');
  });

  it('changes the packs bought beside a gift on their own subscription, and shows what it bills', () => {
    const packs = status({ plan: 'individual', gift: { plan: 'individual' }, billedPlan: 'free', status: 'active', storagePacks: 2,
      billedMonthlyPriceCents: 800, currentPeriodEnd: Date.UTC(2026, 10, 3) });
    const html = markup(entitlements({ plan: 'individual', planName: 'Individual', storagePacks: 2, storageQuotaBytes: 250 * GB }), packs);
    expect(text(html)).toMatch(/Individual Gifted Packs \$8\/month \+ tax · renews/);
    expect(html).toMatch(/billing-packs" data-kind="storage" data-packs="3" data-add/);
    expect(html).toMatch(/billing-packs" data-kind="storage" data-packs="1" aria-label="Remove/);
    expect(html).not.toContain('billing-buy');
    // Team goes onto the same subscription; the payment method is managed in Billing.
    expect(html).toMatch(/billing-change" data-plan="team"/);
    expect(html).toContain('billing-portal');
    expect(html).not.toContain('billing-cancel');
    // The last pack removed: the subscription ends with its period, and the steppers show none.
    const ending = markup(entitlements({ plan: 'individual', planName: 'Individual', storagePacks: 2 }), { ...packs, cancelAtPeriodEnd: true });
    expect(text(ending)).toMatch(/Packs \$8\/month \+ tax · end/);
    expect(ending).toMatch(/data-kind="storage" data-packs="1" data-add/);
    // Packs left after the gift was removed take a plan onto their subscription.
    const ungifted = markup(entitlements({ storagePacks: 2 }), { ...packs, plan: 'free', gift: null });
    expect(ungifted).toMatch(/billing-change" data-plan="individual"/);
    expect(ungifted).not.toContain('billing-checkout');
    expect(ungifted).not.toContain('policy-acceptance');
  });

  it('shows a Team\'s seats and lets its owner add one ahead of an invitation, or remove an unused one', () => {
    const team = entitlements({ plan: 'team', planName: 'Team', currentMonthlyPriceCents: 2_900, maxMembers: null, currentMemberCount: 2 });
    const paid = status({ plan: 'team', billedPlan: 'team', status: 'active', currentPeriodEnd: Date.UTC(2026, 10, 3),
      teamSeats: { total: 3, used: 2, gifted: 0, paid: 2, included: 1, limit: null, autoBill: true, priceCents: 500 } });
    const html = markup(team, paid);
    expect(text(html)).toMatch(/People ⓘ 2 of 3 seats 1 free − 3 \+ seats/);
    expect(html).toMatch(/billing-seats" data-kind="seats" data-packs="4" data-add aria-label="Add a seat"/);
    // Never below the people there.
    expect(html).toMatch(/billing-seats" data-kind="seats" data-packs="2" aria-label="Remove a seat"\s*>/);
    expect(markup(team, { ...paid, teamSeats: { ...paid.teamSeats, total: 2, paid: 1 } }))
      .toMatch(/data-packs="1" aria-label="Remove a seat" disabled/);
    expect(info(html, 'people')).toMatch(/1 included with Team 2 bought/);
    expect(info(html, 'people')).toContain('Someone who joins without a free seat is billed one.');
    // A member sees the seats, not the controls.
    expect(markup(team, { ...paid, canManage: false })).not.toContain('billing-seats');
    // Someone joined without a seat: Bill seats, not the stepper.
    const short = markup(entitlements({ plan: 'team', planName: 'Team', maxMembers: null, currentMemberCount: 3 }),
      { ...paid, seatDeficit: 1, teamSeats: { ...paid.teamSeats, used: 3, total: 2 } });
    expect(short).toContain('billing-sync');
    expect(text(short)).toContain('1 seat not yet billed');
    // A Team the operator set directly bills nothing: no Bill seats, no stepper.
    const direct = markup(entitlements({ plan: 'team', planName: 'Team', maxMembers: null, currentMemberCount: 2 }),
      status({ plan: 'team', seatDeficit: 0, teamSeats: { total: null, used: 2, gifted: 0, paid: 0, included: 0, limit: null, autoBill: false, priceCents: 500 } }));
    expect(text(direct)).toMatch(/People 2 people/);
    expect(direct).not.toContain('billing-sync');
    expect(direct).not.toContain('billing-seats');
  });

  it('lets a gifted Team buy its first seat at checkout, then change seats beside the gift', () => {
    const team = entitlements({ plan: 'team', planName: 'Team', maxMembers: null, currentMemberCount: 1 });
    const gifted = status({ plan: 'team', gift: { plan: 'team', seats: 1 },
      teamSeats: { total: 1, used: 1, gifted: 1, paid: 0, included: 1, limit: 1, autoBill: false, priceCents: 500 } });
    const html = markup(team, gifted);
    expect(text(html)).toMatch(/People ⓘ 1 of 1 seat all taken − 1 \+ seat/);
    expect(html).toMatch(/billing-buy" data-kind="seats" data-packs="2" data-add aria-label="Add a seat"/);
    expect(info(html, 'people')).toMatch(/1 gifted .*Each more \$5\/month/);
    const beside = markup(team, { ...gifted, billedPlan: 'free', status: 'active', billedMonthlyPriceCents: 900, storagePacks: 1,
      currentPeriodEnd: Date.UTC(2026, 10, 3), teamSeats: { ...gifted.teamSeats, total: 2, paid: 1, limit: 2 } });
    expect(text(beside)).toMatch(/Team Gifted Seats &amp; packs \$9\/month \+ tax · renews/);
    expect(beside).toMatch(/billing-seats" data-kind="seats" data-packs="3" data-add/);
    expect(beside).not.toMatch(/billing-buy" data-kind="seats"/);
  });

  it('keeps a plan whose cancellation is scheduled', () => {
    const ending = markup(entitlements({ plan: 'individual', planName: 'Individual', currentMonthlyPriceCents: 900 }),
      status({ plan: 'individual', billedPlan: 'individual', status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: Date.UTC(2026, 10, 3) }));
    expect(text(ending)).toMatch(/Individual Ends/);
    expect(ending).toContain('billing-resume');
    expect(ending).not.toContain('billing-cancel');
    expect(markup(entitlements({ plan: 'individual', planName: 'Individual' }),
      status({ plan: 'individual', billedPlan: 'individual', status: 'active', currentPeriodEnd: Date.UTC(2026, 10, 3) }))).not.toContain('billing-resume');
  });

  it('gifts Team seats and names gifted packs by what they give', () => {
    const operator = markup(entitlements({ plan: 'team', planName: 'Team', maxMembers: null, currentMemberCount: 2 }),
      status({ canGift: true, gift: { plan: 'team', seats: 4 } }));
    expect(operator).toMatch(/id="billing-gift-seats"[^>]*value="4"/);
    expect(text(operator)).toContain('100 GB packs');
    expect(text(operator)).toContain('$10 packs');
    expect(text(operator)).not.toContain('Monthly credits');
    expect(markup(entitlements(), status({ canGift: true, gift: { plan: 'individual' } }))).toMatch(/id="billing-gift-seats"[^>]*hidden/);
  });

  it('shows gifted one-time packs like bought ones: amount, expiry, gifted; and the operator can take each back', () => {
    const paid = entitlements({ plan: 'individual', planName: 'Individual', computeCreditMicros: 5_000_000, includedComputeCreditMicros: 5_000_000,
      compute: { usedMicros: 1_000_000, heldMicros: 0, creditMicros: 5_000_000, topUpMicros: 40_000_000, from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1),
        providers: ['e2b'], byProvider: [] } });
    const prepaid = { balanceMicros: 40_000_000, nextExpiry: { at: Date.UTC(2027, 5, 3), micros: 10_000_000 },
      grants: [{ id: 'topup_1', kind: 'manual', packs: 1, creditMicros: 10_000_000, settledAt: Date.UTC(2026, 5, 3), expiresAt: Date.UTC(2027, 5, 3), leftMicros: 10_000_000 },
        { id: 'gift_1', kind: 'gift', packs: 3, creditMicros: 30_000_000, settledAt: Date.UTC(2026, 11, 11), expiresAt: Date.UTC(2027, 11, 11), leftMicros: 30_000_000,
          note: 'Welcome', grantedBy: 'user:operator' }],
      upcoming: [{ id: 'gift_2', kind: 'gift', packs: 30, creditMicros: 300_000_000, settledAt: Date.UTC(2099, 0, 1), expiresAt: Date.UTC(2100, 0, 1), leftMicros: 300_000_000 }] };
    const owner = markup(paid, status({ plan: 'individual', billedPlan: 'individual', status: 'active', prepaid }));
    const credits = info(owner, 'compute');
    expect(credits).toMatch(/Packs \$40\.00 left \$10\.00 expires Jun 3, 2027 \$30\.00 gifted · expires Dec 11, 2027 \$300\.00 from Jan 1, 2099 · gifted · expires Jan 1, 2100/);
    expect(credits).not.toMatch(/a month/);
    // Owners see no operator controls; the operator sees each gift with Remove.
    expect(owner).not.toContain('billing-gift-compute-remove');
    const operator = markup(paid, status({ plan: 'individual', billedPlan: 'individual', status: 'active', prepaid, canGift: true }));
    expect(operator).toMatch(/data-gift="gift_1"[\s\S]*title="Welcome · by user:operator"[\s\S]*3 × \$10 · Dec 11, 2026[\s\S]*\$30\.00 left · expires Dec 11, 2027[\s\S]*billing-gift-compute-remove" data-id="gift_1"/);
    expect(operator).toMatch(/30 × \$10 · from Jan 1, 2099/);
    expect(operator).not.toContain('data-gift="topup_1"');
  });

  it('folds what is behind each figure out beneath its row instead of a tooltip, and keeps it open across re-renders', () => {
    const paid = entitlements({ plan: 'individual', planName: 'Individual', currentMonthlyPriceCents: 1_900, computeCreditMicros: 15_000_000,
      includedComputeCreditMicros: 5_000_000, computePacks: 1, giftedComputePacks: 1,
      compute: { usedMicros: 6_000_000, heldMicros: 500_000, creditMicros: 15_000_000, from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1),
        providers: ['e2b'], includedModel: 'x/model', byProvider: [{ provider: 'e2b', usedMicros: 3_000_000 }, { provider: 'openrouter', usedMicros: 2_000_000 },
          { provider: 'gateway:claude', usedMicros: 500_000 }, { provider: 'composio', usedMicros: 500_000 }] } });
    const state = status({ plan: 'individual', billedPlan: 'individual', status: 'active', computePacks: 1,
      monthlyComputeGift: { packs: 1, endsAt: Date.UTC(2026, 11, 1) } });
    const html = markup(paid, state);
    // No tooltips in the limits: each label is a button that folds its row's details out.
    const limits = html.slice(html.indexOf('plan-limits'));
    expect(limits).not.toMatch(/<i title=/);
    expect(html).toMatch(/<button type="button" class="plan-info-toggle" aria-expanded="false" aria-controls="plan-info-compute">tavya credits<span class="plan-info-icon" aria-hidden="true">ⓘ<\/span><\/button>/);
    expect(html).toMatch(/<div class="plan-info" id="plan-info-compute" data-info="compute" hidden>/);
    // Credits pay for computers, the AI models agents use through tavya and what agents buy through tavya.
    const credits = info(html, 'compute');
    expect(credits).toMatch(/Pays for Computers tavya runs for you \(E2B\) AI models agents use through tavya What agents buy through tavya: images, video, speech, apps/);
    // A monthly gift from before gifts were one-time shows for its last month only.
    expect(credits).toMatch(/\$5\.00 with Individual \$10\.00 1 × monthly \$10 pack \$10\.00 gifted · until Nov 30/);
    expect(credits).not.toMatch(/a month/);
    expect(credits).toMatch(/Used \$3\.00 computers \$2\.50 agents and models \$0\.50 apps and media \$0\.50 held for work running now/);
    expect(credits).toMatch(/Renews Dec 1/);
    expect(info(html, 'agents')).toContain('How many agents can work at the same time.');
    // Open stays open when the card is drawn again (after a purchase, say).
    uiState.planInfoOpen = new Set(['compute']);
    try {
      const open = markup(paid, state);
      expect(open).toMatch(/aria-expanded="true" aria-controls="plan-info-compute"/);
      expect(open).toMatch(/<div class="plan-info" id="plan-info-compute" data-info="compute">/);
      expect(open).toMatch(/<div class="plan-info" id="plan-info-storage" data-info="storage" hidden>/);
    } finally { delete uiState.planInfoOpen; }
  });

  it('makes private-install behavior explicit instead of showing hosted limits', () => {
    const privateInstall = markup({ deployment: 'private' }, null);
    expect(privateInstall).toContain('Private installation');
    expect(info(privateInstall, 'private')).toContain('Hosted plan limits don’t apply');
  });

  it('loads the plan into Organization settings', () => {
    const organization = extractFunction('organizationView');
    const hydration = extractFunction('hydratePlanAndBilling');
    expect(organization).toContain('href="#settings-plan"');
    expect(organization).toContain('id="org-plan"');
    expect(organization).toContain('id="settings-billing"');
    expect(hydration).toContain('/entitlements');
    expect(hydration).toContain('/subscription/status');
    expect(hydration).toContain('acceptedPolicies: acceptance.accepted');
    expect(hydration).toContain('policyVersions: acceptance.versions');
  });

  it('loads the selected organization agent queue instead of the legacy global queue', () => {
    const endpoint = extractFunction('agentQueueApi');
    expect(endpoint).toContain('projectById(S.projectId)?.organizationId');
    expect(endpoint).toContain('?organizationId=');
  });

  it('renders the public three-plan page from the central launch catalog', () => {
    const pricing = extractFunction('renderPricing');
    expect(pricing).toContain('S.launch?.pricingCatalog');
    expect(pricing).toContain('Free, Individual, and Team');
    expect(pricing).toContain('Unlimited projects');
    expect(pricing).toContain('maxActiveAgentRuns');
    expect(pricing).toContain('monthlyAdditionalActiveUserPriceCents');
    expect(pricing).toContain('computeCreditMicros');
    expect(pricing).toContain('S.launch?.managedCompute');
    expect(pricing).toContain('additionalActiveUserAgentRuns');
    expect(pricing).toContain('Cancel online from Organization settings');
    expect(pricing).not.toContain('Simple subscription');
    expect(pricing).not.toContain('S.launch?.subscription');
  });

  it('shows a failed payment\'s date and Pay now beside a gift too (DB-6), the next bill (DB-2), packs left with their expiry, and names Paddle', () => {
    const graceEndsAt = Date.UTC(2026, 11, 10, 13, 35);
    const pastDue = (now: number) => {
      vi.useFakeTimers({ toFake: ['Date'], now });  // the wording depends on whether the grace period has ended
      try {
        return markup(entitlements({ plan: 'team', planName: 'Team', maxMembers: null, currentMemberCount: 2,
          compute: { usedMicros: 0, topUpMicros: 18_000_000, creditMicros: 13_000_000, from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1), providers: ['e2b'] } }),
        status({ plan: 'team', billedPlan: 'free', status: 'past_due', access: 'active', gift: { plan: 'team', seats: 2 }, graceEndsAt,
          teamSeats: { total: 3, used: 2, gifted: 2, paid: 1, included: 2, limit: 3, autoBill: false, priceCents: 500 },
          monthlyComputePacks: 22, monthlyComputePacksUntil: Date.UTC(2027, 0, 3, 13, 34), billedMonthlyPriceCents: 22_500,
          prepaid: { balanceMicros: 18_000_000, nextExpiry: { at: Date.UTC(2027, 10, 9), micros: 8_000_000 },
            grants: [{ id: 'a', kind: 'manual', packs: 1, creditMicros: 10_000_000, settledAt: Date.UTC(2026, 10, 9), expiresAt: Date.UTC(2027, 10, 9), leftMicros: 8_000_000 },
              { id: 'b', kind: 'auto', packs: 1, creditMicros: 10_000_000, settledAt: Date.UTC(2026, 11, 2), expiresAt: Date.UTC(2027, 11, 2), leftMicros: 10_000_000 }] },
          organizationId: 'org_1' }));
      } finally { vi.useRealTimers(); }
    };
    const html = pastDue(Date.UTC(2026, 11, 5));
    expect(text(html)).toContain(`Payment failed. 1 seat and 22 monthly $10 packs stop on ${new Date(graceEndsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} unless paid.`);
    expect(text(pastDue(graceEndsAt + 60_000))).toContain('Payment failed. 1 seat and 22 monthly $10 packs stop until it is paid.');
    expect(html).toContain('class="btn sm primary billing-pay"');
    expect(info(html, 'compute')).toMatch(/22 × monthly \$10 packs · until Jan 3/);
    expect(info(html, 'compute')).toMatch(/Packs \$18\.00 left \$8\.00 expires Nov 9, 2027 \$10\.00 expires Dec 2, 2027/);
    expect(html).toContain('data-next-bill');
    expect(html).toContain('Payments are handled by Paddle; your bank may show &quot;Paddle&quot;.');
    const bill = { at: Date.UTC(2027, 0, 3, 13, 34), currency: 'USD', subtotalCents: 500, taxCents: 90, totalCents: 590,
      lines: [{ name: 'Additional active user', quantity: 1, subtotalCents: 500, taxCents: 90, totalCents: 590 }] };
    uiState.planNextBill = { org_1: bill };
    try {
      const withBill = markup(entitlements({ plan: 'team', planName: 'Team', maxMembers: null }),
        status({ plan: 'team', billedPlan: 'free', status: 'active', gift: { plan: 'team', seats: 2 }, organizationId: 'org_1',
          teamSeats: { total: 3, used: 1, gifted: 2, paid: 1, included: 2, limit: 3, autoBill: false, priceCents: 500 }, billedMonthlyPriceCents: 500 }));
      expect(text(withBill)).toMatch(/Next bill ⓘ \$5\.90 on Jan 3, 2027 · \$0\.90 tax incl\./);
      expect(info(withBill, 'next-bill')).toBe(' Lines $5.00 Additional active user Tax $0.90 Total $5.90 ');
    } finally { delete uiState.planNextBill; }
  });

  it('prices every plan before tax, saying so', () => {
    const html = markup(entitlements(), status());
    expect(text(html)).toMatch(/Individual \$9 \/month \+ tax/);
    expect(html).toContain('title="Tax depends on where you are. You see it before you pay."');
  });
});
