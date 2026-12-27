import type { Store } from '../store/db.js';
import type { ServiceConnection } from './service-connections.js';
import type { Via } from '../platform/sub-task-asks.js';
import { normalizeSharing, type PersonalSharing } from '../domain/personal-items.js';

/** Where each app connection (and request for one) is kept. */
export const CONNECTION_PREFIX = 'service-connection:';
/** A request still waiting on a person: before sign-in, or during it. */
export const OPEN_CONNECTION: ServiceConnection['status'][] = ['requested', 'connecting'];
/** A task's card for an app: its request, open or with a sign-in that did not
 * finish (`expired`). A task has at most one per app (admin_docs #6): asking
 * again refreshes it, and an account the task can use closes it. */
export const CONNECTION_CARD: ServiceConnection['status'][] = [...OPEN_CONNECTION, 'expired'];

/** An account connected before personal sharing (wiki features/personal-items
 * § App connections) keeps how it worked: only tasks of projects it was shared
 * with, and requests its owner answered with it, use it; nobody else's task
 * sees it; its owner's own tasks ask. */
export const LEGACY_ACCOUNT_SHARING: PersonalSharing = Object.freeze({ visibility: 'private', ownTasks: 'ask', decides: 'me' }) as PersonalSharing;
/** A person's account's sharing, completed. */
export function accountSharing(c: Pick<ServiceConnection, 'sharing'>): PersonalSharing {
  return normalizeSharing(c.sharing ?? LEGACY_ACCOUNT_SHARING);
}

/** Why a sign-in came back without an account, in plain words: the OAuth
 * `error` (and its description) the provider returned to the callback. */
export function signInError(error: string, description?: string): string {
  if (error === 'access_denied') return 'Access was declined on the sign-in page.';
  const said = (description || error).replace(/\s+/g, ' ').trim().slice(0, 300);
  return `The sign-in page said: ${said}`;
}

/** Does this connection hold its task's Do loop: an open request someone is
 * asked to answer, or an outcome its agent has not been told yet. An ignored
 * request asks nobody, so it holds nothing: the task goes on to its own ask
 * (LVPM #8 sat at "Connect the requested app" for days, its agent's reply
 * routed to no one). It stays decidable, and an answer still resumes the task. */
export function connectionHoldsTask(c: Pick<ServiceConnection, 'status' | 'dismissed' | 'notifiedAt'>): boolean {
  return OPEN_CONNECTION.includes(c.status) ? !c.dismissed : !c.notifiedAt;
}

/** Ignore every open connection request of a task, as a person's Ignore does
 * one (`ServiceConnections.dismiss`): the task settled, so no sign-in can reach
 * it. Kept apart from `ServiceConnections` so the store can call it. */
export async function ignoreTaskConnectionRequests(
  store: Pick<Store, 'transaction' | 'kvEntries' | 'kvSet' | 'appendEvent'>, taskId: string, by: string,
): Promise<ServiceConnection[]> {
  return store.transaction(async () => {
    const ignored: ServiceConnection[] = [];
    for (const { value } of (await store.kvEntries(CONNECTION_PREFIX))) {
      let c: ServiceConnection;
      try { c = JSON.parse(value); } catch { continue; }
      if (c.taskId !== taskId || !OPEN_CONNECTION.includes(c.status) || c.dismissed) continue;
      c.updatedAt = Date.now();
      c.dismissed = { by, at: c.updatedAt };
      (await store.kvSet(CONNECTION_PREFIX + c.id, JSON.stringify(c)));
      (await store.appendEvent({ taskId, type: 'connection.dismissed', ts: c.updatedAt, payload: { requestId: c.id } }));
      ignored.push(c);
    }
    return ignored;
  });
}

/**
 * The task that asked for an app takes the request back (withdraw_ask): it
 * asks nobody any more, and asking for the app again makes a new card. Not
 * while someone is signing in to it (`connecting`): that sign-in is theirs.
 */
export async function withdrawConnectionRequest(
  store: Pick<Store, 'transaction' | 'kvGet' | 'kvSet' | 'appendEvent' | 'lock'>, id: string, by: string, reason: string,
): Promise<ServiceConnection | undefined> {
  return store.transaction(async () => {
    await store.lock(`kv:${CONNECTION_PREFIX}${id}`);
    const raw = await store.kvGet(CONNECTION_PREFIX + id);
    if (!raw) return undefined;
    const c = JSON.parse(raw) as ServiceConnection;
    // Also while someone is signing in: the task no longer needs it, so their sign-in ends (finishMcp says why).
    if (c.status !== 'requested' && c.status !== 'connecting') return c;
    const at = Date.now();
    // Told already: the reconcile sweep resumes a task only for a decision it has not heard.
    Object.assign(c, { status: 'withdrawn', withdrawn: { by, at, reason }, updatedAt: at, notifiedAt: at });
    await store.kvSet(CONNECTION_PREFIX + c.id, JSON.stringify(c));
    if (c.taskId) await store.appendEvent({ taskId: c.taskId, type: 'connection.resolved', ts: at, payload: { requestId: c.id, action: 'withdraw', reason } });
    return c;
  });
}

/** A task's open connection requests that came through `taskId` (its parent, sub-task-asks.ts). */
export async function connectionRequestsVia(
  store: Pick<Store, 'kvEntries'>, requesterId: string, taskId: string,
): Promise<ServiceConnection[]> {
  const asking: ServiceConnection[] = [];
  for (const { value } of (await store.kvEntries(CONNECTION_PREFIX))) {
    let c: ServiceConnection;
    try { c = JSON.parse(value); } catch { continue; }
    if (c.taskId === requesterId && OPEN_CONNECTION.includes(c.status) && c.via?.taskId === taskId) asking.push(c);
  }
  return asking;
}

/** Address a sub-task's connection request to the people its parent named,
 * with its note: announced again, now to them. */
export async function passOnConnectionRequest(
  store: Pick<Store, 'transaction' | 'kvGet' | 'kvSet' | 'appendEvent'>, id: string, audience: string[], via: Via,
): Promise<ServiceConnection | undefined> {
  return store.transaction(async () => {
    const raw = await store.kvGet(CONNECTION_PREFIX + id);
    const c: ServiceConnection | undefined = raw ? JSON.parse(raw) : undefined;
    if (!c?.taskId || !OPEN_CONNECTION.includes(c.status)) return undefined;
    c.updatedAt = via.at;
    // The owners of the people's accounts it asks for stay asked: only they decide those.
    const owners: string[] = [];
    for (const id of c.offers ?? []) {
      try { const owner = (JSON.parse((await store.kvGet(CONNECTION_PREFIX + id)) ?? '{}') as ServiceConnection).ownerId; if (owner) owners.push(`user:${owner}`); }
      catch { /* gone: not asked */ }
    }
    audience = [...new Set([...owners, ...audience])];
    c.audience = audience;
    c.via = via;
    delete c.dismissed;
    (await store.kvSet(CONNECTION_PREFIX + c.id, JSON.stringify(c)));
    (await store.appendEvent({ taskId: c.taskId, type: 'connection.requested', ts: c.updatedAt,
      payload: { requestId: c.id, connectionId: c.id, toolkit: c.toolkit, ...(c.why ? { why: c.why } : {}), audience, via } }));
    return c;
  });
}
