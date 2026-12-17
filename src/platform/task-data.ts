import { agentDefaultData, choosableResource, describeTaskData, normalizeTaskData, TaskDataError, type TaskData } from '../domain/task-data.js';
import type { ResourceAttachment } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { ValidationError } from './errors.js';

/**
 * A new task's `data` (src/domain/task-data.ts, wiki features/resource-storage
 * § A task chooses its data), as create_task and create_sub_task take it:
 * resources named or by id, checked, keyed by id. A task an agent creates has
 * every resource it did not choose for filled in: up to
 * AGENT_TASK_WHOLE_DATA_MAX_BYTES whole, larger on demand. `lines` say what it
 * gets of each, for the caller: a default is never silent.
 */
export async function chooseTaskData(store: Pick<Store, 'listResourceAttachments' | 'getResourceRevision'>, projectId: string,
  raw: unknown, agentCreated: boolean): Promise<{ data?: TaskData; lines: string[] }> {
  const attachments = await store.listResourceAttachments(projectId);
  let data: TaskData | undefined;
  try { data = normalizeTaskData(raw, attachments); }
  catch (error) { throw error instanceof TaskDataError ? new ValidationError(error.message) : error; }
  const sizes = new Map<string, number>();
  for (const attachment of attachments.filter(choosableResource)) {
    const revision = attachment.currentRevisionId ? await store.getResourceRevision(attachment.currentRevisionId) : undefined;
    sizes.set(attachment.id, Math.max(0, Number(revision?.bytes) || 0));
  }
  const bytes = (attachment: ResourceAttachment) => sizes.get(attachment.id) ?? 0;
  let defaulted: string[] = [];
  if (agentCreated) ({ data, defaulted } = agentDefaultData(attachments, data, bytes));
  return { ...(data ? { data } : {}), lines: describeTaskData(attachments, data, defaulted, bytes) };
}
