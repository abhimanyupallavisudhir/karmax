/**
 * Creating a GitHub repository through tavya (wiki features/github-tool §
 * Creating a repository): one decision for the `github` tool's
 * `POST /orgs/:org/repos` / `/user/repos` and the API's
 * `POST /api/organizations/:id/repositories/create`.
 *
 * - A private repository needs `repository:create` (Developer and above;
 *   `repository:write` covers it, see capMatches). It grants nothing on any
 *   existing repository: the one created becomes the creating task's own
 *   (recordRepositoryCreator), as #1428 designed.
 * - Any other visibility (public, internal) needs more: `github:admin` through
 *   the tool, `repository:write` through the API (as before). The refusal names
 *   it, and says that a private one needs no request.
 * - A task creating on `repository:create` alone makes at most
 *   {@link REPOSITORY_CREATIONS_PER_TASK_PER_DAY} in any 24 hours, so a looping
 *   agent cannot fill the owner's GitHub account. Holders of
 *   `repository:write` were trusted with every repository by a person, and are
 *   not limited. Creations of one task are serialized in this process, so two
 *   at once cannot both take the last place.
 * - A name GitHub already has is refused as GitHub says it (409, "already
 *   exists": repositoryCreationFailure).
 * - Every creation is an audit row (`repository.created`: who, which task,
 *   organization, repository, visibility, and how) and an event of the task.
 */
import type { Repository } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { recordRepositoryCreator } from './github-git-access.js';

/**
 * Why 5: a task that needs repositories needs one or two (legibench3#27 made
 * one: code; a paper's code, data and site is three), so 5 never stops real
 * work, while a loop is stopped after 5 empty private repositories, few enough
 * for a person to delete by hand. A task that truly needs more asks for
 * `repository:write`.
 */
export const REPOSITORY_CREATIONS_PER_TASK_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const CREATED = 'repository.created';

export type RepositoryVisibility = 'private' | 'public' | 'internal';

export class RepositoryCreationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const ask = (capability: string) => `ask with request_permission(capabilities: ["${capability}"])`;

/** The visibility a request asks for, as GitHub reads it: `visibility` wins over `private`; private when it names neither. */
export function requestedVisibility(fields: Record<string, unknown>): RepositoryVisibility {
  const { visibility } = fields;
  if (visibility !== undefined && visibility !== 'private' && visibility !== 'public' && visibility !== 'internal')
    throw new RepositoryCreationError(400, 'visibility is "private", "public" or "internal"');
  if (fields.private !== undefined && typeof fields.private !== 'boolean') throw new RepositoryCreationError(400, 'private is true or false');
  return (visibility as RepositoryVisibility | undefined) ?? (fields.private === false ? 'public' : 'private');
}

/**
 * Whether the caller may create a repository of this visibility, and whether
 * the daily limit binds it; throws the refusal, naming what to ask for.
 * `allows` answers for the caller's own authority.
 */
export async function decideRepositoryCreation(input: { visibility: RepositoryVisibility; allows(capability: string): Promise<boolean>;
  /** What a repository that is not private needs on this path. */
  publicNeeds: 'github:admin' | 'repository:write' }): Promise<{ limited: boolean }> {
  if (input.visibility !== 'private' && !await input.allows(input.publicNeeds))
    throw new RepositoryCreationError(403, `Creating ${input.visibility === 'internal' ? 'an internal' : 'a public'} repository needs ${input.publicNeeds}: ${ask(input.publicNeeds)}. `
      + 'A private one needs only repository:create.');
  if (!await input.allows('repository:create'))
    throw new RepositoryCreationError(403, `Creating a repository needs repository:create: ${ask('repository:create')}.`);
  return { limited: !await input.allows('repository:write') };
}

const running = new Map<string, Promise<unknown>>();

/**
 * Run `create` for `taskId` within its daily limit (when `limited`), one at a
 * time per task, then record what it made. Without a task (a person in the
 * console), it is only recorded in the audit.
 */
export async function createRepositoryWithinLimit(store: Store, input: { taskId?: string; limited: boolean; now?: () => number },
  create: () => Promise<Repository>, record: { organizationId: string; visibility: RepositoryVisibility; userId?: string; principal: string;
    via: 'github tool' | 'api' }): Promise<Repository> {
  const { taskId } = input;
  const attempt = async () => {
    if (taskId && input.limited) {
      const now = (input.now ?? Date.now)();
      const { count, oldest } = await store.auditCountSince(`task:${taskId}`, CREATED, now - DAY_MS);
      if (count >= REPOSITORY_CREATIONS_PER_TASK_PER_DAY)
        throw new RepositoryCreationError(429, `This task has created ${count} repositories in the last 24 hours, the most repository:create allows `
          + `(${REPOSITORY_CREATIONS_PER_TASK_PER_DAY}). Use one of them${oldest ? `, wait until ${new Date(oldest + DAY_MS).toISOString()}` : ''}, `
          + `or ${ask('repository:write')} to create more.`);
    }
    const repository = await create();
    await recordRepositoryCreation(store, repository, { ...record, ...(taskId ? { taskId } : {}) });
    return repository;
  };
  if (!taskId) return attempt();
  // One creation of a task at a time: the count above stays true until its row is written.
  const previous = running.get(taskId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(attempt);
  const settled = next.catch(() => undefined);
  running.set(taskId, settled);
  try { return await next; } finally { if (running.get(taskId) === settled) running.delete(taskId); }
}

/** The audit row (always) and, for a task, the repository as its own and an event of the task. */
export async function recordRepositoryCreation(store: Store, repository: Repository, input: { taskId?: string; organizationId: string;
  visibility: RepositoryVisibility; userId?: string; principal: string; via: 'github tool' | 'api' }): Promise<void> {
  const slug = `${repository.owner}/${repository.name}`;
  const detail = { organizationId: input.organizationId, visibility: input.visibility, via: input.via, principal: input.principal,
    ...(input.userId ? { userId: input.userId } : {}) };
  if (!input.taskId) {
    await store.appendAudit({ principalId: input.principal, action: CREATED, scopeKey: `repository:${repository.id}`,
      detail: { repository: slug, ...detail } });
    return;
  }
  await recordRepositoryCreator(store, repository, input.taskId, `task:${input.taskId}`, detail);
  await store.appendEventIfTaskExists({ taskId: input.taskId, type: CREATED, ts: Date.now(),
    payload: { repository: slug, repositoryId: repository.id, ...detail } });
}
