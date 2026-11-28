/** The `update_todo` tool (wiki features/task-todos), shared by every agent surface. */
type PlatformRequester = (method: string, path: string, body?: unknown) => Promise<unknown>;

/**
 * `update_todo` on every surface (the function tools here and the platform
 * MCP): each item applied in order through the task's /todos routes, then
 * the list as the agent needs it — compact, without labels it already knows.
 */
export async function updateTodos(request: PlatformRequester, taskId: string, raw: unknown): Promise<{ items: Array<Record<string, unknown>> }> {
  if (!taskId) throw new Error('task_id is required');
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('items must be a list');
  const base = `/api/tasks/${encodeURIComponent(taskId)}/todos`;
  const items = (raw ?? []) as Array<Record<string, unknown>>;
  let list = items.length ? undefined : await request('GET', base) as { items: Array<Record<string, unknown>> };
  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id : '';
    if (!id) throw new Error('each item needs an id');
    const at = `${base}/${encodeURIComponent(id)}`;
    if (item.delete === true) { await request('DELETE', at); continue; }
    const change = Object.fromEntries(['text', 'owner', 'done'].filter((key) => item[key] !== undefined).map((key) => [key, item[key]]));
    if (change.text !== undefined) await request('POST', base, { id, ...change });
    else if (Object.keys(change).length) await request('PATCH', at, change);
  }
  list ??= await request('GET', base) as { items: Array<Record<string, unknown>> };
  return { items: (list.items ?? []).map(({ id, text, owner, done, createdByLabel, doneByLabel }) =>
    ({ id, text, owner, done, ...(createdByLabel !== 'Agent' ? { addedBy: createdByLabel } : {}),
      ...(done && doneByLabel ? { doneBy: doneByLabel } : {}) })) };
}
