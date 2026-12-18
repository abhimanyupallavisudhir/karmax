import { makeContinueAsNewFunc, type Workflow } from '@temporalio/workflow';
import { WORKFLOW_TASK_TIMEOUT } from './names.js';

/**
 * `continueAsNew`, giving the next run the workflow-task timeout every workflow
 * of ours runs with (`WORKFLOW_TASK_TIMEOUT`). A continued run otherwise keeps
 * the timeout its chain started with, so a coordinator started before the
 * timeout was set (at Temporal's 10 s) never gains it, however often it rotates.
 * Replay-safe: continuing as new ends the run, so no open history holds it.
 */
export function continueAsNewWithTaskTimeout<F extends Workflow>(...args: Parameters<F>): Promise<never> {
  return makeContinueAsNewFunc<F>({ workflowTaskTimeout: WORKFLOW_TASK_TIMEOUT })(...args);
}
