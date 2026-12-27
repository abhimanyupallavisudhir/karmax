import { ProviderCapacityFull } from '../agent/limits.js';
import { BRAND } from '../domain/brand.js';
import { COMPUTE_PACK, COMPUTE_TERMS, COMPUTE_TRIAL, computeChargeMicros, creditMultiplierAt, prepaidExpiry } from '../domain/entitlements.js';
import { machineSize, providerDefaults, type AccountPool } from '../domain/computer-limits.js';
import { flyComputeDollarsPerSecond, flyGuest, flyVolumeDollarsPerSecond } from './fly.js';
import { agent37ComputeDollarsPerHour, agent37DiskDollarsPerHour } from './agent37.js';
import { costMicrosPerSecond } from './runners.js';
import type { Store } from '../store/db.js';
import { providerName } from './connections.js';
import { accountRoom } from './account-room.js';

/** Managed compute: tasks of an organization without its own provider account
 * run on the installation's (src/world/connections.ts MANAGED_COMPUTE), and
 * what they use is charged to the organization's monthly compute credit at
 * tavya's prices (COMPUTE_PRICE_MULTIPLIER × the provider's own, or the
 * organization's own markup from when the operator set it; what else the
 * credit pays for, at cost: passThroughMultiplier). Wiki
 * features/managed-compute. */

/** This month's compute is spent (or the plan has none). Like a provider limit
 * that is full, only time or a person frees it (a pack, a plan, the next
 * month), so the task waits for it as for a machine ('world-capacity'),
 * parking its world, and carries on by itself once there is credit again. */
export class ComputeCreditExhausted extends ProviderCapacityFull {
  constructor(message: string) {
    super(message);
    this.name = 'ComputeCreditExhausted';
  }
}

/** The installation's account runs as many machines as it may at once. */
export class ManagedComputeBusy extends ProviderCapacityFull {
  constructor(message: string) {
    super(message);
    this.name = 'ManagedComputeBusy';
  }
}

export interface ComputeCredit {
  /** The calendar month (UTC) the credit is for: [from, to). */
  from: number;
  to: number;
  /** Monthly credit in USD micros at tavya's prices; null when unmetered
   * (a private installation). */
  creditMicros: number | null;
  /** Prepaid credit (credit packs and auto top-ups) this month may draw on:
   * used after the month's own credit, oldest first, each purchase until used
   * or a year after it was paid for (prepaidCredit). */
  topUpMicros: number;
  /** The free trial, while it lasts and the month it ended in: what it adds
   * to this month (`monthMicros`), drawn before the month's own credit. */
  trial?: TrialCredit;
  /** Charged so far this month, at tavya's prices. */
  usedMicros: number;
  /** Held for work running now and not yet booked (compute holds). */
  heldMicros: number;
  /** What new work may still use: credit + top-ups + trial − used − held. */
  availableMicros: number | null;
  /** What the provider charged for it (the operator's cost). */
  costMicros: number;
  /** Machine time this month, in seconds. */
  seconds: number;
  byProvider: Array<{ provider: string; usedMicros: number; seconds: number }>;
}

export function computeMonth(now: number): { from: number; to: number } {
  const date = new Date(now);
  return { from: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), to: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) };
}

/** A free trial's credit (COMPUTE_TRIAL), at tavya's prices. */
export interface TrialCredit {
  creditMicros: number;
  startsAt: number;
  endsAt: number;
  /** Drawn so far: managed use from its start, up to its credit. */
  usedMicros: number;
  /** What is still usable: nothing once it has ended. */
  leftMicros: number;
  /** What it adds to the month asked about: what that month drew from it, and
   * what is left. */
  monthMicros: number;
}

/** The organization's trial as seen from `month` at `now`. Managed use from
 * its start draws on it first, until it is used up or ends, so a month's own
 * credit counts only the rest. */
export async function trialCredit(store: Store, organizationId: string, month: { from: number; to: number },
  now = Date.now()): Promise<TrialCredit | undefined> {
  const trial = await store.computeTrial(organizationId);
  if (!trial) return undefined;
  const drawnBy = async (at: number) => {
    const to = Math.min(at, trial.endsAt);
    if (to <= trial.startsAt) return 0;
    const used = (await store.managedComputeCosts(trial.startsAt, to, organizationId))
      .reduce((total, row) => total + row.chargedMicros, 0);
    return Math.min(trial.creditMicros, used);
  };
  const usedMicros = await drawnBy(trial.endsAt);
  const leftMicros = now < trial.endsAt ? trial.creditMicros - usedMicros : 0;
  const monthMicros = (await drawnBy(month.to)) - (await drawnBy(month.from)) + leftMicros;
  return { creditMicros: trial.creditMicros, startsAt: trial.startsAt, endsAt: trial.endsAt, usedMicros, leftMicros, monthMicros };
}

/** Start the free trial of a new organization's owner (COMPUTE_TRIAL), once
 * per person: hosted only. */
export async function startComputeTrial(store: Store, organizationId: string, userId: string, now = Date.now()): Promise<boolean> {
  if (!store.hosted) return false;
  return store.startComputeTrial({ userId, organizationId, creditMicros: COMPUTE_TRIAL.creditMicros,
    startsAt: now, endsAt: now + COMPUTE_TRIAL.days * 24 * 60 * 60_000 });
}

const monthKey = (at: number) => new Date(at).toISOString().slice(0, 7);
const monthStart = (key: string) => Date.parse(`${key}-01T00:00:00Z`);

/** An organization's managed compute this month against its credit. Usage
 * arrives as providers report it (E2B when a sandbox pauses, at most an hour
 * on Hobby; VMs each sweep); until then the holds of the work that ran
 * stand in for it. */
export async function computeCredit(store: Store, organizationId: string, now = Date.now()): Promise<ComputeCredit> {
  const month = computeMonth(now);
  const costs = await store.managedComputeCosts(month.from, month.to, organizationId);
  const entitlements = await store.organizationEntitlements(organizationId);
  const costMicros = costs.reduce((total, row) => total + row.costMicros, 0);
  const creditMicros = entitlements.computeCreditMicros;
  const topUpMicros = creditMicros == null ? 0 : (await topUpBalance(store, organizationId, creditMicros, now));
  const trial = creditMicros == null ? undefined : await trialCredit(store, organizationId, month, now);
  const heldMicros = creditMicros == null ? 0 : await store.computeHeldChargeMicros(organizationId, now);
  const usedMicros = costs.reduce((total, row) => total + row.chargedMicros, 0);
  return { ...month, creditMicros, topUpMicros, ...(trial ? { trial } : {}), usedMicros, heldMicros,
    availableMicros: creditMicros == null ? null : creditMicros + topUpMicros + (trial?.monthMicros ?? 0) - usedMicros - heldMicros, costMicros,
    seconds: costs.reduce((total, row) => total + row.seconds, 0),
    byProvider: costs.map((row) => ({ provider: row.provider, usedMicros: row.chargedMicros, seconds: row.seconds }))
      .sort((a, b) => b.usedMicros - a.usedMicros) };
}

/** How long after a month ends its usage is taken as complete, so what it
 * drew from prepaid credit is written down for good. */
const MONTH_SETTLE_MS = 6 * 60 * 60_000;

/** One prepaid credit purchase as the ledger sees it (wiki
 * features/managed-compute § Prepaid credit). */
export interface PrepaidGrant {
  id: string;
  /** auto / manual: bought; gift: given by the operator, at no charge. */
  kind: 'auto' | 'manual' | 'gift';
  packs: number;
  creditMicros: number;
  amountCents: number;
  settledAt: number;
  /** None: bought before prepaid credit expired; it lasts until used. */
  expiresAt?: number;
  /** What it holds now: its credit less what months drew from it, this
   * month's use beyond the month's own credit included. Nothing once expired. */
  leftMicros: number;
  /** What it still held when it expired, or (a removed gift) was taken back. */
  expiredMicros?: number;
  /** A gift: who gave it, their note, and when it was taken back if it was. */
  grantedBy?: string;
  note?: string;
  removedAt?: number;
}

export interface PrepaidCredit {
  grants: PrepaidGrant[];
  /** Prepaid credit left now, across unexpired purchases. */
  balanceMicros: number;
  /** What prepaid credit adds to this month: what unexpired purchases held
   * when it began (less earlier months' draws), and what purchases that
   * expired during it covered before they expired. */
  monthMicros: number;
  /** The soonest expiry still to come, and what will be left then if nothing
   * more is used. */
  nextExpiry?: { at: number; micros: number };
}

/** A purchase's place in the spend order: the soonest to expire first (so
 * expiry costs least), then the oldest; credit that never expires last. */
function spendOrder(a: { expiresAt?: number; settledAt: number; id: string }, b: { expiresAt?: number; settledAt: number; id: string }): number {
  return (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.settledAt - b.settledAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export { prepaidExpiry };

/** Charged use in [from, to). */
async function usedBetween(store: Store, organizationId: string, from: number, to: number): Promise<number> {
  if (to <= from) return 0;
  return (await store.managedComputeCosts(from, to, organizationId)).reduce((total, row) => total + row.chargedMicros, 0);
}

/** What the free trial covered of use in [from, to): it is drawn first. */
async function trialDrawn(store: Store, organizationId: string, from: number, to: number,
  trial: { creditMicros: number; startsAt: number; endsAt: number } | undefined): Promise<number> {
  if (!trial || to <= trial.startsAt || from >= trial.endsAt) return 0;
  const drawnBy = async (at: number) => {
    const end = Math.min(at, trial.endsAt);
    return end <= trial.startsAt ? 0 : Math.min(trial.creditMicros, await usedBetween(store, organizationId, trial.startsAt, end));
  };
  return (await drawnBy(to)) - (await drawnBy(from));
}

type Ledger = Array<{ id: string; kind: PrepaidGrant['kind']; packs: number; creditMicros: number; amountCents: number; settledAt: number;
  expiresAt?: number; expiredMicros?: number; remaining: number; grantedBy?: string; note?: string; removedAt?: number }>;

/** Draws a month's use beyond its own credit (`allowance`, after the trial)
 * from `ledger`, in spend order, up to `to`. The month is cut at every expiry
 * inside it, so a purchase covers only use made before it expired. Returns
 * what each purchase covered; `ledger`'s remainders go down by as much. */
async function drawMonth(store: Store, organizationId: string, ledger: Ledger, from: number, to: number, allowance: number,
  trial: { creditMicros: number; startsAt: number; endsAt: number } | undefined): Promise<Map<string, number>> {
  const drawn = new Map<string, number>();
  // Purchases expired before the month began cover none of it.
  const candidates = ledger.filter((grant) => grant.remaining > 0 && (grant.expiresAt === undefined || grant.expiresAt > from));
  if (!candidates.length) return drawn;
  const points = [...new Set(candidates.map((grant) => grant.expiresAt).filter((at): at is number => at !== undefined && at > from && at < to)), to]
    .sort((a, b) => a - b);
  let before = 0;
  for (const point of points) {
    const over = Math.max(0, (await usedBetween(store, organizationId, from, point)) - allowance
      - (await trialDrawn(store, organizationId, from, point, trial)));
    let need = Math.max(0, over - before);
    before = over;
    // Live for all of [previous point, point): paid before its end (a purchase
    // made in a month pays for that month's use beyond its credit), unexpired.
    for (const grant of candidates) {
      if (!need) break;
      if (grant.settledAt >= point || (grant.expiresAt !== undefined && grant.expiresAt < point) || grant.remaining <= 0) continue;
      const take = Math.min(need, grant.remaining);
      grant.remaining -= take; need -= take;
      drawn.set(grant.id, (drawn.get(grant.id) ?? 0) + take);
    }
  }
  return drawn;
}

/** The organization's prepaid credit at `now`: every paid purchase with what
 * it holds. A month uses its own credit (the trial's, then the plan's)
 * first; what it used beyond that it drew from purchases in spend order
 * (spendOrder). A closed month's draws are recorded per purchase
 * (compute_credit_draws); an open one's are worked out the same way. With
 * `close`, months that have settled are closed, and a purchase that expired
 * in one has what it still held recorded (its breakage). */
export async function prepaidCredit(store: Store, organizationId: string, allowanceMicros: number, now = Date.now(),
  close = false, detail = true): Promise<PrepaidCredit> {
  const ledger: Ledger = (await store.computeTopUps(organizationId))
    // A gift removed before it began never counted.
    .filter((topUp) => topUp.state === 'paid' && topUp.settledAt !== undefined && topUp.settledAt <= now
      && !(topUp.revokedAt !== undefined && topUp.revokedAt <= topUp.settledAt))
    .map((topUp) => ({ id: topUp.id, kind: topUp.kind, packs: topUp.packs, creditMicros: topUp.creditMicros, amountCents: topUp.amountCents,
      settledAt: topUp.settledAt!, ...(topUp.expiresAt !== undefined ? { expiresAt: topUp.expiresAt } : {}),
      ...(topUp.expiredMicros !== undefined ? { expiredMicros: topUp.expiredMicros } : {}), remaining: topUp.creditMicros,
      ...(topUp.kind === 'gift' ? { grantedBy: topUp.requestedBy, ...(topUp.note ? { note: topUp.note } : {}) } : {}),
      ...(topUp.revokedAt !== undefined && topUp.revokedAt <= now ? { removedAt: topUp.revokedAt } : {}) }))
    .sort(spendOrder);
  // A removed gift ends when it was removed, as if it expired then, but keeps
  // its place in the spend order: what it covered before stays covered by it,
  // and only what it had left is taken back.
  for (const grant of ledger) if (grant.removedAt !== undefined && (grant.expiresAt === undefined || grant.removedAt < grant.expiresAt))
    grant.expiresAt = grant.removedAt;
  if (!ledger.length) return { grants: [], balanceMicros: 0, monthMicros: 0 };
  const months = new Map((await store.computeCreditMonths(organizationId)).map((row) => [row.month, row]));
  const recorded = new Map<string, Array<{ topUpId: string; drawnMicros: number }>>();
  for (const draw of await store.computeCreditDraws(organizationId))
    recorded.set(draw.month, [...(recorded.get(draw.month) ?? []), draw]);
  const trial = await store.computeTrial(organizationId);
  const current = monthKey(now);
  for (let key = monthKey(Math.min(...ledger.map((grant) => grant.settledAt))); key < current;) {
    const from = monthStart(key), next = computeMonth(from).to;
    const row = months.get(key);
    let closed = row?.drawnMicros !== undefined;
    if (closed) {
      const draws = recorded.get(key);
      if (draws) {
        for (const draw of draws) {
          const grant = ledger.find((entry) => entry.id === draw.topUpId);
          if (grant) grant.remaining = Math.max(0, grant.remaining - draw.drawnMicros);
        }
      } else {
        // Closed before draws were kept per purchase: it drew its total in
        // the order of the time (oldest first; nothing expired then).
        let need = row!.drawnMicros!;
        for (const grant of [...ledger].sort((a, b) => a.settledAt - b.settledAt || (a.id < b.id ? -1 : 1))) {
          if (!need) break;
          if (grant.settledAt >= next) continue;
          const take = Math.min(need, grant.remaining);
          grant.remaining -= take; need -= take;
        }
      }
    } else {
      const allowance = row?.allowanceMicros ?? allowanceMicros;
      const drawn = await drawMonth(store, organizationId, ledger, from, next, allowance, trial);
      if (close && now >= next + MONTH_SETTLE_MS)
        closed = await store.closeComputeCreditMonth(organizationId, key, { allowanceMicros: allowance,
          draws: [...drawn].map(([topUpId, drawnMicros]) => ({ topUpId, drawnMicros })) }) || closed;
    }
    // Breakage: what a purchase still held when it expired, once its month is closed.
    if (close && closed) for (const grant of ledger)
      if (grant.expiresAt !== undefined && grant.expiresAt >= from && grant.expiresAt < next && grant.expiredMicros === undefined) {
        grant.expiredMicros = grant.remaining;
        (await store.setComputeTopUpExpired(grant.id, grant.remaining));
      }
    key = monthKey(next);
  }
  // This month: purchases that expired during it covered its use up to then.
  const month = computeMonth(now);
  const expiring = ledger.filter((grant) => grant.expiresAt !== undefined && grant.expiresAt > month.from && grant.expiresAt <= now && grant.remaining > 0);
  const live = (grant: Ledger[number]) => grant.expiresAt === undefined || grant.expiresAt > now;
  const atStart = new Map(ledger.map((grant) => [grant.id, grant.remaining]));
  let coveredByExpired = 0;
  if (expiring.length) {
    const last = Math.max(...expiring.map((grant) => grant.expiresAt!));
    const drawn = await drawMonth(store, organizationId, ledger, month.from, last, allowanceMicros, trial);
    for (const grant of expiring) coveredByExpired += drawn.get(grant.id) ?? 0;
    // Live purchases keep what they held at the month's start: their share of
    // this month's use is counted against the month as a whole.
    for (const grant of ledger) if (live(grant)) grant.remaining = atStart.get(grant.id)!;
  }
  const monthMicros = ledger.filter(live).reduce((total, grant) => total + grant.remaining, 0) + coveredByExpired;
  // The hot path (computeCredit, holds) needs only that.
  if (!detail) return { grants: [], balanceMicros: 0, monthMicros };
  // What is left now: this month's use beyond its own credit, less what the
  // expired purchases covered, drawn from the live ones in spend order.
  const usedNow = await usedBetween(store, organizationId, month.from, month.to);
  const heldNow = await store.computeHeldChargeMicros(organizationId, now);
  const trialNow = await trialCredit(store, organizationId, month, now);
  let over = Math.max(0, usedNow + heldNow - allowanceMicros - (trialNow?.monthMicros ?? 0) - coveredByExpired);
  const left = new Map<string, number>();
  for (const grant of ledger) {
    if (!live(grant)) { left.set(grant.id, 0); continue; }
    const take = Math.min(over, grant.remaining);
    over -= take;
    left.set(grant.id, grant.remaining - take);
  }
  const grants = ledger.map((grant) => ({ id: grant.id, kind: grant.kind, packs: grant.packs, creditMicros: grant.creditMicros,
    amountCents: grant.amountCents, settledAt: grant.settledAt, ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
    ...(grant.grantedBy ? { grantedBy: grant.grantedBy } : {}), ...(grant.note ? { note: grant.note } : {}),
    ...(grant.removedAt !== undefined ? { removedAt: grant.removedAt } : {}),
    leftMicros: left.get(grant.id) ?? 0,
    ...(grant.expiredMicros !== undefined ? { expiredMicros: grant.expiredMicros }
      : !live(grant) ? { expiredMicros: grant.remaining } : {}) }));
  const upcoming = grants.filter((grant) => grant.expiresAt !== undefined && grant.expiresAt > now && grant.leftMicros > 0)
    .sort((a, b) => a.expiresAt! - b.expiresAt!)[0];
  return { grants, monthMicros, balanceMicros: grants.reduce((total, grant) => total + grant.leftMicros, 0),
    ...(upcoming ? { nextExpiry: { at: upcoming.expiresAt!, micros: grants.filter((grant) => grant.expiresAt === upcoming.expiresAt)
      .reduce((total, grant) => total + grant.leftMicros, 0) } } : {}) };
}

/** Prepaid credit this month adds to the organization's credit
 * (prepaidCredit's monthMicros): what new work may draw on once the month's
 * own credit is used. */
export async function topUpBalance(store: Store, organizationId: string, allowanceMicros: number, now = Date.now(),
  close = false): Promise<number> {
  return (await prepaidCredit(store, organizationId, allowanceMicros, now, close, false)).monthMicros;
}

/** Unused prepaid credit is a liability (owner, 2026-12-05): every
 * organization's balance and when it expires, and what has expired
 * (breakage), from the recorded ledger (GET /api/settings/prepaid-credit).
 * Gifted packs were never paid for, so they are no liability: their unused
 * credit is `giftedMicros` (what the operator still owes in compute), and
 * what they lost at expiry or removal is not breakage. */
export async function prepaidCreditReport(store: Store, now = Date.now()): Promise<{
  asOf: number;
  totals: { liabilityMicros: number; neverExpiringMicros: number; expiringWithin90DaysMicros: number; expiredMicros: number; organizations: number;
    giftedMicros: number };
  organizations: Array<{ organizationId: string; name?: string; balanceMicros: number; giftedMicros: number; nextExpiry?: { at: number; micros: number };
    grants: PrepaidGrant[] }>;
}> {
  const organizations = [];
  const totals = { liabilityMicros: 0, neverExpiringMicros: 0, expiringWithin90DaysMicros: 0, expiredMicros: 0, organizations: 0, giftedMicros: 0 };
  for (const organizationId of await store.organizationsWithComputeTopUps()) {
    const allowance = (await store.organizationEntitlements(organizationId)).computeCreditMicros ?? 0;
    const ledger = await prepaidCredit(store, organizationId, allowance, now);
    let paid = 0, gifted = 0;
    for (const grant of ledger.grants) {
      if (grant.kind === 'gift') { gifted += grant.leftMicros; continue; }
      paid += grant.leftMicros;
      totals.expiredMicros += grant.expiredMicros ?? 0;
      if (grant.expiresAt === undefined) totals.neverExpiringMicros += grant.leftMicros;
      else if (grant.expiresAt <= now + 90 * 24 * 60 * 60_000) totals.expiringWithin90DaysMicros += grant.leftMicros;
    }
    totals.liabilityMicros += paid;
    totals.giftedMicros += gifted;
    if (paid > 0) totals.organizations++;
    organizations.push({ organizationId, name: (await store.getOrganization(organizationId))?.name, balanceMicros: paid, giftedMicros: gifted,
      ...(ledger.nextExpiry ? { nextExpiry: ledger.nextExpiry } : {}), grants: ledger.grants });
  }
  return { asOf: now, totals, organizations: organizations.sort((a, b) => b.balanceMicros - a.balanceMicros || b.giftedMicros - a.giftedMicros) };
}

/** Hourly, for organizations with prepaid credit: record the running month's
 * credit, close the months that have settled and record expired credit. */
export async function closeComputeMonths(store: Store, now = Date.now()): Promise<void> {
  for (const organizationId of await store.organizationsWithComputeTopUps()) {
    const allowance = (await store.organizationEntitlements(organizationId)).computeCreditMicros;
    if (allowance == null) continue;
    (await store.setComputeCreditMonth(organizationId, monthKey(now), { allowanceMicros: allowance }));
    (await prepaidCredit(store, organizationId, allowance, now, true, false));
  }
}

const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Where an organization's owners add credits: its own Plan & billing, as a
 * full address when the installation's public one is known, so an agent told
 * it ran out can hand people the link (wiki features/managed-compute). */
export async function creditsUrl(store: Store, organizationId: string, publicUrl = process.env.KARMAX_PUBLIC_URL): Promise<string> {
  const slug = (await store.getOrganization(organizationId).catch(() => undefined))?.slug;
  return `${(publicUrl ?? '').trim().replace(/\/$/, '')}${slug ? `/${encodeURIComponent(slug)}` : ''}/settings#settings-plan`;
}

/** Why work cannot go on: the organization's tavya credits (the compute
 * credit: computers, the included model and what agents buy on it) are spent.
 * Every such message starts "Out of credits:" (the console and the workflow
 * read that) and names Plan & billing with its address. */
function exhausted(credit: ComputeCredit, provider: string, url: string): ComputeCreditExhausted {
  // The included model (wiki features/included-model) draws on the same credit.
  const own = provider === 'openrouter' ? 'connect your own agent login or API key in Settings → Agents'
    : `connect your own ${providerName(provider)} account in Settings → Computers`;
  const billing = `Plan & billing (${url})`;
  if (!credit.creditMicros && !credit.topUpMicros) {
    const trial = credit.trial;
    if (!trial) return new ComputeCreditExhausted(`Out of credits: ${provider === 'openrouter' ? `AI models through ${BRAND}` : `${BRAND}'s computers`} `
      + `come with a paid plan or a $${COMPUTE_PACK.priceCents / 100} pack. Choose one in ${billing}, or ${own}.`);
    const state = trial.leftMicros > 0 ? `is used up or held by work running now (it ends on ${day(trial.endsAt)})`
      : trial.usedMicros < trial.creditMicros ? `ended on ${day(trial.endsAt)}` : 'is used up';
    return new ComputeCreditExhausted(`Out of credits: your ${dollars(trial.creditMicros)} free trial ${state}. `
      + `Choose a plan in ${billing}, or ${own}.`);
  }
  const renews = day(credit.to);
  const total = credit.creditMicros! + credit.topUpMicros + (credit.trial?.monthMicros ?? 0);
  const spent = `this month's ${dollars(total)} of ${BRAND} credits is used up${credit.heldMicros > 0 && credit.usedMicros < total ? ' or held by work running now' : ''}`;
  // No monthly credit (Free with packs bought): nothing renews, and auto
  // top-up needs a subscription's saved card.
  if (!credit.creditMicros) return new ComputeCreditExhausted(`Out of credits: ${spent}. Add credits in ${billing}, or ${own}.`);
  return new ComputeCreditExhausted(`Out of credits: ${spent}. `
    + `Add credits or turn on auto top-up in ${billing}, or ${own}. They renew on ${renews}.`);
}

/** Hold a generation's quote (provider cost micros) against the credit until
 * `until` or until what it cost is booked (closeComputeHold). False when the
 * organization's compute is unmetered (nothing to hold); refused with
 * ComputeCreditExhausted, naming the quote and what is left, when the credit
 * cannot cover it (wiki features/generate). */
export async function holdGeneration(store: Store, request: { id: string; organizationId: string; taskId?: string; costMicros: number;
  until: number; what: string; provider?: string }, now = Date.now()): Promise<boolean> {
  if (!store.hosted) return false;
  const entitlements = await store.organizationEntitlements(request.organizationId);
  if (entitlements.computeCreditMicros == null) return false;
  const creditMicros = entitlements.computeCreditMicros + (await topUpBalance(store, request.organizationId, entitlements.computeCreditMicros, now))
    + ((await trialCredit(store, request.organizationId, computeMonth(now), now))?.monthMicros ?? 0);
  if (await store.holdSpend({ id: request.id, organizationId: request.organizationId, ...(request.taskId ? { taskId: request.taskId } : {}),
    provider: request.provider ?? 'openrouter', amountMicros: request.costMicros, until: request.until }, creditMicros, now)) return true;
  const credit = await computeCredit(store, request.organizationId, now);
  const charge = computeChargeMicros(request.costMicros, creditMultiplierAt(await store.creditPricing(request.organizationId),
    { kind: 'agent.cost', provider: request.provider ?? 'openrouter' }, now));
  throw new ComputeCreditExhausted(`Out of credits: ${request.what} would cost up to ${dollars(charge)} of ${BRAND} credits; `
    + `${dollars(Math.max(0, credit.availableMicros ?? 0))} is left. Choose a cheaper model, a shorter or smaller one, `
    + `or add credits or turn on auto top-up in Plan & billing (${await creditsUrl(store, request.organizationId)}).`);
}

/** A model request on the credit that the credit left cannot cover, though it
 * is not spent (wiki features/model-gateways § Credit): OpenRouter refuses a
 * request whose most it could cost, its prompt and all the output it asks
 * for, is more than its key's limit. Asks auto top-up for more (kv
 * compute-short). */
export async function modelRequestUnaffordable(store: Store, organizationId: string, neededMicros: number,
  now = Date.now()): Promise<ComputeCreditExhausted> {
  const credit = await computeCredit(store, organizationId, now);
  (await store.kvSet(`compute-short:${organizationId}`, JSON.stringify({ at: now, neededMicros })));
  return new ComputeCreditExhausted(`Out of credits: the model's next request may cost up to ${dollars(neededMicros)} of ${BRAND} credits; `
    + `${dollars(Math.max(0, credit.availableMicros ?? 0))} is left. Add credits or turn on auto top-up in Plan & billing `
    + `(${await creditsUrl(store, organizationId)}), or connect your own agent login or API key in Settings → Agents.`);
}

/** Why managed work on `provider` cannot go on: the credit as it stands. `provider`
 * is a computer's provider, or `openrouter` for any model on the credit (the
 * included model, a model gateway): its way out is a login of one's own. */
export async function outOfCompute(store: Store, organizationId: string, provider: string, now = Date.now()): Promise<ComputeCreditExhausted> {
  return exhausted(await computeCredit(store, organizationId, now), provider, await creditsUrl(store, organizationId));
}

/** Refuse new managed-compute work once this month's credit is spent; with
 * a `machine`, unless the first minutes a hold would need fit
 * (`COMPUTE_HOLD.minStartMs` of it). */
export async function assertComputeCredit(store: Store, organizationId: string, provider: string, now = Date.now(),
  machine?: { shape?: { cpu?: number; memoryMb?: number; diskGb?: number }; taskId?: string; peek?: boolean },
  /** The organization's credit at `now`, when the caller already has it (one
   * routing asks for every provider at once: ComputeRouter.options). */
  known?: Promise<ComputeCredit>): Promise<void> {
  if (!store.hosted) return;
  const credit = await (known ?? computeCredit(store, organizationId, now));
  if (credit.availableMicros == null) return;
  let needed = 1;
  if (machine) {
    const rate = await machineRate(store, { organizationId, provider, ...machine }, now);
    needed = Math.max(1, computeChargeMicros((rate.activeMicrosPerHour + rate.diskMicrosPerHour) * COMPUTE_HOLD.minStartMs / 3_600_000,
      await store.computePriceMultiplier(organizationId, now)));
  }
  if (credit.availableMicros >= needed) return;
  // A look (a preview) asks auto top-up for nothing: nothing was refused.
  if (!machine?.peek) (await store.kvSet(`compute-short:${organizationId}`, JSON.stringify({ at: now, neededMicros: needed })));
  throw exhausted(credit, provider, await creditsUrl(store, organizationId));
}

/** Compute holds (wiki features/managed-compute § Holds): work on a managed
 * computer reserves the cost of its next `windowMs` before it runs and
 * renews it `renewBeforeMs` before the hold ends; it starts only if
 * `minStartMs` of it fits. A hold that cannot be renewed ends the work there:
 * a turn is stopped and its computer parked, a wait on jobs returns. */
export const COMPUTE_HOLD = { windowMs: COMPUTE_TERMS.holdMinutes * 60_000, renewBeforeMs: 5 * 60_000,
  minStartMs: COMPUTE_TERMS.minStartMinutes * 60_000 };

/** Below this much credit left, auto top-up buys more. */
export const COMPUTE_LOW_MICROS = 2_000_000;

export interface MachineRate { activeMicrosPerHour: number; diskMicrosPerHour: number }

/** Providers' list prices (USD an hour), used until a machine's own usage is
 * booked: rounded up from the drivers' fallback prices, so a first hold is
 * never smaller than what the machine costs. */
export function listRate(provider: string, asked: { cpu: number; memoryMb: number; diskGb: number }): MachineRate {
  // Held at the machine it gets (a provider of fixed sizes: the one that covers it, its disk included).
  const shape = { ...asked, ...machineSize(provider, asked) };
  const memoryGb = shape.memoryMb / 1024;
  const perGbMonth = (price: number) => shape.diskGb * price / 730;
  let active = 0, disk = 0;
  switch (provider) {
    case 'aws': {
      const perCpu = memoryGb / shape.cpu > 8 ? 0.06615 : memoryGb / shape.cpu > 4 ? 0.0504 : 0.044625;
      active = shape.cpu * perCpu + 0.005; disk = perGbMonth(0.0952); break;
    }
    case 'gcp': active = shape.cpu * 0.025 + memoryGb * 0.0034 + 0.005; disk = perGbMonth(0.12); break;
    case 'hetzner': active = shape.cpu * 0.02 + 0.001; disk = perGbMonth(0.05); break;
    case 'fly': active = flyComputeDollarsPerSecond(flyGuest(shape)) * 3600; disk = flyVolumeDollarsPerSecond(shape.diskGb) * 3600; break;
    case 'agent37': active = agent37ComputeDollarsPerHour(shape); disk = agent37DiskDollarsPerHour(shape.diskGb); break;
    default: active = costMicrosPerSecond(provider, shape.cpu, shape.memoryMb, 0) * 3600 / 1e6;
  }
  return { activeMicrosPerHour: Math.ceil(active * 1e6), diskMicrosPerHour: Math.ceil(disk * 1e6) };
}

/** What a task's machine costs an hour: what the provider last booked for
 * it, when that was this size, else the list price. */
export async function machineRate(store: Store, input: { organizationId: string; taskId?: string; provider: string;
  shape?: { cpu?: number; memoryMb?: number; diskGb?: number } }, now = Date.now()): Promise<MachineRate> {
  const defaults = providerDefaults(input.provider) ?? { cpu: 2, memoryMb: 2048, diskGb: 20 };
  const shape = { cpu: input.shape?.cpu ?? defaults.cpu, memoryMb: input.shape?.memoryMb ?? defaults.memoryMb, diskGb: input.shape?.diskGb ?? defaults.diskGb };
  const rate = listRate(input.provider, shape);
  if (!input.taskId) return rate;
  const latest = await store.latestManagedUsage(input.organizationId, input.taskId, input.provider, now - 7 * 24 * 60 * 60_000);
  const same = (metadata: Record<string, unknown>, keys: Array<'cpu' | 'memoryMb' | 'diskGb'>) =>
    keys.every((key) => metadata[key] === undefined || Number(metadata[key]) === shape[key]);
  if (latest.active && same(latest.active.metadata, ['cpu', 'memoryMb']))
    rate.activeMicrosPerHour = Math.ceil(latest.active.costMicros / latest.active.seconds * 3600);
  if (latest.disk && same(latest.disk.metadata, ['diskGb']))
    rate.diskMicrosPerHour = Math.ceil(latest.disk.costMicros / latest.disk.seconds * 3600);
  return rate;
}

export interface ComputeHoldRequest {
  id: string; organizationId: string; taskId?: string; worldId?: string; provider: string;
  purpose: 'turn' | 'jobs' | 'machine';
  shape?: { cpu?: number; memoryMb?: number; diskGb?: number };
}

/** Reserve (or renew) a hold for work on a managed computer. Returns when it
 * ends (Infinity when unmetered). A new hold is refused with
 * ComputeCreditExhausted unless `COMPUTE_HOLD.minStartMs` fits; a renewal
 * takes whatever fits, and returns the end it already had when nothing does.
 * Either way a short hold asks auto top-up for more (kv compute-short). */
export async function holdManagedCompute(store: Store, request: ComputeHoldRequest, now = Date.now()): Promise<number> {
  if (!store.hosted) return Infinity;
  const entitlements = await store.organizationEntitlements(request.organizationId);
  if (entitlements.computeCreditMicros == null) return Infinity;
  const existing = await store.computeHold(request.id);
  const rate = await machineRate(store, request, now);
  const creditMicros = entitlements.computeCreditMicros + (await topUpBalance(store, request.organizationId, entitlements.computeCreditMicros, now))
    + ((await trialCredit(store, request.organizationId, computeMonth(now), now))?.monthMicros ?? 0);
  const held = await store.holdCompute({ ...request, ...rate, until: now + COMPUTE_HOLD.windowMs,
    minUntil: existing && !existing.closedAt ? 0 : now + COMPUTE_HOLD.minStartMs }, creditMicros, now);
  const endsAt = held?.endsAt ?? (existing && !existing.closedAt ? existing.endsAt : undefined);
  if (endsAt === undefined || endsAt < now + COMPUTE_HOLD.windowMs)
    (await store.kvSet(`compute-short:${request.organizationId}`, JSON.stringify({ at: now,
      neededMicros: computeChargeMicros((rate.activeMicrosPerHour + rate.diskMicrosPerHour) * COMPUTE_HOLD.windowMs / 3_600_000,
        await store.computePriceMultiplier(request.organizationId, now)) })));
  if (endsAt !== undefined) return endsAt;
  throw exhausted(await computeCredit(store, request.organizationId, now), request.provider, await creditsUrl(store, request.organizationId));
}

/** A managed account's budget and fair share, as its connection states them. */
export interface ManagedBudget { pool?: AccountPool; share?: number }

/** Why the installation's `provider` account has no room now (account-room.ts). */
export interface ManagedNoRoom { reason: string; message: string }

/** Whether the installation's `provider` account has room for one more
 * machine for `organizationId`: its budget, its queue and the fair share
 * (account-room.ts). A refused task with a `taskId` joins the queue. */
export async function managedRoom(store: Store, provider: string, budget: ManagedBudget, organizationId: string,
  request: { cpu?: number; diskGb?: number; taskId?: string; worldId?: string; peek?: boolean } = {}, now = Date.now()): Promise<ManagedNoRoom | undefined> {
  return accountRoom(store, { provider, managed: true, pool: budget.pool, share: budget.share }, { organizationId, ...request }, now);
}

/** Refuse a new machine on the installation's account without room for it:
 * the task waits for one instead of the provider refusing it. */
export async function assertManagedRoom(store: Store, provider: string, budget: ManagedBudget, organizationId: string,
  request: { cpu?: number; diskGb?: number; taskId?: string; worldId?: string } = {}, now = Date.now()): Promise<void> {
  const refusal = await managedRoom(store, provider, budget, organizationId, request, now);
  if (refusal) throw new ManagedComputeBusy(refusal.message);
}
