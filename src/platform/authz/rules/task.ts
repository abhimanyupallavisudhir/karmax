/**
 * What a task may do now, step by step: "Task #12 acts for Dana (Developer in
 * tavya); it is authorized as Developer, granted by Dana; use-credential:item:X
 * was approved for it by Ada on 2 Dec; Dana can still grant it → allowed".
 *
 * The answer is the task's authority as its next turn mints it
 * (`taskAuthorityNow`: its stored grant bounded by its person now, its
 * parent's for a sub-task, what was approved for it since, narrowed to the
 * authorized agent it runs as or that authorized it), so it is what the task can do,
 * not what it was once given.
 */
import { allows } from '../../capabilities.js';
import { allowed, principalRef, refused, step, type Reason } from '../decision.js';
import type { Rule } from '../engine.js';

export interface TaskCan {
  kind: 'task-can';
  taskId: string;
  capability: string;
  /** Where: a project the task would act in (default: its own). */
  projectId?: string;
}

const LEVELS: Record<string, string> = { viewer: 'Viewer', developer: 'Developer', maintainer: 'Project maintainer',
  administrator: 'Administrator', superadmin: 'Super-administrator', god: 'God' };
const day = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export const taskCanRule: Rule<TaskCan> = async (engine, _principal, action) => {
  const { store, authorization } = engine;
  if (!store) throw new Error('explaining a task needs the store');
  const task = await store.getTask(action.taskId);
  if (!task) return refused([step('task', false, 'no such task')]);
  const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const stored = task.params?._authorization as { level?: string; profileId?: string; scope?: string; projectIds?: string[];
    principal?: string; capabilities?: string[]; revokedBy?: { principal: string } } | undefined;
  const reasons: Reason[] = [];
  const t = `{task:${task.id}}`;
  const person = await store.taskPersonUserId(task.id);
  if (stored?.principal?.startsWith('avatar:'))
    reasons.push(step('principal', true, `${t} acts with the authority of {avatar:${stored.principal.slice(7)}}`));
  if (person) {
    const level = await authorization?.selectionForPrincipal(`user:${person}`, organizationId).catch(() => undefined);
    reasons.push(step('principal', true, `${t} acts for {user:${person}}${level ? ` (${LEVELS[level.level] ?? level.level} in {organization:${organizationId}})` : ''}`));
  } else if (!stored?.principal?.startsWith('avatar:')) reasons.push(step('principal', true, `${t} acts for no person`));
  if (stored?.revokedBy) return refused([...reasons, step('delegation', false, `its permission to act for its person was revoked by ${principalRef(stored.revokedBy.principal)}`)],
    { text: 'its delegation authorized again' });
  const level = stored?.level ?? stored?.profileId;
  if (level && LEVELS[level]) reasons.push(step('grant', true, `it is authorized as ${LEVELS[level]}${stored?.scope === 'organization' ? ` for the whole of {organization:${organizationId}}`
    : stored?.scope === 'global' ? ' everywhere' : ''}${stored?.principal?.startsWith('user:') ? `, granted by ${principalRef(stored.principal)}` : ''}`));
  else if (task.parentTaskId) reasons.push(step('grant', true, `it acts with the authority of its parent {task:${task.parentTaskId}}`));
  const { taskAuthorityNow } = await import('../../task-authority.js');
  const now = await taskAuthorityNow(store, authorization, task);
  const capability = action.capability;
  // Where the grant came from, when it was approved for this task rather than part of its level.
  if (capability.startsWith('use-credential:')) {
    const { VaultItems } = await import('../../../autonomy/vault-items.js');
    const extension = (await new VaultItems(store, undefined, undefined, organizationId).extensions(task.id))
      .find((entry) => allows([entry.cap], capability));
    if (extension) reasons.push(step('grant.credential', true, `${capability} was approved for it by ${principalRef(extension.grantedBy)} on ${day(extension.at)}`));
    else if (stored?.capabilities?.some((cap) => allows([cap], capability)))
      reasons.push(step('grant.credential', true, `${capability} was granted with the task${stored.principal?.startsWith('user:') ? ` by ${principalRef(stored.principal)}` : ''}`));
  }
  const holds = allows(now.capabilities, capability);
  const storedHolds = !!stored?.capabilities?.some((cap) => allows([cap], capability));
  if (!holds) {
    const why = storedHolds && person ? `it was granted ${capability}, but {user:${person}} can no longer grant it`
      : `${capability} is not part of its authority`;
    return refused([...reasons, step('capability', false, why)], { capability, text: capability });
  }
  if (person && storedHolds) reasons.push(step('person.now', true, `{user:${person}} can still grant it`));
  else reasons.push(step('capability', true, `${capability} is part of its authority`));
  const projectId = action.projectId ?? task.projectId;
  const reaches = now.scope === 'organization' || now.scope === 'global' || projectId === task.projectId
    || !!now.projectIds?.includes(projectId);
  if (!reaches) return refused([...reasons, step('scope', false, `its authority doesn't reach {project:${projectId}}`)], { text: `access to {project:${projectId}}` });
  return allowed(...reasons);
};
