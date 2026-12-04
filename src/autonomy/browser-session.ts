import { getDomain } from 'tldts';
import type { CdpSession } from './cdp.js';
import {
  MAX_SESSION_BYTES, fitSession, inIsolatedWorld as sharedIsolatedWorld, liveCookies, restoreWith, sessionState, storageOf,
  type SavedSession, type SavedStorage, type SessionCookie,
} from '../../browser-extension/lib/session.js';

/**
 * Saved browser sessions: what "being signed in" to a site is, kept as a
 * vault item so another task's browser can start signed in. A site that is
 * reached through "Sign in with Google/GitHub" ends in the same place as a
 * password login: cookies and, for some apps, web storage (localStorage,
 * sessionStorage, IndexedDB, where Firebase Auth keeps its tokens) on the
 * site's own domain. Capturing those, and only those, lets a person sign in
 * once, by whatever method the site offers, without handing a task the
 * identity provider's password, which would open every site federated
 * through it.
 *
 * The gateway drives both directions over CDP on the task's own browser, so
 * the values never pass through the model. The page must be on one of the
 * item's domains (origin-verified by the caller), and storage is read and
 * written in an isolated world whose script re-checks the live origin, so a
 * navigation between check and write cannot redirect it (as in fill.ts).
 */

export type { SessionCookie, SavedDatabase, SavedStorage, SavedSession } from '../../browser-extension/lib/session.js';
export { cookieBelongs } from '../../browser-extension/lib/session.js';

const sessionBytes = (saved: SavedSession) => Buffer.byteLength(JSON.stringify(JSON.stringify(saved)));

/** Why `domain` cannot scope a session, if it cannot. A public suffix such as
 *  `com` or `github.io` would sweep up every site under it. */
export function sessionDomainError(domain: string): string | undefined {
  const d = domain.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  if (!d || !/^[a-z0-9.-]+$/.test(d)) return `"${domain}" is not a host name`;
  if (!getDomain(d, { allowPrivateDomains: true })) return `"${domain}" is a public suffix; name the site itself`;
  return undefined;
}

const SAME_SITE = new Set(['Strict', 'Lax', 'None']);

/** Parse and validate a stored session; anything else is refused, so a
 *  malformed value cannot reach `Network.setCookies` or a page. */
export function parseSavedSession(raw: string): SavedSession {
  let value: any;
  try { value = JSON.parse(raw); } catch { throw new Error('a saved session must be JSON'); }
  const str = (v: unknown) => typeof v === 'string';
  const pairs = (v: unknown) => Array.isArray(v) && v.every((e) => Array.isArray(e) && e.length === 2 && e.every(str));
  if (!value || value.version !== 1 || typeof value.capturedAt !== 'number' || !Array.isArray(value.cookies) || !Array.isArray(value.storage))
    throw new Error('not a saved browser session');
  for (const c of value.cookies) {
    if (!c || !str(c.name) || !str(c.value) || !str(c.domain) || !c.domain || !str(c.path) || typeof c.secure !== 'boolean' || typeof c.httpOnly !== 'boolean'
      || (c.sameSite !== undefined && !SAME_SITE.has(c.sameSite)) || (c.expires !== undefined && typeof c.expires !== 'number'))
      throw new Error('a saved session holds a malformed cookie');
  }
  for (const s of value.storage) {
    if (!s || !str(s.origin) || !pairs(s.localStorage) || (s.sessionStorage !== undefined && !pairs(s.sessionStorage)))
      throw new Error('a saved session holds malformed storage');
    for (const db of s.indexedDB ?? []) {
      if (!db || !str(db.name) || !Number.isSafeInteger(db.version) || db.version < 1 || !Array.isArray(db.stores)
        || !db.stores.every((st: any) => st && str(st.name) && typeof st.autoIncrement === 'boolean' && Array.isArray(st.indexes) && Array.isArray(st.records)
          && st.records.every((r: unknown) => Array.isArray(r) && r.length === 2)))
        throw new Error('a saved session holds a malformed database');
    }
  }
  return value as SavedSession;
}

const inIsolatedWorld = (session: CdpSession, domains: string[], mode: 'probe' | 'read' | 'write', origin?: string, payload?: Partial<SavedStorage>) =>
  sharedIsolatedWorld((method, params) => session.call(method, params), domains, mode, origin, payload);
/** Stay within the vault's ceiling (lib/session.js fitSession). */
const fit = (saved: SavedSession) => fitSession(saved, { limit: MAX_SESSION_BYTES, weigh: sessionBytes });

/**
 * Read the session of the signed-in site open on `session`'s page: its
 * cookies on `domains` and the page origin's web storage. What does not fit
 * the vault, or cannot be copied, is left out and named in `omitted`.
 */
export async function captureSession(session: CdpSession, domains: string[], now = Date.now()): Promise<{ saved: SavedSession; omitted: string[] }> {
  const read = await inIsolatedWorld(session, domains, 'read');
  const cookies = liveCookies((await session.call('Network.getAllCookies'))?.cookies ?? [], domains, now);
  const fitted = fit({ version: 1, capturedAt: now, cookies, storage: storageOf(read) });
  return { saved: fitted.saved, omitted: [...(read.skipped ?? []).map((s: any) => `IndexedDB "${s.name}" (${s.reason})`), ...fitted.omitted] };
}

export { sessionState };

/**
 * Put a saved session into `session`'s browser and reload the page, which must
 * already be on one of `domains` (lib/session.js restoreWith).
 */
export async function restoreSession(session: CdpSession, domains: string[], saved: SavedSession, now = Date.now()) {
  return restoreWith((method, params) => session.call(method, params), domains, saved, now);
}

/**
 * The browser's current copy of a session the task holds, merged over the
 * stored one: cookies and storage keys the site set or rotated replace the
 * stored values, and new ones are added. Nothing is removed, so a page that
 * signed out, or a browser that lost its state, cannot overwrite a working
 * session with an empty one. Storage is read only when `session`'s page is on
 * the origin it came from; otherwise the stored storage is kept.
 */
export async function refreshSession(session: CdpSession, domains: string[], stored: SavedSession, now = Date.now()): Promise<{ saved: SavedSession; changed: boolean }> {
  const fresh = liveCookies((await session.call('Network.getAllCookies'))?.cookies ?? [], domains, now);
  const key = (c: SessionCookie) => `${c.name}\0${c.domain}\0${c.path}`;
  const cookies = new Map(stored.cookies.filter((c) => !(c.expires !== undefined && c.expires * 1000 <= now)).map((c) => [key(c), c]));
  for (const c of fresh) cookies.set(key(c), c);
  let storage = stored.storage;
  try {
    const read = await inIsolatedWorld(session, domains, 'read');
    const [current] = storageOf(read);
    const prior = stored.storage.find((s) => s.origin === read.origin);
    if (current && (prior || !stored.storage.length)) {
      const merge = (a: Array<[string, string]> = [], b: Array<[string, string]> = []) => [...new Map([...a, ...b])];
      const databases = new Map((prior?.indexedDB ?? []).map((db) => [db.name, db]));
      for (const db of current.indexedDB ?? []) databases.set(db.name, db);
      const merged: SavedStorage = { origin: current.origin, localStorage: merge(prior?.localStorage, current.localStorage),
        ...(prior?.sessionStorage || current.sessionStorage ? { sessionStorage: merge(prior?.sessionStorage, current.sessionStorage) } : {}),
        ...(databases.size ? { indexedDB: [...databases.values()] } : {}) };
      storage = [merged, ...stored.storage.filter((s) => s.origin !== merged.origin)];
    }
  } catch { /* the page is elsewhere: keep the stored storage */ }
  const candidate = fit({ version: 1, capturedAt: stored.capturedAt, cookies: [...cookies.values()], storage }).saved;
  const changed = JSON.stringify(candidate) !== JSON.stringify(stored);
  return { saved: changed ? { ...candidate, capturedAt: now } : stored, changed };
}
