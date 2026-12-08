import type { TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { BRAND } from '../domain/brand.js';
import { nameList, permissionAsk } from '../domain/permission-ask.js';
import { DEFAULT_URGENCY } from '../domain/types.js';
import type { AuthorizationService } from './authorization.js';
import { DELEGATED_PROFILE } from './delegation.js';
import { PermissionRequests } from './permission-requests.js';
import { taskGrants } from './task-authority.js';
import type { TokenAuthority } from './tokens.js';

/** Who files the request a narrowed turn makes (`requestedBy`): tavya, never an agent. */
export const NARROWED_AUTHORITY_REQUESTER = 'system:authority';

/** A turn that acts in less than its task's stored grant says, and why (task #1307). */
export interface NarrowedAuthority {
  /** The projects of the grant its person's permission does not reach. */
  projectIds: string[];
  /** The grant reached its whole organization, or everywhere, and the turn only its projects. */
  wider?: 'organization' | 'global';
  /** The permission request asking its person to let it work there again, when one was filed. */
  requestId?: string;
  /** What the agent is told, once, on its turn. */
  notice: string;
}

/**
 * Say that a turn runs narrowed to what its person's permission reaches
 * (`TokenAuthority.narrowToDelegation`), with what to do about it.
 *
 * A task's stored grant and the human delegation it carries are re-made
 * together (KarmaxApi.setTaskAuthorization), so they only disagree when
 * something went wrong (task #1307: an authorized agent's approval was read with the
 * delegation the workflow was started with). Such a turn used to fail with
 * the raw "delegation is scoped to …" before its agent ran. Now it runs where
 * both hold, and:
 * - its person (whose permission is the narrow one) is asked to let it work
 *   in the projects cut off: a permission request routed to them, shown under
 *   Needs you with Approve, which re-makes the delegation from their bearer;
 *   one request, however many turns run before they answer;
 * - the task records `authority.narrowed` once per cut;
 * - its agent is told in one line.
 */
export async function reportNarrowedAuthority(
  deps: { store: Store; authorization?: AuthorizationService; tokens: Pick<TokenAuthority, 'delegationIdentity'>;
    record: (taskId: string, type: string, payload: Record<string, unknown>) => Promise<unknown> },
  args: { task: TaskRecord; role: string; delegationId: string;
    kept: { projectId?: string; projectIds?: string[] }; lost: { projectIds: string[]; wider?: 'organization' | 'global' } },
): Promise<NarrowedAuthority> {
  const { store } = deps;
  const { task } = args;
  const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const projectName = async (id: string) => (await store.getProject(id))?.name ?? id;
  const keptIds = args.kept.projectIds?.length ? args.kept.projectIds : args.kept.projectId ? [args.kept.projectId] : [];
  const kept = await Promise.all(keptIds.map(projectName));
  const lost = await Promise.all(args.lost.projectIds.map(projectName));
  const person = (await deps.tokens.delegationIdentity(args.delegationId))?.humanUserId;
  const personName = person ? (await store.userDisplayName(person)) ?? 'the person it acts for' : 'the person it acts for';
  const cutOff = lost.length ? nameList(lost) : args.lost.wider === 'global' ? 'other organizations' : 'the rest of the organization';

  // The person whose permission is narrow can widen it: ask them, for the projects (a scope of selected projects).
  let requestId: string | undefined;
  const selection = (await taskGrants(store, deps.authorization, task)).authorization;
  if (person && args.lost.projectIds.length && selection?.scope === 'projects') {
    const service = new PermissionRequests(store, organizationId);
    const prior = new Set((await service.requests({ taskId: task.id, status: 'pending' })).map((request) => request.id));
    const reason = `Its permission from ${personName} reaches only ${nameList(kept)}, so it works there only `
      + `until ${personName} lets it work in ${nameList(lost)} again.`;
    const request = await service.request({ taskId: task.id, projectId: task.projectId, role: args.role,
      capabilities: [], projectIds: args.lost.projectIds, baseAuthorization: selection,
      audience: [`user:${person}`], recipients: [person], reason, requestedBy: NARROWED_AUTHORITY_REQUESTER });
    requestId = request.id;
    if (!prior.has(request.id)) {
      const levelId = selection.level !== DELEGATED_PROFILE ? selection.level : undefined;
      const level = levelId ? (await deps.authorization?.profile(levelId, task.projectId).catch(() => undefined))?.name ?? levelId : undefined;
      await deps.record(task.id, 'permission.approval-requested', { requestId: request.id,
        ask: permissionAsk({ agent: 'its agent', capabilities: [], projects: lost, ...(level ? { level } : {}) }).question,
        role: request.role, capabilities: request.capabilities, projectIds: request.projectIds, audience: request.audience,
        recipients: request.recipients, avatarRecipients: [], taskRecipients: [], reason: request.reason,
        requestedBy: request.requestedBy, urgency: DEFAULT_URGENCY['approval-requested'] });
    }
  }

  const last = (await store.eventsOfTypes(task.id, ['authority.narrowed'])).at(-1)?.payload as
    { delegationId?: string; projectIds?: string[]; wider?: string } | undefined;
  if (!last || last.delegationId !== args.delegationId || String(last.projectIds) !== String(args.lost.projectIds) || last.wider !== args.lost.wider)
    await deps.record(task.id, 'authority.narrowed', { delegationId: args.delegationId, ...(person ? { person } : {}),
      kept: keptIds, projectIds: args.lost.projectIds, ...(args.lost.wider ? { wider: args.lost.wider } : {}),
      ...(requestId ? { requestId } : {}) });

  const asked = requestId ? ` ${BRAND} asked ${personName} to let you work in ${nameList(lost)} again (${requestId}); you hear when they decide.`
    : ' Someone who may work there can authorize this task again (Parameters → Authorization).';
  return { projectIds: args.lost.projectIds, ...(args.lost.wider ? { wider: args.lost.wider } : {}), ...(requestId ? { requestId } : {}),
    notice: `(${BRAND}: this turn acts only in ${nameList(kept)}: your permission from ${personName} does not reach ${cutOff}.${asked})` };
}
