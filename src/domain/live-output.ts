// What an agent showed people while it worked, and when it must stay
// (pramana#231). Its streamed text — a draft, `agent.output` from the
// assistant, one row per agent — is replaced by its next publication and
// deleted when the task ends. When its turn ends without the message that
// completes it, the draft is kept as an interrupted message
// (Store.settleLiveOutput). Pure, so the rules are tested without a database.

/** One publication of an agent's streamed text (what onEmit records). */
export interface LiveDraft {
  text?: unknown;
  source?: unknown;
  role?: unknown;
  participant?: unknown;
  turnId?: unknown;
  attempt?: unknown;
  workflowRunId?: unknown;
}

/** Who said it: the participant of a shared conversation (Agent 1 and the
 * main agent share the role `do`), else the role, as the console keys it. */
export function liveSpeaker(payload: { participant?: unknown; role?: unknown }): string {
  return String(payload.participant ?? payload.role ?? '');
}

/** The drafts a turn's start or end settles: when an attempt starts, its
 * agent's drafts of every other turn and attempt; when one fails or is
 * stopped, all of its agent's. A completed turn settles nothing: its answer is
 * its result, and a draft it carried goes with its next publication. */
export function settlesLiveOutput(ev: { type: string; payload: unknown }):
  { speaker: string; which: (draft: LiveDraft) => boolean } | undefined {
  if (ev.type !== 'agent.activity') return undefined;
  const turn = ev.payload as { id?: unknown; kind?: unknown; phase?: unknown; turnId?: unknown; attempt?: unknown; role?: unknown; participant?: unknown };
  if (turn?.id !== 'turn' || turn.kind !== 'turn') return undefined;
  const speaker = liveSpeaker(turn);
  if (turn.phase === 'started') return { speaker, which: (draft) => !sameAttempt(draft, turn) };
  if (turn.phase === 'failed' || turn.phase === 'stopped') return { speaker, which: () => true };
  return undefined;
}

function sameAttempt(a: { turnId?: unknown; attempt?: unknown }, b: { turnId?: unknown; attempt?: unknown }): boolean {
  return a.turnId === b.turnId && String(a.attempt) === String(b.attempt);
}

/**
 * The interrupted message `draft` becomes, given what its own turn and
 * attempt recorded (`activities`: their turn markers and messages), or
 * undefined when it is carried or cannot be placed:
 * - the attempt completed: its answer is the turn's result;
 * - a completed message of the same turn and attempt holds its whole text
 *   (a message completes as the draft it streamed, or with more after it);
 * - it names no turn and attempt (written before drafts did): nothing could
 *   tell whether it was carried, so it is left as before.
 */
export function unsettledDraft(draft: LiveDraft, activities: readonly Record<string, unknown>[]): Record<string, unknown> | undefined {
  const text = typeof draft.text === 'string' ? draft.text : '';
  if (!text.trim() || typeof draft.turnId !== 'string' || draft.attempt == null) return undefined;
  const mine = activities.filter((activity) => sameAttempt(activity, draft));
  if (mine.some((activity) => activity.id === 'turn' && activity.kind === 'turn' && activity.phase === 'completed')) return undefined;
  const shown = text.trimEnd();
  if (mine.some((activity) => activity.kind === 'message' && activity.phase === 'completed' && !activity.bySubagent
    && typeof activity.title === 'string' && activity.title.includes(shown))) return undefined;
  return {
    kind: 'message', phase: 'completed', interrupted: true, title: text,
    role: draft.role,
    ...(draft.participant != null ? { participant: draft.participant } : {}),
    turnId: draft.turnId, attempt: draft.attempt,
    ...(draft.workflowRunId != null ? { workflowRunId: draft.workflowRunId } : {}),
  };
}
