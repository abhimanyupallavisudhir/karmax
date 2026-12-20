/** What a request's card shows of the Authorizer called in to decide it (the GET
 * routes' `avatarDecision`, src/platform/avatar-decisions.ts; task #1205). */
export interface AvatarDecision {
  /** `escalated`: it asked people to decide (its defer), with its reason. */
  state: 'deciding' | 'approved' | 'denied' | 'escalated' | 'stopped';
  avatarId: string;
  /** It is the project's or organization's Approver (the judge), not an Authorizer a task names (CC-18). */
  approver?: true;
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
  /** Deciding, and people are not told until `until` unless it needs them (Authorizer first,
   * wiki features/authorizer-first): the card's Approve and Deny sit behind "Decide yourself". */
  hold?: { until: number };
  /** Deciding still, but people were told (its hold ended: five minutes passed, or it was asked of them again). */
  released?: true;
}

/** The same, in a few words for an agent (the update_todo tool's items):
 * "Authorizer deciding in task #16", "Approved by the Authorizer in task #16 (for this
 * task): it needs the login to deploy." */
export function avatarDecisionWords(decision: AvatarDecision): string {
  const where = decision.num != null ? `task #${decision.num}` : decision.taskId ? `task ${decision.taskId}` : '';
  const at = where ? ` in ${where}` : '';
  const why = decision.reason ? `: ${decision.reason}` : '';
  switch (decision.state) {
    case 'deciding': return `Authorizer deciding${at}`;
    case 'approved': return `Approved by the Authorizer${at}${decision.scope ? ` (${decision.scope})` : ''}${why}`;
    case 'denied': return `Denied by the Authorizer${at}${why}`;
    case 'escalated': return `The Authorizer asked people to decide${at}${why}`;
    default: return decision.stopped === 'failed' ? `The Authorizer couldn't be called in${decision.error ? ` (${decision.error})` : ''}; people decide`
      : `The Authorizer didn't decide${at}${why}; people decide`;
  }
}
