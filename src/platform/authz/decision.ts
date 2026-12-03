/**
 * What `authorize` answers: allowed or not, the path it took in plain words,
 * and — refused — what is missing and who could grant it.
 *
 * Reasons are written for the person or agent asking. They never name a
 * resource the asker cannot see (the #1102 rule): a rule that would mention
 * one says "a project you can't see" instead, and `whoCanGrant` lists only
 * principals, never the items they hold.
 */
export interface Reason {
  /** A stable id of the step, for tests and the audit log: `capability`, `owner`, `avatar.callable`, … */
  rule: string;
  /** Whether this step held. */
  ok: boolean;
  /** The step in words: "Dana is Developer in tavya". */
  text: string;
}

export interface Decision {
  allow: boolean;
  reasons: Reason[];
  /** Refused: the capability (or condition) that was missing, exactly as it can be requested. */
  missing?: { capability?: string; text: string };
  /** Refused: who could allow it, as decisions record principals, nearest first. */
  whoCanGrant?: string[];
  /** The same, in words ("Ada Owner or Grace Admin"). */
  whoCanGrantText?: string;
}

export const allowed = (...reasons: Reason[]): Decision => ({ allow: true, reasons });

export function refused(reasons: Reason[], missing?: Decision['missing'], whoCanGrant?: string[], whoCanGrantText?: string): Decision {
  return { allow: false, reasons, ...(missing ? { missing } : {}),
    ...(whoCanGrant?.length ? { whoCanGrant } : {}), ...(whoCanGrantText ? { whoCanGrantText } : {}) };
}

export const step = (rule: string, ok: boolean, text: string): Reason => ({ rule, ok, text });

/** The decision path as one sentence chain: "Task #12 acts for Dana; …; → allowed". */
export function explainText(decision: Decision): string {
  const path = decision.reasons.map((reason) => reason.text).filter(Boolean).join('; ');
  const tail = decision.allow ? 'allowed'
    : `refused${decision.whoCanGrantText ? ` — ${decision.whoCanGrantText} can` : ''}`;
  return `${path}${path ? ' ' : ''}→ ${tail}`;
}
