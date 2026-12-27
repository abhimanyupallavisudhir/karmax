/**
 * A task's Authorizer: who decides its requests for more — permissions,
 * a held task's authorization, vault credentials and spending (wiki
 * features/task-authorizer). `params.authorizer` is a list of selectors, the
 * ones audiences already use, defaulting to the task's creator. A request goes
 * to those of them who can grant it now; when none can, it goes where it went
 * before this field existed: everyone who can (KarmaxApi.permissionGrantors).
 *
 * This module is pure: selectors, their checks, and the kv keys of the
 * "Approve all I hold" opt-in and its record.
 */
import { canonicalSelector, documentedSelector } from './authorizer.js';

/** The field's name (task params, Task defaults, the task form). */
export const AUTHORIZER_FIELD = 'authorizer';
/** Built-in default: whoever created the task (a person, or the agent that made it). */
export const AUTHORIZER_DEFAULT: readonly string[] = ['@creator'];
/** At most this many selectors. */
export const AUTHORIZER_MAX = 16;

/** The people audiences a field may name besides `user:` and `@team:` (src/store/task-audience.ts). */
const PEOPLE_SPECIALS = ['@creator', '@maintainers', '@admins', '@superadmins', '@owners'];

/** What kind of decider a selector names. */
export type AuthorizerKind = 'creator' | 'people' | 'task' | 'avatar';

export function authorizerKind(selector: string): AuthorizerKind {
  if (selector === '@creator') return 'creator';
  if (selector.startsWith('task:')) return 'task';
  if (selector.startsWith('avatar:')) return 'avatar';
  return 'people';
}

/**
 * A field value as stored: canonical selectors (`authorizer:<id>` → `avatar:<id>`),
 * deduplicated, in the order given. Accepts an array or a comma/newline
 * separated string. Throws a message fit for a 400 on anything else; an empty
 * list is refused (no Authorizer is "everyone who can": leave the field unset).
 */
export function normalizeAuthorizer(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,]/) : undefined;
  if (!raw) throw new Error('authorizer must be a list of selectors, e.g. ["@creator"] or ["user:<id>", "@team:leads"]');
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw new Error('authorizer entries must be strings');
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const selector = canonicalSelector(trimmed);
    if (!validSelector(selector)) throw new Error(`authorizer: ${trimmed} is not a person, team or agent. `
      + 'Use @creator, user:<id>, @team:<slug>, @maintainers, @admins, @superadmins, @owners, task:<id> (that task’s agent) or authorizer:<id>.');
    if (!out.includes(selector)) out.push(selector);
  }
  if (!out.length) throw new Error('authorizer needs at least one person, team or agent; leave it unset for the default');
  if (out.length > AUTHORIZER_MAX) throw new Error(`authorizer may name at most ${AUTHORIZER_MAX}`);
  return out;
}

function validSelector(selector: string): boolean {
  if (PEOPLE_SPECIALS.includes(selector)) return true;
  const [prefix, ...rest] = selector.split(':');
  const id = rest.join(':');
  if (!id || /\s/.test(id)) return false;
  return prefix === 'user' || prefix === '@team' || prefix === 'task' || prefix === 'avatar';
}

/** A stored value read leniently (a hand-edited or older value): undefined when unusable. */
export function storedAuthorizer(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  try { return normalizeAuthorizer(value); } catch { return undefined; }
}

/** As people and agents read it (`avatar:<id>` → `authorizer:<id>`). */
export const documentedAuthorizer = (selectors: string[]): string[] => selectors.map(documentedSelector);

/**
 * How a request was routed, kept on it for its card: the Authorizers asked,
 * or — when none could grant it — those that could not and the fallback
 * ("everyone who can"), or the person whose opt-in approved it at once.
 */
export interface AuthorizerRoute {
  /** The task's Authorizer field as it was read (stored selectors). */
  field: string[];
  /** Principals asked as its Authorizers (`user:`, `task:`, `avatar:`). */
  asked: string[];
  /** None could grant it: the request went to everyone who can. */
  fallback?: true;
  /** Its Authorizers who could not grant it (principals), for the card's tip. */
  unable?: string[];
  /** Approved at once under this person's "Approve all I hold". */
  auto?: { userId: string; at: number; /** Taken back since (POST /api/auto-approvals/:id/revoke). */ revoked?: { by: string; at: number } };
}

/** The kinds of request "Approve all I hold" may approve. A person's own
 *  items, app connections, spends and installing the GitHub App never are; a
 *  repository-access request only when the person administers that repository
 *  on GitHub at that moment (src/integrations/repository-access.ts). */
export type AutoApprovableKind = 'permission' | 'authorization' | 'credential' | 'repository-access'
  /** Only records from before 2026-12-28, when it also approved spends within an approval budget. */
  | 'spend';

/** A person's opt-in, per organization (Profile → Access). Only they set it, from their own session. */
export const autoApproveKey = (userId: string, organizationId: string) => `auto-approve:${userId}:${organizationId}`;
export const autoApprovePrefix = (userId: string) => `auto-approve:${userId}:`;
/** An organization's switch (Settings → Security): `disabled` stops every automatic approval there. Absent: allowed. */
export const autoApproveOrganizationKey = (organizationId: string) => `auto-approve:organization:${organizationId}`;

/** One automatic approval, kept for the person's list and its Revoke:
 *  kv `auto-approved:<userId>:<organizationId>:<at, 13 digits>:<requestId>`. */
export interface AutoApproval {
  kind: AutoApprovableKind;
  requestId: string;
  taskId: string;
  projectId: string;
  organizationId: string;
  userId: string;
  at: number;
  /** What it granted, in words (the request's ask). */
  what: string;
  revoked?: { by: string; at: number };
}
export const autoApprovalPrefix = (userId: string, organizationId: string) => `auto-approved:${userId}:${organizationId}:`;
export const autoApprovalKey = (record: Pick<AutoApproval, 'userId' | 'organizationId' | 'at' | 'requestId'>) =>
  `${autoApprovalPrefix(record.userId, record.organizationId)}${String(record.at).padStart(13, '0')}:${record.requestId}`;
/** Where a request's record is, by its id: kv `auto-approved-request:<requestId>` → the record's key. */
export const autoApprovalIndexKey = (requestId: string) => `auto-approved-request:${requestId}`;
