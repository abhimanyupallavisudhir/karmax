import type { TaskView, ViewQueryOptions } from '../domain/types.js';

/**
 * A task run's live view, as the platform asks for it: without its
 * conversation. A query's answer is one gRPC message, at most 4 MB, and a
 * long-running task's conversation outgrows that (tavya-error
 * d12f284100afa330: the CEO task's 5.4 MB conversation made every stage move
 * and escalation fail). The store already holds the conversation: the run
 * names the publication that holds exactly its own (`conversationRef`).
 * A workflow that predates the option answers with its conversation.
 */
export type LiveView = Omit<TaskView, 'messages' | 'transcripts'> & Partial<Pick<TaskView, 'messages' | 'transcripts'>>;

export const LIVE_VIEW_QUERY: ViewQueryOptions = { conversation: false };

export function queryLiveView(handle: { query: (name: string, ...args: any[]) => Promise<unknown> }): Promise<LiveView> {
  return handle.query('view', LIVE_VIEW_QUERY) as Promise<LiveView>;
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
  const { messages: _messages, transcripts: _transcripts, conversationRef: _reference, ...status } = view;
  return status as TaskView;
}
