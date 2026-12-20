import type { Store } from '../store/db.js';
import { pullRequestOf } from '../domain/pull-requests.js';
import { taskSenderLabel } from '../platform/task-ref.js';
import { creatorChain, creatingTaskId } from '../domain/creator-chain.js';

const SETTLED = ['done', 'cancelled', 'failed'];

/** Whether a task's agent still works, so a message reaches it: in Do, not
 * ended. Stopped on a failed turn still counts: it reads the question once retried. */
function agentWorks(task: { lastView?: { stage?: string; status?: string; state?: { lifecycleReplacement?: unknown } } } | undefined): boolean {
  const view = task?.lastView;
  return !!view && view.stage === 'do' && !SETTLED.includes(view.status ?? '') && !view.state?.lifecycleReplacement;
}

/** One of a task's own pull requests (v1.30), as its record says it is: what a
 * replacement run rebuilds when its checkpoint lost it (pramana#102). */
export interface RestoredPullRequest {
  checkout: string;
  branch: string;
  /** The commit it is a snapshot of, from its latest `pull-request.snapshot`. */
  head?: string;
  target?: string;
  /** Its record's status: `done`, `cancelled` or `failed` once it settled. */
  status: string;
}

/** Detached children outlive a lifecycle replacement of their parent. */
export function makeChildActivities(store: Store) {
  return {
    async restoreChildTasks(parentTaskId: string) {
      // A draft never ran: nothing waits on it until it is queued.
      const children = (await store.childTasks(parentTaskId)).filter((child) => !child.params?.draft);
      const settled = (child: (typeof children)[number]) => !child.lastView?.state?.lifecycleReplacement
        && SETTLED.includes(child.lastView?.status ?? '');
      const pullRequests = children.filter((child) => pullRequestOf(child));
      const heads = new Map<string, string>();
      if (pullRequests.length)
        for (const event of await store.eventsOfType(parentTaskId, 'pull-request.snapshot')) {
          const { childTaskId, head } = event.payload as { childTaskId?: unknown; head?: unknown };
          if (typeof childTaskId === 'string' && typeof head === 'string') heads.set(childTaskId, head);
        }
      // A settled sub-task needs nothing more; a settled pull request is still
      // the task's own (what landed is not proposed again).
      return children.filter((child) => !settled(child) || pullRequestOf(child)).map((child) => {
        const of = pullRequestOf(child);
        const pullRequest: RestoredPullRequest | undefined = of && {
          checkout: of.checkout, branch: child.lastView?.branch ?? `tavya/${child.id}`,
          ...(heads.has(child.id) ? { head: heads.get(child.id) } : {}),
          ...(child.lastView?.targetBranch ? { target: child.lastView.targetBranch } : {}),
          status: settled(child) ? child.lastView!.status : 'open',
        };
        return { taskId: child.id, title: child.title,
          waiting: child.lastView?.waitingFor?.kind === 'parent',
          detail: child.lastView?.waitingFor?.detail,
          ...(pullRequest ? { pullRequest } : {}) };
      });
    },
    /** The task whose agent reviews `taskId` live (ConfirmLayer.live): whether
     * it is still working — in Do and neither finished nor stopped on an error,
     * where a message reaches its agent at once — and how both are named.
     * With `handoff` (REVIEW_HANDOFF): a reviewer stopped on a failed turn in
     * Do still works (`blocked`: a permanent co-ordinator is retried, and reads
     * the request on its next turn), and with its `askId`, whether its
     * conversation shows that request (`delivered`; unknown while it is in a
     * turn, whose end publishes it, or blocked). */
    async liveReviewer(reviewerTaskId: string, taskId: string, handoff?: { askId?: string }) {
      const [reviewer, task] = await Promise.all([store.getTask(reviewerTaskId), store.getTask(taskId)]);
      const view = reviewer?.lastView;
      const blocked = !!handoff && view?.status === 'blocked';
      const live = !!view && view.stage === 'do' && !['done', 'cancelled', 'failed', ...(blocked ? [] : ['blocked'])].includes(view.status ?? '')
        && !view.state?.lifecycleReplacement;
      // Each named as the other reads it: `Task site#12` across projects (src/platform/task-ref.ts).
      const name = async (record: typeof task, id: string, reader: typeof task) =>
        record ? taskSenderLabel(store, record, reader?.projectId) : `Task ${id}`;
      const delivered = !handoff?.askId || !live || blocked || view?.agentTurn ? undefined
        : !!(await store.taskSnapshotAsync(reviewerTaskId))?.messages?.some((message) => message.id === handoff.askId);
      return { live, reviewer: await name(reviewer, reviewerTaskId, task), task: await name(task, taskId, reviewer),
        ...(live && blocked ? { blocked: true } : {}), ...(delivered !== undefined ? { delivered } : {}) };
    },
    /** The agent above a top-level task that is not a person: the task whose
     * agent created it (`createdBy` task-agent), and whether that task still
     * works, so a message reaches its agent (as `liveReviewer`). Undefined when
     * a person created it, or its creating task is gone. Its questions go
     * there before any person (wiki features/collaboration-model § Questions).
     *
     * With `chain` (ASK_CREATOR_CHAIN): the nearest task up the creator chain
     * (src/domain/creator-chain.ts) whose agent still works, with `via` naming
     * the ended tasks between, as that agent reads them; when none works, the
     * creating task with `live: false`. With `asked` too: that task while it
     * still works, else the nearest above it that does — never one below it,
     * so a question moves only upward, at most once per task in the chain. */
    async creatorAgent(taskId: string, opts: { chain?: boolean; asked?: string } = {}) {
      const task = await store.getTask(taskId);
      if (!task) return undefined;
      const chain = opts.chain ? await creatorChain(task, (id) => store.getTask(id)) : [];
      if (!opts.chain) {
        const id = creatingTaskId(task);
        const source = id ? await store.getTask(id) : undefined;
        if (source) chain.push(source);
      }
      if (!chain.length) return undefined;
      const from = opts.asked ? Math.max(0, chain.findIndex((above) => above.id === opts.asked)) : 0;
      const at = opts.chain ? chain.findIndex((above, index) => index >= from && agentWorks(above)) : 0;
      const source = chain[at < 0 ? 0 : at]!;
      // Its main agent is asked: the one that works on and answers for that task
      // (a token names its agent's role, not which called-in agent it was).
      return { taskId: source.id, role: 'do', live: at >= 0 && agentWorks(source),
        creator: await taskSenderLabel(store, source, task.projectId),
        task: await taskSenderLabel(store, task, source.projectId),
        ...(at > 0 ? { via: await Promise.all(chain.slice(0, at).map((between) => taskSenderLabel(store, between, source.projectId))) } : {}) };
    },
    /** Which of these children's durable views have settled, and at what stage. */
    async settledChildTasks(parentTaskId: string, childTaskIds: string[]) {
      return (await store.childTaskStates(parentTaskId, childTaskIds))
        .filter((child) => !child.lifecycleReplacement && SETTLED.includes(child.status ?? ''))
        .map((child) => ({ taskId: child.id, stage: child.stage ?? child.status! }));
    },
  };
}
export type childActivities = ReturnType<typeof makeChildActivities>;
