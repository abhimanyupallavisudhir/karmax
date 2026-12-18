import { BRAND } from '../domain/brand.js';
import { accountDiskGb, parkedHolds, providerDefaults, type AccountPool } from '../domain/computer-limits.js';
import type { Store } from '../store/db.js';
import { accountKey, enqueue, ordered, RESERVE_AFTER_MS, taskPriority, waiters, withStandings, type Waiter } from './compute-queue.js';
import { DEFAULT_MANAGED_SHARE, MANAGED_COMPUTE, providerName } from './connections.js';

/**
 * Whether a provider account has room for one more machine (wiki
 * features/managed-compute § Budget and § Queue), for the installation's
 * managed accounts and for an organization's own alike:
 *   1. its budget — `pool.machines` machines at once, `pool.cpu` CPUs of the
 *      running ones, `pool.diskGb` of every disk that exists on it (parked
 *      worlds' too) — read from the provider, or entered where it cannot say;
 *   2. its queue — no task that waited first (compute-queue.ts) could take this
 *      room instead;
 *   3. on managed compute, the fair share — while another organization waits
 *      for it, an organization already holding a machine there may not pass
 *      its `share` (default 50%) of the budget.
 * A refused task joins the queue for the account. Nothing here is a lock:
 * a race can pass the budget by one, and the provider's own refusal then
 * waits the same way.
 */

export interface Account {
  provider: string;
  /** The installation's managed account, else the organization's own. */
  managed: boolean;
  pool?: AccountPool;
  share?: number;
}

export interface RoomRequest {
  organizationId: string;
  /** The task asking; without it nothing is queued. */
  taskId?: string;
  /** Its world, when it already exists (a wake): its disk and parked machine are counted already. */
  worldId?: string;
  cpu?: number;
  diskGb?: number;
  /** Look without joining the queue (the waker, a listing). */
  peek?: boolean;
}

export interface NoRoom {
  /** A few words, for the router's candidates. */
  reason: string;
  /** For the task's wait. */
  message: string;
}

/** What runs and exists on one account now. */
export interface AccountUse {
  machines: number;
  cpu: number;
  diskGb: number;
  /** Per organization (the fair share). */
  organizations: Map<string, { machines: number; cpu: number; diskGb: number }>;
  /** Worlds that exist on it: a wake of one of these takes no new disk. */
  worlds: Set<string>;
}

/** `exceptTask`: leave out that task's lease (a refused one, taken before its machine). */
export async function accountUse(store: Store, provider: string, organizationId: string | null, exceptTask?: string): Promise<AccountUse> {
  const size = (cpu: number | null | undefined) => cpu ?? providerDefaults(provider)?.cpu ?? 2;
  const holds = parkedHolds(provider);
  const [leases, live] = await Promise.all([store.runningLeases(provider, organizationId), store.liveWorlds(provider, organizationId)]);
  const use: AccountUse = { machines: 0, cpu: 0, diskGb: 0, organizations: new Map(), worlds: new Set(live.map((world) => world.worldId)) };
  const of = (organization: string) => {
    if (!use.organizations.has(organization)) use.organizations.set(organization, { machines: 0, cpu: 0, diskGb: 0 });
    return use.organizations.get(organization)!;
  };
  const leased = new Set(leases.map((lease) => lease.worldId));
  for (const lease of leases) {
    if (exceptTask && lease.taskId === exceptTask) continue;
    use.machines++; use.cpu += size(lease.cpu);
    const mine = of(lease.organizationId); mine.machines++; mine.cpu += size(lease.cpu);
  }
  for (const world of live) {
    const mine = of(world.organizationId);
    if (world.state === 'parked' && !leased.has(world.worldId) && holds.machine) { use.machines++; mine.machines++; }
    if (world.state === 'ready' || holds.disk) {
      const disk = accountDiskGb(provider, world.diskGb);
      use.diskGb += disk; mine.diskGb += disk;
    }
  }
  return use;
}

/** How long a provider's refusal teaches its account's real size: machines
 * tavya does not run come and go (a staging server sharing the account). */
export const CEILING_MEMORY_MS = 60 * 60_000;

type Ceiling = Partial<Record<'cpu' | 'machines' | 'diskGb', number>>;
const ceilingKey = (key: string) => `account-ceiling:${key}`;

/** What the provider's last refusals say the account really holds for tavya
 * (fresh ones only). */
async function learnedCeiling(store: Store, key: string, now: number): Promise<Ceiling> {
  const raw = await store.kvGet(ceilingKey(key)).catch(() => undefined);
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as Ceiling & { at: number };
    if (now - value.at >= CEILING_MEMORY_MS) return {};
    return Object.fromEntries((['cpu', 'machines', 'diskGb'] as const).filter((unit) => typeof value[unit] === 'number').map((unit) => [unit, value[unit]]));
  } catch { return {}; }
}

/**
 * The provider refused a machine for one of its account limits (a Hetzner
 * customer's CPUs count every project's servers, a staging server too): what
 * tavya runs there now plus this machine is more than the account holds for
 * it, so until it learns otherwise its budget is what it runs now. Without
 * this a budget above the provider's real room let every wake try, fail and
 * wait 15 minutes (pramana#231, 2026-12-18). `taskId`: the refused task, whose
 * own lease (taken before the machine) is not part of what runs.
 */
export async function noteCeiling(store: Store, scope: string, provider: string, limit: 'cpu' | 'machines' | 'disk',
  request: { taskId?: string; worldId?: string; cpu?: number; diskGb?: number }, now = Date.now()): Promise<void> {
  const use = await accountUse(store, provider, scope === MANAGED_COMPUTE ? null : scope, request.taskId);
  const key = accountKey(scope, provider);
  const learned = await learnedCeiling(store, key, now);
  const unit = limit === 'disk' ? 'diskGb' : limit;
  const asked = unit === 'cpu' ? request.cpu ?? providerDefaults(provider)?.cpu ?? 2
    : unit === 'machines' ? 1 : request.worldId && use.worlds.has(request.worldId) ? 0 : accountDiskGb(provider, request.diskGb);
  const ceiling = Math.max(0, use[unit] + asked - 1);
  await store.kvSet(ceilingKey(key), JSON.stringify({ ...learned, [unit]: ceiling, at: now }));
}

/** A machine was made on the account: a learned ceiling it now passes was too low. */
export async function forgetCeiling(store: Store, scope: string, provider: string, now = Date.now()): Promise<void> {
  const key = accountKey(scope, provider);
  const learned = await learnedCeiling(store, key, now);
  if (!Object.keys(learned).length) return;
  const use = await accountUse(store, provider, scope === MANAGED_COMPUTE ? null : scope);
  if ((['cpu', 'machines', 'diskGb'] as const).some((unit) => learned[unit] !== undefined && use[unit] > learned[unit]!))
    await store.kvDelete(ceilingKey(key));
}

export async function accountRoom(store: Store, account: Account, request: RoomRequest, now = Date.now()): Promise<NoRoom | undefined> {
  const { provider } = account;
  const scope = account.managed ? MANAGED_COMPUTE : request.organizationId;
  const key = accountKey(scope, provider);
  // The budget, lowered to what the provider's own refusals showed it holds.
  const learned = await learnedCeiling(store, key, now);
  // A configured 0 has always meant no budget stated; a learned 0 is no room.
  const pool: AccountPool = Object.fromEntries(Object.entries(account.pool ?? {}).filter(([, value]) => value));
  const lowered = new Set<string>();
  for (const unit of ['cpu', 'machines', 'diskGb'] as const)
    if (learned[unit] !== undefined && (pool[unit] === undefined || learned[unit]! < pool[unit]!)) { pool[unit] = learned[unit]; lowered.add(unit); }
  const queue = await waiters(store, now);
  const queued = queue.some((waiter) => key in waiter.accounts);
  // Nothing to weigh and nobody waiting: the provider's own refusal is the limit.
  if (pool.machines === undefined && pool.cpu === undefined && pool.diskGb === undefined && !queued) return undefined;
  const use = await accountUse(store, provider, account.managed ? null : request.organizationId);
  const cpu = request.cpu ?? providerDefaults(provider)?.cpu ?? 2;
  const exists = request.worldId !== undefined && use.worlds.has(request.worldId);
  const machine = exists && parkedHolds(provider).machine ? 0 : 1;
  const disk = exists ? 0 : accountDiskGb(provider, request.diskGb);
  const name = account.managed ? `${BRAND}'s ${providerName(provider)} computers` : `This organization's ${providerName(provider)} account`;
  // A limit the provider showed: it counts machines tavya does not run.
  const theirs = (unit: string) => lowered.has(unit) ? ` (${providerName(provider)}'s own limit, which counts machines ${BRAND} does not run)` : '';
  let refusal: NoRoom | undefined;
  if (pool.machines !== undefined && use.machines + machine > pool.machines)
    refusal = ({ reason: `all ${pool.machines} in use`, message: account.managed
      ? `All ${pool.machines} of ${name} are in use${theirs('machines')}; waiting for one to free up.`
      : `${name} runs as many machines as it allows (${pool.machines}${theirs('machines')}); waiting for one to free up.` });
  else if (pool.cpu !== undefined && use.cpu + cpu > pool.cpu)
    refusal = ({ reason: `${use.cpu} of its ${pool.cpu} CPUs in use`, message: account.managed
      ? `${name} are using ${use.cpu} of their ${pool.cpu} CPUs${theirs('cpu')}; waiting for room.`
      : `${name} is using ${use.cpu} of its ${pool.cpu} CPUs${theirs('cpu')}; waiting for room.` });
  else if (pool.diskGb !== undefined && use.diskGb + disk > pool.diskGb)
    refusal = ({ reason: `${use.diskGb} of its ${pool.diskGb} GB of disk taken`, message: account.managed
      ? `${name}' disks take ${use.diskGb} of their ${pool.diskGb} GB (parked ones too${theirs('diskGb')}); waiting for room.`
      : `${name}'s disks take ${use.diskGb} of its ${pool.diskGb} GB (parked ones too${theirs('diskGb')}); waiting for room.` });
  else if (queued && request.taskId) {
    // Room now: is it someone else's, who waited first and could take it?
    // Its place: where it waits, or where it would join — after everyone
    // already waiting (within its organization, by its tree's standing).
    const me: Waiter = queue.find((waiter) => waiter.taskId === request.taskId)
      ?? { taskId: request.taskId, organizationId: request.organizationId, priority: await taskPriority(store, request.taskId),
        since: Number.POSITIVE_INFINITY, accounts: {} };
    const line = ordered(await withStandings(store,
      [...queue.filter((waiter) => waiter.taskId !== me.taskId), { ...me, accounts: { ...me.accounts, [key]: now } }], now), key);
    const diskFits = (waiter: Waiter) => pool.diskGb === undefined || use.diskGb + accountDiskGb(provider, waiter.diskGb) <= pool.diskGb;
    const fits = (waiter: Waiter) => (pool.cpu === undefined || use.cpu + (waiter.cpu ?? cpu) <= pool.cpu) && diskFits(waiter);
    const known = pool.cpu !== undefined || pool.diskGb !== undefined || pool.machines !== undefined;
    // Where the budget is known, one ahead blocks only if it could take this
    // room, or has waited long enough to keep it — CPUs and machines free as
    // worlds park, so keeping them lets a big machine through; disk frees
    // only when worlds go, so keeping it for one that does not fit blocked
    // everyone behind it for hours (pramana, 2026-11-02). Else the order is strict.
    const ahead = line.slice(0, line.findIndex((waiter) => waiter.taskId === me.taskId))
      .filter((waiter) => !known || fits(waiter) || (now - waiter.since >= RESERVE_AFTER_MS && diskFits(waiter)));
    if (ahead.length)
      refusal = ({ reason: `${ahead.length} waiting ahead`, message: `${ahead.length === 1 ? 'A task is' : `${ahead.length} tasks are`} waiting ahead of this one for `
        + `${account.managed ? name : `this organization's ${providerName(provider)} account`}; waiting its turn.` });
  }
  if (!refusal && account.managed && (pool.cpu || pool.machines)) {
    const mine = use.organizations.get(request.organizationId);
    const others = queue.some((waiter) => waiter.organizationId !== request.organizationId && key in waiter.accounts);
    const whole = pool.cpu ?? pool.machines!;
    const held = pool.cpu ? mine?.cpu ?? 0 : mine?.machines ?? 0;
    const share = (account.share ?? DEFAULT_MANAGED_SHARE) / 100;
    const unit = pool.cpu ? 'CPUs' : 'machines';
    if (mine?.machines && others && held + (pool.cpu ? cpu : 1) > share * whole)
      refusal = { reason: `its share (${held} of ${whole} ${unit}) while others wait`,
        message: `This organization already uses its share of ${name} (${held} of ${whole} ${unit}) while other organizations wait for one; waiting for one of its machines to finish.` };
  }
  if (refusal && request.taskId && !request.peek)
    await enqueue(store, { taskId: request.taskId, organizationId: request.organizationId, account: key,
      ...(request.cpu !== undefined ? { cpu: request.cpu } : {}), ...(request.diskGb !== undefined ? { diskGb: request.diskGb } : {}) }, now);
  return refusal;
}
