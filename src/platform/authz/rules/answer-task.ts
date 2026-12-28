/**
 * A task's agent answers a task that wrote to it (wiki features/collaboration-model § Answering a task that wrote to
 * you; tavya-error 98e52be33b8bfc42: ceo#2 asked #1795 of project tavya for status updates, and #1795's agent, its
 * token scoped to tavya, could not write back).
 *
 * Asked only when `task:conversation:message` was refused on the task written to (the route gate, and the API's own
 * checks: `KarmaxApi.mayAnswer`). Allowed when:
 * - the caller is an agent of a task (any of its agents: main, Responder, Reviewer, one called in);
 * - that task has had a message from the task it writes to (`task-answers.ts`, recorded as it was delivered);
 * - both tasks are in one organization (an answer never crosses a tenant: the sender reached in from its own);
 * - the caller may message its own task now, inside every fence of its token (a Viewer's agent answers nobody, and a
 *   revoked or expired token nothing).
 * It gives only that: a message to that one task. Reading it, steering it or any other task of its project stay as
 * the token's scope says.
 */
import { allowed, refused, step, type Reason } from '../decision.js';
import type { Rule } from '../engine.js';
import { taskWroteAt } from '../../task-answers.js';

export interface AnswerTask {
  kind: 'answer-task';
  /** The task written to: the one that wrote first. */
  taskId: string;
}

export const answerTaskRule: Rule<AnswerTask> = async (engine, principal, action) => {
  const { store } = engine;
  if (!store) throw new Error('answering a task needs the store');
  const token = principal.token;
  const own = token.kind === 'agent' && token.taskId && token.taskId !== '*' ? token.taskId : undefined;
  if (!own) return refused([step('principal', false, 'only a task’s agent answers a task that wrote to its task')]);
  const them = `{task:${action.taskId}}`;
  if (own === action.taskId) return refused([step('task', false, 'it is its own task')]);
  const [mine, theirs] = await Promise.all([store.getTask(own), store.getTask(action.taskId)]);
  if (!mine || !theirs) return refused([step('task', false, 'no such task')]);
  const reasons: Reason[] = [];
  const wrote = await taskWroteAt(store, own, theirs.id);
  if (!wrote) return refused([step('wrote', false, `${them} has not written to {task:${own}}`)], { text: `a message from ${them} first` });
  reasons.push(step('wrote', true, `${them} wrote to {task:${own}} on ${new Date(wrote).toISOString().slice(0, 10)}`));
  const [here, there] = await Promise.all([store.projectOrganizationAsync(mine.projectId), store.projectOrganizationAsync(theirs.projectId)]);
  if (!here || here !== there) return refused([...reasons, step('organization', false, `${them} is in another organization`)]);
  reasons.push(step('organization', true, 'both are in one organization'));
  const bearer = principal.bearer;
  const ownCheck = bearer ? await engine.check(bearer, 'task:conversation:message', { taskId: own }) : undefined;
  if (!ownCheck?.ok) return refused([...reasons, step('capability', false, ownCheck?.reason ?? 'it may not message its own task')],
    { capability: 'task:conversation:message', text: 'task:conversation:message' });
  reasons.push(step('capability', true, 'it may message its own task'));
  return allowed(...reasons);
};
