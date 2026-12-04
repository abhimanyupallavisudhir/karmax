/** The `update_todo` tool (wiki features/task-todos), shared by every agent surface. */
import { avatarDecisionWords, type AvatarDecision } from '../domain/avatar-decision.js';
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
    // (`text`: the title's name before bodies, from a session that learnt it then.)
    const title = item.title ?? item.text;
    const change = Object.fromEntries(([['title', title], ['body', item.body], ['owner', item.owner], ['done', item.done]] as const)
      .filter(([, value]) => value !== undefined));
    if (title !== undefined) await request('POST', base, { id, ...change });
    else if (Object.keys(change).length) await request('PATCH', at, change);
  }
  list ??= await request('GET', base) as { items: Array<Record<string, unknown>> };
  // What the task waits on from people (forms, requests, Review) is listed too,
  // read-only: it ticks itself when answered, so the agent never adds it.
  return { items: (list.items ?? []).map(({ id, title, body, owner, done, createdByLabel, doneByLabel, kind, waitingOn, dismissed, avatarDecision }) =>
    kind ? { id, kind, title, done, ...(dismissed ? { notNow: true } : {}), ...(waitingOn ? { waitingOn } : {}),
      // An Avatār called in to decide it (task #1205): which task, and why.
      ...(avatarDecision ? { avatar: avatarDecisionWords(avatarDecision as AvatarDecision) } : {}), readOnly: true }
      : { id, title, ...(body ? { body } : {}), owner, done, ...(createdByLabel !== 'Agent' ? { addedBy: createdByLabel } : {}),
        ...(done && doneByLabel ? { doneBy: doneByLabel } : {}) }) };
}
