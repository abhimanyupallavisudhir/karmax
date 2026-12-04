// A site's sign-in as a saved session (wiki features/browser-sessions): its
// cookies and its origins' web storage, in the `session` vault item's format
// `{version: 1, capturedAt, cookies[], storage[]}`. One module for every place
// that reads or writes one, so they cannot drift:
// - the server (src/autonomy/browser-session.ts) over CDP in a task's browser;
// - the tavya extension, reading the person's own sign-in for a handover
//   (chrome.cookies and chrome.scripting, wiki features/browser-extension
//   § Sign-in handover);
// - the task's computer, restoring a sealed handover
//   (src/autonomy/session-handover.mjs), so the plaintext never leaves it.
// Plain JavaScript without dependencies (the extension has no build step and
// the task's computer runs it on its own Node).

/** The vault's per-secret ceiling is 64 KiB; leave room for escaping and metadata. */
export const MAX_SESSION_BYTES = 48 * 1024;

const utf8 = (text) => new TextEncoder().encode(text).length;
/** What a session weighs in the vault: its JSON, escaped once more as a stored string. */
export const sessionBytes = (saved) => utf8(JSON.stringify(JSON.stringify(saved)));

/** Is `host` `domain` or under it? (vault-items.ts domainMatches.) */
export function domainMatches(host, domain) {
  const h = String(host).toLowerCase().replace(/\.$/, '');
  const d = String(domain).toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  return h === d || h.endsWith(`.${d}`);
}

/** Is a cookie stored for `cookieDomain` sent to any host under `domains`?
 *  A domain cookie for a parent (`.example.com` for `app.example.com`) is; a
 *  cookie of an unrelated site, such as the identity provider's, is not. */
export function cookieBelongs(cookieDomain, domains) {
  const host = String(cookieDomain).replace(/^\./, '');
  return domains.some((d) => domainMatches(host, d) || (String(cookieDomain).startsWith('.') && domainMatches(d, host)));
}

export const originBelongs = (origin, domains) => {
  try { return domains.some((d) => domainMatches(new URL(origin).hostname, d)); } catch { return false; }
};

const SAME_SITE = new Set(['Strict', 'Lax', 'None']);

/** Cookies as CDP reports them (`Network.getAllCookies`), kept when they belong
 *  to `domains`, are not partitioned and have not expired. */
export function liveCookies(all, domains, now = Date.now()) {
  return (all ?? [])
    .filter((c) => typeof c?.domain === 'string' && !c.partitionKey && cookieBelongs(c.domain, domains))
    .filter((c) => c.session || !(c.expires > 0 && c.expires * 1000 <= now))
    .map((c) => ({
      name: String(c.name), value: String(c.value), domain: c.domain, path: String(c.path || '/'),
      secure: !!c.secure, httpOnly: !!c.httpOnly,
      ...(SAME_SITE.has(c.sameSite) ? { sameSite: c.sameSite } : {}),
      ...(!c.session && c.expires > 0 ? { expires: c.expires } : {}),
    }));
}

const CHROME_SAME_SITE = { strict: 'Strict', lax: 'Lax', no_restriction: 'None' };
/** Cookies as `chrome.cookies.getAll` reports them, in the same shape. A
 *  host-only cookie is named by its bare host, a domain cookie with a leading
 *  dot, as CDP does. */
export function fromChromeCookies(all, domains, now = Date.now()) {
  return liveCookies((all ?? []).map((c) => ({
    name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
    domain: c.hostOnly ? String(c.domain).replace(/^\./, '') : String(c.domain).startsWith('.') ? c.domain : `.${c.domain}`,
    sameSite: CHROME_SAME_SITE[c.sameSite], session: !!c.session, expires: c.session ? -1 : c.expirationDate,
    partitionKey: c.partitionKey,
  })), domains, now);
}

/**
 * Runs in an isolated world of the page (CDP's `Page.createIsolatedWorld`, or
 * an extension's content-script world): the page's realm cannot redefine what
 * it uses. `probe` reports the origin; `read` returns the origin's web storage,
 * each IndexedDB database at most `budget` bytes; `write` restores storage, but
 * only into `origin`, the one it was captured on. Values are tagged JSON so
 * that what IndexedDB holds besides JSON (dates, binary, maps, sets)
 * round-trips; a database holding anything else (a CryptoKey, a Blob) is
 * skipped whole. Self-contained: it is sent to the page as its source.
 */
export async function sessionInPage(domains, mode, origin, payload, budget) {
  const host = location.hostname.toLowerCase().replace(/\.$/, '');
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  if (location.protocol !== 'https:' && !(location.protocol === 'http:' && loopback))
    return { error: 'refusing: ' + (location.origin === 'null' ? location.href : location.origin) + ' is not a secure page' };
  const matches = domains.some((domain) => {
    const d = String(domain).toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    return host === d || host.endsWith('.' + d);
  });
  if (!matches) return { error: 'refusing: the page origin (' + location.origin + ') does not match the expected domains (' + domains.join(', ') + ')' };
  if (mode === 'probe') return { origin: location.origin };
  const UNCOPYABLE = 'holds values that cannot be copied';
  const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768)); return btoa(s); };
  const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  const VIEWS = { Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, Uint8ClampedArray, BigInt64Array, BigUint64Array };
  const enc = (v, depth = 0) => {
    if (depth > 64) throw new Error(UNCOPYABLE);
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : { $t: 'num', v: String(v) };
    if (v === undefined) return { $t: 'undef' };
    if (typeof v === 'bigint') return { $t: 'big', v: String(v) };
    if (typeof v !== 'object') throw new Error(UNCOPYABLE);
    if (Array.isArray(v)) return v.map((e) => enc(e, depth + 1));
    if (v instanceof Date) return { $t: 'date', v: v.getTime() };
    if (v instanceof ArrayBuffer) return { $t: 'buf', v: b64(new Uint8Array(v)) };
    if (v instanceof DataView) return { $t: 'view', k: 'DataView', v: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    if (ArrayBuffer.isView(v) && VIEWS[v.constructor.name]) return { $t: 'view', k: v.constructor.name, v: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    if (v instanceof Map) return { $t: 'map', v: [...v].map(([a, b]) => [enc(a, depth + 1), enc(b, depth + 1)]) };
    if (v instanceof Set) return { $t: 'set', v: [...v].map((e) => enc(e, depth + 1)) };
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error(UNCOPYABLE);
    const out = {};
    for (const k of Object.keys(v)) out[k] = enc(v[k], depth + 1);
    return Object.prototype.hasOwnProperty.call(v, '$t') ? { $t: 'obj', v: out } : out;
  };
  const dec = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(dec);
    const plain = (o) => { const out = {}; for (const k of Object.keys(o)) out[k] = dec(o[k]); return out; };
    switch (v.$t) {
      case undefined: return plain(v);
      case 'num': return Number(v.v);
      case 'undef': return undefined;
      case 'big': return BigInt(v.v);
      case 'date': return new Date(v.v);
      case 'buf': return unb64(v.v).buffer;
      case 'view': { const bytes = unb64(v.v); if (v.k === 'DataView') return new DataView(bytes.buffer); const View = VIEWS[v.k]; if (!View) throw new Error('unknown view'); return new View(bytes.buffer); }
      case 'map': return new Map(v.v.map(([a, b]) => [dec(a), dec(b)]));
      case 'set': return new Set(v.v.map(dec));
      case 'obj': return plain(v.v);
      default: throw new Error('unknown tag');
    }
  };
  const done = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  const finished = (tx) => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error || new Error('aborted')); });
  const pairs = (storage) => { const out = []; for (let i = 0; i < storage.length; i++) { const key = storage.key(i); out.push([key, storage.getItem(key)]); } return out; };
  if (mode === 'read') {
    const databases = [], skipped = [];
    for (const info of (indexedDB.databases ? await indexedDB.databases() : [])) {
      if (!info.name) continue;
      let db;
      try {
        db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(info.name);
          request.onupgradeneeded = () => request.transaction.abort();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const names = [...db.objectStoreNames];
        const stores = [];
        if (names.length) {
          const tx = db.transaction(names, 'readonly');
          const reads = names.map((name) => { const store = tx.objectStore(name); return [store, done(store.getAllKeys()), done(store.getAll())]; });
          for (const [store, keys, values] of reads) {
            const k = await keys, v = await values;
            stores.push({ name: store.name, keyPath: store.keyPath, autoIncrement: store.autoIncrement,
              indexes: [...store.indexNames].map((n) => { const index = store.index(n); return { name: n, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry }; }),
              records: k.map((key, i) => [enc(key), enc(v[i])]) });
          }
        }
        const entry = { name: info.name, version: db.version, stores };
        if (JSON.stringify(entry).length > budget) skipped.push({ name: info.name, reason: 'too large to save' });
        else databases.push(entry);
      } catch (e) {
        skipped.push({ name: info.name, reason: (e && e.message) || String(e) });
      } finally { try { if (db) db.close(); } catch {} }
    }
    return { origin: location.origin, localStorage: pairs(localStorage), sessionStorage: pairs(sessionStorage), indexedDB: databases, skipped };
  }
  if (location.origin !== origin) return { origin: location.origin, skipped: true };
  for (const [key, value] of payload.localStorage || []) localStorage.setItem(key, value);
  for (const [key, value] of payload.sessionStorage || []) sessionStorage.setItem(key, value);
  const restored = [], failed = [];
  for (const saved of payload.indexedDB || []) {
    let db;
    try {
      const open = (version) => new Promise((resolve, reject) => {
        const request = version ? indexedDB.open(saved.name, version) : indexedDB.open(saved.name);
        request.onupgradeneeded = () => {
          for (const s of saved.stores) {
            if (request.result.objectStoreNames.contains(s.name)) continue;
            const store = request.result.createObjectStore(s.name, { keyPath: s.keyPath === null ? undefined : s.keyPath, autoIncrement: s.autoIncrement });
            for (const index of s.indexes) store.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      // The page may have reopened the database at a newer version since it was cleared.
      try { db = await open(saved.version); } catch (e) { if (e && e.name === 'VersionError') db = await open(); else throw e; }
      const names = saved.stores.map((s) => s.name).filter((name) => db.objectStoreNames.contains(name));
      if (names.length) {
        const tx = db.transaction(names, 'readwrite');
        const complete = finished(tx);
        for (const s of saved.stores) {
          if (!names.includes(s.name)) continue;
          const store = tx.objectStore(s.name);
          for (const [key, value] of s.records) { if (store.keyPath === null) store.put(dec(value), dec(key)); else store.put(dec(value)); }
        }
        await complete;
      }
      restored.push(saved.name);
    } catch (e) {
      failed.push({ name: saved.name, reason: (e && e.message) || String(e) });
    } finally { try { if (db) db.close(); } catch {} }
  }
  return { origin: location.origin, indexedDB: restored, failed };
}

/** The page script's source, for CDP's `Runtime.evaluate`. */
export const SESSION_IN_PAGE = String(sessionInPage);

/** The storage a `read` returned, as a session's `storage` (empty when there is none). */
export function storageOf(read) {
  const entry = { origin: read.origin, localStorage: read.localStorage ?? [],
    ...(read.sessionStorage?.length ? { sessionStorage: read.sessionStorage } : {}),
    ...(read.indexedDB?.length ? { indexedDB: read.indexedDB } : {}) };
  return entry.localStorage.length || entry.sessionStorage || entry.indexedDB ? [entry] : [];
}

/** Stay within `limit` by leaving out the bulkiest storage first: databases
 *  (largest first), then sessionStorage, then localStorage. Most sites keep
 *  their sign-in in cookies or a small store, which survive. `weigh` measures
 *  a candidate (default: what it costs in the vault). */
export function fitSession(saved, { limit = MAX_SESSION_BYTES, weigh = sessionBytes } = {}) {
  const omitted = [];
  const next = { ...saved, storage: saved.storage.map((s) => ({ ...s, indexedDB: [...(s.indexedDB ?? [])] })) };
  while (weigh(next) > limit) {
    const s = next.storage[0];
    if (!s) throw new Error('this site\'s cookies are too large to save');
    const dbs = s.indexedDB ?? [];
    if (dbs.length) {
      const largest = dbs.reduce((a, b) => JSON.stringify(b).length > JSON.stringify(a).length ? b : a);
      s.indexedDB = dbs.filter((db) => db !== largest);
      omitted.push(`IndexedDB "${largest.name}"`);
    } else if (s.sessionStorage?.length) { s.sessionStorage = []; omitted.push('sessionStorage'); }
    else { next.storage = []; omitted.push('localStorage'); }
  }
  for (const s of next.storage) if (!s.indexedDB?.length) delete s.indexedDB;
  return { saved: next, omitted };
}

/** Is there anything left to sign in with? Expired cookies are dropped on
 *  restore; a session with no live cookie and no storage has expired. */
export function sessionState(saved, domains, now = Date.now()) {
  const scoped = saved.cookies.filter((c) => cookieBelongs(c.domain, domains));
  const live = scoped.filter((c) => !(c.expires !== undefined && c.expires * 1000 <= now));
  return { live, expired: scoped.length - live.length, usable: live.length > 0 || saved.storage.length > 0 };
}

/** Run the page script in an isolated world of the page `call` drives (CDP). */
export async function inIsolatedWorld(call, domains, mode, origin, payload) {
  const frameId = (await call('Page.getFrameTree'))?.frameTree?.frame?.id;
  const contextId = frameId && (await call('Page.createIsolatedWorld', { frameId, worldName: 'karmax-session' }))?.executionContextId;
  if (!contextId) throw new Error('could not open an isolated world in the page');
  const result = await call('Runtime.evaluate', { returnByValue: true, awaitPromise: true, contextId,
    expression: `(${SESSION_IN_PAGE})(${JSON.stringify(domains)}, ${JSON.stringify(mode)}, ${JSON.stringify(origin ?? null)}, ${JSON.stringify(payload ?? null)}, ${MAX_SESSION_BYTES})` });
  const outcome = result?.result?.value;
  if (!outcome || typeof outcome !== 'object' || outcome.error) throw new Error(outcome?.error ?? result?.exceptionDetails?.text ?? 'the page did not answer');
  return outcome;
}

/**
 * Put a saved session into the browser `call` drives (CDP, on a page already on
 * one of `domains`) and reload the page. Cookies outside `domains` are never
 * set, even if the stored value holds them, and expired ones are dropped.
 * Saved IndexedDB databases replace the origin's own, which the browser closes
 * first so a page holding a connection cannot block the restore.
 */
export async function restoreWith(call, domains, saved, now = Date.now()) {
  const { live, expired } = sessionState(saved, domains, now);
  // Check the page before anything is set: a restore runs only on the site.
  const { origin } = await inIsolatedWorld(call, domains, 'probe');
  const storage = saved.storage.find((s) => s.origin === origin && originBelongs(s.origin, domains));
  let written = { indexedDB: [], failed: [] };
  if (storage) {
    if (storage.indexedDB?.length) await call('Storage.clearDataForOrigin', { origin: storage.origin, storageTypes: 'indexeddb' });
    written = await inIsolatedWorld(call, domains, 'write', storage.origin, storage);
  }
  if (live.length) {
    await call('Network.setCookies', { cookies: live.map((c) => ({
      name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      ...(c.expires !== undefined ? { expires: c.expires } : {}),
      // A host-only cookie is set by URL; naming its domain would widen it to subdomains.
      ...(c.domain.startsWith('.') ? { domain: c.domain } : { url: `https://${c.domain}${c.path.startsWith('/') ? c.path : '/'}` }),
    })) });
  }
  await call('Page.reload', {});
  const restoredStorage = !!storage && !written.skipped;
  return {
    cookies: live.length, expired,
    localStorage: restoredStorage && storage.localStorage.length > 0,
    sessionStorage: restoredStorage && (storage.sessionStorage?.length ?? 0) > 0,
    indexedDB: written.indexedDB ?? [],
    ...(written.failed?.length ? { failed: written.failed.map((f) => `IndexedDB "${f.name}" (${f.reason})`) } : {}),
  };
}

const SIGN_IN_PATH = /(^|[/._-])(log-?in|sign-?in|signin|servicelogin|auth|sso|session\/new)([/._?-]|$)/i;

/**
 * Did the site turn a restored session away? Judged after the reload from
 * what the browser holds now: most of the restored cookies gone (a site that
 * rejects a session clears it), or the page now on a sign-in page (or another
 * site) when it was not before. A heuristic: a site may also keep the cookies
 * and show a signed-out page, which only the agent can tell.
 */
export function rejectedAfterRestore({ restored, now, before, after, domains }) {
  const key = (c) => `${c.name}\0${String(c.domain).replace(/^\./, '')}\0${c.path}`;
  const present = new Set((now ?? []).filter((c) => c.value !== '').map(key));
  const gone = restored.filter((c) => !present.has(key(c)));
  if (restored.length && gone.length * 2 > restored.length) return `the site removed ${gone.length} of the ${restored.length} restored cookies`;
  let host = '', path = '';
  try { const url = new URL(after); host = url.hostname; path = url.pathname + url.search; } catch { return undefined; }
  if (host && !domains.some((d) => domainMatches(host, d))) return `the page went to ${host}`;
  let was = '';
  try { const url = new URL(before); was = url.pathname + url.search; } catch {}
  if (SIGN_IN_PATH.test(path) && !SIGN_IN_PATH.test(was)) return 'the page went to a sign-in page';
  return undefined;
}
