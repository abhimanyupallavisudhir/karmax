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
}
