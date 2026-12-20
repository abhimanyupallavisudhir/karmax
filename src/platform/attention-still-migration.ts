import type { Store } from '../store/db.js';
import { conversationalTask, saysAgentWasWrong, TOUCH_MERGE_MS } from '../domain/attention.js';
import { attentionTasks, conversationMessagesFrom, deleteRuleTouch, ruleJudgedTouches, unjudgeRuleTouch } from '../store/attention.js';

/**
 * The "Agent got it wrong" rule read "still …" as a correction on its own, so
 * a person's question ("Why does … still show 'needs approval' …?") counted
 * against the agent (#1633). Now it counts only beside a word about the
 * agent's own work (`saysAgentWasWrong`). This re-reads, once, every touch
 * the rule judged that way, from the full words of the messages it was made
 * of (the touch keeps only an excerpt), and changes only those the new rule no
 * longer calls a correction: as the projector now records them, a chat's
 * follow-up (an Ask, a co-ordinator) is no touch at all, and any other goes
 * back to the model. Touches the model judged are left alone.
 *
 * What it changed is kept at `STILL_RULE_MIGRATION_KEY` and logged.
 */
export const STILL_RULE_MIGRATION_KEY = 'migration:attention-still-rule:v1';

export interface StillRuleMigrationReport {
  at: number;
  /** Touches the rule had judged "Agent got it wrong". */
  judged: number;
  /** Given back to the model. */
  unjudged: string[];
  /** A chat's follow-up that corrects nothing: not a touch. */
  removed: string[];
  failures: string[];
}

/** The words of a touch's acts: its person's messages on the task from the touch's own
 * event on, one burst (each within the merge window of the last), as many as it folded. */
async function touchWords(store: Store, touch: { id: string; taskId: string; userId?: string; acts: number }): Promise<string[]> {
  const seq = Number(touch.id.slice(touch.id.lastIndexOf(':') + 1));
  if (!Number.isFinite(seq)) return [];
  const words: string[] = [];
  let last: number | undefined;
  for (const event of await conversationMessagesFrom(store.db, touch.taskId, seq, touch.acts + 20)) {
    let message: { role?: unknown; author?: unknown; text?: unknown } = {};
    try { message = (JSON.parse(event.payload) as { message?: typeof message }).message ?? {}; } catch { continue; }
    if (message.role !== 'user' || (touch.userId && message.author !== touch.userId)) continue;
    if (last != null && event.ts - last > TOUCH_MERGE_MS) break;
    words.push(String(message.text ?? ''));
    last = event.ts;
    if (words.length >= touch.acts) break;
  }
  return words;
}

export async function rejudgeStillCorrections(store: Store): Promise<StillRuleMigrationReport | undefined> {
  if (await store.kvGet(STILL_RULE_MIGRATION_KEY)) return undefined;
  const touches = await ruleJudgedTouches(store.db, 'agent-wrong');
  const report: StillRuleMigrationReport = { at: Date.now(), judged: touches.length, unjudged: [], removed: [], failures: [] };
  const tasks = await attentionTasks(store.db, [...new Set(touches.map((touch) => touch.taskId))]);
  for (const touch of touches) {
    try {
      const words = await touchWords(store, touch);
      // Nothing to read (its events gone): the rule's word stands.
      if (!words.length || words.some(saysAgentWasWrong)) continue;
      const chat = touch.kind === 'message' && conversationalTask(tasks.get(touch.taskId)?.params);
      if (chat ? await deleteRuleTouch(store.db, touch.id, 'agent-wrong') : await unjudgeRuleTouch(store.db, touch.id, 'agent-wrong'))
        (chat ? report.removed : report.unjudged).push(touch.id);
    } catch (error) {
      report.failures.push(`${touch.id}: ${(error as Error).message}`);
    }
  }
  if (!report.failures.length) await store.kvSet(STILL_RULE_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
