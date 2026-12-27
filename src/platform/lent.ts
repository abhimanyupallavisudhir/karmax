/**
 * Sites a person lends their agents in their own Chrome (wiki features/simple-permissions): one yes per site — to a site
 * the extension finds signed in, or to a sign-in through another site (SSO) — covers every task acting for them until
 * they revoke it. An app on their computer is lent the same way, as site `app:<app id>` (#1687). kv `identity:site:<owner>:<site>` → {by, at, via, name?}.
 */
import type { Store } from '../store/db.js';
import { normalizeSharing, sharingAlwaysFor } from '../domain/personal-items.js';

export const LENT_SITE_PREFIX = 'identity:site:';
export const lentSiteKey = (owner: string, site: string) => `${LENT_SITE_PREFIX}${owner}:${site.toLowerCase()}`;

/** How a site came to be lent: a decided request, or the move off Autonomy (an allowed site, one used lately). */
export type LentVia = 'approval' | 'migration';
export interface LentSite { site: string; by: string; at: number; via: LentVia; /** An app's name (its site is `app:<id>`). */ name?: string }

type LentStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries'>;

export async function siteLent(store: Pick<Store, 'kvGet'>, owner: string, site: string): Promise<boolean> {
  return (await store.kvGet(lentSiteKey(owner, site))) !== undefined;
}

/** Lend `site` (already lent: kept as it was). True when it is new. */
export async function lendSite(store: LentStore, owner: string, site: string, by: string, via: LentVia = 'approval', name?: string): Promise<boolean> {
  if (await siteLent(store, owner, site)) return false;
  await store.kvSet(lentSiteKey(owner, site), JSON.stringify({ by, at: Date.now(), via, ...(name ? { name } : {}) }));
  return true;
}

export async function lentSites(store: Pick<Store, 'kvEntries'>, owner: string): Promise<LentSite[]> {
  const prefix = `${LENT_SITE_PREFIX}${owner}:`;
  const out: LentSite[] = [];
  for (const { key, value } of await store.kvEntries(prefix)) {
    try { out.push({ site: key.slice(prefix.length), ...(JSON.parse(value) as Omit<LentSite, 'site'>) }); } catch { /* one bad row hides nothing else */ }
  }
  return out.sort((a, b) => a.site.localeCompare(b.site));
}

/** Take a site back. True when it was lent. */
export async function revokeSite(store: LentStore, owner: string, site: string): Promise<boolean> {
  if (!(await siteLent(store, owner, site))) return false;
  await store.kvDelete(lentSiteKey(owner, site));
  return true;
}

/** Lend a person's whole browser to another person's tasks (a yes to a request for site `*`): its sharing says so. */
export async function lendBrowser(store: Pick<Store, 'kvGet' | 'kvCompareAndSet'>, owner: string, person: string): Promise<void> {
  const key = `person-browser:settings:${owner}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await store.kvGet(key);
    let stored: { sharing?: unknown } = {};
    try { stored = raw ? JSON.parse(raw) : {}; } catch { stored = {}; }
    const sharing = sharingAlwaysFor(normalizeSharing(stored.sharing), owner, person, 'use');
    if (await store.kvCompareAndSet(key, raw, JSON.stringify({ ...stored, sharing }))) return;
  }
  throw new Error('Their browser settings changed meanwhile; try again');
}
