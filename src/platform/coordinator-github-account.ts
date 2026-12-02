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
 * Returns the task as it now is. One that stays on another account than the
 * person's Active one says why, once per reason (`github.account.kept`): the
 * CEO stayed on @tshangdas for days after #1112 with nothing on record to say
 * which rule kept it (preq_mx58rn8b74704fd930).
 */
export async function followActiveGithubAccount(deps: {
  store: Store;
  tokens: TokenAuthority;
  activeAccount: (userId: string) => Promise<string | undefined>;
}, task: TaskRecord, world: { repositoryIds?: unknown } | undefined): Promise<TaskRecord> {
  if (!coordinatorSetting(task.params)) return task;
  const authorization = task.params?._authorization as { delegationId?: string } | undefined;
  if (!authorization?.delegationId) return task;
  const held = await deps.tokens.delegationIdentity(authorization.delegationId);
  // Withdrawn: the turn's mint says so; nothing to follow.
  if (!held) return task;
  const active = await deps.activeAccount(held.humanUserId);
  if (!active || active === held.githubAccountId) return task;
  const kept = (reason: GithubAccountKept['reason']) =>
    recordGithubAccountKept(deps.store, task, { reason, ...(held.githubAccountId ? { account: held.githubAccountId } : {}), active });
  if ((task.lastView?.prs ?? []).some((pr) => !pr.merged && pr.state !== 'closed') || task.lastView?.shipments?.length) {
    await kept('pull-request');
    return task;
  }
  if (await holdsRepositories(deps.store, task, world)) {
    await kept('repositories');
    return task;
  }
  const followed = await deps.tokens.followChosenGithubAccount(authorization.delegationId, async () => active);
  if (!followed) {
    await kept('not-followed');
    return task;
  }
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

/** Why a co-ordinator stays on an account other than its person's Active one:
 * an open pull request or shipment of its own, a checkout in its world, the
 * switch refused, or an error making it. */
export interface GithubAccountKept {
  reason: 'pull-request' | 'repositories' | 'not-followed' | 'error';
  account?: string;
  active?: string;
  detail?: string;
}

/** Record `kept` on the task, unless its last such record said the same. */
export async function recordGithubAccountKept(store: Store, task: Pick<TaskRecord, 'id'>, kept: GithubAccountKept): Promise<void> {
  const last = (await store.eventsOfTypes(task.id, ['github.account.kept'])).at(-1)?.payload as GithubAccountKept | undefined;
  if (last && last.reason === kept.reason && last.account === kept.account && last.active === kept.active && last.detail === kept.detail) return;
  await store.appendEventIfTaskExists({ taskId: task.id, type: 'github.account.kept', ts: Date.now(), payload: { ...kept } });
}

/** Whether the co-ordinator's world has a checkout it could commit to: what the
 * world was made with when known, else what its project would give it. */
async function holdsRepositories(store: Store, task: TaskRecord, world: { repositoryIds?: unknown } | undefined): Promise<boolean> {
  if (world && Array.isArray(world.repositoryIds)) return world.repositoryIds.length > 0;
  if ((await store.listProjectRepositories(task.projectId)).length) return true;
  return Boolean((await store.projectWiki(task.projectId))?.repository);
}
