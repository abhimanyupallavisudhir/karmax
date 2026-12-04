/**
 * Shadow mode for the permission engine's migration (wiki
 * features/permission-engine § Migration). While a call site moves to the
 * engine, the code it replaces still runs beside it; each disagreement is
 * kept here (the test suite fails on any: tests/helpers/authz-shadow.ts), logged,
 * and written to the audit log as `authz.disagreement` (on staging, where
 * `KARMAX_AUTHZ_SHADOW=1`), so each one is resolved deliberately: an old bug
 * the engine fixes (listed in the wiki page) or an engine bug, fixed.
 */
import type { AuthorizationService } from '../authorization.js';

export interface ShadowOutcome {
  site: string;
  engine: boolean;
  legacy: boolean;
  detail: Record<string, unknown>;
  at: number;
}

const disagreements: ShadowOutcome[] = [];
const counts = new Map<string, { agreed: number; disagreed: number }>();
/** Sites whose disagreement is a known old bug the engine fixes on purpose: counted, never a failure. */
const intended = new Map<string, string>();

/** Mark a site's disagreement as an old bug the engine fixes deliberately (`why` says which). */
export function intendedDisagreement(site: string, why: string): void { intended.set(site, why); }

export async function recordShadow(outcome: ShadowOutcome, authorization?: Pick<AuthorizationService, 'audit'>): Promise<void> {
  const count = counts.get(outcome.site) ?? { agreed: 0, disagreed: 0 };
  counts.set(outcome.site, count);
  if (outcome.engine === outcome.legacy) { count.agreed++; return; }
  count.disagreed++;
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
