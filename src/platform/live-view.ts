import type { TaskView, ViewQueryOptions } from '../domain/types.js';
import { applyConversationPatch, type ConversationPatch, type ViewConversation } from '../domain/view-publication.js';
import { withTimeout } from '../util/timeout.js';

/**
 * A task run's live view, as the platform asks for it: without its
 * conversation. A query's answer is one gRPC message, at most 4 MB, and a
 * long-running task's conversation outgrows that (tavya-error
 * d12f284100afa330: the CEO task's 5.4 MB conversation made every stage move
 * and escalation fail). The store already holds the conversation: the run
 * names the publication that holds exactly its own (`conversationRef`), or
 * what its own adds to that publication (`conversationPatch`).
 * A workflow that predates the option answers with its conversation.
 */
export type LiveView = Omit<TaskView, 'messages' | 'transcripts'> & Partial<Pick<TaskView, 'messages' | 'transcripts'>>
  & { conversationPatch?: ConversationPatch };

export const LIVE_VIEW_QUERY: ViewQueryOptions = { conversation: false };

export function queryLiveView(handle: { query: (name: string, ...args: any[]) => Promise<unknown> }): Promise<LiveView> {
  return handle.query('view', LIVE_VIEW_QUERY) as Promise<LiveView>;
}

/** The Temporal server gave up on a query before a worker answered it
 * (DEADLINE_EXCEEDED, "query timed out before a worker could process it"):
 * it waits 30 s, while a run not in the worker's cache may take longer to
 * replay. The worker goes on loading the run, so asking again is answered. */
export function queryTimedOutOnServer(error: unknown): boolean {
  let cause: any = error;
  for (let depth = 0; cause && depth < 8; depth++, cause = cause.cause)
    if (cause.code === 4 || /query timed out|DEADLINE_EXCEEDED/i.test(String(cause.message ?? ''))) return true;
  return false;
}

/** A run's live view, waiting until `deadline` for a run that first replays
 * its whole history (one not in the worker's cache; a large one takes longer
 * than the server waits for one query: tavya-error 22d2103d3d140e3e). */
export async function queryLiveViewBy(handle: Parameters<typeof queryLiveView>[0], deadline: number,
  now: () => number = Date.now): Promise<LiveView> {
  for (;;) {
    const query = queryLiveView(handle);
    query.catch(() => undefined);
    try { return await withTimeout(query, Math.max(1, deadline - now())); } catch (error) {
      if (!queryTimedOutOnServer(error) || now() + 1_000 >= deadline) throw error;
    }
  }
}

/** A live view's exact conversation: its own, else the stored publication
 * it names, with what the run added since applied. None while that
 * publication is not stored: a newer one is saving or has replaced it. */
export async function liveConversation(view: LiveView,
  snapshot: (reference: string) => Promise<ViewConversation | undefined>): Promise<ViewConversation | undefined> {
  if (view.messages) return { messages: view.messages, ...(view.transcripts ? { transcripts: view.transcripts } : {}) };
  const base = view.conversationRef ?? view.conversationPatch?.base;
  const stored = base ? await snapshot(base) : undefined;
  if (!stored) return undefined;
  return view.conversationPatch ? applyConversationPatch(stored, view.conversationPatch) : stored;
}

/** Why a live read failed, in words: a gRPC limit names what was too large. */
export function liveViewFailure(cause: string): string {
  return /too large|larger than max|RESOURCE_EXHAUSTED/i.test(cause)
    ? `its live state is larger than the 4 MB a Temporal query may answer (${cause})`
    : cause;
}

/** A view without its conversation, for `Store.saveView`: a status-only view
 * updates the lifecycle and keeps the conversation the task holds. */
export function withoutConversation(view: LiveView): TaskView {
  const { messages: _messages, transcripts: _transcripts, conversationRef: _reference, conversationPatch: _patch, ...status } = view;
  return status as TaskView;
}
