/**
 * The tasks above a task by who created it (wiki features/collaboration-model
 * § Questions): the task whose agent created it, the task whose agent created
 * that one, and so on, nearest first. A task a person created ends the chain,
 * as do a missing task, a loop and CREATOR_CHAIN_MAX links. Only agents' links
 * are followed (`createdBy.kind === 'task-agent'`): an Authorizer is called in
 * for a decision, not an agent that works on and answers for a task.
 *
 * Questions on a task's default route go to the nearest of these whose agent
 * still works, and its `@creator` Authorizer is the nearest that can grant a
 * request; a person is asked only when none works.
 */
export const CREATOR_CHAIN_MAX = 16;

/** Whether a task's agent still works, so a question put to it reaches it: in
 * Do, not ended (done, cancelled, failed) nor replaced. Stopped on a failed
 * turn (blocked) still counts: it reads the question once retried. In Review,
 * at a pull request or merging, it answers nobody. */
export function agentWorks(view: { stage?: string; status?: string; state?: { lifecycleReplacement?: unknown } } | undefined | null): boolean {
  return !!view && view.stage === 'do' && !['done', 'cancelled', 'failed'].includes(view.status ?? '') && !view.state?.lifecycleReplacement;
}

export interface CreatorLink {
  id: string;
  createdBy?: { kind: string; taskId?: string } | undefined;
}

/** The id of the task whose agent created `task`, if an agent did (never itself). */
export function creatingTaskId(task: CreatorLink): string | undefined {
  const creator = task.createdBy;
  return creator?.kind === 'task-agent' && creator.taskId && creator.taskId !== task.id ? creator.taskId : undefined;
}

/** `task`'s creator chain, nearest first, loaded with `load`. */
export async function creatorChain<T extends CreatorLink>(task: CreatorLink, load: (id: string) => Promise<T | undefined>,
  max = CREATOR_CHAIN_MAX): Promise<T[]> {
  const chain: T[] = [];
  const seen = new Set([task.id]);
  let next = creatingTaskId(task);
  while (next && !seen.has(next) && chain.length < max) {
    seen.add(next);
    const above = await load(next);
    if (!above) break;
    chain.push(above);
    next = creatingTaskId(above);
  }
  return chain;
}
