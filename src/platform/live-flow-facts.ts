import type { Store } from '../store/db.js';
import type { KarmaxEvent } from '../domain/types.js';
import { MAX_ASK_MINUTES, parseForm } from '../domain/message-forms.js';
import { ANSWER_WINDOW_MS, personDeviceUseKey, readDeviceUse, type LiveFlowFacts } from '../scheduling/live-flow.js';
import { taskRequests } from './task-asks.js';

/**
 * What tavya recorded of a task's live flow (src/scheduling/live-flow.ts), for
 * the quota planner (wiki features/quota-scheduling § Live flows): when a
 * signed-in person last answered one of its asks — a question or a form, as
 * its Status card reads them (Store.derivedAsks), or a request's card (its own
 * record's decider: taskRequests) — its time-limited asks, and its last use of
 * the person's browser or computer (the mark the hubs write). An agent or an
 * Authorizer answering is not a person answering; nothing an agent says is read.
 */
export async function liveFlowFacts(store: Store, taskId: string, nowMs = Date.now(),
  /** `requests: false`: not the requests' decisions (the inbox's floor reads only the asks and the device, inside its write). */
  opts: { requests?: boolean } = {}): Promise<LiveFlowFacts | undefined> {
  const since = nowMs - Math.max(ANSWER_WINDOW_MS, MAX_ASK_MINUTES * 60_000);
  const facts: LiveFlowFacts = {};
  const person = (by: unknown) => typeof by === 'string' && by.startsWith('user:');
  const answered = (at: number | undefined) => {
    if (at !== undefined && at >= since && at <= nowMs) facts.answeredAt = Math.max(facts.answeredAt ?? 0, at);
  };
  for (const ask of (await store.derivedAsks(taskId))?.asks ?? []) {
    const answeredAt = ask.done && person(ask.doneBy) && typeof ask.doneAt === 'number' ? ask.doneAt : undefined;
    answered(answeredAt);
    const minutes = ask.form ? parseForm(ask.form).form?.expiresInMinutes : undefined;
    // Asked for again (its built-in Resend): its limit counts from then (wiki features/time-limited-asks § Resend).
    const askedAt = Math.max(ask.createdAt, ask.resentAt ?? 0);
    if (minutes && askedAt >= since && !ask.withdrawn && !ask.replaced)
      (facts.timeLimited ??= []).push({ askedAt, minutes, ...(answeredAt !== undefined ? { answeredAt } : {}) });
  }
  const organizationId = opts.requests === false ? undefined : (await store.taskTree(taskId).catch(() => undefined))?.organizationId;
  if (organizationId && opts.requests !== false) for (const request of await taskRequests(store, organizationId, taskId, undefined, {}, { lean: true }).catch(() => []))
    if (request.state === 'done' && person(request.decidedBy)) answered(request.decidedAt);
  const device = readDeviceUse(await store.kvGet(personDeviceUseKey(taskId)));
  if (device) facts.device = device;
  return facts.answeredAt !== undefined || facts.timeLimited || facts.device ? facts : undefined;
}

/** A person answered or decided something of a task's (the events that can start a live flow): its quota plan may change now. */
export function personActed(event: Pick<KarmaxEvent, 'type' | 'payload'>): boolean {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (event.type === 'conversation.message') {
    const message = payload.message as { role?: unknown; author?: unknown } | undefined;
    return message?.role === 'user' && typeof message.author === 'string' && message.author.startsWith('user:');
  }
  return /\.approval-resolved$|^mcp\.elicitation-resolved$|^connection\.resolved$/.test(event.type);
}
