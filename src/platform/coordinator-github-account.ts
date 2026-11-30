import { coordinatorSetting } from '../domain/coordinator.js';
import type { TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import type { TokenAuthority } from './tokens.js';

/**
 * A permanent co-ordinator follows its person's Active GitHub account.
 *
 * A task keeps the GitHub account it was made with (`_githubAccountId`, #1070):
 * its world's git author, its pushes and any pull request it opened are bound to
 * that account, and moving them would split one pull request across two
 * accounts. A co-ordinator runs for the life of its project, though, so the
 * account it started with outlived the person's choice: the organization CEO,
 * started on @tshangdas on 2026-11-26, stayed on it after the owner switched
 * back, and every sub-task it made inherited it (#1112).
 *
 * So between turns (before the next turn's token is minted) a co-ordinator
 * whose world holds no repository — nothing it could commit, push or open a
 * pull request from — and that has no pull request of its own open takes the
 * person's Active account: a new delegation carrying it (the old one, and what
 * was derived from it, stay valid), and `_githubAccountId`. Tasks it already
 * made keep their own account. A co-ordinator with repositories keeps its
 * account, as any task does: its world's git identity was set when the world
 * was made.
 *
 * Returns the task as it now is.
 */
export async function followActiveGithubAccount(deps: {
  store: Store;
  tokens: TokenAuthority;
  activeAccount: (userId: string) => Promise<string | undefined>;
}, task: TaskRecord, world: { repositoryIds?: unknown } | undefined): Promise<TaskRecord> {
  if (!coordinatorSetting(task.params)) return task;
  const authorization = task.params?._authorization as { delegationId?: string } | undefined;
  if (!authorization?.delegationId) return task;
  if ((task.lastView?.prs ?? []).some((pr) => !pr.merged && pr.state !== 'closed')) return task;
  if (task.lastView?.shipments?.length) return task;
  if (await holdsRepositories(deps.store, task, world)) return task;
  const followed = await deps.tokens.followChosenGithubAccount(authorization.delegationId, deps.activeAccount);
  if (!followed) return task;
  const to = followed.delegation.externalIdentities!.githubAccountId!;
  const current = (await deps.store.getTask(task.id)) ?? task;
  await deps.store.patchTaskParams(task.id, {
    _authorization: { ...current.params._authorization as object, delegationId: followed.delegation.id },
    _githubAccountId: to,
  });
  const detail = { taskId: task.id, from: followed.from, to, delegationId: followed.delegation.id };
  await deps.store.appendAudit({ principalId: 'system:github-account', action: 'github.task-account.followed',
    scopeKey: `project:${task.projectId}`, detail });
  await deps.store.appendEventIfTaskExists({ taskId: task.id, type: 'github.account.followed', ts: Date.now(),
    payload: { ...(followed.from ? { from: followed.from } : {}), to } });
  return (await deps.store.getTask(task.id)) ?? current;
}

/** Whether the co-ordinator's world has a checkout it could commit to: what the
 * world was made with when known, else what its project would give it. */
async function holdsRepositories(store: Store, task: TaskRecord, world: { repositoryIds?: unknown } | undefined): Promise<boolean> {
  if (world && Array.isArray(world.repositoryIds)) return world.repositoryIds.length > 0;
  if ((await store.listProjectRepositories(task.projectId)).length) return true;
  return Boolean((await store.projectWiki(task.projectId))?.repository);
}
