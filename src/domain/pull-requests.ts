/**
 * A task with several branches opens a pull request per branch while its agent
 * works (SPEC §11.1). Each pull request lands through a record of its own — so
 * Review, landing, GitHub and the inbox work as for any task — but it is part
 * of its task, not a task of its own: it has no number, no row in any task list
 * or search, and what it asks of people is asked as its task's.
 */
import { createHash } from 'node:crypto';

export interface PullRequestOf { taskId: string; checkout: string }

/** The task this record is a pull request of, if it is one. */
export function pullRequestOf(task: { parentTaskId?: string; params?: Record<string, unknown> } | undefined): PullRequestOf | undefined {
  const from = task?.params?._shippedFrom as { taskId?: unknown; checkout?: unknown } | undefined;
  return task?.parentTaskId && from?.taskId === task.parentTaskId && typeof from.checkout === 'string'
    ? { taskId: task.parentTaskId, checkout: from.checkout } : undefined;
}

/** SQL: the task row `t` is not a pull request of its parent. */
export function notPullRequestSql(dialect: 'sqlite' | 'postgres', alias = 't'): string {
  const from = dialect === 'postgres'
    ? `(${alias}.params::jsonb -> '_shippedFrom' ->> 'taskId')`
    : `json_extract(${alias}.params, '$._shippedFrom.taskId')`;
  return `NOT (${alias}.parentTaskId IS NOT NULL AND ${from} IS NOT NULL AND ${from} = ${alias}.parentTaskId)`;
}

/**
 * What identifies one `open_pr` with `branch` (SPEC §11.1): the turn, the
 * checkout, its commit and everything else the agent asked with it. A retried
 * turn asking the same again gets the answer it had; the same branch opened
 * again at the same commit with another description, title or data is a new
 * request (tavya-error ebc162504b2ad0c5: a second open_pr with the real
 * description was answered as a repeat of a first one with a placeholder).
 */
export function shipRequestId(turnId: string, request: { name: string; head: string; title?: string; data?: boolean; description?: string }): string {
  const asked = createHash('sha256').update(JSON.stringify([request.title ?? null, request.data ?? null, request.description ?? null]))
    .digest('hex').slice(0, 16);
  return `${turnId}:${request.name}:${request.head}:${asked}`;
}
