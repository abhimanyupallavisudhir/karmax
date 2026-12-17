import { defaultPayloadConverter } from '@temporalio/common';
import type { Client } from '@temporalio/client';
import { landingAuthorityOf, type LandingAuthority, type TaskInput, type TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { withTimeout } from '../util/timeout.js';

/**
 * The input a task's FIRST Temporal run started with: what a task started
 * before start records (domain/task-start.ts) is fixed to. A task id is its
 * workflow id, and every replacement run reuses it, so this is the earliest
 * run of that id Temporal still keeps; undefined once retention dropped it
 * (or Temporal can't say), and the caller then resolves what the defaults give
 * now — and says so (`from: 'resolved'`).
 */
export async function firstRunInput(client: Pick<Client, 'workflow' | 'workflowService' | 'options'> | undefined, taskId: string,
  timeoutMs = 3_000): Promise<TaskInput | undefined> {
  if (!client) return undefined;
  try {
    let first: { runId: string; startTime: number } | undefined;
    const runs = client.workflow.list({ query: `WorkflowId = '${taskId.replace(/'/g, "''")}'` });
    await withTimeout((async () => {
      for await (const run of runs) {
        const startTime = run.startTime instanceof Date ? run.startTime.getTime() : Number(run.startTime ?? 0);
        if (!first || startTime < first.startTime) first = { runId: run.runId, startTime };
      }
    })(), timeoutMs);
    if (!first) return undefined;
    const response = await withTimeout(client.workflowService.getWorkflowExecutionHistory({
      namespace: client.options.namespace, execution: { workflowId: taskId, runId: first.runId }, maximumPageSize: 1 }), timeoutMs);
    const payload = response.history?.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
    const input = payload ? defaultPayloadConverter.fromPayload<TaskInput>(payload) : undefined;
    return input && typeof input === 'object' && input.taskId === taskId ? input : undefined;
  } catch {
    return undefined;
  }
}

/** The landing authority a task started with — what every landing step of it
 * uses when the workflow names none: its start record, else (a task started
 * before those) its first Temporal run's input, else — that run gone too —
 * what its Task defaults give now. */
export async function startedLandingAuthority(store: Pick<Store, 'taskStart' | 'effectiveProjectConfig'>,
  client: Parameters<typeof firstRunInput>[0], task: Pick<TaskRecord, 'id' | 'projectId'>): Promise<LandingAuthority> {
  const recorded = (await store.taskStart(task.id))?.values.landingAuthority;
  if (recorded === 'auto' || recorded === 'external' || recorded === 'karmax') return recorded;
  const first = await firstRunInput(client, task.id);
  return landingAuthorityOf(first ? first.project : (await store.effectiveProjectConfig(task.projectId)));
}
