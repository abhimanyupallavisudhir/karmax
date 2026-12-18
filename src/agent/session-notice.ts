import type { AgentActivity, Provider } from '../domain/types.js';
import { formatSize, SessionTooLarge, storedSession } from './session-store.js';

/** Why a session was not saved after a turn, and what that means for the
 * agent's memory (`sessionSaveNotice`). */
export class SessionSaveFailure extends Error {
  constructor(message: string, readonly details: {
    /** The session is over the host's limit (its size); otherwise the failure may pass. */
    tooLarge?: { bytes: number; limit: number };
    /** When the host last kept it, if ever. */
    backupAt?: number;
  }) { super(message); }

  static from(error: unknown, provider: Provider, session: string): SessionSaveFailure {
    if (error instanceof SessionSaveFailure) return error;
    const backupAt = storedSession(provider, session)?.savedAt;
    return new SessionSaveFailure(error instanceof Error ? error.message : String(error), {
      ...(error instanceof SessionTooLarge ? { tooLarge: { bytes: error.bytes, limit: error.limit } } : {}),
      ...(backupAt ? { backupAt } : {}),
    });
  }
}

const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * What the person reads when a turn's session was not saved: one line saying
 * whether the agent's memory is at risk, the rest in a tooltip. The session is
 * still in the computer the turn ran on, and the next turns continue it there;
 * only losing that computer's disk before a later save would cost anything.
 */
export function sessionSaveNotice(failure: SessionSaveFailure): Pick<AgentActivity, 'phase' | 'title' | 'detail' | 'compact' | 'suggest'> {
  const { tooLarge, backupAt } = failure.details;
  const lost = backupAt
    ? `If that computer were lost (its disk deleted, or the task moved to another computer), the agent would resume from its backup of ${when(backupAt)} and forget what came after.`
    : 'If that computer were lost (its disk deleted, or the task moved to another computer), the agent would start over from the conversation.';
  const kept = 'The agent’s session (what it remembers of this task) is on the computer it works on, and its next turns continue it there.';
  if (tooLarge) return {
    phase: backupAt ? 'completed' : 'failed',
    title: `Agent’s session not backed up: ${formatSize(tooLarge.bytes)}, over ${formatSize(tooLarge.limit)}`,
    detail: `${kept} ${lost} Long-running keeps it small: the agent works from its working memory and starts fresh sessions.`,
    compact: true,
    suggest: 'long-running',
  };
  return {
    phase: backupAt ? 'completed' : 'failed',
    title: backupAt ? 'Agent’s session not backed up this turn' : 'Agent’s session not backed up yet',
    detail: `${kept} ${lost} tavya tries again after its next turn. Cause: ${failure.message}`,
    compact: true,
  };
}
