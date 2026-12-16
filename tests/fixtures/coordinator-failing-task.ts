// An account coordinator whose every workflow task fails, as one does while its
// replay outlasts the workflow-task timeout: Temporal retries the task and
// refuses queries ("Workflow Task in failed state") until one completes. Any
// error other than an ApplicationFailure fails the workflow task, not the run.
export async function accountCoordinator(): Promise<void> {
  throw new Error('this workflow task does not complete');
}
