/** Platform errors that declare their own HTTP status, so the gateway and the
 * MCP servers answer every route alike (see `Gateway.fail`). */

export class CapabilityError extends Error {
  code = 'capability_denied';
  /** HTTP status the gateway answers with. Kept on the class so one mapping in
   *  `Gateway.fail` covers every route instead of each handler wrapping locally. */
  status = 403;
  /** The precise reason (capability, scope, ids) when `message` is written for a
   *  person: kept for the audit log, never shown to them. */
  readonly detail?: string;
  /** The capability refused, as an agent requests it (`request_permission`). */
  readonly missing?: string;
  constructor(message: string, extra: { detail?: string; missing?: string; code?: string } = {}) {
    super(message);
    if (extra.detail && extra.detail !== message) this.detail = extra.detail;
    if (extra.missing) this.missing = extra.missing;
    if (extra.code) this.code = extra.code;
  }
}

/**
 * A named identifier did not resolve. An agent has to be able to tell this from
 * a denial (escalate) and from a server fault (back off) — `no such task <id>`
 * used to reach the client as a 500, which reads as "karmax is broken" rather
 * than "you passed the wrong id".
 */
export class NotFoundError extends Error {
  code = 'not_found';
  status = 404;
}

/** Caller-supplied input was rejected. A 400, never a 500. */
export class ValidationError extends Error {
  code = 'invalid_request';
  status = 400;
}

/** The request contradicts the current state of what it names (an update
 * that would change a vault item's type, a decision already taken). A 409:
 * the caller's to resolve, never a server fault. */
export class ConflictError extends Error {
  code = 'conflict';
  status = 409;
}

/**
 * What the request asks for is switched off here: by the installation (timing),
 * an organization or a project (public links). Nothing failed and no grant
 * would change it — only someone who manages that setting can — so it is a 409
 * with its own code: never a 500 reported as tavya's bug (tavya-error
 * 1c86f3f510e6d956), and never a 403, which an agent reads as "permission
 * denied" and answers by asking for a grant.
 */
export class FeatureOffError extends ConflictError {
  override code = 'feature_off';
}

/**
 * A whole-form save meant for a draft or an armed task reached it after it
 * started (its trigger fired meanwhile): its params are now the workflow's,
 * which takes in-flight edits only. A 409 the console answers by showing the
 * running task.
 */
export class TaskStartedError extends Error {
  code = 'task_started';
  status = 409;
}

/**
 * An edit of an armed task or a series would leave it nothing to stay armed
 * on (no trigger, Repeatable off). Editing never changes whether a task is
 * armed by accident: only `keepArmed: false` (the console's Return to draft)
 * disarms it, so such an edit is refused, saying why (pramana#137 → #178).
 */
export class WouldDisarmError extends ConflictError {
  override code = 'would_disarm';
}
