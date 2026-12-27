import { tokenDecides, type ScopedToken, type TokenActor, type VerifiedHumanSubject } from './tokens.js';
import { DECIDE_IN_BROWSER, DECIDE_IN_BROWSER_TEXT } from './authz/presence.js';

export type IdentityRequirement = 'capability' | 'human-subject' | 'interactive-human' | 'deciding-person';

export interface CallerIdentity {
  actor: TokenActor;
  humanSubject?: VerifiedHumanSubject;
  externalIdentities?: ScopedToken['externalIdentities'];
  /** The person's browser sign-in (`ScopedToken.decides`): only it decides for them (`personDecides`). */
  decides?: true;
}

export class IdentityRequirementError extends Error {
  status: number;
  /** `deciding-person`: `DECIDE_IN_BROWSER`, for the caller (the CLI opens the page). */
  code?: string;
  constructor(public requirement: Exclude<IdentityRequirement, 'capability'>, message?: string) {
    super(message ?? (requirement === 'interactive-human'
      ? 'an interactive human session is required'
      : requirement === 'deciding-person' ? DECIDE_IN_BROWSER_TEXT
      : 'a verified human subject is required'));
    if (requirement === 'deciding-person') { this.code = DECIDE_IN_BROWSER; this.status = 403; return; }
    // A valid bearer without a delegated subject is authenticated but forbidden.
    // A route requiring live browser presence retains the established HTTP
    // authentication challenge semantics: agent credentials are not an
    // interactive session, regardless of their capabilities or delegation.
    this.status = requirement === 'interactive-human' ? 401 : 403;
  }
}

/** Resolve identity only from token-authority claims. `sessionUserId` proves
 * live browser presence, but never supplies or replaces an agent's subject. */
export function resolveCallerIdentity(record: ScopedToken, sessionUserId?: string): CallerIdentity {
  const actor = record.actor ?? legacyActor(record);
  const humanSubject = record.humanSubject ?? legacyHumanSubject(record);
  if (actor.kind === 'interactive-human') {
    if (!sessionUserId || actor.userId !== sessionUserId || humanSubject?.userId !== sessionUserId)
      return { actor: { kind: 'autonomous', principal: record.principal } };
  }
  return { actor, humanSubject, externalIdentities: record.externalIdentities,
    ...(actor.kind === 'interactive-human' && tokenDecides(record) ? { decides: true as const } : {}) };
}

export function legacyActor(record: Pick<ScopedToken, 'kind' | 'taskId' | 'profileId' | 'role' | 'principal'>): TokenActor {
  if (record.kind === 'agent') return { kind: 'task-agent', taskId: record.taskId,
    profileId: record.profileId, role: record.role };
  if (record.kind === 'system') return { kind: 'system', principal: record.principal };
  return { kind: 'autonomous', principal: record.principal };
}

/** Historical browser tokens can retain their ordinary browser flow during
 * their bounded TTL. Historical agent records never infer a subject from the
 * generic `principal` string. */
function legacyHumanSubject(record: ScopedToken): VerifiedHumanSubject | undefined {
  if (record.kind !== 'human' || !record.principal.startsWith('user:') || record.principal.length <= 5) return undefined;
  return { kind: 'user', userId: record.principal.slice(5), presence: 'interactive' };
}

export function requireHumanSubject(identity: CallerIdentity): VerifiedHumanSubject {
  if (!identity.humanSubject) throw new IdentityRequirementError('human-subject');
  return identity.humanSubject;
}

export function requireInteractiveHuman(identity: CallerIdentity): VerifiedHumanSubject {
  const subject = identity.humanSubject;
  if (identity.actor.kind !== 'interactive-human' || !subject || subject.presence !== 'interactive')
    throw new IdentityRequirementError('interactive-human');
  return subject;
}

/**
 * Whether the caller is the person themself, present: their browser sign-in (wiki features/permission-engine
 * § Who may decide). What only they decide — a request of theirs, loosening what agents may do for them
 * without asking, revealing their secret — needs it; a token standing for them (the CLI, an MCP client, a
 * personal token an agent made) may still do everything else, and tighten (#1816).
 */
export function personDecides(identity: CallerIdentity): boolean {
  return identity.actor.kind === 'interactive-human' && identity.decides === true
    && identity.humanSubject?.userId === identity.actor.userId && identity.humanSubject.presence === 'interactive';
}

/** `personDecides`, thrown as a 403 `DECIDE_IN_BROWSER` ("Only you can <what>, from tavya in your browser"). */
export function requirePersonDecides(identity: CallerIdentity, what?: string): VerifiedHumanSubject {
  if (!personDecides(identity)) throw new IdentityRequirementError('deciding-person', what ? onlyYouText(what) : undefined);
  return identity.humanSubject!;
}

/** "Only you can raise its limit, from tavya in your browser; a token or an agent acting for you can't." */
export function onlyYouText(what: string): string {
  return `Only you can ${what}, from tavya in your browser; a token (the CLI, an app, or one an agent made) or an agent acting for you can’t.`;
}

export function actorPrincipal(actor: TokenActor): string {
  if (actor.kind === 'interactive-human') return `user:${actor.userId}`;
  if (actor.kind === 'task-agent') return `task-agent:${actor.taskId}:${actor.role ?? actor.profileId}`;
  return actor.principal;
}

export function identityAuditDetail(identity: CallerIdentity): Record<string, unknown> {
  return {
    actor: identity.actor,
    ...(identity.humanSubject ? { humanSubject: { kind: 'user', userId: identity.humanSubject.userId,
      presence: identity.humanSubject.presence } } : {}),
  };
}
