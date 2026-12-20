/**
 * What tavya keeps about a person's browser connections (wiki
 * features/browser-extension § Connection): their connects and drops, and the
 * tasks to wake when one comes back. Kv rows, one list per person.
 */
import type { Store } from '../store/db.js';
import { addBrowserEvents, boundBrowserEvents, type BrowserEvent } from '../domain/browser-connections.js';

type Kv = Pick<Store, 'kvGet' | 'kvCompareAndSet' | 'kvDelete' | 'kvEntries' | 'kvSet'>;

const EVENTS = (userId: string) => `person-browser:events:${userId}`;
const WAITING_PREFIX = (owner: string) => `person-browser:waiting:${owner}:`;
/** A task refused this long ago is no longer woken (it has moved on). */
export const WAITING_KEPT_MS = 24 * 3_600_000;

function parse(raw: string | undefined): BrowserEvent[] {
  if (!raw) return [];
  try { const list = JSON.parse(raw); return Array.isArray(list) ? list as BrowserEvent[] : []; } catch { return []; }
}

/** Add events to a person's history: one read and one compare-and-set, redone if another writer came first. */
export async function appendBrowserEvents(store: Kv, userId: string, events: readonly BrowserEvent[], now = Date.now()): Promise<void> {
  if (!events.length || await store.kvGet(`account-closed:${userId}`)) return;
  for (let attempt = 0; attempt < 20; attempt++) {
    const raw = await store.kvGet(EVENTS(userId));
    if (await store.kvCompareAndSet(EVENTS(userId), raw, JSON.stringify(addBrowserEvents(parse(raw), events, now)))) return;
    await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 20 * Math.min(attempt + 1, 5)));
  }
  throw new Error(`could not add to ${userId}’s browser history: it kept changing`);
}

/** A person's browser history, oldest first. */
export async function browserEvents(store: Pick<Store, 'kvGet'>, userId: string, now = Date.now()): Promise<BrowserEvent[]> {
  return boundBrowserEvents(parse(await store.kvGet(EVENTS(userId))), now);
}

/** Everything kept here about a person (account closure). */
export async function deleteBrowserConnectionData(store: Kv, userId: string): Promise<void> {
  await store.kvDelete(EVENTS(userId));
  for (const { key } of await store.kvEntries(WAITING_PREFIX(userId))) await store.kvDelete(key);
  // The one mechanism's rows of theirs too (wiki features/person-devices): every device kind, and the tasks waiting on them.
  await (await import('./person-devices.js')).deletePersonDeviceData(store, userId);
  for (const { key } of await store.kvEntries(GIVE_PREFIX(userId))) await store.kvDelete(key);
}

/**
 * A sign-in given from the extension (`handover-give`) carrying a `giveId`: its answer kept 10 minutes, so the same give
 * sent again after the socket dropped (its answer lost on the way) is answered as the first, never made twice. A resend
 * that arrives while the first is still being given (the extension waits up to 60 s for an answer) awaits that one:
 * {@link givesInFlight}, in this process. A resend that reaches the other app during a deploy drain is not seen by it;
 * the worst it does is give the sign-in a second time, which replaces the first (same site, same task).
 */
const GIVE_PREFIX = (userId: string) => `handover:give:${userId}:`;
const GIVE_KEEP_MS = 10 * 60_000;
const givesInFlight = new Map<string, Promise<unknown>>();
export function onceGiven<T>(store: Kv, userId: string, giveId: unknown, give: () => Promise<T>, now = Date.now()): Promise<T> {
  if (typeof giveId !== 'string' || !/^[\w-]{8,64}$/.test(giveId)) return give();
  const key = `${GIVE_PREFIX(userId)}${giveId}`;
  // Looked up and set before anything awaits: two calls in one tick cannot both miss it.
  const running = givesInFlight.get(key);
  if (running) return running as Promise<T>;
  const once = (async () => {
    for (const { key: old, value } of await store.kvEntries(GIVE_PREFIX(userId))) {
      try { if (now - (JSON.parse(value) as { at: number }).at > GIVE_KEEP_MS) await store.kvDelete(old); } catch { await store.kvDelete(old); }
    }
    const prior = await store.kvGet(key);
    if (prior) return (JSON.parse(prior) as { result: T }).result;
    const result = await give();
    await store.kvSet(key, JSON.stringify({ at: now, result }));
    return result;
  })().finally(() => { if (givesInFlight.get(key) === once) givesInFlight.delete(key); });
  givesInFlight.set(key, once);
  return once;
}
