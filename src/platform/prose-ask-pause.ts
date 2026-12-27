import type { Store } from '../store/db.js';
import type { AgentWait } from '../domain/types.js';
import { formFences } from '../domain/message-forms.js';
import { proseAsksPerson } from '../domain/prose-ask.js';

/**
 * A turn that ends with a pause asking no one (a timer, a job wait) while its
 * reply asks a person to do or decide something (src/domain/prose-ask.ts):
 * the sentence that asks, when the pause should be an ask — else undefined.
 * Not when the reply holds a form (that is an ask already), or the task asks
 * someone already (an open question, request or Needs-you step: the reply
 * restates that wait, and the person has it in For you or the agent asked has
 * it). Wiki features/task-status § Waits nobody could see.
 */
export async function proseAskedPause(store: Pick<Store, 'asksSomeone'>, taskId: string,
  turn: { output?: string; wait?: AgentWait }): Promise<string | undefined> {
  if (!turn.wait || turn.wait.needsInput || !turn.output?.trim()) return undefined;
  if (formFences(turn.output.replace(/\r\n?/g, '\n')).length) return undefined;
  const sentence = proseAsksPerson(turn.output);
  if (!sentence) return undefined;
  try { if (await store.asksSomeone(taskId)) return undefined; } catch { return undefined; }
  return sentence;
}

/** What the agent reads on its next turn: its reply was made its question, and how to undo that. */
export function proseAskNotice(sentence: string, minutes?: number): string {
  return `Your last reply asked a person for something ("${sentence}") while your pause asked no one, so nobody would have seen it. `
    + 'tavya asked it for you as your question: it is in For you for whoever answers this task\'s questions'
    + (minutes ? `, and you are resumed after your ${minutes} minutes as you asked if nobody answers first` : '')
    + '. If it was not a question, withdraw it with withdraw_ask. Next time ask with pause(needs_input: true), adding minutes to carry on without the answer.';
}
