/**
 * The burst brake's one card per spike (wiki features/autonomy § Burst brake):
 * an approval card on the task (McpElicitations, source kind `autonomy`), the
 * person's alone — never their Authorizer's, never an agent's — made without
 * waiting (the agent is told it waits, and told again when they answer).
 */
import type { Store } from '../../store/db.js';
import type { ElicitAction } from '../../mcp/elicitation.js';
import type { McpElicitation, McpElicitations } from '../mcp-elicitations.js';
import type { BrakeCard, BurstBrake } from './brake.js';

const BRAKE_CONNECTION = 'autonomy-brake:';

export function brakeCards(deps: { store: Pick<Store, 'getTask'>; elicitations(): McpElicitations | undefined }): BrakeCard {
  return async ({ actor, owner, text, record }) => {
    const elicitations = deps.elicitations();
    if (!elicitations) throw new Error('no approval cards here (no vault)');
    const task = await deps.store.getTask(actor.taskId).catch(() => undefined);
    const ref = task?.num != null ? `Task #${task.num}` : 'This task';
    // One sentence, the reason first: it is what the person decides on (a second sentence becomes a tooltip in a Status title).
    const message = `${ref} ${text}: let it go on acting as you?`;
    const outcome = await elicitations.ask({
      organizationId: actor.organizationId, projectId: actor.projectId, taskId: actor.taskId, role: actor.participant ?? 'do',
      source: { kind: 'autonomy', connectionId: `${BRAKE_CONNECTION}${owner}`, label: 'Burst brake', server: 'tavya' },
      deciders: { userId: owner }, tool: 'autonomy', args: { kind: 'brake', at: record.at },
      params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
      policy: 'ask', autonomy: { row: 'act', what: message, note: 'Paused by your burst brake', shortcuts: [] }, waitMs: 0,
    });
    if ('waiting' in outcome) return { id: outcome.waiting.id, text: outcome.waiting.text };
    throw new Error('the burst brake’s card was answered before it was shown');
  };
}

/** An answer to the brake's card: the person's own lets the task go on, or keeps it paused. */
export async function brakeDecided(brake: BurstBrake | undefined, record: McpElicitation, action: ElicitAction, by: string): Promise<void> {
  if (!brake || record.source.kind !== 'autonomy' || !record.source.connectionId.startsWith(BRAKE_CONNECTION)) return;
  await brake.answered(record.source.connectionId.slice(BRAKE_CONNECTION.length), record.taskId, action, by);
}
