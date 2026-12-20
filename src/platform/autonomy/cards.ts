/**
 * The burst brake's one card per spike (wiki features/autonomy § Burst brake):
 * an approval card on the task (McpElicitations, source kind `autonomy`), the
 * person's alone — never their Authorizer's, never an agent's — made without
 * waiting (the agent is told it waits, and told again when they answer).
 */
import type { Store } from '../../store/db.js';
import type { ElicitAction } from '../../mcp/elicitation.js';
import type { McpElicitation, McpElicitations } from '../mcp-elicitations.js';
import type { BrakeCard, BrakeRecord, BurstBrake } from './brake.js';

const BRAKE_CONNECTION = 'autonomy-brake:';

export function brakeCards(deps: { store: Pick<Store, 'getTask'>; elicitations(): McpElicitations | undefined }): BrakeCard {
  return async ({ actor, owner, root, text, record }) => {
    const elicitations = deps.elicitations();
    if (!elicitations) throw new Error('no approval cards here (no vault)');
    // The tree is counted (and paused) at its root: the card names it, on the task whose action tripped it.
    const task = await deps.store.getTask(root).catch(() => undefined);
    const ref = task?.num != null ? `Task #${task.num}${root !== actor.taskId ? ' and its sub-tasks' : ''}` : root !== actor.taskId ? 'This task’s tree' : 'This task';
    // One sentence, the reason first: it is what the person decides on (a second sentence becomes a tooltip in a Status title).
    const message = `${ref} ${text}: let it go on acting as you?`;
    const outcome = await elicitations.ask({
      organizationId: actor.organizationId, projectId: actor.projectId, taskId: actor.taskId, role: actor.participant ?? 'do',
      source: { kind: 'autonomy', connectionId: `${BRAKE_CONNECTION}${owner}`, label: 'Burst brake', server: 'tavya' },
      deciders: { userId: owner }, tool: 'autonomy', args: { kind: 'brake', at: record.at, root },
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      policy: 'ask', autonomy: { row: 'act', what: message, note: 'Paused by your burst brake', shortcuts: [] }, waitMs: 0,
    });
    if ('waiting' in outcome) return { id: outcome.waiting.id, text: outcome.waiting.text };
    throw new Error('the burst brake’s card was answered before it was shown');
  };
}

/** Whether a paused tree's card is still open; an expired (its task ended, 7 days), answered or unknown one is not. */
export function brakeCardOpen(deps: { elicitations(): McpElicitations | undefined }) {
  return async (record: BrakeRecord): Promise<boolean> => {
    const elicitations = deps.elicitations();
    if (!elicitations || !record.card) return true;
    return (await elicitations.get(record.cardTask ?? record.taskId, record.card.id))?.status === 'open';
  };
}

/** An answer to the brake's card: the person's own lets the task go on, or keeps it paused. */
export async function brakeDecided(brake: BurstBrake | undefined, record: McpElicitation, action: ElicitAction, by: string): Promise<void> {
  if (!brake || record.source.kind !== 'autonomy' || !record.source.connectionId.startsWith(BRAKE_CONNECTION)) return;
  const named = (record as { args?: { root?: unknown } }).args?.root;
  const root = typeof named === 'string' ? named : record.taskId;
  await brake.answered(record.source.connectionId.slice(BRAKE_CONNECTION.length), root, action, by, record.id);
}

/**
 * A released tree's open card is answered (accept) on the task it is on, so its agent is told once; with no card
 * open, the task is told directly.
 */
export function brakeReleased(deps: { elicitations(): McpElicitations | undefined; tell?(taskId: string, text: string): Promise<unknown> }) {
  return async (record: BrakeRecord) => {
    const elicitations = deps.elicitations();
    const on = record.cardTask ?? record.taskId;
    const open = (await elicitations?.records(on))?.filter((r) => r.status === 'open' && r.source.kind === 'autonomy'
      && r.source.connectionId === `${BRAKE_CONNECTION}${record.owner}` && (!record.card || r.id === record.card.id)) ?? [];
    for (const card of open) await elicitations!.answer(on, card.id, record.owner, 'accept').catch(() => undefined);
    if (!open.length) await deps.tell?.(on, 'The person let this task go on acting as them (the burst brake had paused it). Repeat what was refused, once; keep to what they asked.');
  };
}
