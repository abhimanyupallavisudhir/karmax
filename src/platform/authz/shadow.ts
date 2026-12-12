/**
 * Shadow mode for the permission engine's migration (wiki
 * features/permission-engine § Migration). While a call site moves to the
 * engine, the code it replaces still runs beside it; each disagreement is
 * kept here (the test suite fails on any: tests/helpers/authz-shadow.ts), logged,
 * and written to the audit log as `authz.disagreement` (on staging, where
 * `KARMAX_AUTHZ_SHADOW=1`), so each one is resolved deliberately: an old bug
 * the engine fixes (listed in the wiki page) or an engine bug, fixed.
 *
 * How often each site agreed and disagreed is kept in memory since boot and,
 * per UTC day, in the store's kv (`authz-shadow:<YYYY-MM-DD>:<site>`): the
 * hot path only counts, and the deltas are added to the stored counts every
 * minute and when the store closes, by compare-and-set so the gateway and the
 * worker processes never overwrite each other. A crash loses at most a minute.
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

interface Count { agreed: number; disagreed: number }

const disagreements: ShadowOutcome[] = [];
const counts = new Map<string, Count>();
/** Per store, per kv key: what was counted since that key was last flushed. */
const unflushed = new Map<Store, Map<string, Count>>();
const watched = new WeakSet<Store>();
const FLUSH_MS = 60_000;
const PREFIX = 'authz-shadow:';
let timer: ReturnType<typeof setInterval> | undefined;
/** Sites whose disagreement is a known old bug the engine fixes on purpose: counted, never a failure. */
const intended = new Map<string, string>();

/** Mark a site's disagreement as an old bug the engine fixes deliberately (`why` says which). */
export function intendedDisagreement(site: string, why: string): void { intended.set(site, why); }

export async function recordShadow(outcome: ShadowOutcome, authorization?: Pick<AuthorizationService, 'audit'>, store?: Store): Promise<void> {
  const agreed = outcome.engine === outcome.legacy;
  for (const count of [tally(counts, outcome.site), ...(store ? [tally(pendingFor(store), `${PREFIX}${utcDay(outcome.at)}:${outcome.site}`)] : [])]) {
    if (agreed) count.agreed++; else count.disagreed++;
  }
  if (agreed) return;
  if (intended.has(outcome.site)) return;
  if (disagreements.length < 1_000) disagreements.push(outcome);
  console.warn(`[authz] disagreement at ${outcome.site}: engine ${outcome.engine ? 'allows' : 'refuses'}, legacy ${outcome.legacy ? 'allows' : 'refuses'}`, outcome.detail);
  await authorization?.audit('system:authz-shadow', 'authz.disagreement', 'global',
    { site: outcome.site, engine: outcome.engine, legacy: outcome.legacy, ...outcome.detail }).catch(() => undefined);
}

/** Disagreements since the last `takeDisagreements` (and clears them). */
export function takeDisagreements(): ShadowOutcome[] {
  return disagreements.splice(0, disagreements.length);
}

/** Per site: how often the engine and the old code agreed and disagreed. */
export function shadowCounts(): Record<string, { agreed: number; disagreed: number; intended?: string }> {
  return Object.fromEntries([...counts].map(([site, count]) => [site, { ...count, ...(intended.has(site) ? { intended: intended.get(site)! } : {}) }]));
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
      const again = tally(pendingFor(target), key);
      again.agreed += delta.agreed; again.disagreed += delta.disagreed;
    }
  }
}

/** The stored counts (`since` a UTC day, inclusive): per day and site, and per site over those days. */
export async function storedShadowCounts(store: Store, since?: string): Promise<{
  byDay: Record<string, Record<string, Count>>;
  total: Record<string, Count & { days: number; intended?: string }>;
}> {
  const byDay: Record<string, Record<string, Count>> = {};
  const total: Record<string, Count & { days: number; intended?: string }> = {};
  for (const { key, value } of await store.kvEntries(PREFIX)) {
    const rest = key.slice(PREFIX.length);
    const day = rest.slice(0, 10), site = rest.slice(11);
    if (since && day < since) continue;
    const count = parseCount(value);
    (byDay[day] ??= {})[site] = count;
    const sum = total[site] ??= { agreed: 0, disagreed: 0, days: 0, ...(intended.has(site) ? { intended: intended.get(site)! } : {}) };
    sum.agreed += count.agreed; sum.disagreed += count.disagreed; sum.days++;
  }
  return { byDay, total };
}

function tally(map: Map<string, Count>, key: string): Count {
  let count = map.get(key);
  if (!count) map.set(key, count = { agreed: 0, disagreed: 0 });
  return count;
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
    const prior = raw === undefined ? { agreed: 0, disagreed: 0 } : parseCount(raw);
    const next = JSON.stringify({ agreed: prior.agreed + delta.agreed, disagreed: prior.disagreed + delta.disagreed });
    if (await store.kvCompareAndSet(key, raw, next)) return true;
  }
  return false;
}

function parseCount(raw: string): Count {
  try {
    const value = JSON.parse(raw) as Partial<Count>;
    return { agreed: Number(value.agreed) || 0, disagreed: Number(value.disagreed) || 0 };
  } catch { return { agreed: 0, disagreed: 0 }; }
}

function utcDay(at: number): string { return new Date(at).toISOString().slice(0, 10); }
