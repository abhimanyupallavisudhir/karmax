/**
 * Authorizer first (wiki features/authorizer-first): while
 * an Authorizer decides a request, the people also asked are not told. Their
 * For you row and its notifications wait up to AUTHORIZER_HOLD_MS. The wait
 * ends early when the Authorizer decides (the row goes), defers or fails
 * (people are told at once).
 *
 * The hold is decided once, where the request is raised. The raise event says
 * whether it asks an Authorizer, and how urgent it is. A critical request is
 * never held. A raise of the same request that asks no Authorizer (it was
 * passed on to people, or raised again as critical) ends the hold.
 */

/** How long people wait for the Authorizer before they are told. */
export const AUTHORIZER_HOLD_MS = 5 * 60_000;

/** The events that end a request's hold before its time: the Authorizer left it to people
 * (`avatar.decision-missing`, its defer included) or could not be called in. */
export const HOLD_RELEASE_TYPES = ['avatar.decision-missing', 'avatar.decision-called'];

/** Where a request's hold is kept: deleted with its task (Store.deleteProjectTasks). */
export const requestHoldPrefix = (taskId: string) => `request-hold:${taskId}:`;
export const requestHoldKey = (taskId: string, requestId: string) => `${requestHoldPrefix(taskId)}${requestId}`;

/** A request's hold, as the inbox projector records it. */
export interface RequestHold {
  /** When the request was raised: the hold's start. */
  at: number;
  /** When people are told unless the Authorizer has decided. */
  until: number;
  /** Ended early: people were told then. */
  released?: { at: number; reason: HoldRelease };
}

/** Why a hold ended early. */
export type HoldRelease = 'escalated' | 'undecided' | 'failed' | 'people';

/** Whether a raise asks an Authorizer: its payload names one (by id, in its
 * audience, or in the route its task's Authorizer field chose). */
export function asksAnAuthorizer(payload: Record<string, unknown>): boolean {
  const avatarSelector = (entry: unknown) => String(entry).startsWith('avatar:');
  const route = payload.authorizerRoute as { asked?: unknown; auto?: unknown } | undefined;
  return Boolean(payload.avatar)
    || (Array.isArray(payload.avatarRecipients) && payload.avatarRecipients.length > 0)
    || (Array.isArray(payload.audience) && payload.audience.some(avatarSelector))
    || (!!route && !route.auto && Array.isArray(route.asked) && route.asked.some(avatarSelector));
}

/** Whether a raise is held for its Authorizer: it asks one, and is not critical. */
export function heldForAuthorizer(payload: Record<string, unknown>): boolean {
  return payload.urgency !== 'critical' && asksAnAuthorizer(payload);
}

/** Why an early end, from its event; undefined when the event ends no hold. */
export function holdRelease(type: string, payload: Record<string, unknown>): { requestId: string; reason: HoldRelease } | undefined {
  if (type === 'avatar.decision-called') {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    return requestId && payload.error ? { requestId, reason: 'failed' } : undefined;
  }
  if (type === 'avatar.decision-missing') {
    const subject = payload.subject as { id?: unknown } | undefined;
    const requestId = typeof subject?.id === 'string' ? subject.id : '';
    if (!requestId) return undefined;
    return { requestId, reason: payload.deferred ? 'escalated' : payload.error && payload.ended === 'failed' ? 'failed' : 'undecided' };
  }
  return undefined;
}

/** The hold still keeping people from being told, at `now`. */
export function activeHold(hold: RequestHold | undefined, now = Date.now()): RequestHold | undefined {
  return hold && !hold.released && hold.until > now ? hold : undefined;
}

export function readRequestHold(raw: string | undefined | null): RequestHold | undefined {
  if (!raw) return undefined;
  try {
    const hold = JSON.parse(raw) as RequestHold;
    return typeof hold?.until === 'number' && typeof hold.at === 'number' ? hold : undefined;
  } catch { return undefined; }
}
