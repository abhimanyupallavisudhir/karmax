import { WorkflowNotFoundError } from '@temporalio/client';

/**
 * A task's run could not take a signal or update because it has closed, said
 * in plain words (`endedTaskAnswer`): the console shows `message` as it is, so
 * it must never be Temporal's "workflow execution already completed"
 * (nonvf#3, 2026-12-07). Still a `WorkflowNotFoundError`, so every caller that
 * treats a closed run as gone keeps doing so.
 *
 * `status` 409 when the task has ended (the caller asked a finished task to
 * act; nothing failed), else 500: the task should still be running and its run
 * was not found (a stale `_workflowRunId`, wiki incidents/lessons), a routing
 * bug the error reports must still see.
 */
export class EndedRunError extends WorkflowNotFoundError {
  readonly status: number;
  readonly code: string;
  /** Temporal's own error. Not `cause`: messages are read through causes
   * (`unwrapCause`), and its words are what this replaces. */
  readonly original: WorkflowNotFoundError;

  constructor(message: string, status: 409 | 500, cause: WorkflowNotFoundError) {
    super(message, cause.workflowId, cause.runId);
    this.status = status;
    this.code = status === 409 ? 'task_ended' : 'task_unreachable';
    this.original = cause;
    // Where the run was lost, for the error report of a 500.
    if (cause.stack) this.stack = `${this.name}: ${message}\n${cause.stack.split('\n').slice(1).join('\n')}`;
  }
}
