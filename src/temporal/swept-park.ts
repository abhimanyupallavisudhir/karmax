import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import type { LifecyclePublication } from '../domain/view-publication.js';

/** Who runs a park the lifecycle sweep asks for (WorldLifecycleManager.parkWaiting). */
export type SweptParkStarter = (taskId: string, view: LifecyclePublication, fence: string, swept: { idleMs: number }) => Promise<void>;

/** Start the `parkWaitingTaskWorld` workflow (src/workflows/view-publication.ts)
 * on the worker's queue, where the park's activity has everything a park needs
 * (checkpoints, the branch push, runner leases). One at a time per task: a
 * sweep that finds one still running leaves it be. */
export function sweptParkStarter(client: Client, taskQueue: string): SweptParkStarter {
  return async (taskId, view, fence, swept) => {
    try {
      await client.workflow.start('parkWaitingTaskWorld', { taskQueue, workflowId: `park-waiting:${taskId}`,
        args: [taskId, view, fence, swept], workflowExecutionTimeout: '2 hours' });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  };
}
