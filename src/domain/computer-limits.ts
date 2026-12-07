import { BRAND } from './brand.js';
import { describeMachine, type ComputeRegion, type MachineShape } from './computer.js';
import { FLY_DEFAULT_REGION, FLY_INCLUDED_RAM_GB_PER_VCPU, FLY_PRICE_PER_VCPU_SECOND, FLY_RAM_PRICE_PER_GB_SECOND, FLY_REGION_MULTIPLIER,
  FLY_VOLUME_PRICE_PER_GB_MONTH, flyGuest } from './fly-machines.js';

/**
 * What one provider account lets a Computer be (wiki features/computers).
 *
 * Hosted worlds run on each organization's own provider key, so the ceiling is
 * that account's tier, not a tavya plan: E2B caps free disk, memory and CPU per
 * team; Daytona caps each sandbox and the organization's running total. Every
 * world provider fills in the same record: what it measured from the provider
 * (`measured`, stored on the connection), what a person entered in Advanced
 * (`configured`), and, failing both, the provider's documented defaults.
 *
 * Disk is always the machine's *total* disk in GB (what `df` shows as Size),
 * whatever the provider counts, so nobody reasons about free versus total.
 */
export interface ComputerLimits {
  /** Most CPUs one machine may have. */
  cpu?: number;
  /** Most memory one machine may have, in MiB. */
  memoryMb?: number;
  /** Largest total disk one machine may have, in GB. */
  diskGb?: number;
  /** The account's budget across all its running machines: its CPU quota
   * (Google Cloud, AWS, Daytona's tiers) and how many machines may run at once
   * (E2B's plan, Fly.io's organization limit), read from the provider or
   * entered by a person. One machine never exceeds it. */
  pool?: AccountPool;
  /** The internet its machines reach: `basic` is a fixed list of essential
   * services (package registries, Git hosts, AI and cloud APIs) that no
   * sandbox can widen or narrow — Daytona's Tiers 1 and 2. */
  network?: AccountInternet;
  /** When the provider was last asked. */
  checkedAt?: number;
}

export interface AccountPool { cpu?: number; memoryMb?: number; diskGb?: number; machines?: number }

/** What a parked world still holds of its account's budget: a machine that
 * counts toward its machines at once (Fly.io keeps a stopped machine, Google
 * Cloud counts stopped instances toward INSTANCES) and a disk that counts
 * toward its disk (every VM's volume; Daytona's sandboxes). */
export interface ParkedHolds { machine: boolean; disk: boolean }

export type AccountInternet = 'full' | 'basic';
/** `plan`: tavya's computers on the Free plan (FREE_COMPUTER). */
export type LimitSource = 'provider' | 'configured' | 'default' | 'plan';
export type LimitKey = 'cpu' | 'memoryMb' | 'diskGb';

/** The effective limits, with where each one came from. */
export interface EffectiveComputerLimits extends ComputerLimits {
  source: Partial<Record<LimitKey, LimitSource>>;
}

const KEYS: LimitKey[] = ['cpu', 'memoryMb', 'diskGb'];

/** One of the machines a provider sells, when it sells a fixed few: its CPUs,
 * its memory and, when it differs from the provider's, the most disk it may have. */
export interface MachineSize { cpu: number; memoryMb: number; maxDiskGb?: number }

/** Agent37's `vm` shapes (agent37.com/docs, instance-sizing): four up to
 * 4 CPU / 32 GB, and 8 CPU / 64 GB for VMs only (verified live 2026-11-18).
 * A `vm`'s disk range is the shape's: 2–60 GB on 2 CPU / 4 GB, 2–100 GB on
 * every larger one (enforced from 2026-11-24; a 2/4 with 70 GB was refused). */
export const AGENT37_SIZES: readonly MachineSize[] = [
  { cpu: 2, memoryMb: 4096, maxDiskGb: 60 }, { cpu: 4, memoryMb: 8192 }, { cpu: 4, memoryMb: 16_384 }, { cpu: 4, memoryMb: 32_768 },
  { cpu: 8, memoryMb: 65_536 },
];

/** The smallest of `sizes` with CPU, memory and disk enough for `wanted`;
 * undefined when none has. A size's disk range is `maxDiskGb`, else unbounded
 * here (the provider's own disk limit is judged apart). */
export function smallestSize<T extends MachineSize>(sizes: readonly T[], wanted: { cpu: number; memoryMb: number; diskGb?: number }): T | undefined {
  return sizes.find((size) => size.cpu >= wanted.cpu && size.memoryMb >= wanted.memoryMb
    && (wanted.diskGb == null || size.maxDiskGb == null || size.maxDiskGb >= wanted.diskGb));
}

interface ProviderFacts {
  label: string;
  /** What a machine gets when nothing else is asked. */
  defaults: Required<MachineShape>;
  /** Documented per-machine maxima, used until the account itself is asked. */
  limits: ComputerLimits;
  /** What else a Computer may ask of it; the form shows only these. */
  features: ComputerFeatures;
  /** List price in USD, for ranking where "Any" runs a task (compute-router.ts):
   * per vCPU-hour, per GB of memory per hour, per GB of disk per month, and
   * per running hour whatever the size (a public IPv4 address). */
  price: { cpuHour: number; gbHour: number; diskGbMonth: number; hour?: number };
  /** The only machines it sells, when it sells a fixed few: a Computer gets
   * (and is ranked at the price of) the smallest one that covers it, its disk
   * included (machineSize). */
  sizes?: readonly MachineSize[];
  /** The machine it gives for a size, when it rounds sizes up by a rule
   * rather than from a short list (Fly: CPUs in powers of two, at least 2 GB
   * each); ranked at that machine's price (machineSize). */
  machine?(wanted: { cpu: number; memoryMb: number }): { cpu: number; memoryMb: number } | undefined;
  /** Typical seconds from a parked world to a working one (measured, wiki
   * features/vm-worlds); breaks a tie in price. */
  wakeSeconds: number;
  /** Where its machines run, from the account's region setting. */
  region(config: { region?: string; target?: string }): ComputeRegion | undefined;
  /** What a parked world still holds of the account's budget. */
  parked: ParkedHolds;
  /** A machine's own root disk besides the home disk, counted in the account's disk. */
  rootDiskGb?: number;
  /** Its disk grows only when the machine next starts (Agent37 reboots a
   * machine it resizes), never under a working agent. */
  diskGrowsAtStart?: boolean;
  /** What size of machine a ready image (wiki features/ready-images) can start:
   * by default only one exactly like the machine it was taken from. */
  imageFit?: ReadyImageFit;
}

/**
 * How a ready image's size must match a new world's machine. `exact`: the
 * same CPU, memory and disk (E2B keeps a snapshot at its sandbox's size).
 * `disk-floor`: any CPU and memory, a disk at least the image's (Agent37 starts
 * an instance from a snapshot at any shape, its disk only larger).
 */
export type ReadyImageFit = 'exact' | 'disk-floor';

/** Options beyond size that a provider may or may not offer. */
export interface ComputerFeatures {
  /** A screen people can watch and take over (`flavor: 'desktop'`). */
  desktop: boolean;
  /** Outbound network limited to an allowlist (`network.unrestricted: false`). */
  allowlist: boolean;
  /** The internet its machines reach (`ComputerLimits.network`). */
  internet: AccountInternet;
  /** Project setup baked into an image or snapshot (Project Settings →
   * Environment); without it setup runs live in every new world. */
  environmentBuilds: boolean;
}

const ALL_FEATURES: ComputerFeatures = { desktop: true, allowlist: true, internet: 'full', environmentBuilds: true };
const VM_FEATURES: ComputerFeatures = { desktop: false, allowlist: false, internet: 'full', environmentBuilds: false };

/** One entry per cloud provider. A new provider (Fly.io, Hetzner…) adds its
 * documented facts here and, if its API can tell, a probe in provider-limits.ts. */
// Prices are the providers' public list prices (2026-10, USD; EUR at 1.17),
// reduced to a line per resource so any size can be compared. They rank
// candidates only: usage is billed from each provider's own records.
const FLY_HOURLY = 3600 * FLY_REGION_MULTIPLIER[FLY_DEFAULT_REGION]!;
const FLY_GB_HOUR = FLY_RAM_PRICE_PER_GB_SECOND * FLY_HOURLY;
const FLY_PERFORMANCE_CPU_HOUR = FLY_PRICE_PER_VCPU_SECOND.performance * FLY_HOURLY
  - FLY_INCLUDED_RAM_GB_PER_VCPU.performance * FLY_GB_HOUR;

const PROVIDERS: Record<string, ProviderFacts> = {
  // Agent37 (wiki features/vm-worlds § Agent37): a `vm` instance, its own
  // kernel, the disk mounted as the home; five shapes up to 8 CPU / 64 GB
  // (AGENT37_SIZES), disks of 2–100 GB (2–60 GB on the smallest). A `vm` meters at 2.5× Agent37's default rate:
  // $2 per vCPU and $1.75 per GB of memory per month, disk $0.09 per GB-month
  // (agent37.com/docs, 2026-11-16). A start is a cold boot of about 2 s.
  agent37: { label: 'Agent37', defaults: { cpu: 2, memoryMb: 4096, diskGb: 20 }, limits: { cpu: 8, memoryMb: 65_536, diskGb: 100 }, features: VM_FEATURES,
    price: { cpuHour: 2 / 730, gbHour: 1.75 / 730, diskGbMonth: 0.09 }, sizes: AGENT37_SIZES, wakeSeconds: 10,
    region: (config) => { const region = config.region ?? 'eu'; return region === 'eu' || region === 'us' ? region : undefined; },
    parked: { machine: false, disk: true }, diskGrowsAtStart: true, imageFit: 'disk-floor' },
  // Measured 2026-10-10: the default template has 22 GB of disk. Until the
  // account is asked, offer only what every account has. E2B's cloud runs in
  // the US; its disk costs nothing extra.
  e2b: { label: 'E2B', defaults: { cpu: 2, memoryMb: 2048, diskGb: 22 }, limits: { cpu: 8, memoryMb: 8192, diskGb: 22 }, features: ALL_FEATURES,
    price: { cpuHour: 0.0504, gbHour: 0.0162, diskGbMonth: 0 }, wakeSeconds: 2, region: () => 'us',
    parked: { machine: false, disk: false } },
  // Daytona's documented per-sandbox maximum (raised by its support); karmax
  // starts a default computer on `daytona-medium` (2 vCPU / 4 GiB / 8 GB).
  // Basic internet until the account is read to be Tier 3 or above: Tiers 1–2
  // (all but a $500 prepaid account) reach essential services only, not tavya.
  daytona: { label: 'Daytona', defaults: { cpu: 2, memoryMb: 4096, diskGb: 8 }, limits: { cpu: 4, memoryMb: 8192, diskGb: 10, network: 'basic' },
    features: ALL_FEATURES,
    price: { cpuHour: 0.0504, gbHour: 0.0162, diskGbMonth: 0.08 }, wakeSeconds: 3,
    region: (config) => (config.target === 'eu' ? 'eu' : 'us'), parked: { machine: false, disk: true } },
  // VM worlds (wiki features/vm-worlds): disk is the volume mounted as the
  // home, the size `df ~` shows. Fly: a volume holds at most 500 GB, the
  // largest machine is performance-16x with 128 GB; no account API says more.
  fly: { label: 'Fly.io', defaults: { cpu: 2, memoryMb: 2048, diskGb: 20 }, limits: { cpu: 16, memoryMb: 131_072, diskGb: 500 }, features: VM_FEATURES,
    // Performance CPUs only (fly-machines.ts flyGuest), each with 2 GB, in
    // tavya's region: a line of (vCPU − its 2 GB) + every GB, priced at the
    // machine flyGuest gives (machine), which always has 2 GB per CPU.
    price: { cpuHour: FLY_PERFORMANCE_CPU_HOUR, gbHour: FLY_GB_HOUR, diskGbMonth: FLY_VOLUME_PRICE_PER_GB_MONTH },
    machine: (wanted) => {
      if (wanted.cpu > 16 || wanted.memoryMb > 131_072) return undefined;
      const guest = flyGuest(wanted);
      return { cpu: guest.cpus, memoryMb: guest.memory_mb };
    },
    wakeSeconds: 5, region: (config) => flyRegion(config.region ?? FLY_DEFAULT_REGION),
    parked: { machine: true, disk: true } },
  // Hetzner: volumes up to 10 TB; the largest machine is whatever server type
  // the location offers (the connection test asks), else the shared CPX51.
  // A computer gets the cheapest orderable type covering it. At fsn1 that is
  // the CPX line (2026-11-18, Hetzner's API: CPX22 2/4 €0.0368/h, CPX32 4/8
  // €0.0673, CPX42 8/16 €0.1314, CPX62 16/32 €0.2452; CX23 no longer offered
  // there), about $0.0125 per vCPU-hour and $0.0042 per GB-hour; IPv4 €0.001/h.
  hetzner: { label: 'Hetzner', defaults: { cpu: 2, memoryMb: 2048, diskGb: 20 }, limits: { cpu: 16, memoryMb: 32_768, diskGb: 10_240 }, features: VM_FEATURES,
    price: { cpuHour: 0.0125, gbHour: 0.0042, diskGbMonth: 0.09, hour: 0.0012 }, wakeSeconds: 35,
    region: (config) => (/^(?:ash|hil)/.test(config.region ?? '') ? 'us' : /^(?:fsn|nbg|hel)/.test(config.region ?? 'fsn1') ? 'eu' : undefined),
    parked: { machine: false, disk: true } },
  // AWS: an EBS gp3 volume holds 16 TiB; the largest machine is the largest
  // instance of karmax's families in the region (the connection test asks).
  // A default computer is the cheapest covering it (c7i-flex.large, 2 CPU / 4 GB).
  aws: { label: 'AWS', defaults: { cpu: 2, memoryMb: 2048, diskGb: 20 }, limits: { cpu: 64, memoryMb: 262_144, diskGb: 16_384 }, features: VM_FEATURES,
    price: { cpuHour: 0.0336, gbHour: 0.0045, diskGbMonth: 0.08, hour: 0.005 }, wakeSeconds: 30,
    region: (config) => cloudRegion(config.region ?? 'eu-central-1', 'eu-', 'us-'), parked: { machine: false, disk: true }, rootDiskGb: 20 },
  // Google Cloud: E2 custom machines of exactly the size asked (2–32 CPUs, up
  // to 128 GB), within the region's CPU quota; a pd-balanced disk holds 64 TB.
  gcp: { label: 'Google Cloud', defaults: { cpu: 2, memoryMb: 2048, diskGb: 20 }, limits: { cpu: 32, memoryMb: 131_072, diskGb: 65_536 }, features: VM_FEATURES,
    price: { cpuHour: 0.0218, gbHour: 0.0029, diskGbMonth: 0.1, hour: 0.005 }, wakeSeconds: 50,
    region: (config) => cloudRegion(config.region ?? 'europe-west3-a', 'europe-', 'us-'), parked: { machine: true, disk: true }, rootDiskGb: 20 },
};

function cloudRegion(code: string, eu: string, us: string): ComputeRegion | undefined {
  return code.startsWith(eu) ? 'eu' : code.startsWith(us) ? 'us' : undefined;
}

const FLY_EU = new Set(['ams', 'arn', 'cdg', 'fra', 'lhr', 'mad', 'otp', 'waw']);
const FLY_US = new Set(['atl', 'bos', 'den', 'dfw', 'ewr', 'iad', 'lax', 'mia', 'ord', 'phx', 'sea', 'sjc']);
function flyRegion(code: string): ComputeRegion | undefined {
  return FLY_EU.has(code) ? 'eu' : FLY_US.has(code) ? 'us' : undefined;
}

/** Every provider with an account record, in a fixed order. */
export function cloudProviders(): string[] {
  return Object.keys(PROVIDERS);
}

/** What a machine of `shape` costs per hour on `provider` at list price, in USD
 * micros; undefined for a provider without a record (this machine). A size it
 * leaves out is the provider's default. */
export function listPriceMicrosPerHour(provider: string, shape: MachineShape): number | undefined {
  const facts = PROVIDERS[provider];
  if (!facts) return undefined;
  const disk = shape.diskGb ?? facts.defaults.diskGb;
  const wanted = { cpu: shape.cpu ?? facts.defaults.cpu, memoryMb: shape.memoryMb ?? facts.defaults.memoryMb };
  const sold = machineSize(provider, { ...wanted, diskGb: disk }) ?? wanted;
  const cpu = sold.cpu;
  const gb = sold.memoryMb / 1024;
  const { price } = facts;
  return Math.round((cpu * price.cpuHour + gb * price.gbHour + disk * price.diskGbMonth / 730 + (price.hour ?? 0)) * 1e6);
}

/** The machine `provider` gives for `shape` (the provider's default for what
 * it leaves out): the one its rule gives (`machine`), else the smallest of its
 * sizes with CPU, memory and disk enough, or the shape itself where any size
 * is sold; undefined when none of its machines has enough. */
export function machineSize(provider: string, shape: MachineShape): { cpu: number; memoryMb: number } | undefined {
  const facts = PROVIDERS[provider];
  const wanted = { cpu: shape.cpu ?? facts?.defaults.cpu ?? 2, memoryMb: shape.memoryMb ?? facts?.defaults.memoryMb ?? 2048 };
  if (facts?.machine) return facts.machine(wanted);
  if (!facts?.sizes) return wanted;
  const size = smallestSize(facts.sizes, { ...wanted, diskGb: shape.diskGb ?? facts.defaults.diskGb });
  return size && { cpu: size.cpu, memoryMb: size.memoryMb };
}

/** Why `provider` has no machine for `shape` within an account's per-machine
 * `limits` (the most disk, and with how many CPUs, its roomiest allowed size
 * takes), or undefined when it has one. Only a provider that sells fixed
 * sizes can refuse a shape each part of which is within the limits: a disk
 * too big for the sizes the account allows (a 2-CPU cap and Agent37's 2/4,
 * which takes 60 GB). */
export function noMachineFor(provider: string, shape: MachineShape, limits: Pick<ComputerLimits, 'cpu' | 'memoryMb'>): { maxDiskGb: number; cpu: number } | undefined {
  const facts = PROVIDERS[provider];
  if (!facts?.sizes) return undefined;
  const wanted = { cpu: shape.cpu ?? facts.defaults.cpu, memoryMb: shape.memoryMb ?? facts.defaults.memoryMb, diskGb: shape.diskGb ?? facts.defaults.diskGb };
  const allowed = facts.sizes.filter((size) => size.cpu >= wanted.cpu && size.memoryMb >= wanted.memoryMb
    && (limits.cpu == null || size.cpu <= limits.cpu) && (limits.memoryMb == null || size.memoryMb <= limits.memoryMb));
  // No size within the limits has the CPU and memory: the limits themselves say so.
  if (!allowed.length || smallestSize(allowed, wanted)) return undefined;
  // Here every allowed size has a disk range, and none holds the disk.
  const roomiest = allowed.reduce((best, size) => (size.maxDiskGb! > best.maxDiskGb! ? size : best));
  return { maxDiskGb: roomiest.maxDiskGb!, cpu: roomiest.cpu };
}

/** What a parked world on `provider` still holds of its account's budget. */
export function parkedHolds(provider: string): ParkedHolds {
  return { ...(PROVIDERS[provider]?.parked ?? { machine: false, disk: false }) };
}

/** The disk a world of `diskGb` takes from its account's disk budget: its home
 * disk (the provider's default when not stated) and the machine's root disk. */
export function accountDiskGb(provider: string, diskGb: number | undefined): number {
  const facts = PROVIDERS[provider];
  return (diskGb ?? facts?.defaults.diskGb ?? 0) + (facts?.rootDiskGb ?? 0);
}

/** Whether a world's disk grows only at its machine's next start, not while it runs. */
export function diskGrowsAtStart(provider: string): boolean {
  return PROVIDERS[provider]?.diskGrowsAtStart === true;
}

/** How a provider's ready image must match a new world's machine (ReadyImageFit). */
export function readyImageFit(provider: string): ReadyImageFit {
  return PROVIDERS[provider]?.imageFit ?? 'exact';
}

/** Typical wake time, in seconds. */
export function providerWakeSeconds(provider: string): number {
  return PROVIDERS[provider]?.wakeSeconds ?? 0;
}

/** Where an account's machines run (EU or US), when known. */
export function providerRegion(provider: string, config: { region?: string; target?: string } = {}): ComputeRegion | undefined {
  return PROVIDERS[provider]?.region(config);
}

export function providerLabel(provider: string): string {
  return PROVIDERS[provider]?.label ?? provider;
}

/** What else a Computer on `provider` may ask for. A provider without a
 * record (this machine, Docker) offers everything. */
export function providerFeatures(provider: string): ComputerFeatures {
  return { ...(PROVIDERS[provider]?.features ?? ALL_FEATURES) };
}

/** What one account offers: its provider's features, narrowed by what was
 * measured — an account with basic internet can take no allowlist either. */
export function accountFeatures(provider: string, measured?: ComputerLimits): ComputerFeatures {
  const features = providerFeatures(provider);
  return (measured?.network ?? PROVIDERS[provider]?.limits.network) === 'basic' ? { ...features, internet: 'basic', allowlist: false } : features;
}

/** The machine a provider gives when the Computer asks for nothing more. */
export function providerDefaults(provider: string): Required<MachineShape> | undefined {
  return PROVIDERS[provider] ? { ...PROVIDERS[provider].defaults } : undefined;
}

/** What a person entered for an account: per-machine limits and its budget. */
export type ConfiguredLimits = Partial<Record<LimitKey, number>> & { pool?: { cpu?: number; machines?: number; diskGb?: number } };

/** Configured over measured over documented, per limit; a machine is never
 * allowed more than the account's whole pool (configured over measured too).
 * Providers without an account (this machine, Docker) have no limits. */
export function computerLimits(provider: string, measured?: ComputerLimits, configured?: ConfiguredLimits): EffectiveComputerLimits {
  const facts = PROVIDERS[provider];
  if (!facts) return { source: {} };
  const out: EffectiveComputerLimits = { source: {} };
  const pool: AccountPool = { ...measured?.pool };
  for (const key of ['cpu', 'machines', 'diskGb'] as const) if (positive(configured?.pool?.[key])) pool[key] = configured.pool[key];
  for (const key of Object.keys(pool) as Array<keyof AccountPool>) if (!positive(pool[key])) delete pool[key];
  for (const key of KEYS) {
    const chosen: [number | undefined, LimitSource][] = [[configured?.[key], 'configured'], [measured?.[key], 'provider'], [facts.limits[key], 'default']];
    let [value, source] = chosen.find(([candidate]) => positive(candidate)) ?? [undefined, 'default'];
    const whole = pool[key];
    if (positive(whole) && (value === undefined || whole < value))
      [value, source] = [whole, positive(configured?.pool?.[key as 'cpu' | 'diskGb']) ? 'configured' : 'provider'];
    if (value !== undefined) { out[key] = value; out.source[key] = source; }
  }
  if (Object.keys(pool).length) out.pool = pool;
  const network = measured?.network ?? facts.limits.network;
  if (network) out.network = network;
  if (measured?.checkedAt) out.checkedAt = measured.checkedAt;
  return out;
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

const gb = (mb: number) => Number.isInteger(mb / 1024) ? String(mb / 1024) : (mb / 1024).toFixed(1);

/** Refuse a size the account cannot give, before any machine is made. Only the
 * sizes `spec` names are judged. */
/** Said after a size the Free plan caps (FREE_COMPUTER), with where to lift it. */
export const FREE_COMPUTER_HINT = 'on the Free plan: choose a plan in Plan & billing for a bigger one';

/** How a refusal of a basic-internet account for a world that must reach
 * tavya begins (unreachableTavya): a person's choice of computer to change,
 * not a defect of tavya's (domain/escalation.ts). */
export const BASIC_INTERNET_CANNOT_REACH = `has basic internet only, which can't reach ${BRAND}`;

/** Why a computer on a basic-internet account can't serve a world that needs
 * `what` (reachesTavya) from tavya itself. */
export function unreachableTavya(provider: string, what: string): string {
  return `This ${providerLabel(provider)} account ${BASIC_INTERNET_CANNOT_REACH}, so a computer there can't load ${what}. `
    + `Choose another computer${provider === 'daytona' ? ', or a Daytona account on Tier 3 or above (full internet)' : ''}.`;
}

/** How a refusal of a computer too small for the project's data says so
 * (dataTooLarge, dataFilledDisk): a person's choice of computer to change,
 * not a defect of tavya's (domain/escalation.ts). */
export const DISK_CANNOT_HOLD_DATA = "can't hold this project's data";

/** How a task whose price ceiling (Computer.maxPriceMicrosPerHour) is below
 * every computer that can take it is told so (compute-router.ts): a person's
 * choice, never tavya's error (domain/escalation.ts), and what the console's
 * "Run on …"/"Allow …" fixes read. */
export const MAX_PRICE_TOO_LOW = "This task's max price";

/** What a world's setup restores: the project's data (`bytes`) and the disk
 * that holds it with room to work (`diskGb`; world/data-disk.ts). */
export interface DataDiskNeed { bytes: number; diskGb: number }

/** "31.3 GB" (GB of 2^30 bytes, as every disk size here). */
export function dataSize(bytes: number): string {
  const value = bytes / 2 ** 30;
  return `${value >= 100 ? Math.round(value) : value >= 0.1 ? value.toFixed(1) : value.toFixed(2)} GB`;
}

/** Why a computer on this account can't be the world of a project whose data needs `need`. */
export function dataTooLarge(provider: string, limitGb: number, need: DataDiskNeed): string {
  return `This project's data takes ${dataSize(need.bytes)}, so its computer needs ${need.diskGb} GB of disk, and one on this `
    + `${providerLabel(provider)} account has at most ${limitGb} GB: it ${DISK_CANNOT_HOLD_DATA}. `
    + 'Choose another computer (Any picks one that fits).';
}

/** Why world setup stopped when the disk filled while it restored `bytes` of the project's data. */
export function dataFilledDisk(bytes: number, disk: string): string {
  return `The disk filled up while restoring this project's data (${dataSize(bytes)}; ${disk}): this computer ${DISK_CANNOT_HOLD_DATA}. `
    + 'Give it a larger disk or choose another computer (Any picks one that fits).';
}

/** A computer that can never hold what its world must (dataTooLarge,
 * dataFilledDisk): retrying on it only repeats the failure, so world setup
 * fails as `computer-unfit`, for a person to choose another. */
export class ComputerUnfit extends Error {
  override name = 'ComputerUnfit';
}

/** The disk a machine on `provider` is asked for when it must hold `holdsGb`
 * (its project's data with room to work): `diskGb` (else the provider's
 * default) when that is enough, otherwise `holdsGb`. Never smaller than asked. */
export function diskHolding(provider: string, diskGb: number | undefined, holdsGb: number | undefined): number | undefined {
  if (holdsGb == null) return diskGb;
  const asked = diskGb ?? PROVIDERS[provider]?.defaults.diskGb;
  return asked != null && asked >= holdsGb ? diskGb : holdsGb;
}

export function assertComputerFits(spec: MachineShape & { network?: { unrestricted?: boolean }; reachesTavya?: string; holdsData?: DataDiskNeed },
  limits: ComputerLimits & { source?: EffectiveComputerLimits['source'] }, provider: string): void {
  const account = `on this ${providerLabel(provider)} account`;
  const where = (key: LimitKey) => limits.source?.[key] === 'plan' ? FREE_COMPUTER_HINT : account;
  // A named provider gives the internet its account has; only an allowlist,
  // which a basic-internet account cannot set, is refused — and a world that
  // must reach tavya itself (its project's data), which basic internet never does.
  if (spec.network?.unrestricted === false && limits.network === 'basic')
    throw new Error(`This ${providerLabel(provider)} account has basic internet only, so it can't use an allowlist`);
  if (spec.reachesTavya && limits.network === 'basic') throw new Error(unreachableTavya(provider, spec.reachesTavya));
  if (spec.holdsData && limits.diskGb != null && spec.holdsData.diskGb > limits.diskGb)
    throw new ComputerUnfit(dataTooLarge(provider, limits.diskGb, spec.holdsData));
  if (spec.diskGb != null && limits.diskGb != null && spec.diskGb > limits.diskGb)
    throw new Error(`Disk can be at most ${limits.diskGb} GB ${where('diskGb')}`);
  if (spec.memoryMb != null && limits.memoryMb != null && spec.memoryMb > limits.memoryMb)
    throw new Error(`Memory can be at most ${gb(limits.memoryMb)} GB ${where('memoryMb')}`);
  if (spec.cpu != null && limits.cpu != null && spec.cpu > limits.cpu)
    throw new Error(`CPU can be at most ${limits.cpu} ${where('cpu')}`);
  const none = noMachineFor(provider, { ...spec, diskGb: diskHolding(provider, spec.diskGb, spec.holdsData?.diskGb) }, limits);
  if (none) throw new Error(`Disk can be at most ${none.maxDiskGb} GB with ${none.cpu} CPU ${where('cpu')}`);
}

/** The part of `spec` that fits; what had to give is listed for a warning. */
export function fitComputer(spec: MachineShape, limits: ComputerLimits): { shape: MachineShape; reduced: LimitKey[] } {
  const shape = { ...spec };
  const reduced: LimitKey[] = [];
  for (const key of KEYS) {
    const limit = limits[key];
    if (shape[key] != null && limit != null && shape[key]! > limit) { shape[key] = limit; reduced.push(key); }
  }
  return { shape, reduced };
}

/** "This E2B account allows at most 8 CPU and 29 GB of disk, so this computer
 * has …, not …" — said when a stored size had to be fitted to the account. */
export function limitWarning(provider: string, reduced: LimitKey[], actual: MachineShape, requested: MachineShape): string {
  const parts = reduced.map((key) => key === 'cpu' ? `${actual.cpu} CPU` : key === 'memoryMb' ? `${gb(actual.memoryMb!)} GB of memory` : `${actual.diskGb} GB of disk`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return `This ${providerLabel(provider)} account allows at most ${list}, so this computer has ${describeMachine(actual)}, not ${describeMachine(requested)}.`;
}

/**
 * The limit a provider states when it refuses a size, e.g. E2B's "Minimum free
 * disk can't be higher than 25600 MiB" or Daytona's "Disk request 12GB exceeds
 * maximum allowed per sandbox (10GB)".
 */
export function limitFromMessage(message: string): { dimension: 'cpu' | 'memory' | 'disk'; value: number; unit?: 'MiB' | 'GB' } | undefined {
  const match = /(?:can't be higher than|must be at most|maximum allowed per sandbox \()\s*(\d+)\s*(MiB|GB|GiB)?/i.exec(message);
  if (!match) return undefined;
  const head = message.slice(0, match.index).toLowerCase();
  const dimension = /disk/.test(head) ? 'disk' : /memory|ram/.test(head) ? 'memory' : /cpu/.test(head) ? 'cpu' : undefined;
  if (!dimension) return undefined;
  const unit = match[2] ? (match[2].toLowerCase() === 'mib' ? 'MiB' : 'GB') : undefined;
  return { dimension, value: Number(match[1]), ...(unit ? { unit } : {}) };
}

/** `limits`, no bigger than `cap` (each size it caps is the plan's). */
export function capLimits(limits: EffectiveComputerLimits, cap: ComputerLimits): EffectiveComputerLimits {
  const out: EffectiveComputerLimits = { ...limits, source: { ...limits.source } };
  for (const key of KEYS) {
    const most = cap[key];
    if (most == null || (out[key] != null && out[key]! <= most)) continue;
    out[key] = most;
    out.source[key] = 'plan';
  }
  return out;
}
