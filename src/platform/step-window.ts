import type { AgentStep, StepTurn } from '../domain/agent-steps.js';

// A task page reads the newest *steps* of its agents' turns, and earlier ones
// as the reader asks, like its messages (conversation-window.ts). A step writes
// an event each time it changes: the newest 300 events of nonvf #2 were 36
// steps, the rest of its running turn was dropped unsaid, and the turn seemed
// to begin when its 37th-newest step did (wiki ops/performance-history).

export interface StepWindow {
  /** The events to read. */
  seqs: number[];
  /** Earlier steps are those whose latest event is before this one; 0 when there are none. */
  from: number;
  /** The newest step event counted in `turns`. */
  seq: number;
  turns: StepTurn[];
}

/** The `limit` steps that changed most recently (before event `before`, of
 * `turn` only), and the turns that have more. The first window also has the
 * unfinished steps of its turns, whatever their age: a running turn's own
 * start is one. */
export function stepWindow(steps: AgentStep[], { limit, turn, before }: { limit: number; turn?: string; before?: number }): StepWindow {
  const newest = steps.filter((step) => (turn === undefined || step.turn === turn) && (before === undefined || step.last < before))
    .sort((a, b) => b.last - a.last);
  const shown = newest.slice(0, limit);
  const from = newest.length > limit ? shown.at(-1)!.last : 0;
  const turns = new Map<string, StepTurn & { shown: number }>();
  if (turn === undefined) {
    const read = new Set(shown.map((step) => step.turn));
    shown.push(...newest.slice(limit).filter((step) => step.open && step.turn !== undefined && read.has(step.turn)));
    const given = new Set(shown);
    for (const step of steps) {
      if (step.turn === undefined) continue;
      const total = turns.get(step.turn) ?? { turn: step.turn, ...(step.role ? { role: step.role } : {}),
        ...(step.participant ? { participant: step.participant } : {}), startedAt: step.startedAt, endedAt: step.endedAt, steps: 0, shown: 0 };
      total.startedAt = Math.min(total.startedAt, step.startedAt);
      total.endedAt = Math.max(total.endedAt, step.endedAt);
      total.steps++;
      if (given.has(step)) total.shown++;
      turns.set(step.turn, total);
    }
  }
  const seqs = new Set(shown.flatMap((step) => [step.first, step.last, ...(step.detail === undefined ? [] : [step.detail])]));
  return { seqs: [...seqs].sort((a, b) => a - b), from, seq: steps.reduce((max, step) => Math.max(max, step.last), 0),
    turns: [...turns.values()].filter((total) => total.shown < total.steps).sort((a, b) => a.startedAt - b.startedAt)
      .map(({ shown: _shown, ...total }) => total) };
}
