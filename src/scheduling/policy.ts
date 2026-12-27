import { ArrivalForecast, seeded, type Random } from './forecast.js';
import { adjustRanks, type OrderConstraint } from './order.js';
import { SampledDemand } from './pricing.js';
import type { SizeModel } from './size-model.js';

/**
 * Which waiting agent turn gets which model login, and when (wiki
 * features/quota-scheduling).
 *
 * Objective: least priority-weighted waiting, Σ w_k(tree) · (finish − arrival).
 * A priority is a delay cost per hour; a task and its sub-tasks are one tree.
 *
 * - Whom: rank I = w_k · g(a), the Gittins rank of the tree after spending `a`
 *   (completions per dollar). Trees that spend a lot are ever less likely to be
 *   about to finish, so g falls and no tree hogs. Orders people set by dragging
 *   adjust ranks minimally (order.ts).
 * - When: a login's next unit of quota is worth E[V_(c)] if kept: the rank of the
 *   c-th unit of demand that would want it before it resets, over sampled
 *   futures (pricing.ts). Only work that runs on the login's provider counts:
 *   a Claude tree never wants a Codex login's quota (admin-docs #12). A 5-hour
 *   window is priced at E[max(V_(c), weekly price)]: a unit left in it keeps
 *   its weekly unit. A turn starts only on a login whose price its rank
 *   meets; near a reset the price falls to zero and what is left gets used.
 * - Where: the login holding the turn's session, when it can take the turn;
 *   else the login whose quota is cheapest (least needed), then the one that
 *   served the tree last (its prompt cache is warm there), then the soonest reset.
 *
 * Times are minutes since the epoch; quota is in API-equivalent dollars (each
 * window's capacity converted with the login's learned quota-per-dollar rate).
 * Pure: an activity and the simulator both run it.
 */

export type Priority = 'low' | 'medium' | 'high' | 'urgent';

export interface SchedulingParams {
  /** Delay cost per hour of waiting, by priority (unset tasks are medium). */
  weights: Record<Priority, number>;
  /** Turns a login may run at once: a safety bound, not the scheduler. */
  maxConcurrent: number;
  /** Sampled futures per 5-hour window price and per weekly price. */
  scenarios: number;
  weekScenarios: number;
  /** false: never keep quota back (rank order only). */
  holdBack?: boolean;
}

export const DEFAULT_SCHEDULING: SchedulingParams = {
  weights: { low: 1, medium: 3, high: 10, urgent: 30 },
  maxConcurrent: 10,
  scenarios: 24,
  weekScenarios: 12,
};

export interface QuotaWindow {
  kind: 'session' | 'week';
  /** Capacity in dollars. */
  capacity: number;
  used: number;
  /** When it resets (minutes); undefined for a session window that starts at its first use. */
  resetAt?: number;
  /** Its length (minutes). */
  length: number;
}

export interface LoginState {
  id: string;
  provider: string;
  /** No windows: quota is not limited (an API key), so it is never held back. */
  windows: QuotaWindow[];
  running: number;
  /** Expected remaining spend of the turns it runs now. */
  committed: number;
  /** Exhausted until (minutes), as reported by a turn that hit its limit. */
  blockedUntil?: number;
  /** A concurrency bound of its own (the login's setting), else `maxConcurrent`. */
  maxConcurrent?: number;
}

export interface TreeState {
  id: string;
  priority: Priority;
  /** What the tree (root and sub-tasks) has spent so far. */
  attained: number;
  /** Spend per minute of one running turn. */
  burnRate: number;
  /** Expected spend of its next turn. */
  turnCost: number;
  running: number;
  /** Expected remaining spend of its running turns (part of its logins' `committed`). */
  committed: number;
  /** Turns it can run at once (its sub-tasks). */
  lanes?: number;
  /** The login it last ran on. */
  lastLogin?: string;
  /** Someone said to run it now: its quota is never kept back for better work (it still waits for a slot and a limit). */
  runNow?: boolean;
  /** The providers whose logins its turns use: its demand counts only against their quota. Undefined: any provider's. */
  providers?: string[];
}

export interface TurnRequest {
  id: string;
  treeId: string;
  /** The task asking (a root or a sub-task), for orders within a tree. */
  taskId?: string;
  requestedAt: number;
  /** Logins it may use, in its credential order. */
  logins: string[];
  /** The login holding this agent's session (its last turn ran there): its
   *  prompt cache is warm there and its context needs no carrying over. */
  sessionLogin?: string;
  /** It continues a flow that is live now (live-flow.ts: a person just answered, a code is out, the
   *  person's browser is in use): never kept back for better work, and served first. It still waits
   *  for a slot and never runs past a limit, and what it spends counts as any turn's. */
  live?: boolean;
}

export interface Forecast {
  arrivals: Pick<ArrivalForecast, 'sample'>;
  /** New trees by the provider whose logins they will use. When given, a login's
   *  demand counts only its own provider's arrivals (none for a provider not
   *  listed), instead of every arrival in `arrivals`. */
  byProvider?: Record<string, Pick<ArrivalForecast, 'sample'>>;
  size: SizeModel;
  /** Spend per minute of one turn of a new tree, and the turns a new tree runs at once. */
  burnRate: number;
  lanes: number;
}

export type QueueStatus =
  /** Starts now. */
  | 'admit'
  /** Its rank clears a login's price, but that login is running all it may. */
  | 'next'
  /** Kept back: its quota is worth more to work expected before the reset. */
  | 'held'
  /** Every login it may use has run out. */
  | 'quota';

export interface QueueEntry {
  requestId: string;
  treeId: string;
  rank: number;
  status: QueueStatus;
  loginId?: string;
  /** When it should start, at the latest (minutes): a price falling, or a reset. */
  until?: number;
  /** A held turn's `until` is when a login out of quota now resets (sooner than any price falls). */
  untilReset?: true;
  /** Its rank was moved by a person's order. */
  placed?: boolean;
  /** A live-flow request (TurnRequest.live). */
  live?: boolean;
  /** Admitted although every login it may use would have kept its quota for better work: let through for its live flow. */
  lifted?: boolean;
}

export interface Admission { requestId: string; loginId: string }

export interface ScheduleInput {
  now: number;
  logins: LoginState[];
  trees: TreeState[];
  requests: TurnRequest[];
  forecast: Forecast;
  params?: SchedulingParams;
  /** Orders between trees (by tree id) and between a tree's tasks (by task id). */
  order?: OrderConstraint[];
  seed?: number;
}

export interface ScheduleResult {
  admissions: Admission[];
  /** Every waiting request, in the order it will be served. */
  queue: QueueEntry[];
  /** Each login's current price per dollar of its 5-hour window, and of its week. */
  prices: Record<string, { session: number; week: number }>;
  /** Every tree's rank, people's orders applied. */
  ranks: Record<string, number>;
}

/** Sampled demand for a login's windows, reusable across calls while fresh (the simulator). */
export interface DemandCache {
  entries: Map<string, { builtAt: number; demand: SampledDemand }>;
  /** Minutes a sample stays good for: 5-hour windows, and weeks. */
  sessionTtl: number;
  weekTtl: number;
}

export function treeRank(tree: Pick<TreeState, 'priority' | 'attained'>, size: SizeModel, params: SchedulingParams): number {
  return params.weights[tree.priority] * size.rank(tree.attained);
}

const left = (w: QuotaWindow) => Math.max(0, w.capacity - (w.resetAt === undefined ? 0 : w.used));
const expiry = (w: QuotaWindow, now: number) => w.resetAt ?? now + w.length;
const windowOf = (login: LoginState, kind: QuotaWindow['kind']) => login.windows.find((w) => w.kind === kind);

/** Quota left in every window, and not reported exhausted. */
export function hasQuota(login: LoginState, now: number): boolean {
  if (login.blockedUntil !== undefined && login.blockedUntil > now) return false;
  return login.windows.every((w) => left(w) > w.capacity * 1e-3);
}

/** When a login out of quota has some again: its exhausted windows' resets, or
 *  its reported block's end. Undefined if it never comes back by itself (it
 *  needs a person: signed out, switched off). */
function quotaBackAt(login: LoginState, now: number): number | undefined {
  if (login.blockedUntil !== undefined && login.blockedUntil >= Number.MAX_SAFE_INTEGER) return undefined;
  return Math.max(login.blockedUntil ?? 0,
    ...login.windows.filter((w) => left(w) <= w.capacity * 1e-3).map((w) => expiry(w, now)));
}

/**
 * Adds a tree's demand before `horizon` to a scenario: its further size drawn
 * given what it has spent, cut into pieces at the lowest rank on the way, each
 * wanted when its turns would reach it at their burn rate.
 */
function treeDemand(piece: (rank: number, quota: number, at: number) => void, size: SizeModel, u: Random,
  spent: number, weight: number, rate: number, start: number, horizon: number): void {
  if (start >= horizon || rate <= 0) return;
  const total = size.sampleBeyond(spent, u());
  const amount = Math.min(total - spent, rate * (horizon - start));
  let cumulative = 0;
  size.pieces(spent, amount, weight, (rank, quota) => {
    cumulative += quota;
    piece(rank, quota, start + cumulative / rate);
  });
}

export function schedule(input: ScheduleInput, cache?: DemandCache): ScheduleResult {
  const { now, forecast } = input;
  const params = input.params ?? DEFAULT_SCHEDULING;
  const trees = new Map(input.trees.map((t) => [t.id, { ...t }]));
  const logins = input.logins.map((l) => ({ ...l, windows: l.windows.map((w) => ({ ...w })) }));
  const byLogin = new Map(logins.map((l) => [l.id, l]));
  const order = input.order ?? [];

  // Ranks, moved as little as possible to respect people's orders between trees.
  const base = new Map([...trees.values()].map((t) => [t.id, treeRank(t, forecast.size, params)]));
  const ranks = adjustRanks(base, order);
  const factor = (id: string) => ranks.get(id)! / base.get(id)!;

  // Sampled demand before each login's resets (the same for logins resetting together).
  const local = new Map<string, SampledDemand>();
  const demandFor = (login: LoginState, kind: QuotaWindow['kind'], until?: number): SampledDemand | undefined => {
    const w = windowOf(login, kind);
    if (!w) return undefined;
    // `until`: demand up to then instead (a window that opens later, priced over its own length).
    const horizon = (until ?? expiry(w, now)) - now;
    // A window not started yet always has its full length ahead: one key for all of them.
    const key = until !== undefined ? `${login.provider}:${kind}:to:${Math.round(until)}`
      : `${login.provider}:${kind}:${w.resetAt === undefined ? 'fresh' : Math.round(w.resetAt)}`;
    const memo = local.get(key);
    if (memo) return memo;
    const ttl = kind === 'session' ? cache?.sessionTtl : cache?.weekTtl;
    const hit = cache?.entries.get(key);
    if (hit && ttl !== undefined && now - hit.builtAt < ttl) { local.set(key, hit.demand); return hit.demand; }
    const demand = new SampledDemand(Math.max(1, horizon));
    const u = seeded(((input.seed ?? 0) * 1_000_003 + Math.round(now) * 31 + (kind === 'week' ? 7 : 0)) >>> 0);
    const runs = kind === 'session' ? params.scenarios : params.weekScenarios;
    // Only work that can use this provider's logins wants its quota: an
    // organization's Claude trees and arrivals once priced its Codex logins'
    // weeks (2026-12-27, admin-docs #12: 1% used, held for days).
    const users = [...trees.values()].filter((t) => !t.providers || t.providers.includes(login.provider));
    const arrivals = forecast.byProvider ? forecast.byProvider[login.provider] : forecast.arrivals;
    for (let s = 0; s < runs; s++) demand.add((piece) => {
      for (const t of users) {
        const lanes = Math.max(1, t.running, t.lanes ?? 1);
        treeDemand(piece, forecast.size, u, t.attained + t.committed, params.weights[t.priority] * factor(t.id),
          lanes * t.burnRate, 0, horizon);
      }
      for (const arrival of arrivals?.sample(now, now + horizon, u) ?? []) {
        treeDemand(piece, forecast.size, u, 0, params.weights[arrival.priority], forecast.lanes * forecast.burnRate,
          arrival.at - now, horizon);
      }
    });
    if (cache && ttl !== undefined) {
      for (const [k, v] of cache.entries) if (now - v.builtAt >= Math.max(cache.sessionTtl, cache.weekTtl)) cache.entries.delete(k);
      cache.entries.set(key, { builtAt: now, demand });
    }
    local.set(key, demand);
    return demand;
  };

  // c for a login: the quota of its provider's logins that comes before its own runs out.
  /**
   * The c in E[V^{>r}_(c)] for a login's window: every unit of the provider's
   * logins that work wanting quota before that window resets could use instead
   * (demand past one login spills to the next, and waits only past all of them),
   * less what running turns will still spend. Only quota that exists by then
   * counts: before a 5-hour reset, the quota there is now; within a week, also
   * the 5-hour windows that open meanwhile, but not another login's next week.
   */
  const ahead = (login: LoginState, kind: QuotaWindow['kind'], returning?: { id: string; at: number }): number => {
    const horizon = expiry(windowOf(login, kind)!, now);
    let total = 0;
    for (const other of logins) {
      if (other.provider !== login.provider) continue;
      const session = windowOf(other, 'session'), week = windowOf(other, 'week');
      // `returning`: a login out of quota now, as it will be once back at `at`: open,
      // with fresh 5-hour windows from then (what the planner will see then).
      const back = returning?.id === other.id ? returning.at : undefined;
      const open = back !== undefined || hasQuota(other, now);
      const sessionTotal = !session ? Infinity : back !== undefined
        ? (kind === 'week' ? Math.max(1, Math.ceil((horizon - back) / session.length)) : 1) * session.capacity
        : (open ? left(session) : 0)
          + (kind === 'week' ? Math.max(0, Math.ceil((horizon - expiry(session, now)) / session.length)) * session.capacity : 0);
      const usable = Math.min(sessionTotal, week ? (open ? left(week) : 0) : Infinity);
      if (Number.isFinite(usable)) total += usable - other.committed;
    }
    return Math.max(0, total);
  };

  // What a login's next unit is worth, kept, to work ranked above `rank`; memoised until a grant changes the quota ahead.
  let granted = 0;
  const memo = new Map<string, { session: number; week: number }>();
  const priceOf = (login: LoginState, rank: number): { session: number; week: number } => {
    if (params.holdBack === false) return { session: 0, week: 0 };
    const key = `${login.id}|${rank}|${granted}`;
    const hit = memo.get(key);
    if (hit) return hit;
    const week = windowOf(login, 'week') ? demandFor(login, 'week')!.price(ahead(login, 'week'), 0, 0, rank) : 0;
    const session = windowOf(login, 'session') ? demandFor(login, 'session')!.price(ahead(login, 'session'), week, 0, rank) : week;
    const price = { session, week };
    memo.set(key, price);
    return price;
  };

  /**
   * When a login out of quota now could take a turn of `rank`: once it is back
   * (`back`), its week's price has fallen to the rank, and the 5-hour window it
   * opens then is not kept for better work expected in that window. That window
   * is priced over the demand of the hours after `back` (sampled from now), on
   * its own fresh quota and what the provider's other logins have now, floored
   * by the week. Infinity if it never comes to that within that window.
   */
  const startsOnReturn = (login: LoginState, back: number, rank: number): number => {
    if (params.holdBack === false) return back;
    const week = windowOf(login, 'week'), session = windowOf(login, 'session');
    const weekLeft = week ? left(week) > week.capacity * 1e-3 || expiry(week, now) <= back : true;
    if (!weekLeft) return Infinity;
    // Its week, priced as it will be once it is back: its own week counts in the supply then.
    let weekPrice = 0, weekAt = now;
    if (week && expiry(week, now) > back) {
      const demand = demandFor(login, 'week')!;
      const c = ahead(login, 'week', { id: login.id, at: back });
      const from = Math.min(demand.slices - 1, Math.floor((back - now) / demand.horizon * demand.slices));
      weekPrice = demand.price(c, 0, from, rank);
      if (weekPrice > rank) weekAt = now + demand.releaseIn(rank, c, 0, from);
    }
    if (!session) return Math.max(back, weekAt);
    const end = back + session.length;
    const demand = demandFor(login, 'session', end)!;
    const fresh = Math.min(session.capacity, week && expiry(week, now) > back ? left(week) : Infinity);
    const c = fresh + ahead(login, 'session');
    const from = Math.min(demand.slices - 1, Math.floor((back - now) / (end - now) * demand.slices));
    const release = demand.releaseIn(rank, c, weekPrice, from);
    if (release >= demand.horizon) return Infinity;
    return Math.max(back, weekAt, now + release);
  };

  // Within a tree, people's orders between its tasks, else first asked first.
  const within = new Map<string, number>();
  for (const [treeId] of trees) {
    const own = input.requests.filter((r) => r.treeId === treeId).sort((a, b) => a.requestedAt - b.requestedAt);
    const local = new Map(own.map((r, i) => [r.taskId ?? r.id, Math.exp(-i * 1e-3)]));
    const adjusted = adjustRanks(local, order);
    for (const r of own) within.set(r.id, adjusted.get(r.taskId ?? r.id) ?? 1);
  }
  // Live flows first: a person is waiting on them now, and they are short.
  const requests = input.requests.filter((r) => trees.has(r.treeId)).sort((a, b) =>
    Number(!!b.live) - Number(!!a.live) || ranks.get(b.treeId)! - ranks.get(a.treeId)! || (a.treeId === b.treeId ? within.get(b.id)! - within.get(a.id)! : 0)
    || a.requestedAt - b.requestedAt);

  const admissions: Admission[] = [];
  const queue: QueueEntry[] = [];
  const placed = new Set(order.flatMap((c) => [c.above, c.below]));
  for (const request of requests) {
    const tree = trees.get(request.treeId)!;
    const rank = ranks.get(tree.id)!;
    const allowed = request.logins.map((id) => byLogin.get(id)).filter((l): l is LoginState => !!l);
    const withQuota = allowed.filter((l) => hasQuota(l, now));
    const entry: QueueEntry = { requestId: request.id, treeId: tree.id, rank, status: 'quota',
      ...(placed.has(tree.id) || placed.has(request.taskId ?? '') ? { placed: true } : {}), ...(request.live ? { live: true } : {}) };
    // Out of quota now: when each login it may use comes back by itself.
    const outOfQuota = allowed.filter((l) => !withQuota.includes(l))
      .map((login) => ({ login, back: quotaBackAt(login, now) }))
      .filter((x): x is { login: LoginState; back: number } => x.back !== undefined);
    const resets = outOfQuota.map((x) => x.back);
    if (!withQuota.length) {
      if (resets.length) entry.until = Math.min(...resets);
      queue.push(entry);
      continue;
    }
    // Run now, or a live flow: never kept back for better work (a priority hold), only for a slot or a limit.
    const affords = (l: LoginState) => rank >= priceOf(l, rank).session;
    const affordable = tree.runNow || request.live ? withQuota : withQuota.filter(affords);
    // Let through only because of its live flow: priced out of every login it may use.
    const lifted = !!request.live && !tree.runNow && !withQuota.some(affords);
    const open = affordable.filter((l) => l.running < (l.maxConcurrent ?? params.maxConcurrent));
    if (open.length) {
      const sessionEnd = (l: LoginState) => { const w = windowOf(l, 'session'); return w ? expiry(w, now) : Infinity; };
      // The login holding the turn's session first: the work has a price it meets
      // there, and only there is its session's prompt cache warm (a turn rereads
      // its whole context on every request, at a tenth of the price when cached).
      // Then the quota least needed by better work (rounded: tiny differences are
      // noise), then the tree's warm cache, then the soonest reset.
      const cost = (l: LoginState) => Math.round(priceOf(l, rank).session / Math.max(rank, 1e-12) * 100);
      open.sort((a, b) => Number(b.id === request.sessionLogin) - Number(a.id === request.sessionLogin)
        || cost(a) - cost(b)
        || Number(b.id === tree.lastLogin) - Number(a.id === tree.lastLogin)
        || sessionEnd(a) - sessionEnd(b));
      const login = open[0]!;
      admissions.push({ requestId: request.id, loginId: login.id });
      queue.push({ ...entry, status: 'admit', loginId: login.id, ...(lifted ? { lifted: true } : {}) });
      login.running += 1;
      login.committed += tree.turnCost;
      for (const w of login.windows) if (w.resetAt === undefined && w.kind === 'session') w.resetAt = now + w.length;
      tree.running += 1;
      tree.committed += tree.turnCost;
      tree.lastLogin = login.id;
      granted++;
      continue;
    }
    if (affordable.length) { queue.push({ ...entry, status: 'next' }); continue; }
    // Held: when could some login it may use take it? One with quota, when its
    // price has fallen to its rank; one out of quota now, once it resets and its
    // week's price is no more than the rank (a fresh 5-hour window is still
    // floored by its week's price). Only the first kind used to count, so a turn
    // a login took an hour later read "Held … until" another login's weekly
    // reset, days away (#1378).
    let until = Infinity;
    for (const login of withQuota) {
      const { week } = priceOf(login, rank);
      // Held by the week: until the weekly price falls; else until the window's does.
      const release = week > rank
        ? demandFor(login, 'week')!.releaseIn(rank, ahead(login, 'week'))
        : demandFor(login, 'session')?.releaseIn(rank, ahead(login, 'session'), week) ?? 0;
      until = Math.min(until, now + release);
    }
    let untilReset = false;
    for (const { login, back } of outOfQuota) {
      const at = startsOnReturn(login, back, rank);
      if (at < until) { until = at; untilReset = at === back; }
    }
    queue.push({ ...entry, status: 'held', ...(Number.isFinite(until) ? { until, ...(untilReset ? { untilReset: true as const } : {}) } : {}) });
  }
  // For people: what each login's next unit is worth to the lowest-ranked work.
  const prices: ScheduleResult['prices'] = Object.fromEntries(logins.map((l) => [l.id, priceOf(l, 0)]));
  return { admissions, queue, prices, ranks: Object.fromEntries(ranks) };
}
