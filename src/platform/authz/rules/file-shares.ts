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
import { granteeProjectGrants } from '../../../store/file-shares.js';
import { coveringRoots, shareWrites, type ShareRoot } from '../../../domain/file-shares.js';
import type { AuthorizationEngine, Rule } from '../engine.js';
import { allowed, refused, step } from '../decision.js';
import type { Principal } from '../principal.js';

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

/**
 * What of `projectId`'s Files is shared with `principal` now: its shares,
 * split into Files path segments. Empty when its token is fenced away from
 * the project, it is no person's, or nothing is shared.
 *
 * Cost (benchmarks/file-shares.ts): one indexed read of the person's grants
 * in the project, and — only when there are some — the project's organization,
 * the person's membership there and the organization's setting.
 */
export async function fileShareRoots(engine: AuthorizationEngine, principal: Principal, projectId: string, now = Date.now()): Promise<ShareRoot[]> {
  const store = engine.store;
  const person = sharesPerson(principal);
  if (!store || !person) return [];
  const grants = await granteeProjectGrants(store.db, `user:${person}`, projectId, now);
  if (!grants.length) return [];
  if (await engine.tokens.scopeRefusal(principal.token, 'project:files:read', { projectId })) return [];
  const organizationId = await store.projectOrganizationAsync(projectId);
  if (!organizationId) return [];
  if (!(await store.organizationMembership(organizationId, person)) && !(await outsideSharingAllowed(store, organizationId))) return [];
  return grants.map((grant) => ({ id: grant.id, segments: grant.path.split('/').filter(Boolean), kind: grant.kind, access: grant.access, data: grant.data,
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
