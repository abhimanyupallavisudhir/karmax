/**
 * Browsing relays (wiki features/browsing-relay): what tavya keeps about a
 * person's relay — who it serves (its sharing, a personal item's), approvals
 * for other people's tasks, the organization's switch, and the owner's log of
 * which task reached which host. The live connections are the gateway's
 * (src/gateway/relay-hub.ts); the LAN exceptions and limits are the relay's own
 * (never stored here: nobody with access to tavya can open a person's network).
 */
import { randomUUID } from 'node:crypto';
import type { Store } from '../store/db.js';
import { DEFAULT_SHARING, normalizeSharing, widensSharing, type PersonalSharing } from '../domain/personal-items.js';
import { addRelayEvents, boundRelayEvents, RELAY_LOG_DAYS, RELAY_LOG_LIMIT, type RelayBinding, type RelayDropCause, type RelayEvent, type RelayLogEntry } from '../domain/browsing-relay.js';
import { ValidationError } from './errors.js';

type Kv = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvEntries'>;

const SETTINGS = (userId: string) => `relay:settings:${userId}`;
const ORG_OFF = (organizationId: string) => `relay:org-off:${organizationId}`;
const GRANT = (taskId: string) => `relay:grant:${taskId}`;
export const RELAY_REQUEST_PREFIX = 'relay:request:';
const LOG = (owner: string) => `relay:log:${owner}:`;

export interface RelaySettings { sharing: PersonalSharing }

/** The relay's place on its owner's table (one per person; wiki features/autonomy § Personal items). */
export const RELAY_PLACE = { kind: 'item', key: 'relay' } as const;

async function tablesOf(store: object) {
  const { autonomyFor } = await import('./autonomy/index.js');
  return autonomyFor(store as Store).deps.tables;
}

/** A person's relay settings (the defaults until they change them: visible in
 * their organizations, their own tasks use it, they decide the rest). Its old
 * `ownTasks` / `decides` are what their table says at the relay. */
export async function relaySettings(store: Pick<Store, 'kvGet'>, userId: string): Promise<RelaySettings> {
  const { legacySharing } = await import('./autonomy/items.js');
  let stored: PersonalSharing = { ...DEFAULT_SHARING };
  try {
    const raw = await store.kvGet(SETTINGS(userId));
    if (raw) stored = normalizeSharing(JSON.parse(raw).sharing);
  } catch { /* unreadable: the defaults */ }
  const table = await (await tablesOf(store)).get({ kind: 'user', id: userId });
  return { sharing: legacySharing(table, RELAY_PLACE, 'read', stored) };
}

/** Change who a relay serves. Widening (more tasks, without asking) needs the
 * person themself; an agent acting for them may only narrow (its old fields: their table's, logged as it). */
export async function saveRelaySharing(store: Pick<Store, 'kvGet' | 'kvSet'>, userId: string, patch: unknown, opts: { person: boolean; by?: string }): Promise<RelaySettings> {
  const { applyLegacySharing, storedSharing } = await import('./autonomy/items.js');
  const prior = (await relaySettings(store, userId)).sharing;
  const next = normalizeSharing(patch, prior);
  const widens = widensSharing(prior, next);
  if (widens && !opts.person) throw new ValidationError(`Only you can ${widens}: an agent acting for you may only narrow who your relay serves.`);
  await applyLegacySharing(await tablesOf(store), userId, RELAY_PLACE, 'read', patch,
    { by: opts.by ?? `user:${userId}`, mayLoosen: opts.person, label: 'Browsing relay' });
  await store.kvSet(SETTINGS(userId), JSON.stringify({ sharing: storedSharing(next) }));
  return relaySettings(store, userId);
}

/** Whether an organization lets its members' computers carry its tasks' browsing (on unless an admin turned it off). */
export async function organizationAllowsRelays(store: Pick<Store, 'kvGet'>, organizationId: string): Promise<boolean> {
  return !(await store.kvGet(ORG_OFF(organizationId)));
}

export async function setOrganizationRelays(store: Pick<Store, 'kvSet' | 'kvDelete'>, organizationId: string, allowed: boolean): Promise<void> {
  if (allowed) await store.kvDelete(ORG_OFF(organizationId));
  else await store.kvSet(ORG_OFF(organizationId), '1');
}

// ── approvals for another person's task ──

export interface RelayGrant { owner: string; by: string; at: number; requestId?: string }

export async function relayGrant(store: Pick<Store, 'kvGet'>, taskId: string): Promise<RelayGrant | undefined> {
  try { const raw = await store.kvGet(GRANT(taskId)); return raw ? JSON.parse(raw) as RelayGrant : undefined; } catch { return undefined; }
}

export interface RelayRequest {
  id: string;
  /** `online`: the relay is allowed but offline, and the task asks its owner to
   * turn it on ("Turn on browsing through your computer"); it ticks itself
   * when that relay comes online (settleOnlineAsks). Absent: an approval. */
  want?: 'online';
  taskId: string;
  projectId: string;
  organizationId: string;
  /** Whose relay it asks for. */
  owner: string;
  /** The person the asking task acts for. */
  requester?: string;
  why?: string;
  status: 'pending' | 'allowed' | 'denied' | 'withdrawn';
  dismissed?: boolean;
  createdAt: number;
  updatedAt: number;
  resolution?: { action: 'task' | 'always' | 'deny' | 'online'; by: string; at: number };
  /** Taken back by the asking task (withdraw_ask). */
  withdrawn?: { by: string; reason: string };
}

export async function relayRequest(store: Pick<Store, 'kvGet'>, id: string): Promise<RelayRequest | undefined> {
  try { const raw = await store.kvGet(RELAY_REQUEST_PREFIX + id); return raw ? JSON.parse(raw) as RelayRequest : undefined; } catch { return undefined; }
}

export async function relayRequests(store: Pick<Store, 'kvEntries'>, filter: { taskId?: string; owner?: string } = {}): Promise<RelayRequest[]> {
  const out: RelayRequest[] = [];
  for (const { value } of await store.kvEntries(RELAY_REQUEST_PREFIX)) {
    try {
      const request = JSON.parse(value) as RelayRequest;
      if ((filter.taskId && request.taskId !== filter.taskId) || (filter.owner && request.owner !== filter.owner)) continue;
      out.push(request);
    } catch { /* skip */ }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** A pending request of this task for this owner's relay (of the same kind: an approval, or a turn-on ask), or a new one. */
export async function openRelayRequest(store: Kv, args: Omit<RelayRequest, 'id' | 'status' | 'createdAt' | 'updatedAt'>): Promise<{ request: RelayRequest; created: boolean }> {
  const existing = (await relayRequests(store, { taskId: args.taskId }))
    .find((r) => r.owner === args.owner && r.status === 'pending' && r.want === args.want);
  if (existing) return { request: existing, created: false };
  const now = Date.now();
  const request: RelayRequest = { ...args, id: `rrq_${randomUUID().replace(/-/g, '').slice(0, 20)}`, status: 'pending', createdAt: now, updatedAt: now };
  await store.kvSet(RELAY_REQUEST_PREFIX + request.id, JSON.stringify(request));
  return { request, created: true };
}

/** The asking task takes its request back (withdraw_ask): closed, never granted. A decided one stays as it is. */
export async function withdrawRelayRequest(store: Kv, id: string, by: string, reason: string): Promise<RelayRequest | undefined> {
  const request = await relayRequest(store, id);
  if (!request || request.status !== 'pending') return undefined;
  const next: RelayRequest = { ...request, status: 'withdrawn', updatedAt: Date.now(), withdrawn: { by, reason } };
  await store.kvSet(RELAY_REQUEST_PREFIX + id, JSON.stringify(next));
  return next;
}

/** Record an owner's answer (the caller has checked they may give it). */
export async function resolveRelayRequest(store: Kv, request: RelayRequest, action: 'task' | 'always' | 'deny' | 'dismiss', by: string): Promise<RelayRequest> {
  const now = Date.now();
  if (action === 'dismiss') {
    const next = { ...request, dismissed: true, updatedAt: now };
    await store.kvSet(RELAY_REQUEST_PREFIX + request.id, JSON.stringify(next));
    return next;
  }
  const next: RelayRequest = { ...request, status: action === 'deny' ? 'denied' : 'allowed', updatedAt: now, resolution: { action, by, at: now } };
  await store.kvSet(RELAY_REQUEST_PREFIX + request.id, JSON.stringify(next));
  if (action !== 'deny') await store.kvSet(GRANT(request.taskId), JSON.stringify({ owner: request.owner, by, at: now, requestId: request.id } satisfies RelayGrant));
  return next;
}

// ── asks to turn a relay on (wiki features/browsing-relay § Asking for it) ──

/** The turn-on asks a task waits on: pending, not put aside. */
export async function pendingOnlineAsks(store: Pick<Store, 'kvEntries'>, taskId: string): Promise<RelayRequest[]> {
  return (await relayRequests(store, { taskId })).filter((r) => r.want === 'online' && r.status === 'pending' && !r.dismissed);
}

/** The owner's relay came online: every turn-on ask for it is answered (by them), ignored ones too. */
export async function settleOnlineAsks(store: Kv, owner: string, now = Date.now()): Promise<RelayRequest[]> {
  const settled: RelayRequest[] = [];
  for (const request of await relayRequests(store, { owner })) {
    if (request.want !== 'online' || request.status !== 'pending') continue;
    const next: RelayRequest = { ...request, status: 'allowed', updatedAt: now, resolution: { action: 'online', by: owner, at: now } };
    await store.kvSet(RELAY_REQUEST_PREFIX + request.id, JSON.stringify(next));
    settled.push(next);
  }
  return settled;
}

/** When a relay dropped, and which tasks were told (so they hear when it is back). */
export interface RelayDrop { at: number; cause: RelayDropCause; label?: string; tasks: string[] }
const DROPPED = (owner: string) => `relay:dropped:${owner}`;

export async function relayDrop(store: Pick<Store, 'kvGet'>, owner: string): Promise<RelayDrop | undefined> {
  try { const raw = await store.kvGet(DROPPED(owner)); return raw ? JSON.parse(raw) as RelayDrop : undefined; } catch { return undefined; }
}
export async function saveRelayDrop(store: Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete'>, owner: string, drop: RelayDrop | undefined): Promise<void> {
  if (!drop) return store.kvDelete(DROPPED(owner));
  // A closed account keeps nothing (a drop timer can fire after its erasure purged the rest).
  if (await accountClosed(store, owner)) return;
  await store.kvSet(DROPPED(owner), JSON.stringify(drop));
  if (await accountClosed(store, owner)) await store.kvDelete(DROPPED(owner));
}

// ── which computer each task's browsing goes through (sticky) ──

const BOUND_PREFIX = 'relay:bound:';

export async function relayBinding(store: Pick<Store, 'kvGet'>, taskId: string): Promise<RelayBinding | undefined> {
  try { const raw = await store.kvGet(BOUND_PREFIX + taskId); return raw ? JSON.parse(raw) as RelayBinding : undefined; } catch { return undefined; }
}
export async function saveRelayBinding(store: Pick<Store, 'kvSet' | 'kvDelete'>, taskId: string, binding: RelayBinding | undefined): Promise<void> {
  if (binding) await store.kvSet(BOUND_PREFIX + taskId, JSON.stringify(binding)); else await store.kvDelete(BOUND_PREFIX + taskId);
}
/** Every task bound to one of this owner's computers. */
export async function relayBindings(store: Pick<Store, 'kvEntries'>, owner: string): Promise<Array<{ taskId: string; binding: RelayBinding }>> {
  const out: Array<{ taskId: string; binding: RelayBinding }> = [];
  for (const { key, value } of await store.kvEntries(BOUND_PREFIX)) {
    try { const binding = JSON.parse(value) as RelayBinding; if (binding.owner === owner) out.push({ taskId: key.slice(BOUND_PREFIX.length), binding }); }
    catch { /* skip */ }
  }
  return out;
}

/** The tasks whose browsing went through this owner's relay since `since` (from the owner's log). */
export async function relayLogTasks(store: Pick<Store, 'kvEntries'>, owner: string, since: number): Promise<string[]> {
  return [...new Set((await relayLogEntries(store, owner)).filter(({ entry }) => entry.last >= since).map(({ entry }) => entry.taskId))];
}

// ── the owner's log ──

export interface RelayLogDelta extends RelayLogEntry { owner: string }

const LOG_KEY = (row: { owner: string; taskId: string; host: string }) => `${LOG(row.owner)}${row.taskId}:${row.host}`;

/** Add a batch of rows (one per owner, task and host) to the owners' logs, and drop rows past the limits. */
export async function flushRelayLog(store: Kv, rows: RelayLogDelta[], now = Date.now()): Promise<void> {
  const owners = new Set<string>();
  for (const row of rows) {
    owners.add(row.owner);
    const key = LOG_KEY(row);
    let prior: RelayLogEntry | undefined;
    try { const raw = await store.kvGet(key); prior = raw ? JSON.parse(raw) : undefined; } catch { /* replace it */ }
    const { owner: _owner, ...entry } = row;
    const merged: RelayLogEntry = prior ? { ...prior, connections: prior.connections + entry.connections, bytes: prior.bytes + entry.bytes,
      refused: (prior.refused ?? 0) + (entry.refused ?? 0), first: Math.min(prior.first, entry.first), last: Math.max(prior.last, entry.last) } : entry;
    if (!merged.refused) delete merged.refused;
    await store.kvSet(key, JSON.stringify(merged));
  }
  for (const owner of owners) {
    const entries = await relayLogEntries(store, owner);
    const cutoff = now - RELAY_LOG_DAYS * 86_400_000;
    for (const [index, { key, entry }] of entries.entries())
      if (index >= RELAY_LOG_LIMIT || entry.last < cutoff) await store.kvDelete(key);
  }
}

async function relayLogEntries(store: Pick<Store, 'kvEntries'>, owner: string): Promise<Array<{ key: string; entry: RelayLogEntry }>> {
  const out: Array<{ key: string; entry: RelayLogEntry }> = [];
  for (const { key, value } of await store.kvEntries(LOG(owner))) {
    try { out.push({ key, entry: JSON.parse(value) as RelayLogEntry }); } catch { /* skip */ }
  }
  return out.sort((a, b) => b.entry.last - a.entry.last);
}

/** The owner's log, newest first. */
export async function relayLog(store: Pick<Store, 'kvEntries'>, owner: string, limit = 200): Promise<RelayLogEntry[]> {
  return (await relayLogEntries(store, owner)).slice(0, limit).map(({ entry }) => entry);
}

// ── the person's relay history (connects and closes) ──

const EVENTS_PREFIX = 'relay:events:';
const EVENTS = (owner: string) => `${EVENTS_PREFIX}${owner}`;

function parseEvents(raw: string | undefined): RelayEvent[] {
  if (!raw) return [];
  try { const list = JSON.parse(raw); return Array.isArray(list) ? list as RelayEvent[] : []; } catch { return []; }
}

/**
 * Add events to a person's relay history: one row per person (a JSON list,
 * at most RELAY_EVENTS_LIMIT short entries), so an append is one read and one
 * compare-and-set, and the bound is applied on every write. A concurrent
 * writer (an old process still closing while the new one starts) makes the
 * compare fail, and the append is redone on what it wrote.
 */
export async function appendRelayEvents(store: Pick<Store, 'kvGet' | 'kvCompareAndSet' | 'kvDelete'>, owner: string, events: readonly RelayEvent[], now = Date.now()): Promise<void> {
  if (!events.length || await accountClosed(store, owner)) return;
  for (let attempt = 0; attempt < 20; attempt++) {
    const raw = await store.kvGet(EVENTS(owner));
    const next = JSON.stringify(addRelayEvents(parseEvents(raw), events, now));
    if (await store.kvCompareAndSet(EVENTS(owner), raw, next)) {
      // Closed while this was written (after the check above, before the erasure's purge read the row): never leave it behind.
      if (await accountClosed(store, owner)) await store.kvDelete(EVENTS(owner));
      return;
    }
    // Someone else wrote first: a short random wait, so racing writers stop meeting each other.
    await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 20 * Math.min(attempt + 1, 5)));
  }
  throw new Error(`could not add to ${owner}’s relay history: it kept changing`);
}

/** The person closed their tavya account (the erasure's fence, set before it purges): nothing more is kept about their relay. */
export async function accountClosed(store: Pick<Store, 'kvGet'>, owner: string): Promise<boolean> {
  return !!(await store.kvGet(`account-closed:${owner}`));
}

/** A person's relay history, oldest first (within the limits). */
export async function relayEvents(store: Pick<Store, 'kvGet'>, owner: string, now = Date.now()): Promise<RelayEvent[]> {
  return boundRelayEvents(parseEvents(await store.kvGet(EVENTS(owner))), now);
}

/** Every person's latest relay event (what a starting hub reads to find relays a restart left behind). */
export async function latestRelayEvents(store: Pick<Store, 'kvEntries'>): Promise<Array<{ owner: string; event: RelayEvent }>> {
  const out: Array<{ owner: string; event: RelayEvent }> = [];
  for (const { key, value } of await store.kvEntries(EVENTS_PREFIX)) {
    const last = parseEvents(value).at(-1);
    if (last) out.push({ owner: key.slice(EVENTS_PREFIX.length), event: last });
  }
  return out;
}

/** Everything tavya keeps about a person's relay (account closure, data export). */
export async function relayData(store: Pick<Store, 'kvEntries' | 'kvGet'>, userId: string) {
  return { settings: await relaySettings(store, userId), log: await relayLog(store, userId, RELAY_LOG_LIMIT), history: await relayEvents(store, userId),
    requests: (await relayRequests(store, { owner: userId })).map(({ id, taskId, status, createdAt }) => ({ id, taskId, status, createdAt })) };
}

export async function deleteRelayData(store: Kv, userId: string): Promise<void> {
  await store.kvDelete(SETTINGS(userId));
  for (const { key } of await store.kvEntries(LOG(userId))) await store.kvDelete(key);
  for (const request of await relayRequests(store, { owner: userId })) await store.kvDelete(RELAY_REQUEST_PREFIX + request.id);
  await store.kvDelete(DROPPED(userId));
  await store.kvDelete(EVENTS(userId));
  for (const { taskId } of await relayBindings(store, userId)) await store.kvDelete(BOUND_PREFIX + taskId);
}
