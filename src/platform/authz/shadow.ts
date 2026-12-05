/**
 * Shadow mode for the permission engine's migration (wiki
 * features/permission-engine § Migration). While a call site moves to the
 * engine, the code it replaces still runs beside it; each disagreement is
 * kept here (the test suite fails on any: tests/helpers/authz-shadow.ts), logged,
 * and written to the audit log as `authz.disagreement` (on staging, where
 * `KARMAX_AUTHZ_SHADOW=1`), with why the engine decided (its rules, what was
 * missing, the principal's kind: `AuthorizationEngine.shadow`), so each one is
 * resolved deliberately: an engine bug, fixed, or an old bug the engine fixes,
 * listed in the wiki page and registered beside its comparator with
 * `intendedDisagreement` and a predicate that matches exactly it. Those are
 * counted apart (`intended`) and are neither kept, logged nor audited.
 *
 * How often each site agreed, disagreed and disagreed as intended is kept in
 * memory since boot and, per UTC day, in the store's kv
 * (`authz-shadow:<YYYY-MM-DD>:<site>`): the hot path only counts, and the
 * deltas are added to the stored counts every minute and when the store
 * closes, by compare-and-set so the gateway and the worker processes never
 * overwrite each other. A crash loses at most a minute.
 */
import type { Store } from '../../store/db.js';
import type { AuthorizationService } from '../authorization.js';

export interface ShadowOutcome {
  site: string;
  engine: boolean;
  legacy: boolean;
  detail: Record<string, unknown>;
  at: number;
}

/** `disagreed`: not resolved (a failure in tests); `intended`: matched by an intended disagreement. */
interface Count { agreed: number; disagreed: number; intended: number }
const ZERO: Readonly<Count> = Object.freeze({ agreed: 0, disagreed: 0, intended: 0 });

const disagreements: ShadowOutcome[] = [];
const counts = new Map<string, Count>();
/** Per store, per kv key: what was counted since that key was last flushed. */
const unflushed = new Map<Store, Map<string, Count>>();
const watched = new WeakSet<Store>();
const FLUSH_MS = 60_000;
const PREFIX = 'authz-shadow:';
let timer: ReturnType<typeof setInterval> | undefined;
/** Per site: the old bugs the engine fixes on purpose, each matching only its own disagreements. */
const intended = new Map<string, Array<{ why: string; matches?: (outcome: ShadowOutcome) => boolean }>>();

/**
 * Register a disagreement at `site` as an old bug the engine fixes deliberately
 * (`why` names it, e.g. its row in the wiki's Disagreements table), beside the
 * comparator. Only an outcome `matches` accepts is intended: any other
 * disagreement at the site is still a failure. A site may have several;
 * registering the same `why` again replaces it. Without `matches` every
 * disagreement at the site would be intended: don't.
 */
export function intendedDisagreement(site: string, why: string, matches?: (outcome: ShadowOutcome) => boolean): void {
  const known = (intended.get(site) ?? []).filter((entry) => entry.why !== why);
  intended.set(site, [...known, { why, ...(matches ? { matches } : {}) }]);
}

/** Per site, the intended disagreements registered (their `why`). */
export function intendedDisagreements(): Record<string, string[]> {
  return Object.fromEntries([...intended].map(([site, entries]) => [site, entries.map((entry) => entry.why)]));
}

function isIntended(outcome: ShadowOutcome): boolean {
  return (intended.get(outcome.site) ?? []).some((entry) => {
    try { return !entry.matches || entry.matches(outcome); } catch { return false; }
  });
}

export async function recordShadow(outcome: ShadowOutcome, authorization?: Pick<AuthorizationService, 'audit'>, store?: Store): Promise<void> {
  const verdict: keyof Count = outcome.engine === outcome.legacy ? 'agreed' : isIntended(outcome) ? 'intended' : 'disagreed';
  for (const count of [tally(counts, outcome.site), ...(store ? [tally(pendingFor(store), `${PREFIX}${utcDay(outcome.at)}:${outcome.site}`)] : [])]) count[verdict]++;
  if (verdict !== 'disagreed') return;
  if (disagreements.length < 1_000) disagreements.push(outcome);
  console.warn(`[authz] disagreement at ${outcome.site}: engine ${outcome.engine ? 'allows' : 'refuses'}, legacy ${outcome.legacy ? 'allows' : 'refuses'}`, outcome.detail);
  await authorization?.audit('system:authz-shadow', 'authz.disagreement', 'global',
    { site: outcome.site, engine: outcome.engine, legacy: outcome.legacy, ...outcome.detail }).catch(() => undefined);
}

/** Disagreements since the last `takeDisagreements` (and clears them). */
export function takeDisagreements(): ShadowOutcome[] {
  return disagreements.splice(0, disagreements.length);
}

/** Per site since boot: how often the engine and the old code agreed, disagreed, and disagreed as intended. */
export function shadowCounts(): Record<string, Count> {
  return Object.fromEntries([...counts].map(([site, count]) => [site, { ...count }]));
}

/**
 * Add what was counted in memory to the stored counts (of `store`, else of
 * every store), atomically: a key another process changed between the read and
 * the write is read again. Counts a flush could not write wait for the next one.
 */
export async function flushShadowCounts(store?: Store): Promise<void> {
  for (const target of store ? [store] : [...unflushed.keys()]) {
    const pending = unflushed.get(target);
    unflushed.delete(target);
    for (const [key, delta] of pending ?? []) {
      try { if (await addStored(target, key, delta)) continue; }
      catch (error) { console.warn(`[authz] could not store shadow counts (${key}):`, error instanceof Error ? error.message : error); }
      add(tally(pendingFor(target), key), delta);
    }
  }
}

/** The stored counts (`since` a UTC day, inclusive): per day and site, and per site over those days. */
export async function storedShadowCounts(store: Store, since?: string): Promise<{
  byDay: Record<string, Record<string, Count>>;
  total: Record<string, Count & { days: number }>;
}> {
  const byDay: Record<string, Record<string, Count>> = {};
  const total: Record<string, Count & { days: number }> = {};
  for (const { key, value } of await store.kvEntries(PREFIX)) {
    const rest = key.slice(PREFIX.length);
    const day = rest.slice(0, 10), site = rest.slice(11);
    if (since && day < since) continue;
    const count = parseCount(value);
    (byDay[day] ??= {})[site] = count;
    const sum = total[site] ??= { ...ZERO, days: 0 };
    add(sum, count); sum.days++;
  }
  return { byDay, total };
}

function tally(map: Map<string, Count>, key: string): Count {
  let count = map.get(key);
  if (!count) map.set(key, count = { ...ZERO });
  return count;
}

function add(to: Count, delta: Count): void {
  to.agreed += delta.agreed; to.disagreed += delta.disagreed; to.intended += delta.intended;
}

/** The unflushed counts of `store`, starting the minute's flush (and the one at close) the first time. */
function pendingFor(store: Store): Map<string, Count> {
  let pending = unflushed.get(store);
  if (!pending) unflushed.set(store, pending = new Map());
  if (!watched.has(store)) {
    watched.add(store);
    store.onClose(async () => { await flushShadowCounts(store); unflushed.delete(store); });
  }
  if (!timer) (timer = setInterval(() => { void flushShadowCounts(); }, FLUSH_MS)).unref?.();
  return pending;
}

async function addStored(store: Store, key: string, delta: Count): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const raw = await store.kvGet(key);
    const next = raw === undefined ? { ...ZERO } : parseCount(raw);
    add(next, delta);
    if (await store.kvCompareAndSet(key, raw, JSON.stringify(next))) return true;
  }
  return false;
}

/** A stored count; one stored before intended disagreements were counted apart has none. */
function parseCount(raw: string): Count {
  try {
    const value = JSON.parse(raw) as Partial<Count>;
    return { agreed: Number(value.agreed) || 0, disagreed: Number(value.disagreed) || 0, intended: Number(value.intended) || 0 };
  } catch { return { ...ZERO }; }
}

function utcDay(at: number): string { return new Date(at).toISOString().slice(0, 10); }
