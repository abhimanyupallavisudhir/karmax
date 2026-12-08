/** What a request's card shows of the authorized agent called in to decide it (the GET
 * routes' `avatarDecision`, src/platform/avatar-decisions.ts; task #1205). */
export interface AvatarDecision {
  state: 'deciding' | 'approved' | 'denied' | 'stopped';
  avatarId: string;
  /** The task it decides in, for the link. */
  taskId?: string;
  num?: number;
  projectId?: string;
  /** "for this task", "once", "always"… — how far an approval reaches. */
  scope?: string;
  /** Its one-sentence reason, when it gave one. */
  reason?: string;
  /** Why it stopped: it could not be called in, or its task ended undecided. */
  stopped?: 'failed' | 'undecided';
  error?: string;
}

/** The same, in a few words for an agent (the update_todo tool's items):
 * "Authorized agent deciding in task #16", "Approved by the authorized agent in task #16 (for this
 * task): it needs the login to deploy." */
export function avatarDecisionWords(decision: AvatarDecision): string {
  const where = decision.num != null ? `task #${decision.num}` : decision.taskId ? `task ${decision.taskId}` : '';
  const at = where ? ` in ${where}` : '';
  const why = decision.reason ? `: ${decision.reason}` : '';
  switch (decision.state) {
    case 'deciding': return `Authorized agent deciding${at}`;
    case 'approved': return `Approved by the authorized agent${at}${decision.scope ? ` (${decision.scope})` : ''}${why}`;
    case 'denied': return `Denied by the authorized agent${at}${why}`;
    default: return decision.stopped === 'failed' ? `The authorized agent couldn't be called in${decision.error ? ` (${decision.error})` : ''}; people decide`
      : `The authorized agent didn't decide${at}${why}; people decide`;
  }
}
