/** The `update_status` tool (wiki features/task-status; `update_todo` is its name from before), shared by every agent surface. */
import { avatarDecisionWords, type AvatarDecision } from '../domain/avatar-decision.js';
type PlatformRequester = (method: string, path: string, body?: unknown) => Promise<unknown>;

const FIELDS = ['title', 'body', 'section', 'owner', 'status', 'done', 'group', 'note', 'waits_on', 'task', 'attachments'] as const;

/**
 * `update_status` on every surface (the function tools here and the platform
 * MCP): each item applied in order through the task's /status routes, the
 * "Now" line set when given, then the card as the agent needs it — compact,
 * without labels it already knows.
 */
export async function updateTodos(request: PlatformRequester, taskId: string, raw: unknown, now?: unknown): Promise<{ now?: string; items: Array<Record<string, unknown>>; notes?: string[] }> {
  if (!taskId) throw new Error('task_id is required');
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('items must be a list');
  const base = `/api/tasks/${encodeURIComponent(taskId)}/status`;
  const items = (raw ?? []) as Array<Record<string, unknown>>;
  // What happened besides the changes asked for: a delete of an item already gone is done, not refused.
  const notes: string[] = [];
  for (const item of items) {
    const id = typeof item?.id === 'string' ? item.id : '';
    if (!id) throw new Error('each item needs an id');
    const at = `${base}/${encodeURIComponent(id)}`;
    if (item.delete === true) {
      const deleted = await request('DELETE', at) as { alreadyGone?: boolean } | undefined;
      if (deleted?.alreadyGone) notes.push(`${id}: already removed`);
      continue;
    }
    // (`text`: the title's name before bodies, from a session that learnt it then.)
    const title = item.title ?? item.text;
    const change = Object.fromEntries(FIELDS.map((key) => [key, key === 'title' ? title : item[key]] as const)
      .filter(([, value]) => value !== undefined));
    if (title !== undefined) await request('POST', base, { id, ...change });
    else if (Object.keys(change).length) await request('PATCH', at, change);
  }
  if (now !== undefined) await request('PUT', `${base}/now`, { text: now });
  const list = await request('GET', base) as { items: Array<Record<string, unknown>>; now?: { text?: string } };
  // What the task waits on from people (forms, requests, Review) is listed too,
  // read-only: it ticks itself when answered, so the agent never adds it.
  return {
    ...(list.now?.text ? { now: list.now.text } : {}),
    // Artifacts are the agent's review info, which it sets with create_review_info: not repeated here.
    items: (list.items ?? []).filter((item) => item.section !== 'artifacts').map(({ id, title, body, section, status, group, note, waitsOn, task, attachments, done, createdByLabel, doneByLabel, kind, waitingOn, dismissed, replaced, withdrawn, avatarDecision }) =>
      // `done: false` only while it is open: one replaced or withdrawn says so instead (task #1361: a Replaced
      // form read as `done: false`, and its asker told the person it was waiting under Needs you).
      kind ? { id, kind, section: 'you', title, ...(replaced ? { replacedBy: (replaced as { by?: string }).by ?? '' } : withdrawn ? { withdrawn: true } : { done }),
        ...(dismissed ? { notNow: true } : {}), ...(waitingOn ? { waitingOn } : {}),
        // A question's evidence (§ Evidence on an ask), as the agent named it.
        ...(Array.isArray(attachments) && attachments.length ? { attachments: shownAttachments(attachments as Array<Record<string, unknown>>) } : {}),
        // An Authorizer called in to decide it (task #1205): which task, and why.
        ...(avatarDecision ? { avatar: avatarDecisionWords(avatarDecision as AvatarDecision) } : {}), readOnly: true }
        : { id, section, title, ...(body ? { body } : {}), ...(status ? { status } : section === 'you' ? { done } : {}),
          ...(group ? { group } : {}), ...(note ? { note } : {}), ...(waitsOn ? { waits_on: waitsOn } : {}), ...(task ? { task } : {}),
          // What it shows people, as the agent named it (not the saved copies' ids).
          ...(Array.isArray(attachments) && attachments.length ? { attachments: shownAttachments(attachments as Array<Record<string, unknown>>) } : {}),
          ...(createdByLabel !== 'Agent' ? { addedBy: createdByLabel } : {}),
          ...(done && doneByLabel && doneByLabel !== 'Agent' ? { doneBy: doneByLabel } : {}) }),
    ...(notes.length ? { notes } : {}),
  };
}

/** Attachments as the agent named them (not the saved copies' ids). */
function shownAttachments(attachments: Array<Record<string, unknown>>) {
  return attachments.map(({ kind, label, target, command }) => ({ kind, label, ...(target ? { target } : { command }) }));
}
