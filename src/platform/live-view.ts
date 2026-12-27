import type { TaskView, ViewQueryOptions } from '../domain/types.js';
import { applyConversationPatch, type ConversationPatch, type ViewConversation } from '../domain/view-publication.js';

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
