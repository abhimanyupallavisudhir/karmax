import type { TaskRecord, ProjectPrincipalRef } from '../domain/types.js';
import { LEVEL_AUDIENCES, capabilityPolicy, holdsLevel, type CapabilityRead } from '../platform/authorization.js';
import { allows } from '../platform/capabilities.js';

export interface AudienceQuery { sql: string; params: unknown[] }
type Read<T> = Generator<AudienceQuery, T, any[]>;
export type AudienceTask = Pick<TaskRecord, 'id' | 'projectId' | 'createdBy' | 'lastView' | 'confirmationPolicy'>;
function* rows(sql: string, params: unknown[]): Read<any[]> { return yield { sql, params }; }

/** One audience policy for both legacy synchronous callers and async read models.
 * The generator describes reads; its driver owns database I/O and request-local
 * caching. It never caches authorization decisions across requests. */
function* projectMembers(id: string): Read<any[]> {
  return yield* rows('SELECT projectId, principal, role, joinedAt FROM project_memberships WHERE projectId=? ORDER BY joinedAt', [id]);
}
function* organizationMembers(id: string): Read<any[]> {
  return yield* rows('SELECT userId, role FROM organization_memberships WHERE organizationId=? ORDER BY joinedAt', [id]);
}
function* expand(principal: ProjectPrincipalRef): Read<string[]> {
  if (principal.kind === 'user') return [principal.userId];
  if (principal.kind === 'team') return (yield* rows('SELECT userId FROM team_memberships WHERE teamId=? ORDER BY joinedAt', [principal.teamId])).map(row => row.userId);
  if (principal.kind === 'organization') return (yield* organizationMembers(principal.organizationId)).map(row => row.userId);
  return [];
}
/** Answer the authorization policy's reads with the same SQL its store methods run. */
function* authority<T>(policy: Generator<CapabilityRead, T, unknown>): Read<T> {
  let step = policy.next();
  while (!step.done) {
    const { kind, args: [a, b] } = step.value;
    let answer: unknown;
    if (kind === 'organization')
      answer = (yield* rows("SELECT COALESCE(organizationId, 'org_personal') AS organizationId FROM projects WHERE id=?", [a]))[0]?.organizationId;
    else if (kind === 'grants')
      answer = (yield* rows('SELECT principalId, scopeKey, json FROM principal_grants WHERE principalId = ? ORDER BY scopeKey', [a]))
        .map((row) => ({ ...JSON.parse(row.json), principalId: row.principalId, scopeKey: row.scopeKey }));
    else if (kind === 'profile') {
      const [row] = yield* rows('SELECT json FROM authorization_profiles WHERE scopeKey = ? AND id = ?', [a, b]);
      answer = row ? { ...JSON.parse(row.json), scopeKey: a } : undefined;
    } else if (kind === 'projectMembers')
      answer = (yield* projectMembers(a!)).map((row) => ({ ...row, principal: JSON.parse(row.principal) }));
    else if (kind === 'teamMember')
      answer = (yield* rows('SELECT 1 FROM team_memberships WHERE teamId=? AND userId=?', [a, b])).length > 0;
    else answer = (yield* rows('SELECT 1 FROM organization_memberships WHERE organizationId=? AND userId=?', [a, b])).length > 0;
    step = policy.next(answer);
  }
  return step.value;
}
function* taskMetadata(id: string): Read<AudienceTask | undefined> {
  const [row] = yield* rows('SELECT id, projectId, createdBy, lastView FROM tasks WHERE id=?', [id]);
  return row ? { ...row, createdBy: row.createdBy ? JSON.parse(row.createdBy) : undefined,
    lastView: row.lastView ? JSON.parse(row.lastView) : undefined } : undefined;
}

/**
 * The person a task acts for: its creator, followed back through the tasks
 * (and authorized agents, which are tasks) whose agents created it, to a
 * person (`@creator`'s walk). Nothing when the chain ends elsewhere: a task
 * that is gone, a team, or a loop.
 */
export function* taskPerson(taskOrId: AudienceTask | string): Read<string | undefined> {
  let candidate = typeof taskOrId === 'string' ? yield* taskMetadata(taskOrId) : taskOrId;
  const visited = new Set<string>();
  while (candidate && !visited.has(candidate.id)) {
    visited.add(candidate.id);
    const creator: TaskRecord['createdBy'] = candidate.createdBy;
    if (creator?.kind === 'user') return creator.userId;
    // An Avatar is a task: its creator is the creator's creator.
    candidate = creator?.kind === 'task-agent' ? yield* taskMetadata(creator.taskId)
      : creator?.kind === 'avatar' ? yield* taskMetadata(creator.avatarId) : undefined;
  }
  return undefined;
}

/** What a notification about a task shows (its title, a reply's or a question's
 * words): readable to someone who holds both of what its page needs, now. */
const TASK_PAGE_READ = ['task:read', 'task:conversation:read'] as const;

/** Whether `principal` posted a message in the task's conversation: every
 * person's message is journaled as a `conversation.message` event
 * (KarmaxApi.publishConversationMessage). The LIKE only narrows; the author
 * is compared exactly. */
function* spokeIn(taskId: string, principal: string): Read<boolean> {
  const found = yield* rows(`SELECT payload FROM events WHERE taskId=? AND type='conversation.message' AND payload LIKE ?`,
    [taskId, `%${principal}%`]);
  return found.some((row) => {
    try { return JSON.parse(String(row.payload))?.message?.author === principal; } catch { return false; }
  });
}

/** Whether `principal` may read the task's page now: the same capability
 * policy a person's session is minted from (AuthorizationService.capabilities). */
function* readsTask(principal: string, projectId: string): Read<boolean> {
  const held = yield* authority(capabilityPolicy(principal, projectId));
  return TASK_PAGE_READ.every((capability) => allows(held, capability));
}

/**
 * The people a task's selectors name. `user:<id>` names a member of the
 * task's organization, or someone who is not but spoke in this task and can
 * still read it (a God or an organization's Super-administrator working in a
 * tenant it does not belong to): they hear the answers and questions their
 * messages led to. Never broader: a reader who never spoke there, or a speaker
 * who can no longer read it, is nobody here.
 */
export function* humanAudience(taskOrId: AudienceTask | string, requested?: string[]): Read<string[]> {
  const task = typeof taskOrId === 'string' ? yield* taskMetadata(taskOrId) : taskOrId;
  if (!task) return [];
  const [project] = yield* rows("SELECT COALESCE(organizationId, 'org_personal') AS organizationId FROM projects WHERE id=?", [task.projectId]);
  if (!project?.organizationId) return [];
  const audience = requested?.length ? requested : task.lastView?.waitingFor?.audience?.length
    ? task.lastView.waitingFor.audience : ['@creator'];
  const users = new Set<string>();
  for (const selector of audience) {
    if (selector === '@creator') {
      const person = yield* taskPerson(task);
      if (person) users.add(person);
      else for (const member of yield* organizationMembers(project.organizationId))
        if (member.role === 'owner') users.add(member.userId);
    } else if (selector === '@all' || selector === '@owners') {
      for (const member of yield* organizationMembers(project.organizationId))
        if (selector === '@all' || member.role === 'owner') users.add(member.userId);
    } else if (selector === '@project') {
      for (const member of yield* projectMembers(task.projectId))
        for (const user of yield* expand(JSON.parse(member.principal))) users.add(user);
    } else if (LEVEL_AUDIENCES.some((audience) => audience.selector === selector)) {
      const level = LEVEL_AUDIENCES.find((audience) => audience.selector === selector)!.level;
      for (const member of yield* organizationMembers(project.organizationId))
        if (yield* authority(holdsLevel(`user:${member.userId}`, task.projectId, level))) users.add(member.userId);
    } else if (selector.startsWith('user:')) {
      const userId = selector.slice(5);
      if ((yield* organizationMembers(project.organizationId)).some(member => member.userId === userId)
        || (task.id && (yield* spokeIn(task.id, selector)) && (yield* readsTask(selector, task.projectId)))) users.add(userId);
    } else if (selector.startsWith('@team:')) {
      const params = [project.organizationId, selector.slice(6), task.projectId, task.projectId];
      let [team] = yield* rows(`SELECT id FROM teams WHERE organizationId=? AND slug=? AND (projectId=? OR projectId IS NULL)
        ORDER BY CASE WHEN projectId=? THEN 0 ELSE 1 END, createdAt LIMIT 1`, params);
      if (!team) [team] = yield* rows(`SELECT t.id FROM team_aliases a JOIN teams t ON t.id=a.teamId
        WHERE a.organizationId=? AND a.slug=? AND (a.projectId=? OR a.projectId IS NULL)
        ORDER BY CASE WHEN a.projectId=? THEN 0 ELSE 1 END, a.createdAt DESC LIMIT 1`, params);
      if (team) for (const user of yield* expand({ kind: 'team', teamId: team.id })) users.add(user);
    } else if (selector.startsWith('team:')) {
      const [team] = yield* rows('SELECT id, organizationId FROM teams WHERE id=?', [selector.slice(5)]);
      if (team?.organizationId === project.organizationId)
        for (const user of yield* expand({ kind: 'team', teamId: team.id })) users.add(user);
    }
  }
  return [...users];
}

export function* reviewAudience(task: AudienceTask): Read<string[]> {
  if (task.lastView?.waitingFor?.kind === 'human') return yield* humanAudience(task, task.lastView.waitingFor.audience);
  const users = new Set<string>();
  for (const target of task.confirmationPolicy?.targets ?? []) {
    if (target.kind === 'project-role') {
      for (const member of yield* projectMembers(target.projectId)) if (member.role === target.role)
        for (const user of yield* expand(JSON.parse(member.principal))) users.add(user);
    } else for (const user of yield* expand(target)) users.add(user);
  }
  if (!users.size) for (const member of yield* projectMembers(task.projectId)) {
    if (['owner', 'admin', 'reviewer'].includes(member.role))
      for (const user of yield* expand(JSON.parse(member.principal))) users.add(user);
  }
  return [...users];
}

// Both drivers cache identical reads for the one run: a level audience reads
// the same profiles and memberships once per member.
export function runAudience<T>(program: Read<T>, query: (sql: string, params: unknown[]) => any[]): T {
  const cache = new Map<string, any[]>();
  let step = program.next();
  while (!step.done) {
    const key = JSON.stringify([step.value.sql, step.value.params]);
    if (!cache.has(key)) cache.set(key, query(step.value.sql, step.value.params));
    step = program.next(cache.get(key)!);
  }
  return step.value;
}
export async function runAudienceAsync<T>(program: Read<T>, query: (sql: string, params: unknown[]) => Promise<any[]>): Promise<T> {
  const cache = new Map<string, any[]>();
  let step = program.next();
  while (!step.done) {
    const key = JSON.stringify([step.value.sql, step.value.params]);
    if (!cache.has(key)) cache.set(key, await query(step.value.sql, step.value.params));
    step = program.next(cache.get(key)!);
  }
  return step.value;
}
