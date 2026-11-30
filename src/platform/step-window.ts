import type { AgentStep, StepTurn } from '../domain/agent-steps.js';

// A task page reads the newest *steps* of its agents' turns, and earlier ones
// as the reader asks, like its messages (conversation-window.ts). A step writes
// an event each time it changes: the newest 300 events of nonvf #2 were 36
// steps, the rest of its running turn was dropped unsaid, and the turn seemed
// to begin when its 37th-newest step did. What is read comes from summaries
// kept as events are written (src/store/agent-steps.ts), never from a task's
// whole log (wiki ops/performance-history).

export interface StepWindow {
  /** The events to read. */
  seqs: number[];
  /** Earlier steps are those whose latest event is before this one; 0 when there are none. */
  from: number;
  /** The newest step event read. */
  seq: number;
  /** The turns some of whose steps are not among these. */
  turns: StepTurn[];
}

/** The first `limit` of `newest` (latest change first; one more says there are
 * earlier ones), and the unfinished steps of their turns, whatever their age: a
 * running turn's own start is one. Of `turns`, those not given in full. */
export function stepWindow({ newest, unfinished = [], turns = [], limit }:
  { newest: AgentStep[]; unfinished?: AgentStep[]; turns?: StepTurn[]; limit: number }): StepWindow {
  const shown = newest.slice(0, limit);
  const from = newest.length > limit ? shown.at(-1)!.last : 0;
  const seq = newest[0]?.last ?? 0;
  const read = new Set(shown.map((step) => step.turn));
  const given = new Map([...shown, ...unfinished.filter((step) => step.turn !== undefined && read.has(step.turn))]
    .map((step) => [step.first, step]));
  const whole = new Map(turns.map((turn) => [turn.turn, turn]));
  const count = new Map<string, number>();
  for (const step of given.values()) {
    const turn = step.turn === undefined ? undefined : whole.get(step.turn);
    // A step that began after its turn was counted is not in the count.
    if (turn && step.first <= turn.last) count.set(turn.turn, (count.get(turn.turn) ?? 0) + 1);
  }
  const seqs = new Set([...given.values()].flatMap((step) => [step.first, step.last, ...(step.detail === undefined ? [] : [step.detail])]));
  return { seqs: [...seqs].sort((a, b) => a - b), from, seq,
    // A turn that began after the steps were read arrives live.
    turns: [...whole.values()].filter((turn) => turn.first <= seq && (count.get(turn.turn) ?? 0) < turn.steps)
      .sort((a, b) => a.startedAt - b.startedAt) };
}
