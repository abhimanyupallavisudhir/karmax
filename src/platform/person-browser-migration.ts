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

const SETTINGS = 'person-browser:settings:';

/** Everyone with a trace of the browser: a stored setting, an extension's grant, a task let in, its activity. */
async function browserPeople(store: Pick<Store, 'kvEntries'>): Promise<Set<string>> {
  const people = new Set<string>();
  for (const row of await store.kvEntries(SETTINGS)) people.add(row.key.slice(SETTINGS.length));
  for (const row of await store.kvEntries('app-grant:')) {
    try { const grant = JSON.parse(row.value) as { kind?: string; userId?: string }; if (grant.kind === 'browser' && grant.userId) people.add(grant.userId); } catch { /* not a grant */ }
  }
  for (const prefix of ['person-browser:grant:', 'person-browser:log:', 'person-browser:asked:'])
    for (const row of await store.kvEntries(prefix)) { const userId = row.key.slice(prefix.length).split(':')[0]; if (userId) people.add(userId); }
  return people;
}

export const OTHER_SITES_MIGRATION_KEY = 'migration:person-browser-other-sites-allow:v1';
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
  const people = await browserPeople(store);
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

/*
 * “Actions on ordinary sites” (wiki features/browser-extension § Consequential
 * actions; the owner's decision of 2026-12-18): sending, posting, deleting and
 * uploading on ordinary sites run without a card by default (`ordinaryActions:
 * 'allow'`); money, security changes and sensitive sites still ask. People who
 * already use their browser with tavya agreed to being asked, so they are
 * pinned to Ask first, once, explicitly; the owner, who asked for this, gets
 * Don't ask. A plain per-person value with this one migration path, so a
 * later per-person autonomy table can map it.
 */
export const ORDINARY_ACTIONS_MIGRATION_KEY = 'migration:person-browser-ordinary-actions:v1';
/** tavya.io's owner, who asked (2026-12-18): “only some very specific things like accessing bank websites etc. will require approval”. */
export const ASKED_NOT_TO_BE_ASKED = ['rnw6LK4lWEoSSMKl2PLMqw4MadjJSzBz'];

export interface OrdinaryActionsMigrationReport {
  at: number;
  /** People pinned to Ask first (had used their browser). */
  pinned: number;
  /** People who had already stored a choice (kept). */
  kept: number;
  /** Accounts set to Don't ask on their own request. */
  allowed: number;
  /** The same, per organization each person belongs to (a person in two counts in both). */
  byOrganization: Record<string, { pinned: number; kept: number; allowed: number }>;
}

/** Run it once; later boots return undefined. `allowFor`: accounts that asked not to be asked. */
export async function pinOrdinaryActionsForExistingPeople(store: Pick<Store, 'kvGet' | 'kvSet' | 'kvEntries' | 'kvCompareAndSet' | 'listOrganizations'>,
  { allowFor = ASKED_NOT_TO_BE_ASKED }: { allowFor?: string[] } = {}): Promise<OrdinaryActionsMigrationReport | undefined> {
  if (await store.kvGet(ORDINARY_ACTIONS_MIGRATION_KEY)) return undefined;
  const report: OrdinaryActionsMigrationReport = { at: Date.now(), pinned: 0, kept: 0, allowed: 0, byOrganization: {} };
  for (const userId of await browserPeople(store)) {
    const key = `${SETTINGS}${userId}`;
    const allow = allowFor.includes(userId);
    let outcome: 'pinned' | 'kept' | 'allowed' | undefined;
    for (let attempt = 0; attempt < 5 && !outcome; attempt++) {
      const raw = await store.kvGet(key);
      let value: Record<string, unknown> = {};
      try { value = raw ? JSON.parse(raw) : {}; } catch { value = {}; }
      if (!allow && (value.ordinaryActions === 'ask' || value.ordinaryActions === 'allow')) { outcome = 'kept'; break; }
      if (await store.kvCompareAndSet(key, raw, JSON.stringify({ ...value, ordinaryActions: allow ? 'allow' : 'ask' }))) outcome = allow ? 'allowed' : 'pinned';
    }
    if (!outcome) throw new Error(`Could not store ${userId}'s choice; retried at the next boot`);
    report[outcome]++;
    for (const organization of await store.listOrganizations(userId)) {
      const counts = report.byOrganization[organization.id] ??= { pinned: 0, kept: 0, allowed: 0 };
      counts[outcome]++;
    }
  }
  await store.kvSet(ORDINARY_ACTIONS_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
