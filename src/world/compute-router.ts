import { ProviderCapacityFull, ProviderOutage } from '../agent/limits.js';
import { fitAuto, type AutoDimension } from '../domain/auto-size.js';
import { BRAND } from '../domain/brand.js';
import { hourlyPrice, machineShape, type ComputeRegion, type MachineShape } from '../domain/computer.js';
import { cloudProviders, ComputerUnfit, dataSize, DISK_CANNOT_HOLD_DATA, diskHolding, MAX_PRICE_TOO_LOW, type DataDiskNeed, listPriceMicrosPerHour, machineSize, noMachineFor,
  providerDefaults, providerLabel, providerRegion, providerWakeSeconds, type AccountPool, type ComputerFeatures, type ComputerLimits } from '../domain/computer-limits.js';
import { COMPUTE_PRICE_MULTIPLIER, computeChargeMicros } from '../domain/entitlements.js';
import type { ProjectConfig } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { MANAGED_COMPUTE } from './connections.js';
import { assertComputeCredit, computeCredit, ComputeCreditExhausted, listRate, ManagedComputeBusy, managedRoom, type ComputeCredit } from './managed-compute.js';
import { accountRoom, forgetCeiling, noteCeiling } from './account-room.js';
import { accountKey, dequeue, enqueue } from './compute-queue.js';

/**
 * Compute routing (wiki features/compute-routing): the machine a task gets
 * when its Computer says provider "Any" (`ANY_PROVIDER`) instead of naming one.
 *
 * The candidates are the cloud providers the organization can reach, one
 * account each: its own connection when it has one (BYOK), else the
 * installation's managed compute for that provider. Never both: an
 * organization's own account always wins for its provider, so a world is
 * never funded by an account other than the one the organization chose.
 * Between providers, its own accounts compete on price with tavya's unless
 * it set one to "Always use first".
 *
 * A candidate qualifies when its account allows a machine of the task's size,
 * offers what the task needs (a desktop, an outbound allowlist), runs in the
 * region asked for, and is known to have room: managed compute needs credit
 * left this month and room in the account's budget (its CPUs and machines at
 * once, and this organization's fair share of them: managed-compute.ts).
 *
 * The qualifying candidates are tried in this order:
 *   1. a restored world's previous provider (it comes back where it was);
 *   2. candidates not refused for capacity in the last 10 minutes (for a
 *      machine no larger than this one), nor failing their last connection
 *      test, before those that were;
 *   3. an own account set to "Always use first" (`alwaysFirst`, Settings →
 *      Computers) before the rest;
 *   4. the lower cost to the organization per hour for this size
 *      (`customerCost`): an own account at its provider's list price (what
 *      the organization's bill grows by), managed compute at what tavya
 *      takes from the credit (the list price × its multiplier). Until
 *      2026-12-27 every own account came before managed compute, as if it
 *      were already paid for; E2B, Daytona and the VM providers bill by the
 *      second, so an own E2B ran at ~9× tavya's Agent37 (#1778);
 *   5. at the same cost the organization's own account; then the lower list
 *      price (computer-limits.ts), the faster wake, a fixed provider order.
 * A candidate that refuses for capacity, or whose provider is down, gives
 * way to the next (a capacity refusal is remembered, with the machine it
 * refused); only when every one
 * refuses does the task wait for a machine.
 */

/** What a task asks of the machine "Any" picks. */
export interface ComputeNeeds extends MachineShape {
  desktop?: boolean;
  allowlist?: boolean;
  /** Full internet unless the Computer says basic internet is enough (or uses an allowlist). */
  fullInternet?: boolean;
  /** What its world must fetch from tavya itself (tavya-reach.ts), which
   * basic internet never reaches, whatever the Computer says is enough. */
  reachesTavya?: string;
  /** The project data its setup restores (world/data-disk.ts): an account
   * whose disks can't hold it is passed over, and the machine's disk is asked
   * to hold it (computer-limits.ts diskHolding). */
  holdsData?: DataDiskNeed;
  region?: ComputeRegion;
  /** The sizes Auto chose, nobody else (wiki features/auto-computers): an
   * account that allows less gives its most instead of being passed over. */
  auto?: AutoDimension[];
}

/** `needs` as `limits`' account would take them: each size Auto chose at
 * most what it allows (onAccount). A size someone set is judged as asked. */
export function onAccount(needs: ComputeNeeds, limits: ComputerLimits): ComputeNeeds {
  if (!needs.auto?.length) return needs;
  const fitted = fitAuto(machineShape({ resources: needs }), needs.auto, limits);
  return fitted.capped.length ? { ...needs, ...fitted.shape } : needs;
}

/** The sizes a candidate gives that differ from what was asked (Auto's, fitted to it). */
function fittedSize(needs: ComputeNeeds, fitted: ComputeNeeds): MachineShape | undefined {
  const keys = (['cpu', 'memoryMb', 'diskGb'] as const).filter((key) => fitted[key] !== needs[key]);
  return keys.length ? Object.fromEntries(keys.map((key) => [key, fitted[key]])) as MachineShape : undefined;
}

export function computeNeeds(config: Partial<ProjectConfig> | undefined): ComputeNeeds {
  return { ...machineShape(config),
    ...(config?.environment?.flavor === 'desktop' ? { desktop: true } : {}),
    ...(config?.network?.unrestricted === false ? { allowlist: true } : config?.network?.basic ? {} : { fullInternet: true }),
    ...(config?.region ? { region: config.region } : {}) };
}

export type ComputeFunding = 'own' | 'managed';

/** One account a machine comes from: a provider, and whose account of it —
 * the organization's own or tavya's (managed). A provider alone names no
 * account: an organization may reach both its own E2B and tavya's, at very
 * different prices to it. */
export interface ComputeAccount { provider: string; funding: ComputeFunding }

/** Whether `candidate` is `account`. */
export const isAccount = (candidate: ComputeAccount, account: ComputeAccount | undefined): boolean =>
  !!account && candidate.provider === account.provider && candidate.funding === account.funding;

/** One account "Any" could use. */
export interface ComputeOption {
  provider: string;
  funding: ComputeFunding;
  limits: ComputerLimits;
  features: ComputerFeatures;
  region?: ComputeRegion;
  /** Known to have no room now, and why (managed compute in use or out of credit). */
  busy?: string;
  /** The organization's compute credit is spent: what to tell people. */
  outOfCredit?: string;
  /** Why it is tried last: a recent capacity refusal or a failing connection. */
  doubt?: string;
  /** An own account set to "Always use first": tried before cheaper ones. */
  first?: boolean;
}

export interface ComputeCandidate {
  provider: string;
  funding: ComputeFunding;
  /** List price of this size per hour, in USD micros: what candidates are ranked by. */
  priceMicrosPerHour?: number;
  doubt?: string;
  /** With pricing (ComputePricing): what an hour of it takes from the
   * organization's compute credit — tavya's price, whole tenths of a cent
   * (chargeOf); 0 on its own account. What a quote and a ceiling are in. */
  chargeMicrosPerHour?: number;
  /** With pricing: the provider's own price an hour (what credit holds are
   * made at; on its own account, what the organization's bill grows by). */
  costMicrosPerHour?: number;
  /** With pricing: the machine it would get (a provider that sells fixed
   * sizes rounds up; the disk holds the project's data). */
  machine?: Required<MachineShape>;
  /** The sizes Auto chose that this account gives less of: its most. */
  size?: MachineShape;
  /** An own account set to "Always use first" (ComputeOption.first). */
  first?: boolean;
}

export interface RejectedOption {
  provider: string;
  funding: ComputeFunding;
  reason: string;
  busy?: boolean;
  outOfCredit?: string;
  /** It fits and has room, but costs more than the task's ceiling. */
  aboveCeiling?: boolean;
  /** Busy and above the ceiling: why it has no room now (its reason leads with the price). */
  noRoom?: string;
  /** With pricing, for one that fits (busy or above the ceiling): what an hour of it would take. */
  chargeMicrosPerHour?: number;
  costMicrosPerHour?: number;
  machine?: Required<MachineShape>;
}

/** What candidates cost this organization (wiki features/compute-routing § Quote). */
export interface ComputePricing {
  /** tavya's multiplier on managed compute for it (its markup, else COMPUTE_PRICE_MULTIPLIER). */
  multiplier: number;
  /** Whether managed compute is charged to a credit here: not on an
   * installation whose credit is unmetered. */
  metered: boolean;
  /** The task's ceiling (Computer.maxPriceMicrosPerHour): dearer ones are
   * not candidates. */
  ceiling?: number;
}

/** A quote is in whole tenths of a cent, rounded up, so the price people
 * read ("$0.097/h") is exactly the one a quote and a ceiling hold. */
export const QUOTE_STEP_MICROS = 1000;

/** The machine `option` would give a task of `needs`, and what an hour of it
 * costs: the provider's price (managed-compute.ts listRate, what credit is
 * held at) and the credit it takes (× the multiplier, on managed compute
 * only), rounded up to QUOTE_STEP_MICROS. */
export function chargeOf(needs: ComputeNeeds, option: Pick<ComputeOption, 'provider' | 'funding'>, pricing: Pick<ComputePricing, 'multiplier' | 'metered'>):
  { machine: Required<MachineShape>; costMicrosPerHour: number; chargeMicrosPerHour: number } {
  const asked = askedOf(needs, option.provider);
  const machine = { ...asked, ...machineSize(option.provider, asked) };
  const rate = listRate(option.provider, asked);
  const cost = rate.activeMicrosPerHour + rate.diskMicrosPerHour;
  const up = (micros: number) => Math.ceil(micros / QUOTE_STEP_MICROS) * QUOTE_STEP_MICROS;
  return { machine, costMicrosPerHour: cost,
    chargeMicrosPerHour: option.funding === 'managed' && pricing.metered ? up(computeChargeMicros(cost, pricing.multiplier)) : 0 };
}

/** The size asked of `provider` for `needs`: its defaults for what is not
 * said, the disk enough for the project's data. */
function askedOf(needs: ComputeNeeds, provider: string): Required<MachineShape> {
  const defaults = providerDefaults(provider) ?? { cpu: 2, memoryMb: 2048, diskGb: 20 };
  return { cpu: needs.cpu ?? defaults.cpu, memoryMb: needs.memoryMb ?? defaults.memoryMb,
    diskGb: diskHolding(provider, needs.diskGb, needs.holdsData?.diskGb) ?? defaults.diskGb };
}

/** The machine `provider` would make for `needs` (a provider that sells fixed
 * sizes rounds up): what a capacity refusal is remembered for. */
export function machineOf(needs: ComputeNeeds, provider: string): Required<MachineShape> {
  const asked = askedOf(needs, provider);
  return { ...asked, ...machineSize(provider, asked) };
}

export interface ComputeRoute {
  needs: ComputeNeeds;
  /** In the order they are tried. */
  candidates: ComputeCandidate[];
  rejected: RejectedOption[];
  /** The account a task's live world is on, tried first (a quote: the world
   * wakes where it is). Never another account of the same provider. */
  prefer?: ComputeAccount;
  /** The task routed: it waits in the queue of each account that has no room for it. */
  taskId?: string;
  /** The task's price ceiling, when it has one (ComputePricing.ceiling). */
  ceiling?: number;
}

/** A provider refusal is remembered this long, during which a machine at
 * least as large as the one refused is tried last there. */
export const FULL_MEMORY_MS = 10 * 60_000;

/** One remembered refusal: the machine refused, or none when it held for
 * every size (a limit on the number of machines, or a refusal remembered
 * before sizes were). */
interface Refusal { at: number; machine?: Required<MachineShape> }

/** Whether `machine` is at least `refused` in CPU, memory and disk: where the
 * smaller did not fit, it will not either. */
const covers = (machine: Required<MachineShape>, refused: Required<MachineShape>) =>
  machine.cpu >= refused.cpu && machine.memoryMb >= refused.memoryMb && machine.diskGb >= refused.diskGb;

const gb = (mb: number) => (Number.isInteger(mb / 1024) ? String(mb / 1024) : (mb / 1024).toFixed(1));
const REGION_LABEL: Record<ComputeRegion, string> = { eu: 'the EU', us: 'the US' };

/** Why an option cannot take this task, or undefined when it can. */
export function unfit(asked: ComputeNeeds, option: ComputeOption): string | undefined {
  const { limits, features } = option;
  // A size Auto chose never makes an account unfit: it gives its most.
  const needs = onAccount(asked, limits);
  if (needs.cpu != null && limits.cpu != null && needs.cpu > limits.cpu) return `at most ${limits.cpu} CPU`;
  if (needs.memoryMb != null && limits.memoryMb != null && needs.memoryMb > limits.memoryMb) return `at most ${gb(limits.memoryMb)} GB memory`;
  if (needs.diskGb != null && limits.diskGb != null && needs.diskGb > limits.diskGb) return `at most ${limits.diskGb} GB disk`;
  if (needs.desktop && !features.desktop) return 'no desktop';
  if (needs.allowlist && !features.allowlist) return 'no outbound allowlist';
  if (needs.fullInternet && features.internet === 'basic') return 'basic internet only';
  if (needs.reachesTavya && features.internet === 'basic') return `basic internet can't reach ${BRAND}`;
  if (needs.holdsData && limits.diskGb != null && needs.holdsData.diskGb > limits.diskGb)
    return `at most ${limits.diskGb} GB disk${dataReasonEnd(needs.holdsData)}`;
  if (needs.region && option.region !== needs.region) return `not in ${REGION_LABEL[needs.region]}`;
  // Each part fits, but together they may not: a disk only a bigger size takes.
  const none = noMachineFor(option.provider, { ...needs, diskGb: diskHolding(option.provider, needs.diskGb, needs.holdsData?.diskGb) }, limits);
  return none && `at most ${none.maxDiskGb} GB disk with ${none.cpu} CPU`;
}

const dataReasonEnd = (data: DataDiskNeed) => `, and its data needs ${data.diskGb}`;

/** Filter and order the options (the rule above). Pure, so it is tested alone. */
export function rankComputeOptions(needs: ComputeNeeds, options: ComputeOption[], prefer?: ComputeAccount, pricing?: ComputePricing): ComputeRoute {
  const order = cloudProviders();
  const rejected: RejectedOption[] = [];
  const candidates: ComputeCandidate[] = [];
  for (const option of options) {
    const misfit = unfit(needs, option);
    const fitted = onAccount(needs, option.limits);
    // What it would cost, for one that fits: a busy one is still what a wait may get.
    const priced = pricing && !misfit ? chargeOf(fitted, option, pricing) : undefined;
    const above = priced && pricing?.ceiling != null && priced.chargeMicrosPerHour > pricing.ceiling;
    // Above the ceiling and busy too: both, so a person sees what raising the price alone would get.
    const reason = misfit ?? (above ? `${hourlyPrice(priced.chargeMicrosPerHour)}, above ${hourlyPrice(pricing!.ceiling!)}${option.busy ? `; ${option.busy}` : ''}`
      : option.busy);
    if (reason) {
      rejected.push({ provider: option.provider, funding: option.funding, reason,
        ...(!misfit && option.busy ? { busy: true, ...(above ? { noRoom: option.busy } : {}), ...(option.outOfCredit ? { outOfCredit: option.outOfCredit } : {}) } : {}),
        ...(above ? { aboveCeiling: true } : {}), ...priced });
      continue;
    }
    const price = listPriceMicrosPerHour(option.provider, { ...fitted, diskGb: diskHolding(option.provider, fitted.diskGb, fitted.holdsData?.diskGb) });
    const size = fittedSize(needs, fitted);
    candidates.push({ provider: option.provider, funding: option.funding,
      ...(price != null ? { priceMicrosPerHour: price } : {}), ...(option.doubt ? { doubt: option.doubt } : {}), ...priced,
      ...(size ? { size } : {}), ...(option.first && option.funding === 'own' ? { first: true } : {}) });
  }
  const cost = new Map(candidates.map((candidate) => [candidate, customerCost(candidate, pricing)]));
  const rank = (candidate: ComputeCandidate): number[] => [
    isAccount(candidate, prefer) ? 0 : 1,
    candidate.doubt ? 1 : 0,
    candidate.first ? 0 : 1,
    cost.get(candidate) ?? Number.MAX_SAFE_INTEGER,
    candidate.funding === 'own' ? 0 : 1,
    candidate.priceMicrosPerHour ?? Number.MAX_SAFE_INTEGER,
    providerWakeSeconds(candidate.provider),
    order.indexOf(candidate.provider),
  ];
  candidates.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return 0;
  });
  return { needs, candidates, rejected, ...(prefer ? { prefer } : {}), ...(pricing?.ceiling != null ? { ceiling: pricing.ceiling } : {}) };
}

/** What an hour of a candidate costs the organization, in USD micros, for
 * ranking: its list price (`priceMicrosPerHour`, the line every candidate is
 * ranked by) on its own account — what its bill grows by — and on managed
 * compute that price × tavya's multiplier, what the credit pays (the list
 * price itself where credit is unmetered: the installation pays the
 * provider). Without pricing, the default multiplier. One price line on both
 * sides, so own and managed compare and managed ones keep their order. */
export function customerCost(candidate: Pick<ComputeCandidate, 'funding' | 'priceMicrosPerHour'>,
  pricing?: Pick<ComputePricing, 'multiplier' | 'metered'>): number | undefined {
  if (candidate.priceMicrosPerHour == null) return undefined;
  const { multiplier, metered } = pricing ?? { multiplier: COMPUTE_PRICE_MULTIPLIER, metered: true };
  return candidate.funding === 'managed' && metered ? Math.round(candidate.priceMicrosPerHour * multiplier) : candidate.priceMicrosPerHour;
}

/** "Hetzner (yours)" / "AWS (included)". */
export function optionLabel(option: { provider: string; funding: ComputeFunding }): string {
  return `${providerLabel(option.provider)}${option.funding === 'managed' ? ` (${BRAND}'s)` : ''}`;
}

/** The capacity refusal in an error's cause chain (a provider limit, managed
 * compute in use, spent credit), wrapped or not. */
export function capacityCause(error: unknown): Error | undefined {
  for (let cause = error, depth = 0; cause && depth < 8; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof ProviderCapacityFull) return cause;
    const name = (cause as { name?: string }).name;
    if (name === 'ProviderCapacityFull' || name === 'ManagedComputeBusy' || name === 'ComputeCreditExhausted') return cause as Error;
  }
  return undefined;
}

/** A provider that is down (an API outage, a failed action), wrapped or not:
 * a new world is better made elsewhere than waited for. */
function outageCause(error: unknown): Error | undefined {
  for (let cause = error, depth = 0; cause && depth < 8; cause = (cause as { cause?: unknown }).cause, depth++)
    if (cause instanceof ProviderOutage) return cause;
  return undefined;
}

/** What the connection service gives the router (WorldProviderConnectionService). */
export interface RouterConnections {
  list(organizationId: string): Promise<Array<{ provider: string; enabled: boolean; credentialConfigured: boolean; status?: string;
    managed?: boolean; alwaysFirst?: boolean; limits: ComputerLimits; features: ComputerFeatures; config: { region?: string; target?: string } }>>;
  managedConnections(): Promise<Array<{ provider: string; config: { share?: number }; limits: { pool?: AccountPool } }>>;
  /** What a computer on `provider` (or "Any") may be for this organization:
   * the caps a size is judged by (WorldProviderConnectionService.limits). */
  limits?(organizationId: string, provider: string): Promise<ComputerLimits>;
}

/** One decision, as recorded in `world.routed`. */
export interface RouteDecision {
  provider?: string;
  funding?: ComputeFunding;
  /** Short, for people: why this one ("cheapest that fits; Hetzner was full"). */
  reason: string;
  needs: ComputeNeeds;
  candidates: Array<ComputeCandidate & { outcome: 'chosen' | 'full' | 'down' | 'untried'; detail?: string }>;
  rejected: RejectedOption[];
}

export class ComputeRouter {
  constructor(private store: Store, private connections: RouterConnections, private now: () => number = Date.now) {}

  /** Every cloud account the organization can reach, with what is known about
   * its room for a machine of `needs`. */
  async options(organizationId: string, needs: ComputeNeeds = {}, task?: { taskId?: string; worldId?: string; peek?: boolean },
    pricing?: ComputePricing): Promise<ComputeOption[]> {
    const views = (await this.connections.list(organizationId))
      .filter((view) => cloudProviders().includes(view.provider) && view.enabled && view.credentialConfigured);
    const managed = views.some((view) => view.managed);
    const accounts = managed ? await this.connections.managedConnections() : [];
    // The credit is the organization's, not an account's: read once for every
    // managed account asked about (#1678: once per account, it was most of
    // tavya.io's database reads, from the lifecycle sweep's look at each parked world).
    let credit: Promise<ComputeCredit> | undefined;
    const creditNow = () => credit ??= computeCredit(this.store, organizationId, this.now());
    return Promise.all(views.map(async (view): Promise<ComputeOption> => {
      // The machine there: Auto's sizes at most what it allows, its disk what
      // is asked or enough for the data.
      const fitted = onAccount(needs, view.limits);
      const diskGb = diskHolding(view.provider, fitted.diskGb, fitted.holdsData?.diskGb);
      const size = { ...(fitted.cpu !== undefined ? { cpu: fitted.cpu } : {}), ...(diskGb !== undefined ? { diskGb } : {}) };
      const funding: ComputeFunding = view.managed ? 'managed' : 'own';
      const region = providerRegion(view.provider, view.config);
      const option: ComputeOption = { provider: view.provider, funding, limits: view.limits, features: view.features,
        ...(region ? { region } : {}), ...(funding === 'own' && view.alwaysFirst ? { first: true } : {}) };
      // An account that can't take this task is never waited for: asking it
      // for room would put the task in its queue, ahead of tasks it fits
      // (pramana #230 waited in Daytona's queue for a machine Daytona can't give).
      if (unfit(needs, option)) return option;
      // One dearer than the task's ceiling is only looked at: whether it has
      // room decides which way out to offer, but the task does not wait for it.
      const above = pricing?.ceiling != null && chargeOf(fitted, option, pricing).chargeMicrosPerHour > pricing.ceiling;
      const look = above ? { ...task, peek: true } : task;
      if (funding === 'managed') {
        // Room in the credit for this machine's first minutes, as admission
        // will judge it (holds, top-ups: managed-compute.ts).
        const short = await assertComputeCredit(this.store, organizationId, view.provider, this.now(), { shape: fitted, ...(look?.peek ? { peek: true } : {}) },
          this.store.hosted ? creditNow() : undefined)
          .then(() => undefined, (error: unknown) => { if (error instanceof ComputeCreditExhausted) return error; throw error; });
        if (short) return { ...option, busy: 'out of credits this month', outOfCredit: short.message };
        // The account's budget, its queue and this organization's fair share of it.
        const account = accounts.find((value) => value.provider === view.provider);
        const full = account && await managedRoom(this.store, view.provider, { pool: account.limits.pool, share: account.config.share },
          organizationId, { ...size, ...look }, this.now());
        if (full) return { ...option, busy: full.reason };
      } else {
        if (view.status === 'error') option.doubt = 'its key failed when last checked';
        // An own account's budget (Google Cloud's quotas, Daytona's tier, or
        // entered) and its queue. Machines outside tavya on the same account
        // are not counted; the provider's own refusal still falls over.
        const full = await accountRoom(this.store, { provider: view.provider, managed: false, pool: view.limits.pool },
          { organizationId, ...size, ...look }, this.now());
        if (full) return { ...option, busy: full.reason };
      }
      const full = await this.recentFull(funding === 'managed' ? MANAGED_COMPUTE : organizationId, view.provider, machineOf(fitted, view.provider));
      if (full) option.doubt = full;
      return option;
    }));
  }

  /** The candidates for a task of `config`, in the order they are tried:
   * each priced for this organization, and none dearer than the task's
   * ceiling (`config.maxPriceMicrosPerHour`). With `task.peek` it only looks:
   * it joins no queue and asks for no top-up. */
  async route(organizationId: string, config: Partial<ProjectConfig> | undefined, prefer?: ComputeAccount,
    task?: { taskId: string; worldId?: string; peek?: boolean }, more: Pick<ComputeNeeds, 'reachesTavya' | 'holdsData' | 'auto'> = {},
    only?: string): Promise<ComputeRoute> {
    const needs = { ...computeNeeds(config), ...(more.reachesTavya ? { reachesTavya: more.reachesTavya } : {}),
      ...(more.holdsData ? { holdsData: more.holdsData } : {}), ...(more.auto?.length ? { auto: more.auto } : {}) };
    const pricing = await this.pricing(organizationId, config?.maxPriceMicrosPerHour);
    const options = (await this.options(organizationId, needs, task, pricing)).filter((option) => !only || option.provider === only);
    return { ...rankComputeOptions(needs, options, prefer, pricing), ...(task && !task.peek ? { taskId: task.taskId } : {}) };
  }

  /** What this organization pays for an hour of managed compute, and the ceiling. */
  async pricing(organizationId: string, ceiling?: number): Promise<ComputePricing> {
    const metered = this.store.hosted && (await this.store.organizationEntitlements(organizationId)).computeCreditMicros != null;
    return { multiplier: metered ? await this.store.computePriceMultiplier(organizationId, this.now()) : COMPUTE_PRICE_MULTIPLIER, metered,
      ...(ceiling != null ? { ceiling } : {}) };
  }

  /**
   * Where a task of `config` would run if it started now, and what an hour of
   * it would take from the compute credit (wiki features/compute-routing §
   * Quote). Read-only: it joins no queue, remembers nothing and asks for no
   * top-up, so a form may ask as often as it likes. `prefer`: the account a
   * task's live world is on, where it wakes; it is tried first only while
   * that account is one of the candidates (enabled, fitting, with room).
   */
  async preview(organizationId: string, config: Partial<ProjectConfig> | undefined,
    options: { prefer?: ComputeAccount; taskId?: string; worldId?: string; more?: Pick<ComputeNeeds, 'reachesTavya' | 'holdsData' | 'auto'> } = {}): Promise<RoutePreview> {
    // A named provider is the task's choice: only its account is judged.
    const named = config?.worldProvider && config.worldProvider !== ANY ? config.worldProvider : undefined;
    const route = await this.route(organizationId, config, options.prefer,
      { taskId: options.taskId ?? PREVIEW_TASK, ...(options.worldId ? { worldId: options.worldId } : {}), peek: true }, options.more, named);
    const preview = previewOf(route);
    return named && route.candidates.length ? { ...preview, reason: 'the provider its Computer names' } : preview;
  }

  /** Why `provider` (a task's own, not routed) may not take a task of
   * `config` now: dearer than its ceiling. Undefined when it may, or when the
   * task has no ceiling or the provider is not one this organization reaches. */
  async aboveCeiling(organizationId: string, provider: string, config: Partial<ProjectConfig> | undefined,
    more: Pick<ComputeNeeds, 'reachesTavya' | 'holdsData' | 'auto'> = {}): Promise<ComputeAboveCeiling | undefined> {
    const ceiling = config?.maxPriceMicrosPerHour;
    if (ceiling == null) return undefined;
    const views = await this.connections.list(organizationId);
    const view = views.find((value) => value.provider === provider && value.enabled && value.credentialConfigured);
    if (!view) return undefined;
    const needs = onAccount({ ...computeNeeds(config), ...more }, view.limits);
    const option = { provider, funding: (view.managed ? 'managed' : 'own') as ComputeFunding };
    const { chargeMicrosPerHour } = chargeOf(needs, option, await this.pricing(organizationId));
    if (chargeMicrosPerHour <= ceiling) return undefined;
    const label = optionLabel(option);
    return new ComputeAboveCeiling(`${MAX_PRICE_TOO_LOW}, ${hourlyPrice(ceiling)}, is below ${label}, the computer it names, at ${hourlyPrice(chargeMicrosPerHour)}. `
      + `Run on ${label} at ${hourlyPrice(chargeMicrosPerHour)} to start it, or change its Computer.`);
  }

  /** `aboveCeiling` for a new world on the provider a task's Computer names:
   * that account's price never falls to the ceiling, so the task stops for a
   * person (ComputeCeilingTooLow) instead of waiting for a machine. */
  async ceilingTooLow(organizationId: string, provider: string, config: Partial<ProjectConfig> | undefined,
    more: Pick<ComputeNeeds, 'reachesTavya' | 'holdsData' | 'auto'> = {}): Promise<ComputeCeilingTooLow | undefined> {
    const above = await this.aboveCeiling(organizationId, provider, config, more);
    return above && new ComputeCeilingTooLow(above.message);
  }

  /** Why `provider`'s account can never be the world of a task that needs
   * `more` (its project's data from tavya, a disk that holds it), however its
   * Computer is sized; undefined when it can, or is not one this organization
   * reaches. */
  async cannotServe(organizationId: string, provider: string, more: Pick<ComputeNeeds, 'reachesTavya' | 'holdsData'>): Promise<string | undefined> {
    if (!more.reachesTavya && !more.holdsData) return undefined;
    const option = (await this.options(organizationId, more)).find((candidate) => candidate.provider === provider);
    return option ? unfit(more, option) : undefined;
  }

  /** What a computer on `provider` may be for this organization: the caps
   * its routing judges (the same account's), for Auto to fit to. */
  async limits(organizationId: string, provider: string): Promise<ComputerLimits | undefined> {
    if (this.connections.limits) return this.connections.limits(organizationId, provider);
    return (await this.connections.list(organizationId)).find((view) => view.provider === provider && view.enabled && view.credentialConfigured)?.limits;
  }

  /** Remember that an account refused `machine` for capacity, so the next
   * routing tries it last for a machine that large; without `machine`, for
   * every machine (the refusal was for their number, or named no size). */
  async noteFull(organizationId: string, candidate: Pick<ComputeCandidate, 'provider' | 'funding'>, reason: string,
    machine?: Required<MachineShape>): Promise<void> {
    const key = fullKey(candidate.funding === 'managed' ? MANAGED_COMPUTE : organizationId, candidate.provider);
    const now = this.now();
    // Each fresh one is kept: a machine made later of the smaller size says
    // nothing about the larger.
    const refused = [...await this.refusals(key), { at: now, ...(machine ? { machine } : {}) }].slice(-REFUSALS_KEPT);
    await this.store.kvSet(key, JSON.stringify({ at: now, reason: reason.slice(0, 300), refused }));
  }

  /** It took `machine`: a refusal of that size or smaller (or of every size) is over. */
  async noteRoom(organizationId: string, candidate: Pick<ComputeCandidate, 'provider' | 'funding'>, machine?: Required<MachineShape>): Promise<void> {
    const scope = candidate.funding === 'managed' ? MANAGED_COMPUTE : organizationId;
    const key = fullKey(scope, candidate.provider);
    if (await this.store.kvGet(key)) {
      const left = machine ? (await this.refusals(key)).filter((refusal) => refusal.machine && !covers(machine, refusal.machine)) : [];
      if (left.length) {
        const value = JSON.parse((await this.store.kvGet(key))!) as { reason?: string };
        await this.store.kvSet(key, JSON.stringify({ at: Math.max(...left.map((refusal) => refusal.at)), reason: value.reason, refused: left }));
      } else await this.store.kvDelete(key);
    }
    await forgetCeiling(this.store, scope, candidate.provider, this.now());
  }

  /** The refusals remembered for an account that are still fresh. */
  private async refusals(key: string): Promise<Refusal[]> {
    const raw = await this.store.kvGet(key);
    if (!raw) return [];
    try {
      const value = JSON.parse(raw) as { at: number; refused?: Refusal[] };
      // Remembered before sizes were: one refusal, for every size.
      const refused = Array.isArray(value.refused) ? value.refused : [{ at: value.at }];
      return refused.filter((refusal) => typeof refusal.at === 'number' && this.now() - refusal.at < FULL_MEMORY_MS);
    } catch { return []; }
  }

  /** Why `machine` is tried last on this account: refused there in the last
   * minutes, as large or larger than a machine it refused. */
  private async recentFull(scope: string, provider: string, machine: Required<MachineShape>): Promise<string | undefined> {
    const refused = await this.refusals(fullKey(scope, provider));
    return refused.some((refusal) => !refusal.machine || covers(machine, refusal.machine)) ? 'full a few minutes ago' : undefined;
  }

  /**
   * Make the task's machine on the first candidate with room: `attempt`
   * creates (or restores) it on one provider; a capacity refusal or a provider
   * outage moves on to the next. Records `world.routed`. When none has room,
   * throws the capacity refusal the task waits on ("Waiting for a machine", or
   * "Out of compute"); when every one is down, the outage; when none fits at
   * all, an error saying why.
   */
  async run<T>(organizationId: string, route: ComputeRoute, attempt: (candidate: ComputeCandidate, reason: string) => Promise<T>,
    record: (decision: RouteDecision) => Promise<void>): Promise<{ value: T; candidate: ComputeCandidate }> {
    const full: Array<{ candidate: ComputeCandidate; detail: string; outage?: boolean }> = [];
    let down: unknown;
    const decision = (chosen?: ComputeCandidate): RouteDecision => ({
      ...(chosen ? { provider: chosen.provider, funding: chosen.funding } : {}),
      reason: chosen ? routeReason(route, chosen, full) : noRoomMessage(route, full),
      needs: route.needs,
      candidates: route.candidates.map((candidate) => {
        const refused = full.find((entry) => entry.candidate === candidate);
        return { ...candidate, outcome: candidate === chosen ? 'chosen' as const : refused ? (refused.outage ? 'down' as const : 'full' as const) : 'untried' as const,
          ...(refused ? { detail: refused.detail.slice(0, 300) } : {}) };
      }),
      rejected: route.rejected,
    });
    for (const candidate of route.candidates) {
      try {
        const value = await attempt(candidate, routeReason(route, candidate, full));
        await this.noteRoom(organizationId, candidate, machineOf({ ...route.needs, ...candidate.size }, candidate.provider)).catch(() => undefined);
        if (route.taskId) await dequeue(this.store, route.taskId).catch(() => undefined);
        await record(decision(candidate)).catch(() => undefined);
        return { value, candidate };
      } catch (error) {
        const capacity = capacityCause(error);
        const cause = capacity ?? outageCause(error);
        if (!cause) throw error;
        if (!capacity) down ??= error;
        full.push({ candidate, detail: cause.message, ...(capacity ? {} : { outage: true }) });
        // Spent credit and managed compute in use are counted, not discovered:
        // only a provider's own refusal is worth remembering.
        if (capacity?.name === 'ProviderCapacityFull') {
          const needs = { ...route.needs, ...candidate.size };
          // A refusal for the number of machines holds for every size; any
          // other, for machines as large as this one (a smaller one may fit).
          const limit = (capacity as ProviderCapacityFull).limit;
          await this.noteFull(organizationId, candidate, cause.message,
            limit === 'machines' ? undefined : machineOf(needs, candidate.provider)).catch(() => undefined);
          // The provider refused: the task waits its turn for this account too.
          const diskGb = diskHolding(candidate.provider, needs.diskGb, needs.holdsData?.diskGb);
          const scope = candidate.funding === 'managed' ? MANAGED_COMPUTE : organizationId;
          if (route.taskId) await enqueue(this.store, { taskId: route.taskId, organizationId,
            account: accountKey(scope, candidate.provider),
            ...(needs.cpu !== undefined ? { cpu: needs.cpu } : {}),
            ...(diskGb !== undefined ? { diskGb } : {}) }).catch(() => undefined);
          // What the account really holds, machines tavya does not run counted.
          if (limit) await noteCeiling(this.store, scope, candidate.provider, limit,
            { ...(route.taskId ? { taskId: route.taskId } : {}), ...(needs.cpu !== undefined ? { cpu: needs.cpu } : {}),
              ...(diskGb !== undefined ? { diskGb } : {}) }, this.now()).catch(() => undefined);
        }
      }
    }
    await record(decision()).catch(() => undefined);
    // Every one is down, none full: an outage, retried as such (world-infra).
    if (down && full.every((entry) => entry.outage) && !route.rejected.some((option) => option.busy)) throw down;
    const refusal = noRoom(route, full);
    // Stopped for a person, not waiting: it holds no place in any account's queue.
    if (refusal instanceof ComputeCeilingTooLow && route.taskId) await dequeue(this.store, route.taskId).catch(() => undefined);
    throw refusal;
  }
}

/** Why an own account set to "Always use first" was chosen (Settings → Computers). */
export const ALWAYS_FIRST_REASON = 'Always use first';

const fullKey = (scope: string, provider: string) => `compute-full:${scope}:${provider}`;
/** The refusals of one account remembered at once (the latest). */
const REFUSALS_KEPT = 8;

/** Why the chosen candidate, in a few words. */
export function routeReason(route: ComputeRoute, chosen: ComputeCandidate,
  tried: Array<{ candidate: ComputeCandidate; outage?: boolean }>): string {
  const why = isAccount(chosen, route.prefer) ? 'where it ran before'
    : route.candidates.length + route.rejected.length <= 1 ? 'the only one'
    // Tried first by the organization's choice, not its price (it may still be the cheapest).
    : chosen.first && route.candidates.some((candidate) => !candidate.first) ? ALWAYS_FIRST_REASON
    : 'cheapest that fits';
  const said = (entries: typeof tried, what: string) => {
    const names = entries.map((entry) => providerLabel(entry.candidate.provider));
    return names.length ? [`${names.join(' and ')} ${names.length > 1 ? 'were' : 'was'} ${what}`] : [];
  };
  return [why, ...said(tried.filter((entry) => !entry.outage), 'full'), ...said(tried.filter((entry) => entry.outage), 'down')].join('; ');
}

function noRoomMessage(route: ComputeRoute, full: Array<{ candidate: ComputeCandidate; detail: string }>): string {
  const fitting = onlyAboveCeiling(route);
  if (fitting.length) return ceilingMessage(route, fitting);
  // Full are only the ones within its price: a dearer one is no room it could have.
  const busy = route.rejected.filter((option) => option.busy && !option.aboveCeiling);
  const dearer = dearerWithRoom(route);
  if (!route.candidates.length && !busy.length && !dearer) return noFitMessage(route);
  const parts = [
    ...full.map((entry) => `${optionLabel(entry.candidate)}: ${entry.detail.replace(/\.$/, '')}`),
    ...busy.map((option) => `${optionLabel(option)}: ${option.reason}`),
  ];
  if (!dearer) return `Every computer this task can use is full (${parts.join('; ')}). Waiting for one to free up.`;
  // Only dearer ones than the task's ceiling are left: it waits, and a person may raise it.
  const run = `run on ${optionLabel(dearer)} at ${hourlyPrice(dearer.chargeMicrosPerHour!)}`;
  const ceiling = hourlyPrice(route.ceiling!);
  return parts.length ? `Every computer this task can use at up to ${ceiling} is full (${parts.join('; ')}). Waiting for one to free up, or ${run}.`
    : `No computer this task can use costs up to ${ceiling}. Waiting for one, or ${run}.`;
}

/** Every account that fits the task costs more than its ceiling: none could
 * ever take it at that price, however long it waited (prices do not fall),
 * so it is a person's to decide. The fitting ones, cheapest first; none when
 * some account within the ceiling fits (it waits for that one). */
function onlyAboveCeiling(route: ComputeRoute): RejectedOption[] {
  if (route.ceiling == null || route.candidates.length || route.rejected.some((option) => option.busy && !option.aboveCeiling)) return [];
  return route.rejected.filter((option) => option.aboveCeiling && option.chargeMicrosPerHour != null)
    .sort((a, b) => a.chargeMicrosPerHour! - b.chargeMicrosPerHour!);
}

/** What stops a task whose ceiling is below every computer that fits it: the
 * cheapest, why it is dearer, and the way out — the cheapest with room now
 * ("Run on …", the console's fix), else allowing the cheapest's price, which
 * then waits for its room (wiki features/compute-routing § Quote). */
function ceilingMessage(route: ComputeRoute, fitting: RejectedOption[]): string {
  const cheapest = fitting[0]!;
  const room = dearerWithRoom(route);
  const machine = cheapest.machine ? `${cheapest.machine.cpu} CPU · ${gb(cheapest.machine.memoryMb)} GB · ${cheapest.machine.diskGb} GB disk` : '';
  const data = route.needs.holdsData && cheapest.machine && cheapest.machine.diskGb >= route.needs.holdsData.diskGb
    && (route.needs.diskGb ?? 0) < route.needs.holdsData.diskGb ? ` (the disk holds this project's data, ${dataSize(route.needs.holdsData.bytes)})` : '';
  const busy = cheapest.noRoom ? `; ${cheapest.noRoom}` : '';
  const ways = [
    ...(room ? [`run on ${optionLabel(room)} at ${hourlyPrice(room.chargeMicrosPerHour!)} to start now`] : []),
    ...(room !== cheapest ? [`allow ${hourlyPrice(cheapest.chargeMicrosPerHour!)} to wait for ${optionLabel(cheapest)}`] : []),
  ];
  const way = ways.join(', or ');
  return `${MAX_PRICE_TOO_LOW}, ${hourlyPrice(route.ceiling!)}, is below every computer that can take it: the cheapest is `
    + `${optionLabel(cheapest)} at ${hourlyPrice(cheapest.chargeMicrosPerHour!)}${machine ? ` for ${machine}` : ''}${data}${busy}. `
    + `${way[0]!.toUpperCase()}${way.slice(1)}.`;
}

/** The cheapest account above the task's ceiling that would take it now. */
function dearerWithRoom(route: ComputeRoute): RejectedOption | undefined {
  return route.rejected.filter((option) => option.aboveCeiling && !option.busy && option.chargeMicrosPerHour != null)
    .sort((a, b) => a.chargeMicrosPerHour! - b.chargeMicrosPerHour!)[0];
}

function noFitMessage(route: ComputeRoute): string {
  if (!route.rejected.length) return 'No computer is connected: connect one under Settings → Computers.';
  return `No computer this organization can use fits this task: ${route.rejected
    .map((option) => `${optionLabel(option)}: ${option.reason}`).join('; ')}. Change its Computer, or connect another under Settings → Computers.`;
}

/** The error a task without a machine stops on: a capacity refusal it waits
 * out when some candidate is only full, else a plain error that asks people. */
function noRoom(route: ComputeRoute, full: Array<{ candidate: ComputeCandidate; detail: string }>): Error {
  // Only dearer ones than its ceiling fit: waiting never brings one within it.
  if (onlyAboveCeiling(route).length) return new ComputeCeilingTooLow(noRoomMessage(route, full));
  const busy = route.rejected.filter((option) => option.busy);
  // A dearer one would take it: wait (prices are what a person decides), with the way to start it now.
  if (dearerWithRoom(route)) return new ComputeAboveCeiling(noRoomMessage(route, full));
  if (!full.length && !busy.length) {
    // Too small for the project's data everywhere: no retry makes it fit.
    const data = route.needs.holdsData;
    if (data && route.rejected.some((option) => option.reason.endsWith(dataReasonEnd(data))))
      return new ComputerUnfit(`No computer this organization can use ${DISK_CANNOT_HOLD_DATA} (${dataSize(data.bytes)}, so `
        + `${data.diskGb} GB of disk): ${route.rejected.map((option) => `${optionLabel(option)}: ${option.reason}`).join('; ')}. `
        + 'Connect one with a larger disk under Settings → Computers.');
    return new Error(noFitMessage(route));
  }
  // Only spent credit stands in the way: say so as the credit check does.
  if (!full.length && busy.every((option) => option.outOfCredit)) return new ComputeCreditExhausted(busy[0]!.outOfCredit!);
  const message = noRoomMessage(route, full);
  return full.length ? new ProviderCapacityFull(message) : new ManagedComputeBusy(message);
}

/** The task's own id for a preview, which is not a task: it judges an
 * account's queue as a new task joining it would (account-room.ts). */
const PREVIEW_TASK = 'preview';

/** Every account that could take the task costs more than its ceiling
 * (Computer.maxPriceMicrosPerHour). Like a full provider, it waits for a
 * machine ('world-capacity'), and the message names the way to start it now:
 * "run on <account> at $X/h" (the console's setup fix raises the ceiling). */
export class ComputeAboveCeiling extends ProviderCapacityFull {
  constructor(message: string) {
    super(message);
    this.name = 'ComputeAboveCeiling';
  }
}

/** Every computer that fits the task costs more than its ceiling, so no wait
 * ends it: like a computer that can never hold its data, it stops at once
 * (`computer-unfit`) for a person to raise the price or change the Computer,
 * with the way to start it in its message. */
export class ComputeCeilingTooLow extends ComputerUnfit {}

/** One account in a preview, as the API gives it. */
export interface PreviewOption {
  provider: string;
  funding: ComputeFunding;
  /** The machine it would get. */
  machine?: Required<MachineShape>;
  /** What an hour takes from the compute credit (tavya's price; 0 on its own account). */
  priceMicrosPerHour?: number;
  /** The provider's own price an hour. */
  listMicrosPerHour?: number;
  /** Why it is not the choice (rejected ones), or why it is tried later. */
  reason?: string;
}

/** Where a task would run now and what it would cost: the quote a form shows
 * and sends back when it starts the task (`quote`). */
export interface RoutePreview extends PreviewOption {
  /** Why this one ("cheapest that fits"), or why none ("Every computer … is full"). */
  reason: string;
  /** No account has room now: the task would wait for a machine. Its quote is
   * then the dearest of those it waits for. */
  waits?: boolean;
  /** The task's ceiling, when it has one. */
  ceilingMicrosPerHour?: number;
  /** Every computer that fits costs more than the ceiling: the cheapest's price (what it takes to run at all). */
  minimumMicrosPerHour?: number;
  /** The others it would try, in order. */
  next: PreviewOption[];
  /** The ones it can't use, and why. */
  rejected: PreviewOption[];
  /** What to start it with: the price it may cost at most. Absent when no
   * computer fits at all. */
  quote?: { provider: string; priceMicrosPerHour: number };
  /** The sizes Auto chose for it, and why (wiki features/auto-computers). */
  auto?: import('../domain/auto-size.js').AutoSizeMeta;
}

const previewOption = (option: ComputeCandidate | RejectedOption): PreviewOption => ({
  provider: option.provider, funding: option.funding,
  ...(option.machine ? { machine: option.machine } : {}),
  ...(option.chargeMicrosPerHour != null ? { priceMicrosPerHour: option.chargeMicrosPerHour } : {}),
  ...(option.costMicrosPerHour != null ? { listMicrosPerHour: option.costMicrosPerHour } : {}),
  ...('reason' in option ? { reason: option.reason } : 'doubt' in option && option.doubt ? { reason: option.doubt } : {}),
});

/** A route as a preview (above). */
export function previewOf(route: ComputeRoute): RoutePreview {
  const [chosen, ...next] = route.candidates;
  const ceiling = route.ceiling != null ? { ceilingMicrosPerHour: route.ceiling } : {};
  const rejected = route.rejected.map(previewOption);
  if (chosen) return { ...previewOption(chosen), reason: routeReason(route, chosen, []), next: next.map(previewOption), rejected, ...ceiling,
    quote: { provider: chosen.provider, priceMicrosPerHour: chosen.chargeMicrosPerHour ?? 0 } };
  const error = noRoom(route, []);
  // None has room: it would wait for whichever frees first, so it may cost
  // as much as the dearest of them.
  const waitsFor = route.rejected.filter((option) => option.busy && !option.aboveCeiling && option.chargeMicrosPerHour != null);
  const dearest = waitsFor.reduce<RejectedOption | undefined>((most, option) =>
    (!most || option.chargeMicrosPerHour! > most.chargeMicrosPerHour! ? option : most), undefined);
  const capacity = error instanceof ProviderCapacityFull;
  const minimum = error instanceof ComputeCeilingTooLow ? onlyAboveCeiling(route)[0]?.chargeMicrosPerHour : undefined;
  return { provider: ANY, funding: dearest?.funding ?? 'managed', reason: error.message, next: [], rejected, ...ceiling,
    ...(minimum != null ? { minimumMicrosPerHour: minimum } : {}),
    ...(capacity ? { waits: true } : {}),
    ...(capacity ? { quote: { provider: ANY, priceMicrosPerHour: dearest?.chargeMicrosPerHour ?? route.ceiling ?? 0 } } : {}) };
}

const ANY = 'any';
