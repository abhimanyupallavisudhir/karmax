/**
 * Which tasks have written to a task (wiki features/collaboration-model § Answering a task that wrote to you).
 *
 * A task's agent messages tasks its token reaches: its own project's, or the projects its authority names. A task that
 * wrote to it from beyond that (the organization's CEO asking a project task for a status update) could not be
 * answered: "token is scoped to selected projects …" (tavya-error 98e52be33b8bfc42). The message itself is the
 * invitation: once task A has written to task B, B's agents may write back to A (the `answer-task` rule), and to
 * nothing else of A's project. Kept as one row per pair, written when the message is delivered.
 */
import type { Store } from '../store/db.js';

const key = (recipient: string, sender: string) => `task-wrote:${recipient}:${sender}`;

/** `sender` (a task) wrote to `recipient`: its agents may answer it from now on. */
export async function noteTaskWrote(store: Pick<Store, 'kvSet'>, recipient: string, sender: string): Promise<void> {
  if (!recipient || !sender || recipient === sender) return;
  await store.kvSet(key(recipient, sender), JSON.stringify({ at: Date.now() }));
}

/** When `sender` last wrote to `recipient`, if it ever did. */
export async function taskWroteAt(store: Pick<Store, 'kvGet'>, recipient: string, sender: string): Promise<number | undefined> {
  const raw = await store.kvGet(key(recipient, sender)).catch(() => undefined);
  if (!raw) return undefined;
  try { return Number(JSON.parse(raw).at) || undefined; } catch { return undefined; }
}
