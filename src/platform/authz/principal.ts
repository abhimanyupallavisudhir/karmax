/**
 * Who is asking — resolved once per decision (wiki SPEC §8.7, features/permission-engine).
 *
 * Every bearer tavya accepts is one of five principals, whatever route or tool
 * it reaches:
 *
 * - `person`: a person's own session, app grant (CLI, MCP client, personal
 *   token) or browser. `interactive` when it is theirs, not an agent's acting
 *   for them; `decides` only when it is their browser sign-in (or tavya carrying
 *   out a choice they made there) — what only they decide needs it (#1816).
 * - `task-agent`: one of a task's agents acting for a person through the task's
 *   human delegation (`person` is that person; `delegationId` its link).
 * - `avatar`: a fork of an Authorizer, acting with the Authorizer's authority. A fork
 *   tavya itself started to decide for someone carries `calledFor` and
 *   `avatarRole: 'decide'`; only such a fork decides for that person's items.
 * - `no-person-task`: a task's agent with no person behind it (tavya started
 *   the task for nobody: an event, an autonomous chain).
 * - `system`: tavya's own services.
 *
 * And one that is not a bearer at all: `public`, anyone reading a public
 * project or organization (wiki features/public-projects) — signed out, or
 * signed in without access. It holds no capability and no role, not even
 * Viewer: the engine answers it only `public-read` and refuses everything else
 * before any rule or the capability step runs (engine.ts).
 *
 * `id` is the principal a decision is recorded under (`decidingPrincipal`):
 * the one who acts, never the person an agent acts for (#1071).
 */
import type { Store } from '../../store/db.js';
import { actorPrincipal, legacyActor } from '../identity.js';
import { tokenDecides, type ScopedToken } from '../tokens.js';

export type PrincipalKind = 'person' | 'task-agent' | 'avatar' | 'no-person-task' | 'system';

export interface Principal {
  kind: PrincipalKind;
  /** As decisions record it: `user:<id>`, `task-agent:<task>:<role>`, `avatar:<id>`, `system:…`. */
  id: string;
  /** The person whose authority it carries: themself, or the one a task acts for. */
  person?: string;
  /** A person's own live presence (session or app grant), never an agent acting for them. */
  interactive: boolean;
  /** It may decide what only its person decides (`tokenDecides`): their browser sign-in, never a token an agent can hold. */
  decides?: boolean;
  taskId?: string;
  participant?: string;
  avatarId?: string;
  /** An Authorizer fork tavya started for this person (`_authorization.calledFor`). */
  calledFor?: string;
  /** What that fork was called to do (`_avatarRole`): `decide`, `do`, … */
  avatarRole?: string;
  delegationId?: string;
  /** The verified token the decision is made with. */
  token: ScopedToken;
  /** Its bearer, for the capability step (which re-verifies on every use). */
  bearer?: string;
}

/** Anyone at all, with no bearer: reads only what is public (wiki features/public-projects). */
export interface PublicPrincipal {
  kind: 'public';
  id: 'public';
  interactive: false;
}
export const PUBLIC_PRINCIPAL: PublicPrincipal = Object.freeze({ kind: 'public', id: 'public', interactive: false });
export type AnyPrincipal = Principal | PublicPrincipal;
export const isPublicPrincipal = (principal: AnyPrincipal): principal is PublicPrincipal => principal.kind === 'public';

/** The person speaking through a token, as a person's own session sees it. */
function speakingPerson(token: ScopedToken): string | undefined {
  if (token.actor?.kind === 'interactive-human') return token.actor.userId;
  if (token.kind === 'human' && token.principal.startsWith('user:')) return token.principal.slice(5);
  return undefined;
}

type PrincipalStore = Pick<Store, 'taskMetadataAsync' | 'taskPersonUserId'>;

/**
 * Resolve `token` (already verified) to its principal. The task facts it
 * needs are read once here, so every rule judges the same principal.
 */
export async function resolvePrincipal(store: PrincipalStore | undefined, token: ScopedToken, bearer?: string): Promise<Principal> {
  const recorded = token.principal.startsWith('avatar:') && token.kind !== 'human'
    ? token.principal : actorPrincipal(token.actor ?? legacyActor(token));
  const base = { id: recorded, token, ...(bearer ? { bearer } : {}) };
  if (token.kind === 'human') {
    const person = speakingPerson(token) ?? token.humanSubject?.userId;
    return { ...base, kind: person ? 'person' : 'system', ...(person ? { person } : {}),
      interactive: !!person && token.humanSubject?.presence !== 'delegated' && token.actor?.kind !== 'autonomous',
      decides: !!person && tokenDecides(token) };
  }
  if (token.kind === 'system' || !token.taskId || token.taskId === '*')
    return { ...base, kind: token.principal.startsWith('avatar:') ? 'avatar' : 'system', interactive: false,
      ...(token.principal.startsWith('avatar:') ? { avatarId: token.principal.slice(7) } : {}) };
  const task = await store?.taskMetadataAsync(token.taskId).catch(() => undefined);
  const params = task?.params as Record<string, any> | undefined;
  const common = { taskId: token.taskId, ...(token.participant ? { participant: token.participant } : {}),
    ...(token.delegationId ? { delegationId: token.delegationId } : {}), interactive: false };
  if (token.principal.startsWith('avatar:')) {
    const calledFor = typeof params?._authorization?.calledFor === 'string' ? params._authorization.calledFor as string : undefined;
    const avatarRole = typeof params?._avatarRole === 'string' ? params._avatarRole as string : undefined;
    return { ...base, ...common, kind: 'avatar', avatarId: token.principal.slice(7),
      ...(calledFor ? { calledFor, person: calledFor } : {}), ...(avatarRole ? { avatarRole } : {}) };
  }
  const person = token.humanSubject?.userId ?? (await store?.taskPersonUserId(token.taskId).catch(() => undefined));
  return person ? { ...base, ...common, kind: 'task-agent', person } : { ...base, ...common, kind: 'no-person-task' };
}
