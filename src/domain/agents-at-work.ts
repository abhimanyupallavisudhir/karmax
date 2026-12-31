/**
 * Which agents of a task are at work now, and a person's Review they are still
 * working on (wiki features/task-status § One label). The console says the same
 * (web/app.js agentsAtWork, taskStatus).
 *
 * xatra#38 (2026-12-31): its main agent had finished into a person's Review, and
 * the person called Agent 1 in for more work. While Agent 1 worked, every
 * surface said the task needed them. A Review waits for that work: it stays open
 * (Finish still ends the task) but is not what the task waits on until it ends.
 */
import type { TaskParticipant, TaskView } from './types.js';

type WorkView = { participants?: Pick<TaskParticipant, 'key' | 'label' | 'state' | 'turn'>[]; agentTurn?: { state?: string } };

/** The agents at work, by name: a turn running, the main agent's or one called in. */
export function agentsAtWork(view: WorkView | undefined | null): string[] {
  const listed = (view?.participants ?? []).filter((p) => p.state === 'running' || p.turn?.state === 'running').map((p) => p.label || p.key);
  return listed.length || view?.agentTurn?.state !== 'running' ? listed : ['Agent'];
}

/** A person's Review (a hold on a person with no reason of its own) while one of the task's agents is at work. */
export function reviewAwaitsWork(view: (WorkView & Pick<TaskView, 'stage' | 'status' | 'waitingFor'>) | undefined | null): boolean {
  const w = view?.waitingFor as { kind?: string; reason?: string; summary?: string } | undefined;
  return view?.stage === 'review' && view.status === 'waiting' && w?.kind === 'human' && !w.reason && !String(w.summary ?? '').trim()
    && agentsAtWork(view).length > 0;
}
