/**
 * “Other sites” became Allow by default (wiki features/browser-extension §
 * Sites; the owner's decision of 2026-12-17): agents open ordinary sites in a
 * person's browser without a card; sensitive sites and consequential actions
 * still ask. People who already use their browser with tavya consented under
 * “Ask me first”, so this keeps them there, once, explicitly:
 *
 * - a person with a stored browser setting keeps it as it is. Every stored
 *   setting names `otherSites` (PersonBrowser.change writes the whole record),
 *   so “never chose” cannot be told from an explicit “Ask me first”: both stay;
 * - a person with no stored setting but any trace of the browser (a signed-in
 *   extension's grant, a task let in, an activity row) gets `otherSites: 'ask'`
 *   stored, so the new default does not widen what they agreed to;
 * - an account that asked for Allow (`ASKED_FOR_ALLOW`) gets Allow.
 *
 * Once it has run (the marker holds its report), it never runs again; until
 * then it is idempotent, and a failure leaves the marker unset.
 */
import type { Store } from '../store/db.js';

export const OTHER_SITES_MIGRATION_KEY = 'migration:person-browser-other-sites-allow:v1';
const SETTINGS = 'person-browser:settings:';
/** tavya.io's owner, who asked for Allow in these words (2026-12-17): “basic things like ‘Use <site> in your browser’ shouldn't require authorization at all.” */
export const ASKED_FOR_ALLOW = ['rnw6LK4lWEoSSMKl2PLMqw4MadjJSzBz'];

export interface OtherSitesMigrationReport {
  at: number;
  /** People pinned to “Ask me first” (had used their browser, never stored a setting). */
  pinned: number;
  /** People whose stored setting was kept as it was (“Ask me first” / “Allow”). */
  kept: { ask: number; allow: number };
  /** Accounts set to Allow on their own request. */
  allowed: number;
}

/** Run it once; later boots return undefined. `allowFor`: accounts that asked for Allow. */
export async function pinOtherSitesForExistingPeople(store: Pick<Store, 'kvGet' | 'kvSet' | 'kvEntries' | 'kvCompareAndSet'>,
  { allowFor = ASKED_FOR_ALLOW }: { allowFor?: string[] } = {}): Promise<OtherSitesMigrationReport | undefined> {
  if (await store.kvGet(OTHER_SITES_MIGRATION_KEY)) return undefined;
  const report: OtherSitesMigrationReport = { at: Date.now(), pinned: 0, kept: { ask: 0, allow: 0 }, allowed: 0 };
  const stored = new Map<string, string>();
  for (const row of await store.kvEntries(SETTINGS)) stored.set(row.key.slice(SETTINGS.length), row.value);
  // Everyone with a trace of the browser: an extension's grant, a task let in, its activity.
  const people = new Set<string>(stored.keys());
  for (const row of await store.kvEntries('app-grant:')) {
    try { const grant = JSON.parse(row.value) as { kind?: string; userId?: string }; if (grant.kind === 'browser' && grant.userId) people.add(grant.userId); } catch { /* not a grant */ }
  }
  for (const prefix of ['person-browser:grant:', 'person-browser:log:', 'person-browser:asked:'])
    for (const row of await store.kvEntries(prefix)) { const userId = row.key.slice(prefix.length).split(':')[0]; if (userId) people.add(userId); }
  for (const userId of people) {
    const key = `${SETTINGS}${userId}`;
    const allow = allowFor.includes(userId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await store.kvGet(key);
      let value: Record<string, unknown> = {};
      try { value = raw ? JSON.parse(raw) : {}; } catch { value = {}; }
      if (!allow && raw && (value.otherSites === 'ask' || value.otherSites === 'allow')) {
        report.kept[value.otherSites as 'ask' | 'allow']++;
        break;
      }
      const next = { ...value, otherSites: allow ? 'allow' : 'ask' };
      if (await store.kvCompareAndSet(key, raw, JSON.stringify(next))) {
        if (allow) report.allowed++; else report.pinned++;
        break;
      }
    }
  }
  await store.kvSet(OTHER_SITES_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
