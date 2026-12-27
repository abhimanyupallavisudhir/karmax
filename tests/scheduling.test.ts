import { describe, expect, it, vi } from 'vitest';
import { SizeModel, normalQuantile } from '../src/scheduling/size-model.js';
import { ArrivalForecast, PRIORITY_ORDER, seeded, thinned, type ForecastState } from '../src/scheduling/forecast.js';
import { SampledDemand } from '../src/scheduling/pricing.js';
import { adjustRanks, clearItem, placeItem, pruneOrders, type OrderConstraint } from '../src/scheduling/order.js';
import { DEFAULT_SCHEDULING, schedule, treeRank, type Forecast, type LoginState, type TreeState, type TurnRequest }
  from '../src/scheduling/policy.js';
import { usageCostUsd } from '../src/scheduling/costs.js';
import { fitModel, fitSize, loadModel, PRIOR, schedulingPriority } from '../src/scheduling/model.js';
import { credentialProvider, loginWindows, modelKey, recordQuotaReading, recordTurnSpend, treeKey, type KvStore } from '../src/scheduling/state.js';

// Production task trees (wiki features/quota-scheduling): log-normal cost, σ ≈ 1.5.
const size = new SizeModel(PRIOR.size);
const HOUR = 60, DAY = 1440;

describe('size model', () => {
  it('matches Monte Carlo moments of a log-normal', () => {
    const u = seeded(7);
    const draws = Array.from({ length: 200_000 }, () => Math.exp(size.law.mu + size.law.sigma * normalQuantile(u())));
    const mc = (x: number) => draws.reduce((s, d) => s + Math.min(d, x), 0) / draws.length;
    for (const x of [1, 10, 100]) expect(size.expectedMin(x)).toBeCloseTo(mc(x), 0);
  });

  it('ranks a big spender ever lower: what it has spent says it is far from done', () => {
    expect(size.residual(100, 1e6).mean).toBeGreaterThan(size.residual(1, 1e6).mean * 3);
    expect(size.rank(100)).toBeLessThan(size.rank(10));
    expect(size.rank(10)).toBeLessThan(size.rank(0));
  });

  it('draws a size beyond what a tree has spent, and cuts its further spend at the lowest rank on the way', () => {
    const u = seeded(3);
    for (let i = 0; i < 100; i++) expect(size.sampleBeyond(50, u())).toBeGreaterThanOrEqual(50);
    const pieces: [number, number][] = [];
    size.pieces(0.1, 200, 3, (rank, quota) => pieces.push([rank, quota]));
    expect(pieces.reduce((s, [, q]) => s + q, 0)).toBeCloseTo(200, 6);
    // Never above the rank it starts at, never rising again.
    expect(Math.max(...pieces.map(([r]) => r))).toBeLessThanOrEqual(3 * size.rank(0.1) + 1e-12);
    for (let i = 1; i < pieces.length; i++) expect(pieces[i]![0]).toBeLessThanOrEqual(pieces[i - 1]![0]);
  });
});

describe('arrival forecast', () => {
  it('learns arrivals by priority and hour, and samples futures with that rhythm', () => {
    const f = new ArrivalForecast();
    // Three weeks: ten medium tasks each evening at 20:00, one urgent each morning at 09:00.
    for (let day = 0; day < 21; day++) {
      for (let i = 0; i < 10; i++) f.observe(day * DAY + 20 * HOUR + i, 'medium');
      f.observe(day * DAY + 9 * HOUR, 'urgent');
    }
    const now = 21 * DAY;
    f.advanceTo(now);
    expect(f.expected('medium', now + 20 * HOUR, now + 21 * HOUR)).toBeGreaterThan(5);
    expect(f.expected('medium', now + 12 * HOUR, now + 13 * HOUR)).toBeLessThan(1);
    const u = seeded(11);
    const evening = Array.from({ length: 50 }, () => f.sample(now + 19 * HOUR, now + 22 * HOUR, u).length);
    const noon = Array.from({ length: 50 }, () => f.sample(now + 11 * HOUR, now + 14 * HOUR, u).length);
    expect(evening.reduce((a, b) => a + b) / 50).toBeGreaterThan(5 * noon.reduce((a, b) => a + b) / 50);
    // It survives a round trip through the store.
    expect(ArrivalForecast.from(JSON.parse(JSON.stringify(f.toJSON()))).expected('urgent', now + 9 * HOUR, now + 10 * HOUR))
      .toBeCloseTo(f.expected('urgent', now + 9 * HOUR, now + 10 * HOUR), 9);
  });
});

describe('arrival forecast with little history', () => {
  it('expects nothing of a new organization, and one task in a day of history, not thousands an hour, after a few minutes', () => {
    expect(new ArrivalForecast().expected('urgent', 1_000_000, 1_000_000 + DAY)).toBe(0);
    const f = new ArrivalForecast();
    f.observe(1_000_000, 'medium');
    f.advanceTo(1_000_000.001);
    const total = ['low', 'medium', 'high', 'urgent'].reduce((n, p) => n + f.expected(p as any, 1_000_000, 1_000_000 + DAY), 0);
    expect(total).toBeGreaterThan(0.5);
    expect(total).toBeLessThan(2);
    expect(f.sample(1_000_000, 1_000_000 + 7 * DAY, seeded(1)).length).toBeLessThan(100);
  });
});

describe('sampled pricing', () => {
  it('prices the c-th unit by the rank of the demand above the buyer, Littlewood with two classes', () => {
    // High demand (rank 1) of 10 units in half the futures, none in the others; low demand (rank 0.1) always 100.
    const d = new SampledDemand(300);
    for (let s = 0; s < 100; s++) d.add((piece) => { if (s % 2) piece(1, 10, 10); piece(0.1, 100, 10); });
    // With 5 units left, a low buyer would displace high work half the time: price 0.5 ≥ 0.1, hold.
    expect(d.price(5, 0, 0, 0.1)).toBeCloseTo(0.5, 1);
    // With 50 units, high work never needs them all: the price for a low buyer is 0.
    expect(d.price(50, 0, 0, 0.1)).toBe(0);
    // Demand at the buyer's own rank never counts against it.
    expect(d.price(5, 0, 0, 1)).toBe(0);
    // A floor (the week's price) applies underneath.
    expect(d.price(50, 0.2, 0, 0.1)).toBeCloseTo(0.2, 6);
  });

  it('says when a held tree will clear the price as the demand ahead of it passes', () => {
    const d = new SampledDemand(240);
    // High work wanted in the first hour only.
    for (let s = 0; s < 20; s++) d.add((piece) => piece(1, 20, 30));
    expect(d.price(10, 0, 0, 0.1)).toBeGreaterThan(0.1);
    expect(d.releaseIn(0.1, 10)).toBe(60);
  });
});

describe('orders people set by dragging', () => {
  const ranks = new Map([['a', 4], ['b', 3], ['c', 2], ['d', 1]]);

  it('moves ranks as little as possible to keep every order (isotonic regression on log ranks)', () => {
    // Put d between a and b.
    const order = placeItem([], 'd', { above: 'a', below: 'b' }, 1);
    const adjusted = adjustRanks(ranks, order);
    const sorted = [...adjusted].sort((x, y) => y[1] - x[1]).map(([id]) => id);
    expect(sorted).toEqual(['a', 'd', 'b', 'c']);
    // The dragged row moves; the rows around it hold their ranks, so none of them jumps.
    expect(adjusted.get('a')).toBeCloseTo(4, 3);
    expect(adjusted.get('b')).toBeCloseTo(3, 3);
    expect(adjusted.get('c')).toBe(2);
    expect(adjusted.get('d')!).toBeGreaterThan(3);
    expect(adjusted.get('d')!).toBeLessThan(4);
  });

  it('replaces a row\'s own earlier placement, lets a newer order win over a contradicting older one, and forgets finished rows', () => {
    let order: OrderConstraint[] = placeItem([], 'd', { above: 'a', below: 'b' }, 1);
    order = placeItem(order, 'd', { above: 'c' }, 2);
    expect(order).toEqual([{ above: 'c', below: 'd', at: 2, moved: 'below' }]);
    order = placeItem(order, 'b', { below: 'c' }, 3);
    // c after b now, and the older "c before d" is kept since it does not contradict.
    order = placeItem(order, 'c', { below: 'd' }, 4);
    const adjusted = adjustRanks(ranks, order);
    expect(adjusted.get('b')!).toBeGreaterThan(adjusted.get('c')!);
    expect(adjusted.get('c')!).toBeGreaterThan(adjusted.get('d')!);
    // A cycle: a newer "d before b" breaks the oldest order on it.
    order = placeItem(order, 'd', { below: 'b' }, 5);
    const sorted = [...adjustRanks(ranks, order)].sort((x, y) => y[1] - x[1]).map(([id]) => id);
    expect(sorted.indexOf('d')).toBeLessThan(sorted.indexOf('b'));
    expect(clearItem(order, 'd').some((c) => c.above === 'd' || c.below === 'd')).toBe(false);
    expect(pruneOrders(order, (id) => id !== 'b').some((c) => c.above === 'b' || c.below === 'b')).toBe(false);
  });
});

const week = (used: number, resetIn: number) => ({ kind: 'week' as const, capacity: 900, used, resetAt: resetIn, length: 7 * DAY });
const login = (id: string, session: { used: number; resetAt?: number }, weekly: ReturnType<typeof week>): LoginState => ({
  id, provider: 'claude', running: 0, committed: 0,
  windows: [{ kind: 'session', capacity: 150, length: 5 * HOUR, ...session }, weekly] });
const tree = (id: string, priority: TreeState['priority'], attained = 0, lastLogin?: string): TreeState => ({
  id, priority, attained, burnRate: 0.4, turnCost: 3, running: 0, committed: 0, ...(lastLogin ? { lastLogin } : {}) });
const ask = (treeId: string, at = 0, logins = ['a', 'b']): TurnRequest => ({ id: `r-${treeId}`, treeId, requestedAt: at, logins });
/** Arrivals: `perHour` new trees of each listed priority, for `hours` from now. */
const forecast = (rates: Partial<Record<TreeState['priority'], number>>, hours = 1e9): Forecast => ({
  size, burnRate: 0.4, lanes: 1,
  arrivals: { sample: (from: number, to: number, u: () => number) => {
    const out: { at: number; priority: TreeState['priority'] }[] = [];
    for (const [priority, perHour] of Object.entries(rates) as [TreeState['priority'], number][]) {
      for (let t = from; t < Math.min(to, from + hours * HOUR); t += HOUR) {
        let n = 0; for (let k = 0, x = Math.exp(-perHour), p = x, v = u(); v > p && k < 100; k++) { x *= perHour / (k + 1); p += x; n = k + 1; }
        for (let i = 0; i < n; i++) out.push({ at: t + u() * HOUR, priority });
      }
    }
    return out;
  } },
});

describe('quota scheduling policy', () => {
  it('serves by priority, then by how little a tree has spent; urgent first', () => {
    const trees = [tree('hog', 'medium', 200), tree('fresh', 'medium'), tree('low', 'low'), tree('now', 'urgent', 50)];
    const order = trees.map((t) => [t.id, treeRank(t, size, DEFAULT_SCHEDULING)] as const).sort((x, y) => y[1] - x[1]).map((x) => x[0]);
    expect(order).toEqual(['now', 'fresh', 'low', 'hog']);
    const one = [{ ...login('a', { used: 0 }, week(0, 6 * DAY)), running: DEFAULT_SCHEDULING.maxConcurrent - 1 }];
    const result = schedule({ now: 0, logins: one, trees, requests: trees.map((t) => ask(t.id, 0, ['a'])), forecast: forecast({}) });
    expect(result.admissions.map((a) => a.requestId)).toEqual(['r-now']);
    expect(result.queue.map((e) => [e.requestId, e.status])).toEqual([['r-now', 'admit'], ['r-fresh', 'next'], ['r-low', 'next'], ['r-hog', 'next']]);
  });

  it('keeps a nearly spent window for better work expected soon, and spends it all near its reset', () => {
    const hog = tree('hog', 'low', 300);
    const evening = forecast({ high: 2 }, 5);
    const early = [login('a', { used: 120, resetAt: 4 * HOUR }, week(100, 5 * DAY)), login('b', { used: 140, resetAt: 4.5 * HOUR }, week(100, 6 * DAY))];
    const held = schedule({ now: 0, logins: early, trees: [hog], requests: [ask('hog')], forecast: evening });
    expect(held.admissions).toEqual([]);
    expect(held.queue[0]).toMatchObject({ status: 'held' });
    expect(held.queue[0]!.until).toBeGreaterThan(0);
    const late = [login('a', { used: 120, resetAt: 6 }, week(100, 5 * DAY)), login('b', { used: 140, resetAt: 9 }, week(100, 6 * DAY))];
    expect(schedule({ now: 0, logins: late, trees: [hog], requests: [ask('hog')], forecast: evening }).admissions).toHaveLength(1);
  });

  it('runs a tree someone said to run now even when its quota is kept for better work, but never past a limit', () => {
    const hog = { ...tree('hog', 'low', 300), runNow: true };
    const evening = forecast({ high: 2 }, 5);
    const early = [login('a', { used: 120, resetAt: 4 * HOUR }, week(100, 5 * DAY))];
    expect(schedule({ now: 0, logins: early, trees: [hog], requests: [ask('hog', 0, ['a'])], forecast: evening }).admissions).toHaveLength(1);
    const spent = [login('a', { used: 150, resetAt: 4 * HOUR }, week(100, 5 * DAY))];
    expect(schedule({ now: 0, logins: spent, trees: [hog], requests: [ask('hog', 0, ['a'])], forecast: evening }).queue[0])
      .toMatchObject({ status: 'quota' });
  });

  it('admits a turn that continues a live flow past a priority hold, first, and marks it lifted; never past a limit or a slot', () => {
    const hog = tree('hog', 'low', 300), other = tree('other', 'low', 300);
    const evening = forecast({ high: 2 }, 5);
    const early = [login('a', { used: 120, resetAt: 4 * HOUR }, week(100, 5 * DAY))];
    const live = { ...ask('hog', 5, ['a']), live: true };
    expect(schedule({ now: 0, logins: early, trees: [hog], requests: [ask('hog', 0, ['a'])], forecast: evening }).queue[0])
      .toMatchObject({ status: 'held' });
    const run = schedule({ now: 0, logins: early, trees: [hog, other], requests: [ask('other', 0, ['a']), live], forecast: evening });
    expect(run.admissions.map((a) => a.requestId)).toEqual(['r-hog']);
    expect(run.queue[0]).toMatchObject({ requestId: 'r-hog', status: 'admit', live: true, lifted: true });
    expect(run.queue[1]).toMatchObject({ requestId: 'r-other', status: 'held' });
    // A live turn that would have run anyway (its window resets in minutes) is not "let through".
    const free = [login('a', { used: 120, resetAt: 6 }, week(100, 5 * DAY))];
    expect(schedule({ now: 0, logins: free, trees: [hog], requests: [live], forecast: evening }).queue[0]).not.toHaveProperty('lifted');
    // Spent, or every slot taken: it waits like any turn.
    const spent = [login('a', { used: 150, resetAt: 4 * HOUR }, week(100, 5 * DAY))];
    expect(schedule({ now: 0, logins: spent, trees: [hog], requests: [live], forecast: evening }).queue[0]).toMatchObject({ status: 'quota' });
    const full = [{ ...login('a', { used: 0 }, week(0, 6 * DAY)), running: DEFAULT_SCHEDULING.maxConcurrent }];
    expect(schedule({ now: 0, logins: full, trees: [hog], requests: [live], forecast: evening }).admissions).toEqual([]);
  });

  it('never holds work back for work ranked no higher than it', () => {
    // Plenty of medium work expected, little quota left: a fresh medium tree still starts.
    const tight = [login('a', { used: 145, resetAt: 4 * HOUR }, week(100, 5 * DAY))];
    const result = schedule({ now: 0, logins: tight, trees: [tree('t', 'medium')], requests: [ask('t', 0, ['a'])], forecast: forecast({ medium: 5 }) });
    expect(result.admissions).toHaveLength(1);
  });

  it('uses any quota left when no better work is expected', () => {
    const busy = [{ ...login('a', { used: 140, resetAt: 4 * HOUR }, week(0, 6 * DAY)), committed: 50, running: 3 }];
    expect(schedule({ now: 0, logins: busy, trees: [tree('t', 'low', 100)], requests: [ask('t', 0, ['a'])], forecast: forecast({}) })
      .admissions).toHaveLength(1);
  });

  it('starts a tree on the login that served it last, keeping its prompt cache warm', () => {
    const logins = [login('a', { used: 10, resetAt: 3 * HOUR }, week(100, 6 * DAY)), login('b', { used: 10, resetAt: 2 * HOUR }, week(100, 6 * DAY))];
    expect(schedule({ now: 0, logins, trees: [tree('t', 'medium', 5, 'a')], requests: [ask('t')], forecast: forecast({}) }).admissions)
      .toEqual([{ requestId: 'r-t', loginId: 'a' }]);
  });

  // ceo #2 (2026-12-04/05): its turns moved between logins whose quota the
  // planner priced alike, and each move lost the agent's session (#1281).
  it('keeps a turn on the login holding its session while that login can take it', () => {
    const at = (sessionLogin: string | undefined, logins: LoginState[], lastLogin?: string) => schedule({ now: 0, logins,
      trees: [tree('t', 'medium', 5, lastLogin)], requests: [{ ...ask('t'), ...(sessionLogin ? { sessionLogin } : {}) }], forecast: forecast({}) });
    const fresh = () => [login('a', { used: 10, resetAt: 3 * HOUR }, week(100, 6 * DAY)), login('b', { used: 10, resetAt: 2 * HOUR }, week(100, 6 * DAY))];
    // Without a session: the tree's last login, else the soonest reset (b) …
    expect(at(undefined, fresh()).admissions).toEqual([{ requestId: 'r-t', loginId: 'b' }]);
    // … with one, the login holding it, over both.
    expect(at('a', fresh(), 'b').admissions).toEqual([{ requestId: 'r-t', loginId: 'a' }]);
    // A login with no free slot, or out of quota, cannot take it: the turn moves.
    const full = fresh(); full[0]!.running = DEFAULT_SCHEDULING.maxConcurrent;
    expect(at('a', full).admissions).toEqual([{ requestId: 'r-t', loginId: 'b' }]);
    const spent = [login('a', { used: 150, resetAt: HOUR }, week(300, 6 * DAY)), login('b', { used: 10, resetAt: 2 * HOUR }, week(100, 6 * DAY))];
    expect(at('a', spent).admissions).toEqual([{ requestId: 'r-t', loginId: 'b' }]);
  });

  it('keeps a session on its login even where better work will want that login more, while the turn meets its price', () => {
    // a's window is mostly spent with high-priority work expected; b's is fresh: a medium turn goes to b …
    const run = (sessionLogin: string | undefined, highPerHour: number) => schedule({ now: 0,
      logins: [login('a', { used: 120, resetAt: 4 * HOUR }, week(100, 6 * DAY)), login('b', { used: 0, resetAt: 4.5 * HOUR }, week(100, 6 * DAY))],
      trees: [tree('t', 'medium', 5)], requests: [{ ...ask('t'), ...(sessionLogin ? { sessionLogin } : {}) }], forecast: forecast({ high: highPerHour }, 5) });
    const plain = run(undefined, 2);
    expect(plain.prices.a!.session).toBeGreaterThan(plain.prices.b!.session);
    expect(plain.admissions).toEqual([{ requestId: 'r-t', loginId: 'b' }]);
    // … a turn whose session is on a stays there: it meets a's price, and only there is its cache warm …
    expect(run('a', 2).admissions).toEqual([{ requestId: 'r-t', loginId: 'a' }]);
    // … but a session never buys quota kept for better work: held as any other turn.
    expect(run('a', 4).admissions).toEqual([]);
    expect(run('a', 4).queue[0]).toMatchObject({ status: 'held' });
  });

  // tavya.io 2026-12-10 01:05 (#1378): a turn read "Held for higher-priority work
  // until Dec 14" (a weekly-only login's reset) while redwood, out of its 5-hour
  // window, reset at 02:10: only logins with quota now counted.
  it('says a held turn starts when a login out of quota resets, when that comes before any price falls', () => {
    const hog = tree('hog', 'low', 300);
    const evening = forecast({ high: 2 }, 1);
    // b's window is nearly spent with better work expected within the hour; a's is full and resets in 65 minutes.
    const b = login('b', { used: 140, resetAt: 4.5 * HOUR }, week(100, 6 * DAY));
    const a = login('a', { used: 150, resetAt: 65 }, week(100, 5 * DAY));
    const held = schedule({ now: 0, logins: [a, b], trees: [hog], requests: [ask('hog')], forecast: evening });
    expect(held.admissions).toEqual([]);
    expect(held.queue[0]).toMatchObject({ status: 'held', until: 65, untilReset: true });
    // Without a login coming back, it waits for b's price to fall, as before.
    const alone = schedule({ now: 0, logins: [b], trees: [hog], requests: [ask('hog', 0, ['b'])], forecast: evening });
    expect(alone.queue[0]!.status).toBe('held');
    expect(alone.queue[0]!.until).toBeGreaterThan(65);
    expect(alone.queue[0]!.untilReset).toBeUndefined();
    // A login that needs a person (blocked for good) never comes back by itself.
    const signedOut = { ...login('a', { used: 0 }, week(100, 5 * DAY)), blockedUntil: Number.MAX_SAFE_INTEGER };
    const withSignedOut = schedule({ now: 0, logins: [signedOut, b], trees: [hog], requests: [ask('hog')], forecast: evening });
    expect(withSignedOut.queue[0]).toMatchObject({ status: 'held', until: alone.queue[0]!.until });
    expect(withSignedOut.queue[0]!.untilReset).toBeUndefined();
  });

  // #1378's #1354: redwood's reset alone would not have started it. The 5-hour
  // window a login opens at its reset is priced by the work expected in it, and
  // floored by its week's price: either may keep it for better work.
  it('does not promise a reset whose fresh window would still be kept for better work', () => {
    const hog = tree('hog', 'low', 300);
    const b = login('b', { used: 140, resetAt: 4.5 * HOUR }, week(100, 6 * DAY));
    const a = login('a', { used: 150, resetAt: 65 }, week(100, 5 * DAY));
    // Better work all week (the week's price), or for the next five hours (the fresh window's).
    for (const busy of [forecast({ high: 3 }), forecast({ high: 2 }, 5)]) {
      const result = schedule({ now: 0, logins: [a, b], trees: [hog], requests: [ask('hog')], forecast: busy });
      expect(result.queue[0]!.status).toBe('held');
      expect(result.queue[0]!.until ?? Infinity).toBeGreaterThan(65);
      expect(result.queue[0]!.untilReset).toBeUndefined();
    }
  });

  it('reports work whose every login has run out, with the earliest reset', () => {
    const spent = [login('a', { used: 150, resetAt: HOUR }, week(300, 5 * DAY)), { ...login('b', { used: 0 }, week(300, 6 * DAY)), blockedUntil: 2 * HOUR }];
    const result = schedule({ now: 0, logins: spent, trees: [tree('u', 'urgent')], requests: [ask('u')], forecast: forecast({}) });
    expect(result.queue[0]).toMatchObject({ status: 'quota', until: HOUR });
  });

  it('follows the orders people set by dragging, for trees and for tasks within a tree', () => {
    const trees = [tree('big', 'high'), tree('small', 'low')];
    const one = [{ ...login('a', { used: 0 }, week(0, 6 * DAY)), running: DEFAULT_SCHEDULING.maxConcurrent - 1 }];
    const order = placeItem([], 'small', { below: 'big' }, 1);
    const result = schedule({ now: 0, logins: one, trees, requests: trees.map((t) => ask(t.id, 0, ['a'])), forecast: forecast({}), order });
    expect(result.admissions.map((a) => a.requestId)).toEqual(['r-small']);
    expect(result.queue[0]).toMatchObject({ requestId: 'r-small', placed: true });
    // Within a tree: the second sub-task placed before the first.
    const subs: TurnRequest[] = [{ id: 'one', treeId: 'big', taskId: 'sub1', requestedAt: 0, logins: ['a'] },
      { id: 'two', treeId: 'big', taskId: 'sub2', requestedAt: 1, logins: ['a'] }];
    const within = schedule({ now: 0, logins: one, trees: [tree('big', 'high')], requests: subs, forecast: forecast({}),
      order: placeItem([], 'sub2', { below: 'sub1' }, 1) });
    expect(within.admissions.map((a) => a.requestId)).toEqual(['two']);
  });

  it('never keeps an API key\'s quota back: it has no windows', () => {
    const key: LoginState = { id: 'k', provider: 'claude', windows: [], running: 0, committed: 0 };
    expect(schedule({ now: 0, logins: [key], trees: [tree('t', 'low', 500)], requests: [ask('t', 0, ['k'])], forecast: forecast({ urgent: 5 }) })
      .admissions).toHaveLength(1);
  });
});

// tavya.io 2026-12-27 (admin-docs #12, wiki features/quota-scheduling § Demand is per provider):
// a Codex turn of unset priority was "Held for higher-priority work" for days while
// both Codex logins sat at 1% of their week, because the Codex weeks were priced by
// the organization's whole demand, ~99% of it Claude work that never runs on Codex.
describe('a provider\'s quota is priced by the work that runs on that provider', () => {
  const codexWeek = (id: string, capacity: number): LoginState => ({ id, provider: 'codex', running: 0, committed: 0,
    windows: [{ kind: 'week', capacity, used: 0.01 * capacity, resetAt: 6.6 * DAY, length: 7 * DAY }] });
  const codex = [codexWeek('codex:personal', 100), codexWeek('codex:mats', 900)];
  const unset = { ...tree('unset', schedulingPriority(undefined), 18.75), providers: ['codex'] };
  const request = ask('unset', 0, ['codex:personal', 'codex:mats']);
  // Busy Claude work: ten high trees running now, and ~370 new trees expected before the Codex reset.
  const claudeTrees = Array.from({ length: 10 }, (_, i) => ({ ...tree(`claude-${i}`, 'high', 5), running: 1, providers: ['claude'] }));
  const claudeArrivals = forecast({ medium: 2.1, high: 0.25 }).arrivals;
  const none = forecast({});

  it('admits an unset-priority turn on two Codex logins at 1% of a week when no Codex work competes', () => {
    const result = schedule({ now: 0, logins: codex, trees: [unset], requests: [request], forecast: none });
    expect(result.admissions).toEqual([{ requestId: request.id, loginId: expect.stringMatching(/^codex:/) }]);
    expect(result.prices['codex:mats']!.week).toBe(0);
  });

  it('admits it however much Claude work is running and expected', () => {
    const result = schedule({ now: 0, logins: codex, trees: [unset, ...claudeTrees], requests: [request],
      forecast: { ...none, arrivals: claudeArrivals, byProvider: { claude: claudeArrivals } } });
    expect(result.admissions).toHaveLength(1);
    expect(result.prices['codex:mats']!.week).toBeLessThan(1e-3);
    // The bug: the same demand counted against the Codex weeks holds it for days.
    const orgWide = schedule({ now: 0, logins: codex, trees: [unset, ...claudeTrees.map(({ providers: _, ...t }) => t)], requests: [request],
      forecast: { ...none, arrivals: claudeArrivals } });
    expect(orgWide.queue[0]).toMatchObject({ status: 'held' });
    expect(orgWide.queue[0]!.until).toBeGreaterThan(DAY);
  });

  it('still keeps the quota when higher-ranked Codex work is really expected to use it before the reset', () => {
    const codexRush = forecast({ high: 2.5 }).arrivals;
    const result = schedule({ now: 0, logins: codex, trees: [unset, ...claudeTrees], requests: [request],
      forecast: { ...none, arrivals: claudeArrivals, byProvider: { claude: claudeArrivals, codex: codexRush } } });
    expect(result.queue[0]).toMatchObject({ status: 'held' });
  });

  it('counts a tree\'s demand only against the providers its turns use', () => {
    // Running Codex trees of high priority want Codex quota; the same trees on Claude do not.
    const busy = Array.from({ length: 40 }, (_, i) => ({ ...tree(`busy-${i}`, 'urgent', 0), running: 1, lanes: 4 }));
    const onCodex = schedule({ now: 0, logins: codex, trees: [unset, ...busy.map((t) => ({ ...t, providers: ['codex'] }))], requests: [request], forecast: none });
    const onClaude = schedule({ now: 0, logins: codex, trees: [unset, ...busy.map((t) => ({ ...t, providers: ['claude'] }))], requests: [request], forecast: none });
    expect(onCodex.prices['codex:mats']!.week).toBeGreaterThan(onClaude.prices['codex:mats']!.week);
    expect(onClaude.prices['codex:mats']!.week).toBe(0);
  });
});

describe('what the scheduler learns', () => {
  const kv = (): KvStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, kvGet: async (k) => data.get(k), kvSet: (k, v) => { data.set(k, v); },
      kvCompareAndSet: async (k, expected, next) => {
        if (data.get(k) !== expected) return false;
        if (next === undefined) data.delete(k); else data.set(k, next);
        return true;
      } };
  };

  it('prices a turn\'s usage per model, sub-agents included', () => {
    expect(usageCostUsd({ inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }, 'claude-opus-5-5')).toBeCloseTo(4 + 20 + 0.2 + 5, 6);
    expect(usageCostUsd({ inputTokens: 0, outputTokens: 0, models: {
      'claude-opus-5-5': { inputTokens: 0, outputTokens: 1e6 }, 'claude-sonnet-5': { inputTokens: 0, outputTokens: 1e6 } } })).toBeCloseTo(30, 6);
  });

  // Claude Code 2.1.354: Opus 5.6 lists at Opus 5.5's rates, not the older Opus row's;
  // Sonnet 5.6, like Sonnet 5.5, reads its cache at $0.10, half of Sonnet 5's.
  it('prices Opus 5.6 and Sonnet 5.6 at their own rates', () => {
    const million = { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 };
    expect(usageCostUsd(million, 'claude-opus-5-6')).toBeCloseTo(4 + 20 + 0.2 + 5, 6);
    expect(usageCostUsd(million, 'claude-sonnet-5-6')).toBeCloseTo(2 + 10 + 0.1 + 2.5, 6);
    expect(usageCostUsd(million, 'claude-sonnet-5-5')).toBeCloseTo(2 + 10 + 0.1 + 2.5, 6);
    expect(usageCostUsd(million, 'claude-sonnet-5')).toBeCloseTo(2 + 10 + 0.2 + 2.5, 6);
  });

  // Claude Code 2.1.321: Fable 5.2 lists below Fable 5.1 ($8/$40, cache reads $0.20).
  it('prices Fable 5.2 at its own rates, not Fable 5.1\'s', () => {
    expect(usageCostUsd({ inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }, 'claude-fable-5-2')).toBeCloseTo(8 + 40 + 0.2 + 10, 6);
    expect(usageCostUsd({ inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }, 'claude-fable-5-1')).toBeCloseTo(10 + 50 + 0.25 + 12.5, 6);
  });

  // #1790: the table priced Haiku 5.5 at Haiku 4.5's $1 / $5 (cache $0.10 / $1.25), ten times Anthropic's
  // list (platform.claude.com pricing: $0.10 / $0.50, cache reads $0.01, 5-minute writes $0.125, for prompts up
  // to 100K tokens), and gpt-6-luna at GPT-5's $1.25 / $10, where OpenRouter lists it at Haiku 5.5's rates. A
  // process that had not read OpenRouter's catalogue (the gateway answering /usage and Insights) showed the
  // staging canary at $1.50 a run where its keys were charged about $0.15.
  it('prices Haiku 5.5 and GPT-6 Luna at their own list rates, not their families\' older ones', () => {
    const million = { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 };
    expect(usageCostUsd(million, 'claude-haiku-5-5')).toBeCloseTo(0.1 + 0.5 + 0.01 + 0.125, 6);
    expect(usageCostUsd(million, 'claude-haiku-4-5-20251001')).toBeCloseTo(1 + 5 + 0.1 + 1.25, 6);
    expect(usageCostUsd({ inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6 }, 'gpt-6-luna')).toBeCloseTo(0.1 + 0.5 + 0.01, 6);
  });

  // #1170: the table priced every gpt model at GPT-5's rates, so an OpenAI
  // key's spend on gpt-6-sol read $5.30 where OpenAI's list prices say $8.12.
  it('prices a model at its list price once the catalogue has been read', async () => {
    const { modelListPrice, resetModelPrices } = await import('../src/agent/model-prices.js');
    resetModelPrices();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [
      { id: 'openai/gpt-6-sol', pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000002' } }] })));
    try {
      const avi = { inputTokens: 27_895_835, cacheReadTokens: 26_813_552, outputTokens: 59_697, inputTokensIncludeCacheRead: true };
      expect(usageCostUsd(avi, 'gpt-6-sol')).toBeCloseTo(5.30, 1); // the fallback table, before the catalogue is read
      expect(await modelListPrice('gpt-6-sol')).toBeDefined();
      expect(usageCostUsd(avi, 'gpt-6-sol')).toBeCloseTo(1.082283 * 2 + 26.813552 * 0.2 + 0.059697 * 10, 6);
      // A model the catalogue does not list keeps the table's price.
      expect(usageCostUsd({ inputTokens: 1e6, outputTokens: 0 }, 'claude-opus-5-5')).toBeCloseTo(4, 6);
    } finally { fetchSpy.mockRestore(); resetModelPrices(); }
  });

  it('keeps a tree\'s spend and burn rate, and learns a login\'s capacity from its readings against its spend', async () => {
    const store = kv();
    await recordTurnSpend(store, { root: 'T', organizationId: 'org', credential: 'login:org:claude:x', usd: 10, minutes: 20, at: 1 });
    await recordQuotaReading(store, 'login:org:claude:x', 'session', { utilization: 0.1, resetsAt: 5 * 3600_000, at: 2 });
    await recordTurnSpend(store, { root: 'T', credential: 'login:org:claude:x', usd: 40, minutes: 80, at: 3 });
    await recordQuotaReading(store, 'login:org:claude:x', 'session', { utilization: 0.3, resetsAt: 5 * 3600_000, at: 4 });
    expect(JSON.parse(store.data.get(treeKey('T'))!)).toMatchObject({ spent: 50, burn: 0.5, lastLogin: 'login:org:claude:x', turns: 2 });
    // $40 moved the window 20 points: $200 a window.
    expect(JSON.parse(store.data.get('quota:capacity:login:org:claude:x')!).session.usd).toBeCloseTo(200, 6);
    const [session, weekly] = await loginWindows(store, 'login:org:claude:x', 60_000);
    expect(session).toMatchObject({ kind: 'session', resetAt: 300 });
    expect(session!.capacity).toBeCloseTo(200, 6);
    expect(session!.used).toBeCloseTo(60, 6);
    expect(weekly).toMatchObject({ kind: 'week', capacity: 900, used: 0 });
  });

  // Production 2026-11-05: logins whose metered spend reached 50 $ in one 5-hour
  // window and 208 $ in one week had learned 25 $ and 55 $, so the scheduler
  // read their quota as gone and held or parked work while they still served.
  it('learns a login\'s capacity without bias when spend lands at turn end and readings arrive during turns', async () => {
    const learn = async (every: number, seed: number) => {
      const store = kv();
      const credential = 'login:org:claude:sim';
      const truth = 300;
      let state = seed >>> 0;
      const random = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
      const turns: { end: number; rate: number; spent: number; next: number }[] = [];
      let used = 0;
      for (let t = 0; used / truth < 1; t += 0.25) {
        while (turns.length < 5) turns.push({ end: t + 1 + -Math.log(random()) * 15, rate: 0.1 + random() * 0.4, spent: 0, next: t });
        for (const turn of turns.slice()) {
          turn.spent += turn.rate * 0.25;
          used += turn.rate * 0.25;
          if (t >= turn.next) {
            turn.next += every;
            await recordQuotaReading(store, credential, 'week', { utilization: Math.min(1, used / truth), resetsAt: 7 * DAY * 60_000, at: t * 60_000 });
          }
          if (t >= turn.end) {
            await recordTurnSpend(store, { root: 'T', credential, usd: turn.spent, minutes: 1, at: t * 60_000 });
            turns.splice(turns.indexOf(turn), 1);
          }
        }
      }
      return JSON.parse(store.data.get(`quota:capacity:${credential}`) ?? 'null')?.week?.usd as number | undefined;
    };
    for (const every of [0.5, 15]) {
      const learned = await Promise.all([1, 2, 3, 4, 5, 6].map((seed) => learn(every, seed)));
      const mean = Math.exp(learned.reduce((sum: number, usd) => sum + Math.log(usd ?? 1), 0) / learned.length);
      expect(mean).toBeGreaterThan(300 * 0.85);
      expect(mean).toBeLessThan(300 * 1.15);
    }
  });

  it('gives a login with weekly limits only no 5-hour window', async () => {
    const store = kv();
    store.data.set('usage:login:org:claude:w', JSON.stringify({ ok: true, at: 1000, week: { pct: 40, resetAt: 7 * 24 * 3600_000 } }));
    const windows = await loginWindows(store, 'login:org:claude:w', 60_000);
    expect(windows.map((w) => w.kind)).toEqual(['week']);
    expect(windows[0]).toMatchObject({ used: 360 });
    // A turn reporting a 5-hour window after that check brings it back.
    await recordQuotaReading(store, 'login:org:claude:w', 'session', { utilization: 0.5, resetsAt: 5 * 3600_000, at: 2000 });
    expect((await loginWindows(store, 'login:org:claude:w', 60_000)).map((w) => w.kind)).toEqual(['session', 'week']);
  });

  it('thins arrivals to what they really spend, keeping their rhythm', () => {
    const f = new ArrivalForecast();
    for (let h = 0; h < 14 * 24; h++) f.observe(h * HOUR, 'medium');
    f.advanceTo(14 * DAY);
    const count = (s: Pick<ArrivalForecast, 'sample'>) => { const u = seeded(7); let n = 0; for (let k = 0; k < 50; k++) n += s.sample(14 * DAY, 15 * DAY, u).length; return n / 50; };
    expect(count(thinned(f, 1))).toBeCloseTo(count(f), 5);
    expect(count(thinned(f, 0.4)) / count(f)).toBeGreaterThan(0.33);
    expect(count(thinned(f, 0.4)) / count(f)).toBeLessThan(0.47);
  });

  it('reads the provider of a login or key id', () => {
    expect(credentialProvider('login:codex:mats')).toBe('codex');
    expect(credentialProvider('login:org_mttzkp0z5c0d94e74f:codex:manyu')).toBe('codex');
    expect(credentialProvider('login:claude:redwood')).toBe('claude');
    expect(credentialProvider('key:handle:openrouter:mats')).toBe('openrouter');
    expect(credentialProvider('(passthrough)')).toBeUndefined();
  });

  it('forecasts each provider\'s arrivals from the trees that ran on it, over the organization\'s whole history', async () => {
    const store = { ...kv(), rootTaskArrivals: async () => arrivals, taskCompletions: async () => new Map<string, number>(),
      kvEntries: async (prefix: string) => ledgers.filter((l) => l.key.startsWith(prefix)) };
    const now = 30 * DAY * 60_000;
    // 20 days: 20 Claude trees a day; one Codex tree, filed on the last day; one that never ran.
    const arrivals = Array.from({ length: 400 }, (_, i) => ({ id: `c${i}`, createdAt: (10 * DAY + i * 72) * 60_000, priority: 0 }));
    arrivals.push({ id: 'x', createdAt: now - 3 * HOUR * 60_000, priority: 0 }, { id: 'never', createdAt: now - HOUR * 60_000, priority: 3 });
    const ledgers = [...arrivals.filter((a) => a.id.startsWith('c')).map((a) => ({ key: treeKey(a.id), value: JSON.stringify({ spent: 1, lastLogin: 'login:claude:a' }) })),
      { key: treeKey('x'), value: JSON.stringify({ spent: 1, lastLogin: 'login:org_abc:codex:b' }) }];
    const model = await fitModel(store, 'org', now);
    expect(Object.keys(model.providers!).sort()).toEqual(['claude', 'codex']);
    const perDay = (state: ForecastState) => PRIORITY_ORDER.reduce((s, p) => s + ArrivalForecast.from(state).expected(p, now / 60_000, now / 60_000 + DAY), 0);
    expect(perDay(model.providers!.claude!)).toBeGreaterThan(10);
    // One tree in 20 days is about one in 20 days, not one a day since it came.
    expect(perDay(model.providers!.codex!)).toBeLessThan(0.2);
    // The organization's own forecast still counts every arrival.
    expect(perDay(model.forecast)).toBeGreaterThan(perDay(model.providers!.claude!) - 1e-9);
    // What a settled arrival (filed 7+ days ago) spent, per provider with enough of them: here every Claude tree spent $1.
    expect(model.arrivalSpend).toEqual({ claude: 1 });
    // A model saved without per-provider arrivals is refit.
    await store.kvSet(modelKey('org'), JSON.stringify({ ...model, providers: undefined, fittedAt: now }));
    expect((await loadModel(store, 'org', now + 60_000)).providers).toBeDefined();
  });

  it('fits tree sizes, shrunk toward the prior while history is short; no priority runs as medium', () => {
    expect(fitSize([])).toEqual(PRIOR.size);
    const many = fitSize(Array.from({ length: 2000 }, (_, i) => Math.exp(1 + Math.sin(i))));
    expect(many.mu).toBeCloseTo(1, 0);
    expect(schedulingPriority(0)).toBe('medium');
    expect(schedulingPriority(1)).toBe('low');
    expect(schedulingPriority(4)).toBe('urgent');
  });
});
