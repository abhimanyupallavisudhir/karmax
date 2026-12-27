export type HostedPlanId = 'free' | 'individual' | 'team';

export interface HostedPlan {
  id: HostedPlanId;
  name: string;
  monthlyBasePriceCents: number;
  includedActiveUsers: number;
  monthlyAdditionalActiveUserPriceCents: number;
  maxMembers: number | null;
  /** Base organization concurrency. Team adds additionalActiveUserAgentRuns for
   * every active user beyond includedActiveUsers. */
  maxActiveAgentRuns: number;
  additionalActiveUserAgentRuns: number;
  /** Managed storage. Team adds additionalActiveUserStorageBytes for every
   * active user beyond includedActiveUsers. */
  storageBytes: number;
  additionalActiveUserStorageBytes: number;
  /** Managed compute credit each month, in USD micros at tavya's prices
   * (computers at COMPUTE_PRICE_MULTIPLIER × the provider's, the rest at
   * cost: passThroughMultiplier). Team adds
   * additionalActiveUserComputeCreditMicros for every active user beyond
   * includedActiveUsers. */
  computeCreditMicros: number;
  additionalActiveUserComputeCreditMicros: number;
  unlimitedProjects: true;
}

const GIB = 1024 ** 3;

/** A storage pack adds managed storage, billed monthly per pack on a
 * subscription. Buying one needs a plan, paid or gifted: a Free organization
 * chooses a plan first (SPEC §16.2: on Free, $4 for 100 GB would undercut
 * Individual). Credit packs (COMPUTE_PACK) need no plan. */
export const STORAGE_PACK = Object.freeze({ bytes: 100 * GIB, monthlyPriceCents: 400 });

/** A credit pack is prepaid compute credit, bought once (by hand, or by auto
 * top-up: the same thing) and charged at once, on any plan, Free included
 * (owner's decision, 2026-12-21/22): `priceCents` before tax buys
 * `creditMicros` of credit at tavya's prices, usable until used or
 * `expiryMonths` after it was paid for (wiki features/managed-compute §
 * Prepaid credit). Every price tavya shows is before tax, as here. */
export const COMPUTE_PACK = Object.freeze({ creditMicros: 10_000_000, priceCents: 1_000, expiryMonths: 12 });

/** One calendar year (COMPUTE_PACK.expiryMonths) after `at` (UTC): when
 * credit paid for, or gifted, at `at` expires. */
export function prepaidExpiry(at: number): number {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + COMPUTE_PACK.expiryMonths, date.getUTCDate(), date.getUTCHours(),
    date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds());
}

/** At most this many $10 packs in one operator gift (POST …/subscription/gift-compute). */
export const MAX_GIFTED_COMPUTE_PACKS = 1000;

/** The monthly compute pack sold until 2026-12: $10 of credit each month on
 * the subscription. No longer sold; subscriptions that still carry it are
 * billed for it until their next renewal, which removes it (retired-packs.ts). */
export const MONTHLY_COMPUTE_PACK = Object.freeze({ creditMicros: 10_000_000, monthlyPriceCents: 1_000 });

/** Managed compute's rules that the billing terms state (src/launch/legal.ts;
 * wiki features/managed-compute): holds, auto top-up, and the grace before a
 * spent organization's parked disks are hibernated. The code takes its
 * numbers from here, so the terms and the behaviour cannot drift apart. */
export const COMPUTE_TERMS = Object.freeze({
  /** Work on a managed computer sets aside its next minutes… */
  holdMinutes: 15,
  /** …and starts only if this many fit. */
  minStartMinutes: 5,
  /** Days a spent organization's parked disks are kept… */
  graceDays: 3,
  /** …unless they would cost this much compute (at tavya's prices) past the credit first… */
  overrunCapMicros: 10_000_000,
  /** …but never less than this many hours. */
  minGraceHours: 1,
});

/** A new organization's free trial (wiki features/managed-compute § Trial):
 * credit for tavya's computers and its included model, usable for its first
 * `days` and drawn before any other credit. Once per person: the owner who
 * created the organization. Unused trial credit expires. */
export const COMPUTE_TRIAL = Object.freeze({ creditMicros: 5_000_000, days: 14 });

/** The biggest computer of tavya's an organization that has paid for nothing
 * (no plan, pack, gift or top-up: the free trial at most) may have, so the
 * trial is not spent in minutes on one big machine, nor worth abusing. Its
 * own provider accounts are not limited. */
export const FREE_COMPUTER = Object.freeze({ cpu: 2, memoryMb: 4096, diskGb: 40 });

/** tavya's computers (their running time and disk) are charged at the
 * provider's own list price times this: it covers the payment provider's fee,
 * idle capacity and abuse, and is the one number behind every computer price
 * tavya shows. Nothing else the credit pays for is: see passThroughMultiplier. */
export const COMPUTE_PRICE_MULTIPLIER = 2;

/** Paddle's share of a credit dollar it sells: its fee is 5% of the total
 * paid (tax included) + $0.50, exactly, on all 10 transactions of the 90 days
 * to 2026-12-15, which came to 9.13% of the $100 of packs' credit (task #1486).
 * 10% is one untaxed $10 pack, what auto top-up buys. FX at payout is not in it. */
export const PAYMENT_FEE_SHARE = 0.10;

/** What tavya pays a provider on top of the cost it reports, to buy its
 * credit: OpenRouter's 5.5% on card purchases (Standard tier, 2026-12-15).
 * Every other provider (operator model gateways, fal.ai, Unifically,
 * Composio) charges none; a gateway's own priceMultiplier is its whole cost. */
export const PROVIDER_PURCHASE_FEE: Readonly<Record<string, number>> = Object.freeze({ openrouter: 0.055 });

/** Everything the credit pays for except tavya's computers — models (the
 * included one, any other on OpenRouter, operator gateways), image, video,
 * speech, dictation and paid app tools — is charged at cost: what the
 * provider charged times this, the fees tavya pays to buy it and to sell the
 * credit and nothing more (owner's decision, 2026-12-15; task #1484). */
export function passThroughMultiplier(provider: string): number {
  return (1 + (PROVIDER_PURCHASE_FEE[provider] ?? 0)) / (1 - PAYMENT_FEE_SHARE);
}

/** Whether usage of `kind` is one of tavya's computers (charged at the
 * organization's compute multiplier) rather than spend passed through at cost. */
export const isComputeUsage = (kind: string) => kind === 'world.active' || kind === 'world.disk';

/** The most an operator may mark one organization's computers up, in percent
 * of the provider's price (COMPUTE_PRICE_MULTIPLIER − 1 is the default). */
export const COMPUTE_MARKUP_MAX_PERCENT = 1_000;

/** What tavya charges for compute the provider prices at `costMicros`, at
 * `multiplier` (the organization's, computePriceMultiplier; else the default). */
export function computeChargeMicros(costMicros: number, multiplier = COMPUTE_PRICE_MULTIPLIER): number {
  return Math.round(Math.max(0, Number(costMicros) || 0) * multiplier);
}

/** An operator's change to one organization's compute price: from `from` on,
 * the provider's price marked up by `markupPercent` (null: the default). */
export interface ComputePriceChange { from: number; markupPercent: number | null }

/** The multiplier `changes` (ascending by `from`) put in effect at `at`. */
export function computeMultiplierAt(changes: readonly ComputePriceChange[], at: number): number {
  let markup: number | null = null;
  for (const change of changes) if (change.from <= at) markup = change.markupPercent; else break;
  return markup == null ? COMPUTE_PRICE_MULTIPLIER : 1 + markup / 100;
}

/** An organization's prices over time: its compute price changes, and when
 * this installation began charging pass-through spend at cost (the first
 * boot of that release, Store.passThroughSince; null: not yet). */
export interface CreditPricing { changes: readonly ComputePriceChange[]; passThroughSince: number | null }

/** A usage row as pricing sees it: its kind and provider say which price applies. */
export interface PricedUsage { costMicros: number; startedAt: number; endedAt: number; kind?: string; provider?: string }

/** The multiplier on `usage` at `at`. Computers: the organization's compute
 * multiplier. Pass-through spend: at cost (passThroughMultiplier) from the
 * cut-over, never above what the organization's own multiplier would charge
 * (CEO, 2026-12-15: a negotiated price is never raised); before it, the
 * organization's multiplier, as it was charged then. A row of no kind is
 * priced as a computer. */
export function creditMultiplierAt(pricing: CreditPricing, usage: Pick<PricedUsage, 'kind' | 'provider'>, at: number): number {
  const compute = computeMultiplierAt(pricing.changes, at);
  if (usage.kind === undefined || isComputeUsage(usage.kind) || pricing.passThroughSince == null || at < pricing.passThroughSince) return compute;
  return Math.min(compute, passThroughMultiplier(usage.provider ?? ''));
}

/** What pass-through spend costs at `at` under `pricing`, × what the
 * provider charged: on OpenRouter (models, generation and dictation through
 * it) and on every other provider. */
export function passThroughPrices(pricing: CreditPricing, at: number): { openrouter: number; other: number } {
  return { openrouter: creditMultiplierAt(pricing, { kind: 'agent.cost', provider: 'openrouter' }, at),
    other: creditMultiplierAt(pricing, { kind: 'agent.cost', provider: '' }, at) };
}

/** What tavya charges for `usage` the provider priced at `costMicros` over
 * [startedAt, endedAt) (an instant when endedAt ≤ startedAt), counting only
 * its part inside [from, to), each slice at the price then in effect: a
 * price change applies from when it was made, never to earlier use.
 * Unrounded, for summing. */
export function usageChargeMicros(pricing: CreditPricing, usage: PricedUsage, from = -Infinity, to = Infinity): number {
  const cost = Math.max(0, Number(usage.costMicros) || 0);
  const duration = usage.endedAt - usage.startedAt;
  if (!(duration > 0)) return usage.startedAt >= from && usage.startedAt < to ? cost * creditMultiplierAt(pricing, usage, usage.startedAt) : 0;
  const start = Math.max(usage.startedAt, from), end = Math.min(usage.endedAt, to);
  const boundaries = [...pricing.changes.map((change) => change.from), ...(pricing.passThroughSince != null ? [pricing.passThroughSince] : [])];
  let charged = 0;
  for (let at = start; at < end;) {
    const next = Math.min(end, ...boundaries.filter((boundary) => boundary > at));
    charged += cost * (next - at) / duration * creditMultiplierAt(pricing, usage, at);
    at = next;
  }
  return charged;
}

/** Launch-plan catalog and pricing source of truth. */
export const HOSTED_PLANS: Readonly<Record<HostedPlanId, HostedPlan>> = Object.freeze({
  free: Object.freeze({
    id: 'free', name: 'Free', monthlyBasePriceCents: 0, includedActiveUsers: 1,
    monthlyAdditionalActiveUserPriceCents: 0, maxMembers: 1,
    maxActiveAgentRuns: 5, additionalActiveUserAgentRuns: 0,
    storageBytes: 5 * GIB, additionalActiveUserStorageBytes: 0,
    computeCreditMicros: 0, additionalActiveUserComputeCreditMicros: 0, unlimitedProjects: true,
  }),
  individual: Object.freeze({
    id: 'individual', name: 'Individual', monthlyBasePriceCents: 900, includedActiveUsers: 1,
    monthlyAdditionalActiveUserPriceCents: 0, maxMembers: 1,
    maxActiveAgentRuns: 10, additionalActiveUserAgentRuns: 0,
    storageBytes: 50 * GIB, additionalActiveUserStorageBytes: 0,
    computeCreditMicros: 5_000_000, additionalActiveUserComputeCreditMicros: 0, unlimitedProjects: true,
  }),
  team: Object.freeze({
    id: 'team', name: 'Team', monthlyBasePriceCents: 1_900, includedActiveUsers: 1,
    monthlyAdditionalActiveUserPriceCents: 500, maxMembers: null,
    maxActiveAgentRuns: 20, additionalActiveUserAgentRuns: 5,
    storageBytes: 100 * GIB, additionalActiveUserStorageBytes: 10 * GIB,
    computeCreditMicros: 10_000_000, additionalActiveUserComputeCreditMicros: 3_000_000, unlimitedProjects: true,
  }),
});

export interface OrganizationEntitlements {
  deployment: 'hosted' | 'private';
  plan: HostedPlanId | null;
  planName: string;
  monthlyBasePriceCents: number | null;
  includedActiveUsers: number | null;
  monthlyAdditionalActiveUserPriceCents: number | null;
  maxMembers: number | null;
  currentMemberCount: number;
  overMemberLimit: boolean;
  /** People a Team covers when nothing bills a new seat (a gifted Team and
   * the seats bought beside it); null when anyone may join. Never pauses
   * agents: only someone new waits for a free seat. */
  seatLimit: number | null;
  memberAdmissionAllowed: boolean;
  agentRunAdmissionAllowed: boolean;
  maxActiveAgentRuns: number | null;
  /** Managed-storage quota: the plan's storage plus packs. Null means unmetered
   * (private installations, whose operator may still cap managed storage). */
  storageQuotaBytes: number | null;
  /** The plan's own storage for its active users, before any packs. */
  includedStorageBytes: number | null;
  /** Paid packs in effect (billing-verified; none once their subscription lapses). */
  storagePacks: number;
  /** Operator-gifted packs, which apply on any plan until removed. */
  giftedStoragePacks: number;
  /** Bytes one storage pack adds. */
  storagePackBytes: number;
  /** Managed compute credit each month: the plan's plus packs. Null means
   * unmetered (private installations). */
  computeCreditMicros: number | null;
  /** The plan's own compute credit for its active users, before any packs. */
  includedComputeCreditMicros: number | null;
  /** Paid compute packs in effect (billing-verified; none once their subscription lapses). */
  computePacks: number;
  /** Operator-gifted compute packs, which apply on any plan until removed. */
  giftedComputePacks: number;
  /** Credit one compute pack adds each month. */
  computePackCreditMicros: number;
  unlimitedProjects: true;
}

export function isHostedPlanId(value: unknown): value is HostedPlanId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(HOSTED_PLANS, value);
}

export function hostedPlan(plan: HostedPlanId): HostedPlan {
  return HOSTED_PLANS[plan];
}

/** Billing calls this helper rather than duplicating per-seat pricing rules.
 * `plan` is the billed plan: 'free' for a subscription of packs alone. */
export function hostedMonthlyPriceCents(plan: HostedPlanId, activeUsers: number, storagePacks = 0, computePacks = 0): number {
  const definition = hostedPlan(plan);
  const users = Math.max(0, Math.floor(Number(activeUsers) || 0));
  const additional = Math.max(0, users - definition.includedActiveUsers);
  const count = (packs: number) => Math.max(0, Math.floor(Number(packs) || 0));
  return definition.monthlyBasePriceCents
    + additional * definition.monthlyAdditionalActiveUserPriceCents
    + count(storagePacks) * STORAGE_PACK.monthlyPriceCents + count(computePacks) * MONTHLY_COMPUTE_PACK.monthlyPriceCents;
}

/** Shared agent concurrency for the organization's current active-user count. */
export function hostedActiveAgentRuns(plan: HostedPlanId, activeUsers: number): number {
  const definition = hostedPlan(plan);
  const users = Math.max(0, Math.floor(Number(activeUsers) || 0));
  const additional = Math.max(0, users - definition.includedActiveUsers);
  return definition.maxActiveAgentRuns + additional * definition.additionalActiveUserAgentRuns;
}

/** The plan's own managed storage for its active users, before packs. */
export function hostedIncludedStorageBytes(plan: HostedPlanId, activeUsers: number): number {
  const definition = hostedPlan(plan);
  const users = Math.max(0, Math.floor(Number(activeUsers) || 0));
  const additional = Math.max(0, users - definition.includedActiveUsers);
  return definition.storageBytes + additional * definition.additionalActiveUserStorageBytes;
}

/** Managed storage for the plan, its active users and its storage packs.
 * Paid packs are the ones in force: billing clears them once their
 * subscription lapses. Packs the operator gifted count on any plan. */
export function hostedStorageQuotaBytes(plan: HostedPlanId, activeUsers: number, storagePacks = 0, giftedStoragePacks = 0): number {
  const packs = Math.max(0, Math.floor(Number(storagePacks) || 0));
  const gifted = Math.max(0, Math.floor(Number(giftedStoragePacks) || 0));
  return hostedIncludedStorageBytes(plan, activeUsers) + (packs + gifted) * STORAGE_PACK.bytes;
}

/** The plan's own compute credit each month for its active users, before packs. */
export function hostedIncludedComputeCreditMicros(plan: HostedPlanId, activeUsers: number): number {
  const definition = hostedPlan(plan);
  const users = Math.max(0, Math.floor(Number(activeUsers) || 0));
  const additional = Math.max(0, users - definition.includedActiveUsers);
  return definition.computeCreditMicros + additional * definition.additionalActiveUserComputeCreditMicros;
}

/** Compute credit each month for the plan, its active users and its packs,
 * counted like storage packs. */
export function hostedComputeCreditMicros(plan: HostedPlanId, activeUsers: number, computePacks = 0, giftedComputePacks = 0): number {
  const packs = Math.max(0, Math.floor(Number(computePacks) || 0));
  const gifted = Math.max(0, Math.floor(Number(giftedComputePacks) || 0));
  return hostedIncludedComputeCreditMicros(plan, activeUsers) + (packs + gifted) * MONTHLY_COMPUTE_PACK.creditMicros;
}

/** Packs an organization holds: paid ones on the subscription, gifted ones from the operator. */
export interface OrganizationPacks {
  storagePacks?: number;
  giftedStoragePacks?: number;
  computePacks?: number;
  giftedComputePacks?: number;
  /** Organization.seatLimit: the seats a gifted Team covers. */
  seatLimit?: number | null;
}

/** Private installations deliberately have no monetization limits. */
export function organizationEntitlements(plan: HostedPlanId, hosted: boolean,
  currentMemberCount = 0, held: OrganizationPacks = {}): OrganizationEntitlements {
  const members = Math.max(0, Math.floor(Number(currentMemberCount) || 0));
  const count = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));
  const packs = count(held.storagePacks);
  const gifted = count(held.giftedStoragePacks);
  const computePacks = count(held.computePacks);
  const giftedCompute = count(held.giftedComputePacks);
  if (!hosted) return {
    deployment: 'private', plan: null, planName: 'Private installation',
    monthlyBasePriceCents: null, includedActiveUsers: null,
    monthlyAdditionalActiveUserPriceCents: null, maxMembers: null,
    currentMemberCount: members, overMemberLimit: false, seatLimit: null,
    memberAdmissionAllowed: true, agentRunAdmissionAllowed: true,
    maxActiveAgentRuns: null, storageQuotaBytes: null, includedStorageBytes: null, storagePacks: packs,
    giftedStoragePacks: gifted, storagePackBytes: STORAGE_PACK.bytes,
    computeCreditMicros: null, includedComputeCreditMicros: null, computePacks,
    giftedComputePacks: giftedCompute, computePackCreditMicros: COMPUTE_PACK.creditMicros, unlimitedProjects: true,
  };
  const definition = hostedPlan(plan);
  const overMemberLimit = definition.maxMembers != null && members > definition.maxMembers;
  const seatLimit = plan === 'team' && held.seatLimit != null ? Math.max(1, count(held.seatLimit)) : null;
  return {
    deployment: 'hosted', plan, planName: definition.name,
    monthlyBasePriceCents: definition.monthlyBasePriceCents,
    includedActiveUsers: definition.includedActiveUsers,
    monthlyAdditionalActiveUserPriceCents: definition.monthlyAdditionalActiveUserPriceCents,
    maxMembers: definition.maxMembers,
    currentMemberCount: members,
    overMemberLimit,
    seatLimit,
    memberAdmissionAllowed: (definition.maxMembers == null || members < definition.maxMembers) && (seatLimit == null || members < seatLimit),
    agentRunAdmissionAllowed: !overMemberLimit,
    maxActiveAgentRuns: hostedActiveAgentRuns(plan, members),
    storageQuotaBytes: hostedStorageQuotaBytes(plan, members, packs, gifted),
    includedStorageBytes: hostedIncludedStorageBytes(plan, members),
    storagePacks: packs,
    giftedStoragePacks: gifted,
    storagePackBytes: STORAGE_PACK.bytes,
    computeCreditMicros: hostedComputeCreditMicros(plan, members, computePacks, giftedCompute),
    includedComputeCreditMicros: hostedIncludedComputeCreditMicros(plan, members),
    computePacks,
    giftedComputePacks: giftedCompute,
    computePackCreditMicros: COMPUTE_PACK.creditMicros,
    unlimitedProjects: true,
  };
}

export class EntitlementError extends Error {
  readonly status = 409;
  readonly code = 'plan_limit';

  constructor(message: string) {
    super(message);
    this.name = 'EntitlementError';
  }
}
