import crypto from 'node:crypto';
import { Capability, allows, attenuate, OWN_TASK_CAPABILITIES } from './capabilities.js';
import type { TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import type { AuthorizationService } from './authorization.js';
import { DELEGATION_NO_EXPIRY } from '../domain/delegation-expiry.js';
import { CapabilityError } from './errors.js';
import { approvalHolds, connectApprovalBound, type Approval } from './approvals.js';
export { DELEGATION_NO_EXPIRY };

export type TokenActor =
  | { kind: 'interactive-human'; userId: string }
  | { kind: 'task-agent'; taskId: string; profileId: string; role?: string }
  | { kind: 'system'; principal: string }
  | { kind: 'autonomous'; principal: string };

export interface VerifiedHumanSubject {
  kind: 'user';
  userId: string;
  presence: 'interactive' | 'delegated';
  externalIdentities?: ExternalIdentityClaims;
}

export interface ExternalIdentityClaims {
  githubAccountId?: string;
}

/** Durable, authority-minted provenance. Tasks store only this opaque id; the
 * human subject and external identities are reloaded and verified whenever an
 * agent token is minted or used. */
export interface HumanDelegation {
  id: string;
  taskId: string;
  humanUserId: string;
  projectId?: string;
  projectIds?: string[];
  organizationId?: string;
  externalIdentities?: ExternalIdentityClaims;
  /** Its GitHub account is the person's own choice (their active account when
   * the task was made), not the one of the agent it was derived from. */
  githubAccountChosenByPerson?: true;
  /** Its GitHub account is the one its task's earlier delegation (this id)
   * carried, kept when another person's or agent's bearer re-made it for a
   * wider scope: the task goes on acting as the account it has. */
  githubAccountKeptFrom?: string;
  parentDelegationId?: string;
  /** The same person's delegation of the same task that this one widens to
   * projects an approver gave it (`widenDelegation`, task #1307): it holds
   * only while that one does (and so its whole chain), never reaching
   * further than the approval. */
  widenedFrom?: string;
  /** Who approved the widening and the request it answered (provenance only). */
  widenedBy?: { principal: string; requestId?: string };
  issuedAt: number;
  expiresAt: number;
}

/**
 * A task's permission to act for the person who authorized it no longer holds,
 * for a reason that needs a person: it was withdrawn (revoked — the task, its
 * project or organization deleted, the person deprovisioned or their account
 * closed, or stopped by hand), the person no longer has access where the task
 * acts, or the grant it stood on was never recorded so it cannot be restored.
 * Delegations do not expire (domain/delegation-expiry.ts): one that lapsed only
 * by the old clock is restored from its task's recorded grant before a turn
 * mints (platform/delegation-restore.ts), never reported as this.
 */
export class HumanDelegationWithdrawn extends Error {
  constructor(readonly delegationId: string, readonly reason: DelegationWithdrawal = 'revoked', readonly revokedBy?: string) {
    super(reason === 'no-access'
      ? 'This task can no longer act for the person who authorized it: they no longer have access here. '
        + 'Someone who may work in this project can authorize it again (Parameters → Authorization) to continue.'
      : reason === 'unrecorded'
        ? 'This task\'s permission to act for the person who authorized it is no longer on record. '
          + 'Someone who may work in this project can authorize it again (Parameters → Authorization) to continue.'
        : `This task's permission to act for the person who authorized it was ${revokedBy ? `revoked by ${revokedBy}` : 'withdrawn'}. `
          + 'Someone who may work in this project can authorize it again (Parameters → Authorization) to continue.');
    this.name = 'HumanDelegationWithdrawn';
  }
}

/** An agent's bearer would make a task act as a GitHub account other than
 * the one it has (`TokenAuthority.githubAccountRefusal`). */
export class GithubAccountSubstitution extends CapabilityError {
  constructor(message: string) { super(message); this.name = 'GithubAccountSubstitution'; }
}

/** Who stopped a task acting for its person, kept on the task as
 * `_authorization.revokedBy` (and on an agent's entry): a principal, when, and
 * — when it was "Sign out everywhere" — whom that signed out (`user:<id>`),
 * and the organization when only its administrator's part of it. */
export interface RevokedBy { principal: string; at: number; signedOut?: string;
  /** An organization's administrator stopped what acted for `signedOut` there
   * only (their sessions stay: they are personal). */
  organizationId?: string;
  /** A run stopped with its series (`runOf`): its series stands for it, in For
   * me and when it is authorized again (`KarmaxApi.carryRunsOn`). */
  series?: string }

/** Why a delegation does not hold (`TokenAuthority.withdrawal`): `revoked`,
 * `no-access` (its person's account is closed, or they hold nothing where its
 * task acts), or `unrecorded` (it lapsed by the old clock, or was purged, and
 * its task's grant is not recorded to restore it from). */
export type DelegationWithdrawal = 'revoked' | 'no-access' | 'unrecorded';

/** Whether a person may still act where a task acts: their live authority. */
export type PersonAuthorityCheck = (userId: string, scope: { taskId: string; projectId?: string }) => Promise<boolean>;

/** The live check production makes: the person holds any capability in the
 * task's project now — their own grant, a project membership, a team's, the
 * organization's — which removal from the project or organization ends. What
 * the task may do is then the intersection of its stored grant with what they
 * hold (`personGrantNow`). */
export function connectLiveAuthority(tokens: TokenAuthority, authorization: AuthorizationService): void {
  tokens.connectPersonAuthority(async (userId, { projectId }) =>
    !projectId || (await authorization.capabilities(`user:${userId}`, projectId)).length > 0);
  tokens.connectPersonCapabilities((userId, projectId, organizationId) =>
    authorization.capabilities(`user:${userId}`, projectId, organizationId));
  connectPersonSessions(tokens, authorization);
  // What was approved for a task holds while its approver could give it again (approvals.ts).
  const store = tokens.store;
  if (store) connectApprovalBound(store, async (approval, place) =>
    (await import('./task-authority.js')).approverHoldsNow(store, authorization, approval, place));
}

/**
 * A person's own session token — their browser session, or an app grant (CLI,
 * MCP client, personal token) acting as them — never an agent's or a
 * delegation's: whose user it is, else undefined.
 */
/** Whether a token's sign-in is an app grant (CLI login, MCP client, personal token, a desktop or phone app's device sign-in). */
export function isAppGrantSession(identitySessionId: string | undefined): boolean {
  return !!identitySessionId?.startsWith('grant_');
}

/**
 * Whether `record` may decide what only its person decides: their own browser sign-in, or tavya carrying out a
 * choice they made there; never an app grant's token, an agent's or a delegation's (#1816). Checked again here
 * so a token can never decide through an app grant, however it was minted.
 */
export function tokenDecides(record: ScopedToken): boolean {
  return record.decides === true && record.kind === 'human' && !record.delegationId && !record.personBound
    && !isAppGrantSession(record.identitySessionId) && record.actor?.kind === 'interactive-human';
}

export function personSessionUser(record: ScopedToken): string | undefined {
  // A session: a sign-in or an app grant. A person's token minted without one (a kept message continued as its
  // sender, "Approve all I hold") holds only what it was minted with, wherever it acts.
  if (!record.identitySessionId) return undefined;
  if (record.kind !== 'human' || record.taskId !== '*' || record.delegationId || record.personBound) return undefined;
  const userId = record.humanSubject?.presence === 'interactive' ? record.humanSubject.userId : undefined;
  if (!userId || record.actor?.kind !== 'interactive-human' || record.actor.userId !== userId || record.principal !== `user:${userId}`) return undefined;
  return userId;
}

/**
 * A person's capabilities in a scope as one of their sessions may use them
 * (`sessionCapabilities`: their grants there, limited by the app grant the
 * session stands for). What `TokenAuthority.check` judges a person's session
 * by in a project of its organization other than the one it was minted for.
 */
export function connectPersonSessions(tokens: TokenAuthority, authorization: AuthorizationService): void {
  tokens.connectPersonSessions(async (userId, sessionId, scope) => {
    const { AppGrants, sessionCapabilities } = await import('../auth/app-grants.js');
    const grant = sessionId?.startsWith('grant_') && tokens.store ? await new AppGrants(tokens.store).get(sessionId) : undefined;
    // An app grant that is gone, or someone else's, carries nothing (never "no limit").
    if (sessionId?.startsWith('grant_') && (!grant || grant.userId !== userId)) return [];
    return sessionCapabilities(authorization, userId, grant?.ceiling, scope);
  });
}

/** Why a token's fence refused, for wording a refusal to its reader: the place
 * is in another organization, elsewhere than the token reaches (another
 * project, selected projects), being moved, or a task from before a move; or
 * the token is no longer valid. */
export type FenceCause = 'other-organization' | 'elsewhere' | 'moving' | 'history' | 'signed-out';

export interface HumanDelegationArgs {
  taskId: string;
  projectId?: string;
  projectIds?: string[];
  organizationId?: string;
  externalIdentities?: ExternalIdentityClaims;
  /** `externalIdentities.githubAccountId` is the person's active account, read
   * by host code (`GitHubAppService.activeUserAccountId`), never an agent's
   * input: an agent creating a task for them may then name it although its own
   * delegation pinned another of their accounts. */
  githubAccountChosenByPerson?: boolean;
  /** The receiving task's own delegation, re-made here for another scope (a
   * project access request approved, its authorization edited):
   * `externalIdentities.githubAccountId` is the account that delegation already
   * carries for this task, kept, never one the caller chose. */
  keepsGithubAccountOf?: string;
}

/**
 * Workflow-minted scoped tokens (SPEC §8.3). The workflow mints the agent's
 * credential when it spawns the agent — it alone knows the task, the profile,
 * and the granting user — issuing a token scoped to the effective capability
 * set. The platform MCP server checks each call against this token.
 */
export interface ScopedToken {
  identitySessionId?: string;
  /**
   * May decide what only its person decides (wiki features/permission-engine § Who may decide): a request of
   * theirs (a spend, a vault item, an account, their computer, a permission), and loosening what agents may do for
   * them without asking. Set only on a person's token minted for their own browser sign-in, or by tavya itself to
   * carry out a choice they made there ("Approve all I hold"); never on one bound to an app grant (the CLI, an MCP
   * client, a personal token, the desktop app's device sign-in), which an agent can hold (`mintPrincipal`).
   */
  decides?: true;
  id: string;
  taskId: string;
  profileId: string;
  /** Workflow role running with this token; authorization comes from the task grant. */
  role?: string;
  /** Which of the task's agents holds it (`do`, `responder`, `confirm-2`,
   * `agent-3`): its own authority, vault policies, cards and budget apply. */
  participant?: string;
  principal: string; // the granting user/principal id
  projectId?: string;
  /** A task may be delegated the same level across an explicit project list. */
  projectIds?: string[];
  organizationId?: string;
  caps: Capability[]; // effective (attenuated) capabilities
  /** How far files shared with its person reach through it (features/permission-engine § File shares):
   * the Files capabilities its session's own limits allow (`repository:read` to view, `merge-into:<branch>` /
   * `project:settings:write` to edit) — all for a browser session, an app grant's level and projects for one.
   * Absent: as far as `caps` reach. */
  shares?: Capability[];
  issuedAt: number;
  expiresAt: number;
  parentTokenId?: string;
  /** Confused-deputy boundary. Platform tokens cannot be replayed at a runner or
   * provider API even if a future endpoint accidentally accepts the same shape. */
  audience: 'karmax-platform';
  /** Stable execution/turn lease that caused this credential to exist. */
  executionId?: string;
  /** Measurement provenance only; never grants authority. */
  executionAttempt?: number;
  executionRunId?: string;
  worldGeneration?: number;
  kind: 'agent' | 'human' | 'system';
  /** The executor is deliberately distinct from the authority grantor in
   * `principal` and from the optional human on whose behalf it acts. */
  actor: TokenActor;
  humanSubject?: VerifiedHumanSubject;
  delegationId?: string;
  externalIdentities?: ExternalIdentityClaims;
  /** A turn acting for a person holds what came from them only while they still do (SPEC §8.2, features/permission-engine):
   * every check of a capability not in `beyond` (what others approved for the task, its credential grants) asks
   * whether `userId` still holds it there now. */
  personBound?: { userId: string; beyond: Capability[];
    /** Projects others gave the task (approved project access, task #1307): there it holds what
     * they approved, not what its person holds, as with `beyond`. */
    beyondProjects?: string[] };
  /** What of its capabilities only approvals gave it, and who approved each: every check of one asks whether its
   * approver could still give it (approvals.ts), so an approval ends mid-turn when its approver's authority does. */
  approvedBy?: Array<Approval & { by: string }>;
}

export interface MintArgs {
  taskId: string;
  profileId: string;
  role?: string;
  participant?: string;
  principal: string;
  projectId?: string;
  projectIds?: string[];
  organizationId?: string;
  /** The profile-declared ceiling (the most it may attempt). */
  ceiling: Capability[];
  /** The granting principal's capabilities. */
  grantorCaps: Capability[];
  parentTokenId?: string;
  ttlMs?: number;
  audience?: ScopedToken['audience'];
  executionId?: string;
  /** Measurement provenance only; never grants authority. */
  executionAttempt?: number;
  executionRunId?: string;
  worldGeneration?: number;
  /** Opaque authority-minted delegation provenance. Callers cannot supply a
   * user id or external account directly to token minting. */
  delegationId?: string;
  /** Autonomous principals such as Avatars may carry an explicitly delegated
   * external account without impersonating an interactive human. */
  externalIdentities?: ExternalIdentityClaims;
  /** The grant is its delegation's person's (bounded by them at mint): what of it they did not give —
   * approvals by others, credential grants — so every later check bounds the rest by them, live. */
  beyondPerson?: Capability[];
  /** What only approvals give the grant (`turnAuthority`), with their approvers: bounded by them at every check. */
  approvals?: Array<Approval & { by: string }>;
  /** Projects of the grant others approved for it (`personBound.beyondProjects`). */
  beyondPersonProjects?: string[];
  /** Who holds the token: the task's agent (the default), or tavya itself acting about the task (an
   * Authorizer call). Never read from `principal`, which says whose authority it carries. */
  bearer?: 'agent' | 'system';
}

export class TokenAuthority {
  private tokens = new Map<string, ScopedToken>();
  private delegations = new Map<string, HumanDelegation>();

  private sessionValidator?: (sessionId: string, userId: string) => Promise<boolean>;
  connectIdentitySessions(validate: (sessionId: string, userId: string) => Promise<boolean>): void {
    this.sessionValidator = validate;
  }
  /** Is a browser (identity) session still signed in? True where none are
   * tracked. A lookup that fails throws: it is not a sign-out. */
  async identitySessionLive(sessionId: string, userId: string): Promise<boolean> {
    return this.sessionValidator ? this.sessionValidator(sessionId, userId) : true;
  }

  /** The live check every delegation passes on each mint and use: its person's
   * account is open (always) and they still hold access where its task acts
   * (`connectPersonAuthority`; production wires it in createExecutionServices). */
  private personAuthority?: PersonAuthorityCheck;
  /** A person's capabilities now, where a person-bound token is checked (`connectLiveAuthority`). Not cached:
   * lowering someone's role narrows every turn acting for them at its very next check. */
  private personCapabilities?: (userId: string, projectId: string | undefined, organizationId: string | undefined) => Promise<Capability[]>;
  connectPersonCapabilities(read: (userId: string, projectId: string | undefined, organizationId: string | undefined) => Promise<Capability[]>): void {
    this.personCapabilities = read;
  }
  /** A person's session capabilities in a scope (`connectPersonSessions`). */
  private personSessionCapabilities?: (userId: string, sessionId: string | undefined,
    scope: { projectId: string; organizationId: string }) => Promise<Capability[]>;
  connectPersonSessions(read: (userId: string, sessionId: string | undefined,
    scope: { projectId: string; organizationId: string }) => Promise<Capability[]>): void {
    this.personSessionCapabilities = read;
  }
  connectPersonAuthority(check: PersonAuthorityCheck): void {
    this.personAuthority = check;
  }

  constructor(readonly store?: Store) {}

  /** Does the person a delegation acts for still act here? Answers are kept
   * five seconds: a token is verified on every call its agent makes, and an
   * event revocation (`Store.revokeHumanDelegations`) needs no cache to bite. */
  private async personActs(record: Pick<HumanDelegation, 'humanUserId' | 'taskId' | 'projectId' | 'projectIds'>): Promise<boolean> {
    if (await this.store?.kvGet(`account-closed:${record.humanUserId}`)) return false;
    if (!this.personAuthority) return true;
    // Asked at every use, never cached: removal from a project or organization ends a turn's access at
    // its very next call (no invalidation could reach a cache from every place that changes access).
    const projectId = (await this.store?.taskMetadata(record.taskId))?.projectId ?? record.projectId ?? record.projectIds?.[0];
    return this.personAuthority(record.humanUserId, { taskId: record.taskId, projectId }).catch(() => false);
  }

  private digest(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async issue(record: ScopedToken): Promise<{ token: string; record: ScopedToken }> {
    const token = `kt_${record.id.slice(4)}.${crypto.randomBytes(32).toString('base64url')}`;
    const digest = this.digest(token);
    if (!this.store) this.tokens.set(digest, record);
    (await this.store?.putScopedToken(digest, record.id, record as unknown as Record<string, unknown>, record.expiresAt));
    return { token, record };
  }

  private async tokenById(id: string): Promise<ScopedToken | undefined> {
    if (this.store) return (await this.store.getScopedTokenById(id)) as unknown as ScopedToken | undefined;
    for (const record of this.tokens.values()) if (record.id === id && record.expiresAt > Date.now()) return record;
    return undefined;
  }

  private async delegation(id: string, visited = new Set<string>()): Promise<HumanDelegation | undefined> {
    if (visited.has(id)) return undefined;
    visited.add(id);
    const record = ((await this.store?.getHumanDelegation(id)) as unknown as HumanDelegation | undefined)
      ?? this.delegations.get(id);
    if (!record || !(await this.personActs(record))) return undefined;
    if (record.widenedFrom) {
      // Wider than the delegation it widens, by an approval: the same person,
      // task, organization and GitHub account, and only while that one holds.
      const widened = (await this.delegation(record.widenedFrom, visited));
      if (!widened || widened.humanUserId !== record.humanUserId || widened.taskId !== record.taskId
        || widened.organizationId !== record.organizationId) return undefined;
      if (!record.githubAccountChosenByPerson && !record.githubAccountKeptFrom
        && widened.externalIdentities?.githubAccountId !== record.externalIdentities?.githubAccountId) return undefined;
    }
    if (record.parentDelegationId) {
      const parent = (await this.delegation(record.parentDelegationId, visited));
      if (!parent || parent.humanUserId !== record.humanUserId) return undefined;
      if (parent.organizationId && record.organizationId !== parent.organizationId) return undefined;
      // `projectId: p` and `projectIds: [p]` are one scope, as in assertScopeWithin:
      // a run holding the first created a task holding the second (#835).
      const projectsOf = (scope: HumanDelegation) => scope.projectIds?.length ? scope.projectIds : scope.projectId ? [scope.projectId] : [];
      const recordProjects = projectsOf(record);
      const parentProjects = projectsOf(parent);
      if (parentProjects.length && (!recordProjects.length
        || recordProjects.some((projectId) => !parentProjects.includes(projectId)))) return undefined;
      if (!record.githubAccountChosenByPerson && !record.githubAccountKeptFrom
        && record.externalIdentities?.githubAccountId !== parent.externalIdentities?.githubAccountId) return undefined;
    }
    return record;
  }

  /** How the delegation `id` lapsed, walking up what it was derived from:
   * `revoked` (any link revoked), `no-access` (its person no longer acts here),
   * or `lapsed` — no sign of a withdrawal: a link is missing (purged before
   * tombstones, 2026-11-17) or kept only as a tombstone of the old 30-day
   * expiry. Only a `lapsed` one is restored from its task's recorded grant.
   * Undefined when every link holds, so that what fails is a scope or identity
   * the chain does not allow. */
  /** Who revoked `taskId`'s permission by hand (`_authorization.revokedBy`),
   * named as people see them now; undefined when it was not revoked by hand. */
  private async revokedByName(taskId: string | undefined): Promise<string | undefined> {
    if (!this.store || !taskId || taskId === '*') return undefined;
    const revokedBy = ((await this.store.getTask(taskId))?.params?._authorization as { revokedBy?: RevokedBy } | undefined)?.revokedBy;
    const name = async (principal: string | undefined) => !principal?.startsWith('user:') ? 'an agent'
      : (await this.store!.userDisplayName(principal.slice(5))) ?? 'someone';
    if (!revokedBy?.principal) return undefined;
    const who = await name(revokedBy.principal);
    // "Sign out everywhere" says so, and whom it signed out when that was someone else.
    if (!revokedBy.signedOut) return who;
    if (revokedBy.organizationId) return `${who} (stopped ${await name(revokedBy.signedOut)}'s tasks in ${
      (await this.store.getOrganization(revokedBy.organizationId))?.name ?? 'their organization'})`;
    return `${who} (${revokedBy.signedOut === revokedBy.principal ? 'signed out everywhere'
      : `signed ${await name(revokedBy.signedOut)} out everywhere`})`;
  }

  async withdrawal(id: string): Promise<DelegationWithdrawal | 'lapsed' | undefined> {
    const seen = new Set<string>();
    let lapsed = false;
    for (let next: string | undefined = id; next && !seen.has(next);) {
      seen.add(next);
      const held = this.delegations.get(next);
      const row = this.store ? (await this.store.humanDelegationRow(next))
        : held ? { record: held as unknown as Record<string, unknown>, expiresAt: held.expiresAt, revokedAt: undefined } : undefined;
      if (!row) { lapsed = true; break; }
      if (row.revokedAt) return 'revoked';
      const record = row.record as unknown as HumanDelegation | undefined;
      if (!record) { lapsed = true; break; }
      if (next === id && !(await this.personActs(record))) return 'no-access';
      next = record.widenedFrom ?? record.parentDelegationId;
    }
    return lapsed ? 'lapsed' : undefined;
  }

  /** A root delegation for a task in place of one that `lapsed` (`withdrawal`),
   * re-made from what its task recorded when the person authorized it — its
   * person, scope and pinned GitHub account — and only while that person still
   * acts there (the live check). Undefined otherwise. The task's stored grant
   * still bounds each turn, attenuated to what the person can do now. */
  async restoreDelegation(args: { taskId: string; previousDelegationId: string; humanUserId: string;
    projectId?: string; projectIds?: string[]; organizationId?: string; externalIdentities?: ExternalIdentityClaims }): Promise<HumanDelegation | undefined> {
    if ((await this.withdrawal(args.previousDelegationId)) !== 'lapsed') return undefined;
    if (!(await this.personActs({ humanUserId: args.humanUserId, taskId: args.taskId, projectId: args.projectId, projectIds: args.projectIds })))
      return undefined;
    const { previousDelegationId: _previous, ...rest } = args;
    return this.issueDelegation(rest);
  }

  /** The same permission to act for its person, re-made for the GitHub account
   * `accountFor` says that person chose now (host code reads it: their Active
   * account), when it differs. Only for a task that holds nothing bound to its
   * old account (coordinator-github-account.ts decides that). A new delegation,
   * never an edit: tokens already minted, and sub-tasks derived from the old
   * one with its account, stay valid; both carry the task's id, so withdrawing
   * the task's permission still revokes both. A withdrawn one is never re-made. */
  async followChosenGithubAccount(delegationId: string,
    accountFor: (humanUserId: string) => Promise<string | undefined>): Promise<{ delegation: HumanDelegation; from?: string } | undefined> {
    const current = await this.delegation(delegationId);
    if (!current) return undefined;
    const chosen = await accountFor(current.humanUserId);
    const from = current.externalIdentities?.githubAccountId;
    if (!chosen || chosen === from) return undefined;
    const delegation = await this.issueDelegation({ taskId: current.taskId, humanUserId: current.humanUserId,
      projectId: current.projectId, projectIds: current.projectIds, organizationId: current.organizationId,
      externalIdentities: { ...current.externalIdentities, githubAccountId: chosen },
      githubAccountChosenByPerson: true, parentDelegationId: current.parentDelegationId,
      ...(current.widenedFrom ? { widenedFrom: current.widenedFrom, widenedBy: current.widenedBy } : {}) });
    return { delegation, ...(from ? { from } : {}) };
  }

  /** The person a delegation acts for and the GitHub account it carries, while
   * it holds; undefined once withdrawn or invalid. */
  async delegationIdentity(id: string): Promise<{ humanUserId: string; githubAccountId?: string } | undefined> {
    const delegation = await this.delegation(id);
    return delegation ? { humanUserId: delegation.humanUserId,
      ...(delegation.externalIdentities?.githubAccountId ? { githubAccountId: delegation.externalIdentities.githubAccountId } : {}) } : undefined;
  }

  /** Whether a token for this scope may carry the human delegation `id`. */
  async delegationCovers(id: string, scope: { projectId?: string; projectIds?: string[]; organizationId?: string }): Promise<boolean> {
    const delegation = await this.delegation(id);
    if (!delegation) return false;
    try { this.assertScopeWithin(delegation, scope); return true; } catch { return false; }
  }

  /**
   * `scope` cut to what the human delegation `id` reaches (the rule of
   * `assertScopeWithin`): its projects that the delegation also names (the
   * task's own when it names none of them), in the delegation's organization,
   * with what was cut off (`lost`). A turn whose stored grant reaches further
   * than the person's permission still runs where both hold (task #1307).
   * Undefined when the delegation does not hold (withdrawn, invalid: `mint`
   * then says why) or when nothing of `scope` is left.
   */
  async narrowToDelegation(id: string, scope: { projectId?: string; projectIds?: string[]; organizationId?: string },
    ownProjectId: string): Promise<{ scope: { projectId?: string; projectIds?: string[]; organizationId?: string };
      lost: { projectIds: string[]; wider?: 'organization' | 'global' } } | undefined> {
    const delegation = await this.delegation(id);
    if (!delegation) return undefined;
    if (delegation.organizationId && scope.organizationId && delegation.organizationId !== scope.organizationId) return undefined;
    const organizationId = delegation.organizationId ?? scope.organizationId;
    const reach = delegation.projectIds?.length ? delegation.projectIds : delegation.projectId ? [delegation.projectId] : [];
    const targets = scope.projectIds?.length ? scope.projectIds : scope.projectId ? [scope.projectId] : [];
    const wider = targets.length ? undefined : scope.organizationId ? 'organization' as const : 'global' as const;
    let narrowed: { projectId?: string; projectIds?: string[]; organizationId?: string };
    let lostProjects: string[] = [];
    if (reach.length) {
      let kept = targets.filter((projectId) => reach.includes(projectId));
      if (!kept.length && reach.includes(ownProjectId)) kept = [ownProjectId];
      if (!kept.length) return undefined;
      lostProjects = targets.filter((projectId) => !reach.includes(projectId));
      narrowed = { ...(kept.length === 1 ? { projectId: kept[0] } : { projectIds: kept }), organizationId };
    } else {
      narrowed = { ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.projectIds?.length ? { projectIds: scope.projectIds } : {}), organizationId };
    }
    try { this.assertScopeWithin(delegation, narrowed); } catch { return undefined; }
    return { scope: narrowed, lost: { projectIds: lostProjects, ...(wider && (reach.length || !scope.organizationId) ? { wider } : {}) } };
  }

  private assertScopeWithin(parent: Pick<ScopedToken | HumanDelegation, 'projectId' | 'projectIds' | 'organizationId'>,
    target: { projectId?: string; projectIds?: string[]; organizationId?: string }): void {
    if (parent.organizationId && target.organizationId !== parent.organizationId)
      throw new Error(`delegation is scoped to organization ${parent.organizationId}`);
    const targets = target.projectIds?.length ? target.projectIds : target.projectId ? [target.projectId] : [];
    if (parent.projectId && (targets.length !== 1 || targets[0] !== parent.projectId))
      throw new Error(`delegation is scoped to project ${parent.projectId}`);
    if (parent.projectIds?.length && (!targets.length
      || targets.some((projectId) => !parent.projectIds!.includes(projectId))))
      throw new Error(`delegation is scoped to selected projects ${parent.projectIds.join(', ')}`);
  }

  private async delegationDescendsFrom(record: HumanDelegation, ancestorId: string): Promise<boolean> {
    let current: HumanDelegation | undefined = record;
    const visited = new Set<string>();
    while (current && !visited.has(current.id)) {
      if (current.id === ancestorId) return true;
      visited.add(current.id);
      const up: string | undefined = current.widenedFrom ?? current.parentDelegationId;
      current = up ? (await this.delegation(up)) : undefined;
    }
    return false;
  }

  /**
   * The person's delegation of a task widened to `scope` because someone
   * who may grant it there approved it (task #1307): an Authorizer, or a person
   * not acting for this one. The task keeps acting for its person — whose
   * tasks Sign out everywhere stops, whose personal items it may use, whose
   * GitHub account it commits as — instead of becoming the approver's. A new
   * delegation linked to the one it widens (`widenedFrom`): withdrawing that
   * one, the task's, or anything that one stood on withdraws this too. Host
   * code calls it once the approver's authority was checked
   * (KarmaxApi.assertMayDecidePermission); it is never reachable from a bearer.
   */
  async widenDelegation(id: string, scope: { projectId?: string; projectIds?: string[]; organizationId?: string },
    by: { principal: string; requestId?: string }): Promise<HumanDelegation> {
    const current = (await this.delegation(id));
    if (!current) throw new Error('invalid or withdrawn human delegation');
    // Never out of its organization (a global scope is not a widening an approval makes).
    if (current.organizationId && scope.organizationId !== current.organizationId)
      throw new Error(`delegation is scoped to organization ${current.organizationId}`);
    return this.issueDelegation({ taskId: current.taskId, humanUserId: current.humanUserId,
      projectId: scope.projectIds?.length ? undefined : scope.projectId, projectIds: scope.projectIds,
      organizationId: current.organizationId ?? scope.organizationId, externalIdentities: current.externalIdentities,
      ...(current.githubAccountChosenByPerson ? { githubAccountChosenByPerson: true as const } : {}),
      ...(current.githubAccountKeptFrom ? { githubAccountKeptFrom: current.githubAccountKeptFrom } : {}),
      widenedFrom: current.id, widenedBy: by });
  }

  /** Pin a human subject to a task from an already verified bearer. For an
   * interactive human, the external identity was selected by trusted host code;
   * an agent may only inherit its existing pinned identity unchanged, carry
   * the person's own active account that host code read for it
   * (`githubAccountChosenByPerson`), or keep the receiving task's own
   * (`keepsGithubAccountOf`; `githubAccountRefusal` says when it may not). */
  async delegateHuman(token: string, args: HumanDelegationArgs): Promise<HumanDelegation | undefined> {
    const parent = (await this.verify(token));
    if (!parent?.humanSubject) return undefined;
    this.assertScopeWithin(parent, args);
    const refusal = await this.githubAccountRefusal(parent, args);
    if (refusal) throw new GithubAccountSubstitution(refusal);
    const differs = parent.kind === 'agent'
      && args.externalIdentities?.githubAccountId !== parent.externalIdentities?.githubAccountId;
    const kept = differs && !!args.keepsGithubAccountOf && !!args.externalIdentities?.githubAccountId
      && (await this.taskDelegationAccount(args.keepsGithubAccountOf, args.taskId)) === args.externalIdentities?.githubAccountId;
    const chosenByPerson = differs && !kept && args.githubAccountChosenByPerson === true;
    const { githubAccountChosenByPerson: _chosen, keepsGithubAccountOf: _kept, ...delegated } = args;
    return (await this.issueDelegation({ ...delegated, humanUserId: parent.humanSubject.userId,
      ...(chosenByPerson ? { githubAccountChosenByPerson: true as const } : {}),
      ...(kept ? { githubAccountKeptFrom: args.keepsGithubAccountOf } : {}),
      externalIdentities: args.externalIdentities ?? parent.externalIdentities,
      parentDelegationId: parent.delegationId }));
  }

  /**
   * Why a delegation for `args` may not be made from `parent`, an agent's
   * bearer, for the GitHub account it names; undefined when it may. An agent
   * never makes a task act as an account other than the one it has: its own
   * pin, the person's active account host code read for it, or the receiving
   * task's own account, carried by that task's earlier delegation (approving
   * another task's project access re-makes that task's delegation from the
   * approver's bearer, and must not move it to the approver's account, nor
   * depend on it).
   */
  async githubAccountRefusal(parent: Pick<ScopedToken, 'kind' | 'externalIdentities'>, args: HumanDelegationArgs): Promise<string | undefined> {
    if (parent.kind !== 'agent') return undefined;
    const wanted = args.externalIdentities?.githubAccountId;
    const own = parent.externalIdentities?.githubAccountId;
    if (wanted === own) return undefined;
    if (wanted && args.githubAccountChosenByPerson === true) return undefined;
    // (Kept only as an account: a delegation without one falls back to the bearer's.)
    if (wanted && args.keepsGithubAccountOf && (await this.taskDelegationAccount(args.keepsGithubAccountOf, args.taskId)) === wanted) return undefined;
    return `an agent acting as ${own ? `GitHub account ${own}` : 'no GitHub account'} cannot make a task act as `
      + `${wanted ? `GitHub account ${wanted}` : 'no GitHub account'}: that is not the account the task already has`;
  }

  /** The GitHub account `id`, a delegation of `taskId`, carries (`null` for
   * none); undefined when it is not one of that task's. */
  private async taskDelegationAccount(id: string, taskId: string): Promise<string | null | undefined> {
    const record = ((await this.store?.getHumanDelegation(id)) as unknown as HumanDelegation | undefined) ?? this.delegations.get(id);
    if (!record || record.taskId !== taskId) return undefined;
    return record.externalIdentities?.githubAccountId ?? null;
  }

  /** Pin the subject of a live human session to a scope already authorized by
   * the durable authorization service. Browser API tokens are narrowed to the
   * project in the current route, so their resource scope cannot also be used as
   * the authority boundary for an explicitly verified multi-project,
   * organization, or global task grant. This trusted path deliberately accepts
   * only an interactive human — delegated agents must keep using
   * `delegateHuman`, which enforces strict scope attenuation. */
  async delegateAuthorizedInteractiveHuman(token: string, args: HumanDelegationArgs): Promise<HumanDelegation | undefined> {
    const parent = (await this.verify(token));
    if (!parent?.humanSubject) return undefined;
    if (parent.kind !== 'human' || parent.humanSubject.presence !== 'interactive')
      throw new Error('authorized delegation requires an interactive human');
    const { githubAccountChosenByPerson: _root, keepsGithubAccountOf: _kept, ...delegated } = args;
    return (await this.issueDelegation({ ...delegated, humanUserId: parent.humanSubject.userId,
      externalIdentities: args.externalIdentities ?? parent.externalIdentities }));
  }

  /** Pin a person as the human subject of a run they started from a chat bot
   * (wiki planned/assistant §3). No bearer of theirs is present: trusted host
   * code has established that they asked, through a chat account they linked
   * to their tavya account (src/integrations/chat-links.ts), and has already
   * cut the run's grant to what they hold. Never reachable from a request. */
  async delegateLinkedPerson(userId: string, args: HumanDelegationArgs): Promise<HumanDelegation> {
    const { githubAccountChosenByPerson: _root, keepsGithubAccountOf: _kept, ...delegated } = args;
    return this.issueDelegation({ ...delegated, humanUserId: userId });
  }

  /** Derive a child-task delegation from durable parent provenance. This is used
   * by workflow activities after the short-lived parent bearer is gone. */
  async deriveHumanDelegation(parentDelegationId: string, args: {
    taskId: string; projectId?: string; projectIds?: string[]; organizationId?: string;
  }): Promise<HumanDelegation> {
    const parent = (await this.delegation(parentDelegationId));
    if (!parent) throw new Error('invalid or withdrawn human delegation');
    this.assertScopeWithin(parent, args);
    return (await this.issueDelegation({ ...args, humanUserId: parent.humanUserId,
      externalIdentities: parent.externalIdentities, parentDelegationId }));
  }

  private async issueDelegation(args: {
    taskId: string; humanUserId: string; projectId?: string; projectIds?: string[]; organizationId?: string;
    externalIdentities?: ExternalIdentityClaims; githubAccountChosenByPerson?: true; githubAccountKeptFrom?: string; parentDelegationId?: string;
    widenedFrom?: string; widenedBy?: HumanDelegation['widenedBy'];
  }): Promise<HumanDelegation> {
    const issuedAt = Date.now();
    const expiresAt = DELEGATION_NO_EXPIRY;
    const record: HumanDelegation = {
      id: `dlg_${crypto.randomBytes(12).toString('hex')}`, taskId: args.taskId, humanUserId: args.humanUserId,
      projectId: args.projectId, projectIds: args.projectIds?.length ? [...new Set(args.projectIds)] : undefined,
      organizationId: args.organizationId, externalIdentities: args.externalIdentities,
      ...(args.githubAccountChosenByPerson ? { githubAccountChosenByPerson: true as const } : {}),
      ...(args.githubAccountKeptFrom ? { githubAccountKeptFrom: args.githubAccountKeptFrom } : {}),
      parentDelegationId: args.parentDelegationId,
      ...(args.widenedFrom ? { widenedFrom: args.widenedFrom, ...(args.widenedBy ? { widenedBy: args.widenedBy } : {}) } : {}),
      issuedAt, expiresAt,
    };
    if (this.store) (await this.store.putHumanDelegation(record.id, record as unknown as Record<string, unknown>, expiresAt));
    else this.delegations.set(record.id, record);
    return record;
  }

  async mint(args: MintArgs): Promise<{ token: string; record: ScopedToken }> {
    const id = `tok_${crypto.randomBytes(12).toString('hex')}`;
    const parent = args.parentTokenId ? (await this.tokenById(args.parentTokenId)) : undefined;
    if (args.parentTokenId && !parent) throw new Error('invalid or expired parent token');
    if (parent) this.assertScopeWithin(parent, args);
    const delegationId = args.delegationId ?? parent?.delegationId;
    const delegation = delegationId ? (await this.delegation(delegationId)) : undefined;
    if (delegationId && (!delegation || delegation.taskId !== args.taskId)) {
      const withdrawal = delegation ? undefined : (await this.withdrawal(delegationId));
      if (withdrawal) throw new HumanDelegationWithdrawn(delegationId, withdrawal === 'lapsed' ? 'unrecorded' : withdrawal,
        withdrawal === 'revoked' ? (await this.revokedByName(args.taskId)) : undefined);
      throw new Error('invalid or task-mismatched human delegation');
    }
    if (delegation) this.assertScopeWithin(delegation, args);
    if (parent && delegation && (!parent.humanSubject
      || parent.humanSubject.userId !== delegation.humanUserId
      || parent.delegationId && !(await this.delegationDescendsFrom(delegation, parent.delegationId))))
      throw new Error('child token human delegation does not descend from its parent token');
    const grantorCaps = parent ? attenuate(args.grantorCaps, parent.caps) : args.grantorCaps;
    const system = args.bearer === 'system';
    if (system && !args.principal.startsWith('system:')) throw new Error('only a system principal mints a token tavya itself holds');
    const expiresAt = Math.min(Date.now() + (args.ttlMs ?? 24 * 60 * 60 * 1000), parent?.expiresAt ?? Number.MAX_SAFE_INTEGER);
    const record: ScopedToken = {
      id,
      taskId: args.taskId,
      profileId: args.profileId,
      role: args.role,
      ...(args.participant ? { participant: args.participant } : {}),
      principal: args.principal,
      projectId: args.projectId,
      projectIds: args.projectIds?.length ? [...new Set(args.projectIds)] : undefined,
      organizationId: args.organizationId,
      caps: attenuate(args.ceiling, grantorCaps),
      issuedAt: Date.now(),
      expiresAt,
      parentTokenId: args.parentTokenId,
      audience: args.audience ?? 'karmax-platform',
      executionId: args.executionId,
      executionAttempt: args.executionAttempt,
      executionRunId: args.executionRunId,
      worldGeneration: args.worldGeneration,
      // Its kind and actor say who holds it, not who granted it: a task a trigger started carries
      // `system:triggers` as its principal, and so does every task its agents create, yet each turn's
      // token is held by that task's agent (tavya-error 8575fa6d74aa8edf: read as tavya's own, it was
      // refused the person's relay, and escaped every rule for agents).
      kind: system ? 'system' : 'agent',
      actor: system
        ? { kind: 'system', principal: args.principal }
        : { kind: 'task-agent', taskId: args.taskId, profileId: args.profileId, role: args.role },
      ...(args.externalIdentities ? { externalIdentities: args.externalIdentities } : {}),
      ...(delegation ? {
        humanSubject: { kind: 'user' as const, userId: delegation.humanUserId, presence: 'delegated' as const,
          externalIdentities: delegation.externalIdentities },
        delegationId: delegation.id,
        externalIdentities: delegation.externalIdentities,
        ...(args.beyondPerson ? { personBound: { userId: delegation.humanUserId, beyond: [...new Set(args.beyondPerson)],
          ...(args.beyondPersonProjects?.length ? { beyondProjects: [...new Set(args.beyondPersonProjects)] } : {}) } } : {}),
      } : {}),
      ...(args.approvals?.length ? { approvedBy: args.approvals } : {}),
    };
    return (await this.issue(record));
  }

  /**
   * Mint a token for a (non-task) principal such as a logged-in user. A person's token decides for them
   * (`ScopedToken.decides`) unless `decides: false`, and never when it stands for an app grant
   * (`identitySessionId` `grant_…`): every token a person's credential can be traded for outside a browser
   * is one, so nothing an agent can obtain decides, whatever its caller asks (#1816).
   */
  async mintPrincipal(principal: string, caps: Capability[], projectId?: string, ttlMs = 12 * 60 * 60 * 1000, organizationId?: string, identitySessionId?: string,
    options: { shares?: Capability[]; decides?: boolean } = {}): Promise<{ token: string; record: ScopedToken }> {
    const id = `tok_${crypto.randomBytes(12).toString('hex')}`;
    const userId = principal.startsWith('user:') && principal.length > 5 ? principal.slice(5) : undefined;
    const system = principal.startsWith('system:');
    const decides = !!userId && options.decides !== false && !isAppGrantSession(identitySessionId);
    const record: ScopedToken = {
      id,
      taskId: '*',
      profileId: 'user',
      identitySessionId,
      principal,
      projectId,
      organizationId,
      caps,
      ...(options.shares ? { shares: options.shares } : {}),
      issuedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      audience: 'karmax-platform',
      kind: system ? 'system' : 'human',
      actor: system ? { kind: 'system', principal }
        : userId ? { kind: 'interactive-human', userId }
        : { kind: 'autonomous', principal },
      ...(userId ? { humanSubject: { kind: 'user' as const, userId, presence: 'interactive' as const } } : {}),
      ...(decides ? { decides: true as const } : {}),
    };
    return (await this.issue(record));
  }

  async verify(token: string): Promise<ScopedToken | undefined> {
    const digest = this.digest(token);
    // A durable authority deliberately checks shared state on every request so
    // revocation by another gateway replica takes effect immediately.
    const record = this.store
      ? (await this.store.getScopedToken(digest)) as unknown as ScopedToken | undefined
      : this.tokens.get(digest);
    if (record && record.expiresAt > Date.now()) {
      if (record.identitySessionId && !(await this.sessionValidator?.(record.identitySessionId,
        record.principal.slice(5)).catch(() => false))) {
        await this.revoke(token);
        return undefined;
      }
      const subject = record.humanSubject?.userId
        ?? (record.actor?.kind === 'interactive-human' ? record.actor.userId : undefined);
      const users = new Set([subject, record.principal.startsWith('user:') ? record.principal.slice(5) : undefined]);
      for (const userId of users)
        if (userId && await this.store?.kvGet(`account-closed:${userId}`)) return undefined;
      if (record.parentTokenId && !(await this.tokenById(record.parentTokenId))) return undefined;
      if (record.delegationId) {
        const delegation = (await this.delegation(record.delegationId));
        if (!delegation || delegation.taskId !== record.taskId
          || delegation.humanUserId !== record.humanSubject?.userId
          || delegation.externalIdentities?.githubAccountId !== record.externalIdentities?.githubAccountId
          || delegation.externalIdentities?.githubAccountId !== record.humanSubject?.externalIdentities?.githubAccountId)
          return undefined;
      }
      return record;
    }
    if (record) {
      this.tokens.delete(digest);
      (await this.store?.revokeScopedToken({ tokenHash: digest }));
    }
    return undefined;
  }

  /**
   * What a connection authenticated with `token` stands on, for deciding when
   * it must check the token again (`AuthoritySubject`): the token and every
   * ancestor (revoking a parent invalidates its children), by digest and id;
   * its delegations; its principal and human subject; its projects and
   * organization. Undefined when the token is not valid now.
   */
  async dependencies(token: string): Promise<{ record: ScopedToken; tokens: Set<string>; delegations: Set<string>;
    principals: Set<string>; projects: Set<string>; organizations: Set<string> } | undefined> {
    const record = await this.verify(token);
    if (!record) return undefined;
    const tokens = new Set([this.digest(token), record.id]);
    const delegations = new Set<string>(), principals = new Set<string>(), projects = new Set<string>(), organizations = new Set<string>();
    for (let current: ScopedToken | undefined = record; current;) {
      principals.add(current.principal);
      if (current.humanSubject?.userId) principals.add(`user:${current.humanSubject.userId}`);
      for (const projectId of [current.projectId, ...(current.projectIds ?? [])]) if (projectId) projects.add(projectId);
      if (current.organizationId) organizations.add(current.organizationId);
      if (current.delegationId) delegations.add(current.delegationId);
      const parentId: string | undefined = current.parentTokenId;
      if (!parentId || tokens.has(parentId)) break;
      tokens.add(parentId);
      const parent = await this.tokenRow(parentId);
      if (parent) tokens.add(parent.tokenHash);
      current = parent?.record;
    }
    for (const id of delegations) {
      for (let next = (await this.delegation(id))?.parentDelegationId; next && !delegations.has(next);) {
        delegations.add(next);
        next = (await this.delegation(next))?.parentDelegationId;
      }
    }
    if (record.taskId && record.taskId !== '*') {
      const projectId = await this.store?.taskProjectIdAsync(record.taskId);
      if (projectId) projects.add(projectId);
    }
    return { record, tokens, delegations, principals, projects, organizations };
  }

  private async tokenRow(id: string): Promise<{ tokenHash: string; record: ScopedToken } | undefined> {
    if (this.store) return (await this.store.scopedTokenRowById(id)) as { tokenHash: string; record: ScopedToken } | undefined;
    for (const [tokenHash, record] of this.tokens) if (record.id === id) return { tokenHash, record };
    return undefined;
  }

  /** Where a refused capability was looked for, in words a person and an
   * agent can both act on: the project and organization, by name and id. */
  private async describeScope(record: ScopedToken, scope?: { projectId?: string; taskId?: string; organizationId?: string }): Promise<string> {
    const projectId = scope?.projectId ?? (scope?.taskId ? await this.store?.taskProjectIdAsync(scope.taskId) : undefined)
      ?? (scope?.organizationId ? undefined : record.projectId);
    const project = projectId ? await this.store?.getProject(projectId) : undefined;
    const organizationId = scope?.organizationId ?? project?.organizationId ?? record.organizationId;
    const organization = organizationId ? await this.store?.getOrganization(organizationId) : undefined;
    const named = (kind: string, id: string, name?: string) => name ? `${kind} ${JSON.stringify(name)} (${id})` : `${kind} ${id}`;
    if (projectId && organizationId)
      return `in ${named('project', projectId, project?.name)} of ${named('organization', organizationId, organization?.name)}`;
    if (projectId) return `in ${named('project', projectId, project?.name)}`;
    if (organizationId) return `in ${named('organization', organizationId, organization?.name)}`;
    return 'across the installation (the request names no project or organization)';
  }

  /** Verify the token and check it allows the requested capability. */
  async check(token: string, capability: Capability, scope?: { projectId?: string; taskId?: string; organizationId?: string;
    audience?: ScopedToken['audience']; executionId?: string; worldGeneration?: number }): Promise<{ ok: boolean; record?: ScopedToken; reason?: string; missing?: Capability; fence?: FenceCause }> {
    const record = (await this.verify(token));
    if (!record) return { ok: false, reason: 'invalid or expired token', fence: 'signed-out' };
    // A person acting in another project of the organization their session was minted for is judged there.
    const judged = (await this.personElsewhere(record, scope)) ?? record;
    if (!allows(judged.caps, capability) && !(OWN_TASK_CAPABILITIES.has(capability)
      && allows(judged.caps, 'task:manage-own') && scope?.taskId && await this.ownsTask(judged, scope.taskId)))
      return { ok: false, record, missing: capability, reason: `missing capability ${capability} ${(await this.describeScope(judged, scope))}` };
    const fence = await this.fence(judged, capability, scope);
    if (fence.reason) return { ok: false, record, reason: fence.reason, ...(fence.cause ? { fence: fence.cause } : {}) };
    const projectId = fence.projectId;
    // A turn acting for a person holds what came from them only while they still do.
    const boundWhere = record.personBound && this.personCapabilities && !allows(record.personBound.beyond, capability)
      ? projectId ?? record.projectId ?? (record.taskId !== '*' ? await this.store?.taskProjectIdAsync(record.taskId) : undefined) : undefined;
    if (record.personBound && this.personCapabilities && !allows(record.personBound.beyond, capability)
      && !(boundWhere && record.personBound.beyondProjects?.includes(boundWhere))) {
      const where = boundWhere;
      const held = await this.personCapabilities(record.personBound.userId, where, record.organizationId ?? scope?.organizationId).catch(() => [] as Capability[]);
      // `task:manage-own` covers only the person's own work: this turn's tasks, or tasks the person created.
      if (!allows(held, capability) && !(OWN_TASK_CAPABILITIES.has(capability) && allows(held, 'task:manage-own') && scope?.taskId
        && (await this.ownsTask(record, scope.taskId) || await this.createdBy(record.personBound.userId, scope.taskId)))
        // A vault credential the person gave it lasts while they could still grant it (`credentialGrantsNow`).
        && !(capability.startsWith('use-credential:') && where && this.store
          && (await (await import('./task-authority.js')).credentialGrantsNow([capability], held, where, this.store)).length > 0))
        return { ok: false, record, missing: capability,
          reason: `missing capability ${capability}: the person this task acts for no longer holds it ${(await this.describeScope(record, { ...scope, ...(where ? { projectId: where } : {}) }))}` };
    }
    // What only an approval gives it holds while its approver could still give it.
    const approvals = record.approvedBy?.filter((approval) => allows([approval.capability], capability)) ?? [];
    if (approvals.length) {
      const approved = new Set(record.approvedBy!.map((approval) => approval.capability));
      const otherwise = allows(record.caps.filter((held) => !approved.has(held)), capability);
      // Where it was approved: the task's own project, as at the turn's start (`taskAuthorityNow`).
      if (!otherwise && !(await someAsync(approvals, (approval) => approvalHolds(this.store, approval,
        { taskId: record.taskId, ...(record.organizationId ? { organizationId: record.organizationId } : {}) }))))
        return { ok: false, record, missing: capability,
          reason: `missing capability ${capability}: whoever approved it for this task can no longer grant it` };
    }
    // Origin task identity restricts only the explicit task:manage-own fallback.
    // Ordinary named capabilities continue to authorize peer work in scope.
    return { ok: true, record };
  }

  /**
   * The fences a token's scope puts around `capability` in `scope`, whatever
   * capabilities it holds: the project's organization, a project move, the
   * audience, the execution lease, the world generation, and the projects or
   * organization the token is scoped to. A reason when one refuses. The
   * permission engine asks it for decisions that are not a capability (a
   * file share: src/platform/authz/rules/file-shares.ts).
   */
  async scopeRefusal(record: ScopedToken, capability: Capability, scope?: { projectId?: string; taskId?: string; organizationId?: string;
    audience?: ScopedToken['audience']; executionId?: string; worldGeneration?: number }): Promise<{ reason: string } | undefined> {
    const { reason } = await this.fence(record, capability, scope);
    return reason ? { reason } : undefined;
  }

  /** `scopeRefusal`, with the project the scope resolved to (a task's own). */
  private async fence(record: ScopedToken, capability: Capability, scope?: { projectId?: string; taskId?: string; organizationId?: string;
    audience?: ScopedToken['audience']; executionId?: string; worldGeneration?: number }): Promise<{ reason?: string; projectId?: string; cause?: FenceCause }> {
    // Resolve the tenant from durable ownership, including callers that pass
    // only a project/task ID. A transfer must immediately fence old org tokens.
    // A task decides its own project: a scope that pairs it with another one
    // would otherwise be checked against the project the caller named.
    const taskProjectId = scope?.taskId ? (await this.store?.taskProjectIdAsync(scope.taskId)) : undefined;
    if (taskProjectId && scope?.projectId && taskProjectId !== scope.projectId)
      return { reason: 'task belongs to another project', cause: 'elsewhere' };
    const projectId = scope?.projectId ?? taskProjectId;
    const projectOrganization = projectId ? await this.store?.projectOrganizationAsync(projectId) : undefined;
    if (projectOrganization && record.organizationId && projectOrganization !== record.organizationId)
      return { reason: 'project belongs to another organization', cause: 'other-organization' };
    if (projectId && !capability.endsWith(':read') && !capability.startsWith('project:transfer-')) {
      const lock = await this.store?.kvGet(`project-transfer-lock:${projectId}`);
      if (lock && JSON.parse(lock).expiresAt > Date.now()
        && !(JSON.parse(lock).kind === 'delete' && capability === 'project:delete'))
        return { reason: 'project move in progress; retry when it finishes', cause: 'moving' };
    }
    if (scope?.taskId && await this.store?.kvGet(`project-transfer-history:${scope.taskId}`)
      && ['task:signal', 'task:create', 'task:edit', 'task:conversation:message', 'task:review:execute', 'task:git:publish',
        'resolve-decision', 'confirm-decision', 'review:approve'].includes(capability))
      return { reason: 'This task is history from before the project moved. Start a new task to continue work.', cause: 'history' };

    // Historical records predate the audience field and are platform-only by
    // construction. Treat them as this audience during their bounded TTL.
    if ((record.audience ?? 'karmax-platform') !== (scope?.audience ?? 'karmax-platform'))
      return { reason: 'token audience mismatch' };
    if (scope?.executionId && record.executionId && scope.executionId !== record.executionId)
      return { reason: 'token execution lease mismatch' };
    if (scope?.worldGeneration != null && record.worldGeneration != null && scope.worldGeneration !== record.worldGeneration)
      return { reason: 'token world generation mismatch' };
    if (record.projectId && projectId && record.projectId !== projectId)
      return { reason: `token is scoped to project ${record.projectId}`, cause: 'elsewhere' };
    if (record.projectIds?.length && projectId && !record.projectIds.includes(projectId))
      return { reason: `token is scoped to selected projects ${record.projectIds.join(', ')}`, cause: 'elsewhere' };
    if (record.organizationId && scope?.organizationId && record.organizationId !== scope.organizationId)
      return { reason: `token is scoped to organization ${record.organizationId}`, cause: 'other-organization' };
    return { projectId };
  }

  /**
   * A person's session as if minted for the project a check names, when that
   * is another project of the same organization (wiki
   * features/permission-engine § A person is judged where they act). The
   * console and app grants mint a person's token for the project the request's
   * address names, so an action that reaches another project of the
   * organization — a store task installed in its CEO project, a conversation
   * forked from another project, a dependency on another project's task — was
   * refused as "token is scoped to project …" although the person holds the
   * right there. A person is judged by their own current grants there, limited
   * by their app grant (`connectPersonSessions`), exactly as a request
   * addressed to that project would be. Undefined for everything else: agents,
   * delegations and every other bearer stay inside their token, and no
   * session leaves its organization (whose sign-in rules admitted it).
   */
  private async personElsewhere(record: ScopedToken, scope?: { projectId?: string; taskId?: string; organizationId?: string }): Promise<ScopedToken | undefined> {
    const userId = this.personSessionCapabilities && record.organizationId ? personSessionUser(record) : undefined;
    if (!userId) return undefined;
    const projectId = scope?.projectId ?? (scope?.taskId ? await this.store?.taskProjectIdAsync(scope.taskId) : undefined);
    if (!projectId || projectId === record.projectId) return undefined;
    if (scope?.organizationId && scope.organizationId !== record.organizationId) return undefined;
    if ((await this.store?.projectOrganizationAsync(projectId)) !== record.organizationId) return undefined;
    const caps = await this.personSessionCapabilities!(userId, record.identitySessionId, { projectId, organizationId: record.organizationId! })
      .catch(() => [] as Capability[]);
    return { ...record, projectId, projectIds: undefined, caps };
  }

  /** Whether `userId` created `taskId` or one of its ancestors (their own work, which `task:manage-own` covers). */
  private async createdBy(userId: string, taskId: string): Promise<boolean> {
    const seen = new Set<string>();
    let id: string | undefined = taskId;
    while (id && !seen.has(id)) {
      seen.add(id);
      const task: TaskRecord | undefined = await this.store?.taskMetadataAsync(id);
      if (!task) return false;
      if (task.createdBy?.kind === 'user' && task.createdBy.userId === userId) return true;
      id = task.parentTaskId;
    }
    return false;
  }

  private async ownsTask(record: ScopedToken, taskId: string): Promise<boolean> {
    // The actor owns work, never the human whose authority it was delegated.
    const actor = record.actor;
    if (!actor) return false;
    // Legacy workflow tokens use a system principal but still carry a concrete
    // originating task. Interactive and autonomous principal tokens carry '*'.
    const originTaskId = actor.kind === 'task-agent' ? actor.taskId
      : actor.kind === 'system' && record.taskId !== '*' ? record.taskId : undefined;
    const seen = new Set<string>();
    let id: string | undefined = taskId;
    while (id && !seen.has(id)) {
      seen.add(id);
      if (originTaskId && id === originTaskId) return true;
      const task: TaskRecord | undefined = await this.store?.taskMetadataAsync(id);
      if (!task) return false;
      const creator = task.createdBy;
      if (actor.kind === 'interactive-human' && creator?.kind === 'user' && creator.userId === actor.userId) return true;
      if (actor.kind === 'autonomous' && creator?.kind === 'avatar' && actor.principal === `avatar:${creator.avatarId}`) return true;
      if (originTaskId && creator?.kind === 'task-agent' && creator.taskId === originTaskId) return true;
      id = task.parentTaskId;
    }
    return false;
  }

  /** Revoke a token known only by id (its value is never stored). */
  async revokeById(tokenId: string) {
    for (const [digest, record] of this.tokens) if (record.id === tokenId) this.tokens.delete(digest);
    (await this.store?.revokeScopedToken({ tokenId }));
  }

  async revoke(token: string) {
    const digest = this.digest(token);
    const record = this.tokens.get(digest);
    this.tokens.delete(digest);
    (await this.store?.revokeScopedToken(record ? { tokenId: record.id } : { tokenHash: digest }));
  }

  async revokeTaskDelegation(taskId: string): Promise<number> {
    if (this.store) return (await this.store.revokeHumanDelegationsForTask(taskId));
    let revoked = 0;
    for (const [id, record] of this.delegations) if (record.taskId === taskId) {
      // What was derived from it is handed to its parent (Store.revokeHumanDelegations).
      for (const child of this.delegations.values()) if (child.parentDelegationId === id) child.parentDelegationId = record.parentDelegationId;
      this.delegations.delete(id); revoked++;
    }
    return revoked;
  }
}

async function someAsync<T>(items: T[], test: (item: T) => Promise<boolean>): Promise<boolean> {
  for (const item of items) if (await test(item)) return true;
  return false;
}
