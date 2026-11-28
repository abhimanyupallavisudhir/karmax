import type { TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import type { TokenAuthority } from './tokens.js';
import { tokenScopeOf } from './task-authority.js';

/**
 * A task's permission to act for a person (its human delegation) lasts as long
 * as the task and that person's live authority (SPEC §8.2): it does not expire.
 * Until 2026-11-17 delegations lasted 30 days, and the retention sweep deleted
 * the expired ones outright until 2026-11-17 12:39 (wiki incidents/lessons,
 * #1078/#1080). Such a delegation lapsed only by a clock tavya no longer keeps,
 * so it is re-made — from what the task recorded when its person authorized it,
 * and only while that person still acts where it acts — before the task acts
 * again. A delegation that shows a withdrawal (revoked, or its person without
 * access) never is.
 *
 * Re-made only from a recorded grant: a person's (`principal: user:…`) with the
 * capabilities it allowed. The new delegation is a root for the same person,
 * scope and pinned GitHub account; each turn is still bounded by the stored
 * grant attenuated to what the person can do now (`personGrantNow`).
 * Returns the task as it now is.
 */
export async function restoreLapsedDelegations(store: Store, tokens: TokenAuthority, task: TaskRecord): Promise<TaskRecord> {
  type Entry = { delegationId?: string; principal?: string; capabilities?: unknown; scope?: 'projects' | 'organization' | 'global';
    projectIds?: string[]; organizationId?: string };
  const own = task.params?._authorization as Entry | undefined;
  const agentsStored = task.params?._agentAuthorization;
  const agents = agentsStored && typeof agentsStored === 'object' && !Array.isArray(agentsStored)
    ? agentsStored as Record<string, Entry> : {};
  const entries: Array<[string | undefined, Entry]> = [[undefined, own ?? {}], ...Object.entries(agents)];
  const restored = new Map<string | undefined, { from: string; to: string }>();
  let organizationId: string | undefined | null = null;
  for (const [key, entry] of entries) {
    if (!entry.delegationId || !entry.principal?.startsWith('user:') || !Array.isArray(entry.capabilities)) continue;
    if ((await tokens.withdrawal(entry.delegationId)) !== 'lapsed') continue;
    if (organizationId === null) organizationId = (await store.getProject(task.projectId))?.organizationId;
    const githubAccountId = typeof task.params?._githubAccountId === 'string' ? task.params._githubAccountId : undefined;
    const delegation = await tokens.restoreDelegation({ taskId: task.id, previousDelegationId: entry.delegationId,
      humanUserId: entry.principal.slice(5), ...tokenScopeOf(entry, task.projectId, organizationId ?? undefined),
      ...(githubAccountId ? { externalIdentities: { githubAccountId } } : {}) });
    if (delegation) restored.set(key, { from: entry.delegationId, to: delegation.id });
  }
  if (!restored.size) return task;
  const current = (await store.getTask(task.id)) ?? task;
  const patch: Record<string, unknown> = {};
  const ownRestored = restored.get(undefined);
  if (ownRestored) patch._authorization = { ...current.params._authorization as object, delegationId: ownRestored.to };
  const currentAgents = { ...(current.params?._agentAuthorization as Record<string, Entry> | undefined) };
  let agentsChanged = false;
  for (const [key, { to }] of restored) if (key && currentAgents[key]) { currentAgents[key] = { ...currentAgents[key], delegationId: to }; agentsChanged = true; }
  if (agentsChanged) patch._agentAuthorization = currentAgents;
  await store.patchTaskParams(task.id, patch);
  const detail = { restored: [...restored].map(([agent, ids]) => ({ ...(agent ? { agent } : {}), ...ids })) };
  await store.appendAudit({ principalId: 'system:delegations', action: 'delegation.restored', scopeKey: `project:${task.projectId}`,
    detail: { taskId: task.id, ...detail } });
  await store.appendEventIfTaskExists({ taskId: task.id, type: 'delegation.restored', ts: Date.now(), payload: detail });
  return (await store.getTask(task.id)) ?? current;
}
