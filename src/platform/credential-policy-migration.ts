import type { Store } from '../store/db.js';
import { normalizePolicy, type CredPolicy } from './credentials.js';

/**
 * Credential policies saved before explanation models were retired may hold
 * `explainerOnly`: keys kept out of agent sessions. From db1a9a99
 * (2026-11-06) that read as plain `off`, except where the same row turned the
 * key on. This writes each such row once as it has read since: those keys move
 * into `off` and the field is dropped, so no agent's credentials change and
 * nothing reads or writes `explainerOnly` any more. It never makes a project's
 * or task's policy decide explanations: those use the organization's key.
 *
 * It runs at boot, before the worker resolves any credential. Each row is
 * replaced only if it still holds what was read (a policy saved meanwhile is
 * already canonical). What it changed is kept at `EXPLAINER_ONLY_MIGRATION_KEY`
 * and logged; a failure leaves it unmarked, so the next boot tries again.
 */
export const EXPLAINER_ONLY_MIGRATION_KEY = 'migration:credpolicy-explainer-only:v1';
const POLICY_PREFIX = 'credpolicy:';

export interface ExplainerOnlyMigrationReport {
  at: number;
  /** Each row rewritten: its kv key, and its stored JSON before and after. */
  rows: Array<{ key: string; before: string; after: string }>;
  failures: string[];
}

const strings = (field: unknown): string[] => Array.isArray(field) ? field.filter((item): item is string => typeof item === 'string') : [];

/** A stored policy holding `explainerOnly`, as it has read since db1a9a99: each of
 * its keys off, unless the same row turns it on. */
export function retireExplainerOnly(stored: Record<string, unknown>): CredPolicy {
  const { explainerOnly, ...rest } = stored;
  const on = strings(stored.on);
  const moved = strings(explainerOnly).filter((key) => !on.includes(key));
  return normalizePolicy(moved.length ? { ...rest, off: [...strings(stored.off), ...moved] } : rest);
}

function legacyRow(value: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return undefined; }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'explainerOnly' in parsed
    ? parsed as Record<string, unknown> : undefined;
}

/** Rewrite every credential-policy row that still holds `explainerOnly` (once). */
export async function retireExplainerOnlyPolicies(store: Store): Promise<ExplainerOnlyMigrationReport | undefined> {
  if (await store.kvGet(EXPLAINER_ONLY_MIGRATION_KEY)) return undefined;
  const report: ExplainerOnlyMigrationReport = { at: Date.now(), rows: [], failures: [] };
  for (const { key, value } of await store.kvEntries(POLICY_PREFIX)) {
    const stored = legacyRow(value);
    if (!stored) continue;
    const after = JSON.stringify(retireExplainerOnly(stored));
    try {
      if (await store.kvCompareAndSet(key, value, after)) report.rows.push({ key, before: value, after });
    } catch (error) {
      report.failures.push(`${key}: ${(error as Error).message}`);
    }
  }
  if (!report.failures.length) await store.kvSet(EXPLAINER_ONLY_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
