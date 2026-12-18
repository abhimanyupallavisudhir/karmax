/**
 * A file or folder shared with a person (wiki planned/files-drive D11;
 * features/project-files § Sharing, features/permission-engine § File shares).
 *
 * A share is a grant scoped to a path of one project's Files: Can view
 * (`project:files:read` on `<path>/**`) or Can edit (`project:files:write`).
 * It is held by the person, so their session, their app grants and their
 * agents' tokens (each within its own fences) all reach it, through the very
 * routes members use. It only ever adds: someone holding `repository:read` in
 * the project is never judged by it.
 *
 * Every check reads the grant anew (expiry is a condition of the read, so an
 * expired share stops at once with nothing running), and a share with someone
 * outside the project's organization holds only while that organization lets
 * its files be shared outside (an Organization setting, on by default).
 */
import type { Store } from '../../../store/db.js';
import { granteeProjectGrants, type GrantRoot } from '../../../store/file-shares.js';
import { ShareCreators, type CreatorReach } from '../../file-share-creators.js';
import { coveringRoots, shareWrites, type ShareRoot } from '../../../domain/file-shares.js';
import type { AuthorizationEngine, Rule } from '../engine.js';
import { allowed, refused, step } from '../decision.js';
import type { Principal } from '../principal.js';
import type { ScopedToken } from '../../tokens.js';
import { allows, type Capability } from '../../capabilities.js';

export interface FileShareAction {
  kind: 'file-share';
  projectId: string;
  access: 'read' | 'write';
  /** A Files path; none asks whether anything of the project is shared with them. */
  path?: string;
}

const outsideKey = (organizationId: string) => `file-sharing-outside:organization:${organizationId}`;

/** Whether the organization's files may be shared with people outside it (default: yes). */
export async function outsideSharingAllowed(store: Pick<Store, 'kvGet'>, organizationId: string): Promise<boolean> {
  return (await store.kvGet(outsideKey(organizationId))) !== 'disabled';
}

export async function setOutsideSharing(store: Pick<Store, 'kvSet' | 'kvDelete'>, organizationId: string, allowed: boolean): Promise<void> {
  if (allowed) await store.kvDelete(outsideKey(organizationId));
  else await store.kvSet(outsideKey(organizationId), 'disabled');
}

/** The person whose shares a principal reaches: a person, or the person a task's agent acts for. */
function sharesPerson(principal: Principal): string | undefined {
  return principal.kind === 'person' || principal.kind === 'task-agent' ? principal.person : undefined;
}

/** What a person's own browser session may use of their shares: everything Files does (view; edit in Git and in data). */
export const FILE_SHARE_REACH: Capability[] = ['repository:read', 'merge-into:*', 'project:settings:write'];

/** How far shares reach through `token`: what it was given for them, else its own capabilities. */
export function shareReach(token: ScopedToken): Capability[] {
  return token.shares ?? token.caps;
}

/** Whether `reach` changes anything anywhere (a branch of a repository, or data). */
const reachWrites = (reach: Capability[]) => reach.some((cap) => cap === '*' || cap.startsWith('merge-into:')) || allows(reach, 'project:settings:write');

/**
 * Whether a task's agent's token reaches `projectId` for its person's shares:
 * `own` where its token names it (its own project, or a project it was given),
 * `attached` where the task's files (`params.projectFiles`: Files' Ask about
 * this… and Start a task with it…) are in it — the person handed those over —
 * else not at all. Attached lifts only the token's project fence: its
 * organization's still holds (fileShareRoots).
 */
async function agentReaches(store: Store, token: ScopedToken, projectId: string): Promise<'own' | 'attached' | undefined> {
  if (token.projectId === projectId || token.projectIds?.includes(projectId)) return 'own';
  if (!token.taskId || token.taskId === '*') return undefined;
  const task = await store.getTask(token.taskId).catch(() => undefined);
  if (!task) return undefined;
  if (task.projectId === projectId) return 'own';
  const attached = (task.params as { projectFiles?: unknown } | undefined)?.projectFiles;
  return Array.isArray(attached) && attached.some((ref) => (ref as { projectId?: unknown })?.projectId === projectId) ? 'attached' : undefined;
}

/**
 * What of `projectId`'s Files is shared with `principal` now: its shares,
 * split into Files path segments. A token reaches a share only as far as its
 * own authority would (`shareReach`): it must view Files (`repository:read`)
 * to open one, and change them (`merge-into:…` or `project:settings:write`)
 * for a Can edit share to edit — so an app grant's level, projects and
 * organization apply, and a viewer-level one never writes. A task's agent
 * reaches its person's shares only in a project its token names. Can edit
 * shares are read-only while the token's write fence refuses (a project
 * move). Empty when its token is fenced away from the project, it is no
 * person's, or nothing is shared.
 *
 * Cost (benchmarks/file-shares.ts): one indexed read of the person's grants
 * in the project, and — only when there are some — one read of what each
 * distinct sharer holds there now (a share lasts only while its sharer reads
 * what it shares: src/platform/file-share-creators.ts), the project's
 * organization, the person's membership there and the organization's setting.
 */
export async function fileShareRoots(engine: AuthorizationEngine, principal: Principal, projectId: string, now = Date.now()): Promise<ShareRoot[]> {
  const store = engine.store;
  const person = sharesPerson(principal);
  if (!store || !person) return [];
  const held = await granteeProjectGrants(store.db, `user:${person}`, projectId, now);
  if (!held.length) return [];
  // Each opens only while its sharer reads what it shares now (data only while they read data): review 4a.
  const creators = new ShareCreators({ store, ...(engine.authorization ? { authorization: engine.authorization } : {}) });
  const seen = new Map<string, Promise<CreatorReach>>();
  const grants: Array<GrantRoot & { sharerHolds?: readonly string[] }> = [];
  for (const grant of held) {
    const reach = await creators.reach(grant.createdBy, projectId, seen);
    if (reach.read) grants.push({ ...grant, ...(reach.data ? {} : { data: false }), ...(reach.held ? { sharerHolds: reach.held } : {}) });
  }
  if (!grants.length) return [];
  const reach = shareReach(principal.token);
  if (!allows(reach, 'repository:read')) return [];
  const reaches = principal.kind === 'task-agent' ? await agentReaches(store, principal.token, projectId) : 'own';
  if (!reaches) return [];
  // Attached files lift the token's project fence only (the projects it names), never its others: an
  // organization-bound token still reaches nothing of another organization's project.
  const fenced = reaches === 'attached' ? { ...principal.token, projectId: undefined, projectIds: undefined } : principal.token;
  if (await engine.tokens.scopeRefusal(fenced, 'repository:read', { projectId })) return [];
  const organizationId = await store.projectOrganizationAsync(projectId);
  if (!organizationId) return [];
  if (!(await store.organizationMembership(organizationId, person)) && !(await outsideSharingAllowed(store, organizationId))) return [];
  const writes = grants.some((grant) => grant.access === 'write') && reachWrites(reach)
    && !(await engine.tokens.scopeRefusal(fenced, 'project:settings:write', { projectId }));
  return grants.map((grant) => ({ id: grant.id, segments: grant.path.split('/').filter(Boolean), kind: grant.kind,
    access: grant.access === 'write' && writes ? 'write' : 'read', data: grant.data, ...(grant.sharerHolds ? { sharerHolds: grant.sharerHolds } : {}),
    ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}) }));
}

export const fileShareRule: Rule<FileShareAction> = async (engine, principal, action) => {
  const person = sharesPerson(principal);
  if (!person) return refused([step('file-share.person', false, 'only a person, or an agent acting for one, holds shared files')],
    { text: 'a person to share it with' });
  const roots = await fileShareRoots(engine, principal, action.projectId);
  const segments = action.path === undefined ? undefined : action.path.split('/').filter(Boolean);
  const covering = segments ? coveringRoots(roots, segments) : roots;
  const capability = action.access === 'write' ? 'project:files:write' : 'project:files:read';
  const ok = action.access === 'write' && segments ? shareWrites(roots, segments, true) : covering.some((root) => action.access === 'read' || root.access === 'write');
  const where = segments ? `${segments.join('/') || 'the project’s files'}` : 'anything in {project:' + action.projectId + '}';
  if (!ok) return refused([step('file-share', false, `${where} is not shared with {user:${person}}${action.access === 'write' ? ' to edit' : ''}`)],
    { capability, text: `${capability} on ${where}` });
  const root = covering.find((candidate) => action.access === 'read' || candidate.access === 'write')!;
  const until = root.expiresAt ? ` until ${new Date(root.expiresAt).toISOString().slice(0, 10)}` : '';
  return allowed(step('file-share', true, `${root.segments.join('/') || 'the project’s files'} is shared with {user:${person}} (${root.access === 'write' ? 'Can edit' : 'Can view'}${until})`));
};
