import type { ProjectConfig } from './types.js';
import { providerFeatures, providerLabel } from './computer-limits.js';
import { BROWSE_VIA, BROWSE_VIA_DEFAULT, isBrowseVia, type BrowseVia } from './browsing-relay.js';

/**
 * The computer a task runs on — one value, edited as one block wherever an
 * agent is configured (the task form, Task defaults, the Parameters tab).
 *
 * Organization and project defaults stay canonically in the execution policy
 * (`OrganizationExecutionPolicy` / the project's `ProjectConfig` execution keys);
 * a task stores only its own sparse override in `params.computer`. This module
 * converts between the two and layers an override onto an effective config, so
 * every consumer (task input, world creation, restore, the lifecycle sweep)
 * resolves the same computer.
 */
export interface ComputerSpec {
  /** World backend: `any` (tavya chooses: src/world/compute-router.ts), a
   * cloud provider (e2b, daytona, fly, hetzner, aws, gcp) or, self-hosted,
   * worktree | container. */
  provider?: string;
  cpu?: number;
  memoryMb?: number;
  /** The machine's total disk, in GB. Absent ⇒ the provider default. */
  diskGb?: number;
  flavor?: 'headless' | 'desktop';
  /** How long a parked world keeps its sandbox before portable hibernation. */
  hibernateAfterDays?: number;
  network?: NonNullable<ProjectConfig['network']>;
  /** Where "Any" may run it; a named provider runs where its account is. */
  region?: ComputeRegion;
  /** The most an hour of its computer may take from the organization's
   * compute credit, in USD micros (wiki features/compute-routing § Max price):
   * only ever what someone set — on the task (who: its `_maxPriceBy`), or as a
   * project's or organization's Task default — never the price shown when it
   * started. Routing, restores and moves never pick a dearer machine; with
   * none at or below it the task waits for a machine, or stops for a person
   * when every computer that fits is dearer. Absent: no such limit. */
  maxPriceMicrosPerHour?: number;
  /** When the agents' browser goes through the task's person's computer (wiki
   * features/browsing-relay); absent ⇒ inherited, finally `blocked`. */
  browseVia?: BrowseVia;
}

/** Who set a task's own max price (Computer.maxPriceMicrosPerHour), kept in
 * its params as `_maxPriceBy` (platform metadata: no request can write it). */
export interface MaxPriceSetter {
  /** `user:<id>`, or `task:<id>` for a task's agent. */
  by: string;
  /** Their name as it was then, for the tooltip. */
  label?: string;
  at: number;
}
export const MAX_PRICE_BY_PARAM = '_maxPriceBy';

/** Who a task's own max price is by once it goes from `before` (with who
 * set that) to `after`: unchanged keeps its setter (a copy — a fork, a
 * sub-task, an edit of another field — is not a new choice), a new price is
 * `who`'s, none has none. */
export function maxPriceSetter(before: { price?: number; setter?: MaxPriceSetter } | undefined, after: number | undefined,
  who: MaxPriceSetter): MaxPriceSetter | undefined {
  if (after == null) return undefined;
  if (before?.price === after) return before.setter;
  return who;
}

/** From the computer quote's first commit (db9d5613, 2026-12-02 21:49:37 UTC)
 * until 2026-12-07, a task started from the console's form got the price the
 * form showed as its max price unless one was typed. No earlier task can hold
 * such a value. */
export const QUOTED_MAX_PRICE_SINCE = Date.UTC(2026, 11, 2, 21, 49, 37);

/** A task as `quotedMaxPrices` reads it. */
export interface MaxPriceRow {
  id: string;
  createdAt: number;
  params: Record<string, unknown>;
  parentTaskId?: string;
  createdBy?: { kind?: string };
  createdVia?: unknown;
}

/**
 * The tasks whose max price is the shown price saved by the console (the
 * one-time clean-up of 2026-12-07; wiki features/compute-routing § Max
 * price), with that price. Nothing recorded the quote apart from the price, so
 * the rule is where it could have come from: a task with an own max price and
 * no recorded setter (`_maxPriceBy`, written since), created since the quote
 * shipped by a person in the console (`createdBy` a user, no `createdVia`:
 * not the CLI or an API token, which never sent a quote) — and the copies of
 * such a price its sub-tasks took from it (the same price as the parent's
 * cleared one). Only a price unchanged since creation: one that `seen`
 * (the prices its events name as its max price then: `pricesSeen`) shows was
 * ever another — raised with #1297's Allow or Run on, or edited — was set on
 * purpose and stays. A price typed into the form's Max price at creation looks
 * the same and goes too; anything else (agents', CLI and API tasks, tasks
 * from before) stays.
 */
export function quotedMaxPrices(rows: MaxPriceRow[], since = QUOTED_MAX_PRICE_SINCE,
  seen: (taskId: string) => number[] = () => []): Map<string, number> {
  const priceOf = (row: MaxPriceRow): number | undefined => {
    if (row.params[MAX_PRICE_BY_PARAM]) return undefined;
    let price: number | undefined;
    try { price = normalizeComputer(row.params.computer)?.maxPriceMicrosPerHour; } catch { return undefined; }
    return price != null && seen(row.id).every((then) => then === price) ? price : undefined;
  };
  const quoted = new Map<string, number>();
  for (const row of rows) {
    const price = priceOf(row);
    if (price != null && row.createdAt >= since && row.createdBy?.kind === 'user' && !row.createdVia) quoted.set(row.id, price);
  }
  // Sub-tasks copied their parent's: as many generations as there are.
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (quoted.has(row.id) || !row.parentTaskId || row.createdAt < since) continue;
      const price = priceOf(row);
      if (price != null && quoted.get(row.parentTaskId) === price) { quoted.set(row.id, price); grew = true; }
    }
  }
  return quoted;
}

/** What the text a task recorded says its max price was then: routing's
 * "$0.352/h, above $0.332/h", a wait's "at up to $0.332/h", a stop's
 * "This task's max price, $0.332/h" and "Its max price ($0.332/h)". */
export function pricesSeen(text: string): number[] {
  return [...text.matchAll(/(?:above |at up to |max price, |max price \()\$(\d+(?:\.\d+)?)\/h/g)]
    .map((match) => Math.round(Number(match[1]) * 1e6));
}

/** A Computer without its max price; undefined when nothing else is left. */
export function withoutMaxPrice(computer: unknown): ComputerSpec | undefined {
  if (!computer || typeof computer !== 'object') return undefined;
  const { maxPriceMicrosPerHour: _price, ...rest } = computer as ComputerSpec;
  return Object.keys(rest).length ? rest : undefined;
}

/** The provider of a task without a computer (wiki features/computerless-tasks):
 * its agent runs host-side with only tavya's own tools, so nothing executes, no
 * sandbox is made and nothing is billed as compute. */
export const NO_COMPUTER = 'none';
export function isComputerless(provider: string | undefined): boolean {
  return provider === NO_COMPUTER;
}

/** World kinds whose code runs on this host (a worktree, a Docker container,
 * the test memory world): never on hosted, which runs task code only remotely. */
export const HOST_WORLD_KINDS: readonly string[] = ['worktree', 'container', 'memory'];
/** World kinds with no metered remote sandbox and no provider control plane to
 * reconcile against: the host's own, and a task without a computer. */
export const LOCAL_WORLD_KINDS: readonly string[] = [...HOST_WORLD_KINDS, NO_COMPUTER];
/** Whether a world of this kind runs task code on this host. */
export function runsOnHost(kind: string | undefined): boolean {
  return !!kind && HOST_WORLD_KINDS.includes(kind);
}

/** The provider value that asks tavya to choose (wiki features/compute-routing). */
export const ANY_PROVIDER = 'any';
export function isAnyProvider(provider: string | undefined): boolean {
  return provider === ANY_PROVIDER;
}

/** Where a computer runs, as people ask for it (data residency). */
export const COMPUTE_REGIONS = ['eu', 'us'] as const;
export type ComputeRegion = (typeof COMPUTE_REGIONS)[number];

/** Cloud providers an organization can connect for task worlds (BYOK). */
export const CLOUD_WORLD_PROVIDERS = ['e2b', 'daytona', 'fly', 'hetzner', 'aws', 'gcp', 'agent37'] as const;
export type CloudWorldProvider = (typeof CLOUD_WORLD_PROVIDERS)[number];
/** A cloud provider, or "Any" (which picks one). */
export function isCloudProvider(provider: string | undefined): boolean {
  return isAnyProvider(provider) || (CLOUD_WORLD_PROVIDERS as readonly string[]).includes(provider ?? '');
}

/** The cloud providers whose worlds are VMs reached over SSH (src/world/vm/):
 * the disk is a volume that keeps everything and grows in place (Agent37's at
 * the next start). */
export const VM_WORLD_PROVIDERS = ['fly', 'hetzner', 'aws', 'gcp', 'agent37'] as const;
export function isVmWorldProvider(provider: string | undefined): boolean {
  return (VM_WORLD_PROVIDERS as readonly string[]).includes(provider ?? '');
}

/** What a task may still change once its world exists: the machine's size and
 * how long it sleeps. A different provider, experience or network policy is a
 * different computer, not a resize. */
export const IN_FLIGHT_COMPUTER_KEYS = ['cpu', 'memoryMb', 'diskGb', 'hibernateAfterDays', 'maxPriceMicrosPerHour', 'browseVia'] as const;

/** The size karmax's default E2B template is built with. A shape equal to it
 * needs no sized template; anything else does (see `e2b-template.ts`). */
export const DEFAULT_MACHINE = { cpu: 2, memoryMb: 2048 } as const;

const DAY_MS = 86_400_000;
const LIMITS = {
  cpu: { min: 1, max: 64, integer: true, label: 'CPU' },
  memoryMb: { min: 512, max: 262_144, integer: true, label: 'Memory' },
  diskGb: { min: 1, max: 10_240, integer: true, label: 'Disk' },
  hibernateAfterDays: { min: 0, max: 365, integer: false, label: 'Hibernate after' },
  maxPriceMicrosPerHour: { min: 0, max: 1_000_000_000, integer: true, label: 'Max price (micros per hour)' },
} as const;

/** Validate and canonicalize a computer value from a form, API caller or stored
 * param. Unknown keys are dropped; blank values mean "inherit". */
export function normalizeComputer(raw: unknown): ComputerSpec | undefined {
  if (raw == null || raw === '') return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('computer must be an object');
  const value = raw as Record<string, unknown>;
  const out: ComputerSpec = {};
  if (value.provider != null && value.provider !== '') {
    if (typeof value.provider !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(value.provider))
      throw new Error('computer provider is invalid');
    out.provider = value.provider;
  }
  for (const [key, limit] of Object.entries(LIMITS) as Array<[keyof typeof LIMITS, (typeof LIMITS)[keyof typeof LIMITS]]>) {
    const field = value[key];
    if (field == null || field === '') continue;
    const number = Number(field);
    if (!Number.isFinite(number) || number < limit.min || number > limit.max || (limit.integer && !Number.isInteger(number)))
      throw new Error(`${limit.label} must be ${limit.integer ? 'a whole number ' : ''}from ${limit.min} to ${limit.max}`);
    out[key] = number;
  }
  if (value.flavor != null && value.flavor !== '') {
    if (value.flavor !== 'headless' && value.flavor !== 'desktop') throw new Error('experience must be headless or desktop');
    out.flavor = value.flavor;
  }
  if (value.network != null) {
    if (typeof value.network !== 'object' || Array.isArray(value.network)) throw new Error('network must be an object');
    const network = value.network as Record<string, unknown>;
    const list = (entry: unknown) => Array.isArray(entry) ? entry.map((item) => String(item).trim()).filter(Boolean) : [];
    // Three choices: full internet (the default), "basic internet is enough"
    // (package registries, Git hosts, AI and cloud APIs: what Daytona's lower
    // tiers give), or an allowlist. Basic is still unrestricted to the
    // provider, which never narrows it; only "Any" reads it, to also take an
    // account whose internet is basic.
    out.network = network.unrestricted === false
      ? { unrestricted: false, allowDomains: list(network.allowDomains), allowCidrs: list(network.allowCidrs) }
      : network.basic === true ? { unrestricted: true, basic: true } : { unrestricted: true };
  }
  if (value.region != null && value.region !== '') {
    if (!(COMPUTE_REGIONS as readonly unknown[]).includes(value.region)) throw new Error(`region must be ${COMPUTE_REGIONS.join(' or ')}`);
    out.region = value.region as ComputeRegion;
  }
  if (value.browseVia != null && value.browseVia !== '') {
    if (!isBrowseVia(value.browseVia)) throw new Error(`browsing must be ${BROWSE_VIA.join(', ')}`);
    out.browseVia = value.browseVia;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The computer an execution config describes (sparse: only what it sets). */
export function computerOf(config: Partial<ProjectConfig> | undefined): ComputerSpec {
  const out: ComputerSpec = {};
  if (!config) return out;
  if (config.worldProvider) out.provider = config.worldProvider;
  if (config.resources?.cpu != null) out.cpu = config.resources.cpu;
  if (config.resources?.memoryMb != null) out.memoryMb = config.resources.memoryMb;
  if (config.resources?.diskGb != null) out.diskGb = config.resources.diskGb;
  if (config.environment?.flavor) out.flavor = config.environment.flavor;
  if (config.hibernateAfterMs != null) out.hibernateAfterDays = config.hibernateAfterMs / DAY_MS;
  if (config.network) out.network = { ...config.network };
  if (config.region) out.region = config.region;
  if (config.maxPriceMicrosPerHour != null) out.maxPriceMicrosPerHour = config.maxPriceMicrosPerHour;
  if (config.browseVia) out.browseVia = config.browseVia;
  return out;
}

/** The execution-config keys a sparse computer sets — the shape a project
 * override or an organization policy patch is stored in. */
export function computerConfig(spec: ComputerSpec | undefined): Partial<ProjectConfig> {
  const out: Partial<ProjectConfig> = {};
  if (!spec) return out;
  if (spec.provider) out.worldProvider = spec.provider;
  const resources = {
    ...(spec.cpu != null ? { cpu: spec.cpu } : {}),
    ...(spec.memoryMb != null ? { memoryMb: spec.memoryMb } : {}),
    ...(spec.diskGb != null ? { diskGb: spec.diskGb } : {}),
  };
  if (Object.keys(resources).length) out.resources = resources;
  if (spec.flavor) out.environment = { flavor: spec.flavor };
  if (spec.hibernateAfterDays != null) out.hibernateAfterMs = Math.round(spec.hibernateAfterDays * DAY_MS);
  if (spec.network) out.network = { ...spec.network };
  if (spec.region) out.region = spec.region;
  if (spec.maxPriceMicrosPerHour != null) out.maxPriceMicrosPerHour = spec.maxPriceMicrosPerHour;
  if (spec.browseVia) out.browseVia = spec.browseVia;
  return out;
}

/** When a task's browser goes through its person's computer, from its effective config. */
export function browseViaOf(config: Partial<ProjectConfig> | undefined): BrowseVia {
  return isBrowseVia(config?.browseVia) ? config.browseVia : BROWSE_VIA_DEFAULT;
}

/** A task without a computer has nowhere to check a repository out: its
 * effective config has none, so its run is repository-less (no branch, no PR). */
export function withoutCheckoutsIfComputerless<T extends Partial<ProjectConfig>>(config: T): T {
  return isComputerless(config.worldProvider) && config.repos?.length ? { ...config, repos: [] } : config;
}

/** Layer a task's sparse computer onto its project's effective config. Nested
 * resource and environment keys merge; the network policy is atomic. */
export function applyComputer<T extends Partial<ProjectConfig>>(config: T, spec: ComputerSpec | undefined): T {
  const patch = computerConfig(spec);
  if (!Object.keys(patch).length) return config;
  return withoutCheckoutsIfComputerless({
    ...config,
    ...patch,
    ...(patch.resources ? { resources: { ...config.resources, ...patch.resources } } : {}),
    ...(patch.environment ? { environment: { ...config.environment, ...patch.environment } } : {}),
  });
}

/** The physical size of a machine, as recorded on a world when it is created. */
export interface MachineShape { cpu?: number; memoryMb?: number; diskGb?: number }

export function machineShape(config: Partial<ProjectConfig> | undefined): MachineShape {
  const resources = config?.resources ?? {};
  return {
    ...(resources.cpu != null ? { cpu: resources.cpu } : {}),
    ...(resources.memoryMb != null ? { memoryMb: resources.memoryMb } : {}),
    ...(resources.diskGb != null ? { diskGb: resources.diskGb } : {}),
  };
}

/** The machine a world runs on, from its handle's meta: the recorded
 * `machine`, never smaller than its `computer`. A VM machine starts at its
 * Computer's CPU and memory; worlds resized before that was recorded kept the
 * size they were made at in `machine` (wiki features/managed-compute). */
export function worldMachine(meta: Record<string, unknown> | undefined): MachineShape | undefined {
  const machine = meta?.machine as MachineShape | undefined;
  const computer = meta?.computer as MachineShape | undefined;
  if (!machine || !computer) return machine ?? computer;
  const larger = (key: keyof MachineShape) => machine[key] == null ? computer[key]
    : computer[key] == null ? machine[key] : Math.max(machine[key]!, computer[key]!);
  const shape: MachineShape = {};
  for (const key of ['cpu', 'memoryMb', 'diskGb'] as const) { const value = larger(key); if (value != null) shape[key] = value; }
  return shape;
}

export function sameMachine(a: MachineShape | undefined, b: MachineShape | undefined): boolean {
  return (a?.cpu ?? DEFAULT_MACHINE.cpu) === (b?.cpu ?? DEFAULT_MACHINE.cpu)
    && (a?.memoryMb ?? DEFAULT_MACHINE.memoryMb) === (b?.memoryMb ?? DEFAULT_MACHINE.memoryMb)
    && (a?.diskGb ?? null) === (b?.diskGb ?? null);
}

/** "4 CPU · 8 GB · 50 GB disk" — how people read a machine. */
export function describeMachine(shape: MachineShape): string {
  const gb = (mb: number) => Number.isInteger(mb / 1024) ? String(mb / 1024) : (mb / 1024).toFixed(1);
  return [
    `${shape.cpu ?? DEFAULT_MACHINE.cpu} CPU`,
    `${gb(shape.memoryMb ?? DEFAULT_MACHINE.memoryMb)} GB`,
    ...(shape.diskGb != null ? [`${shape.diskGb} GB disk`] : []),
  ].join(' · ');
}

/** Reject an in-flight edit that would change more than the machine's size and
 * where it runs. A running task may move to another cloud provider (it moves at
 * its next idle park, through its checkpoint), unless that provider lacks
 * something the task relies on; its experience and network never change. */
export function assertInFlightComputerEdit(current: ComputerSpec, next: ComputerSpec): void {
  if (next.flavor !== undefined && next.flavor !== current.flavor)
    throw new Error('a running task\'s experience can\'t change — only its provider, CPU, memory, disk and hibernation');
  if (next.network !== undefined && JSON.stringify(next.network) !== JSON.stringify(current.network ?? { unrestricted: true }))
    throw new Error('a running task\'s outbound network can\'t change — only its provider, CPU, memory, disk and hibernation');
  // "Any" never moves a world that exists: it routes the next new one.
  if (next.provider === undefined || next.provider === current.provider) return;
  // A task without a computer never grows one, nor loses the one it has: the
  // work that needs a machine goes to a task it creates.
  if (isComputerless(next.provider) || isComputerless(current.provider))
    throw new Error('a running task can\'t gain or lose its computer: create a task with a computer for that work');
  if (isAnyProvider(next.provider)) return;
  if (LOCAL_WORLD_KINDS.includes(next.provider) || (current.provider && LOCAL_WORLD_KINDS.includes(current.provider)))
    throw new Error('a running task moves only between cloud providers');
  const features = providerFeatures(next.provider);
  if (current.flavor === 'desktop' && !features.desktop)
    throw new Error(`${providerLabel(next.provider)} has no desktop, which this task uses`);
  if (current.network?.unrestricted === false && !features.allowlist)
    throw new Error(`${providerLabel(next.provider)} has no outbound allowlist, which this task uses`);
}

/** Whether a task's Computer may still be resized. The Computer is the
 * platform's, not the workflow's: no workflow reads it, so every task may resize
 * until it ends, whatever workflow version started it — including tasks started
 * before the Computer existed, whose workflow input has no edit window for it
 * (pramana#3 ran out of disk with the form greyed out). A task with no view yet
 * hasn't started. */
export function computerResizable(view: { status?: string; pointOfNoReturnPassed?: boolean } | undefined): boolean {
  return !view || (!['done', 'cancelled', 'failed'].includes(view.status ?? '') && !view.pointOfNoReturnPassed);
}

/** How many subscription-login sandboxes an organization runs at once
 * (tasks without a computer: wiki features/computerless-tasks), unless its
 * usage policy says fewer. The installation sets it. */
export function defaultLoginSandboxes(): number {
  const value = Number(process.env.KARMAX_LOGIN_SANDBOXES_PER_ORG);
  return Number.isSafeInteger(value) && value > 0 ? value : 2;
}

/** "$0.09/h", "$0.097/h", "$1.50/h": an hourly price in USD micros, as people
 * read it. Quotes are whole tenths of a cent (compute-router.ts chargeOf), so
 * the text is exact and reads back with `parseHourlyPrice`. */
export function hourlyPrice(micros: number): string {
  const dollars = (Math.max(0, micros) / 1e6).toFixed(3).replace(/0$/, '');
  return `$${dollars}/h`;
}

/** The USD micros of an `hourlyPrice` text ("$0.097/h" → 97000). */
export function parseHourlyPrice(text: string): number | undefined {
  const match = /\$(\d+(?:\.\d{1,6})?)\/h\b/.exec(text);
  return match ? Math.round(Number(match[1]) * 1e6) : undefined;
}

/** What the computer_route tool does (wiki features/compute-routing § Quote). */
export const COMPUTER_ROUTE_DESCRIPTION = 'Where a task with this Computer would run in a project if it started now, the machine it would get and what an hour '
  + 'of it takes from the compute credit (priceMicrosPerHour: tavya\'s price; 0 on the organization\'s own account), the others it would try and '
  + 'the ones it can\'t use, with reasons. Read-only: nothing is reserved. Pass its `quote` as `computerQuote` when starting the task: a start that '
  + 'would now cost more is refused (409) with the new quote. The quote is an estimate, never a limit: a task\'s max price '
  + '(computer.maxPriceMicrosPerHour) is only what you or a Task default set.';

/** A Computer as computer-route query parameters. */
export function computerRouteQuery(computer: Record<string, unknown> | undefined): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(computer ?? {})) if (value != null && typeof value !== 'object') query.set(key, String(value));
  const text = query.toString();
  return text ? `?${text}` : '';
}
