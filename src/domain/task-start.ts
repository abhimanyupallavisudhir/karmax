import type { ComputerSpec } from './computer.js';

/**
 * A task's settings as its first run started with them (wiki
 * features/task-parameters § Fixed at the start). Every field's value is
 * resolved once, at the task's first start — its own values over its
 * project's and organization's Task defaults — and kept for the task's life:
 * replacement runs (an escalation, a hold, a stage move, a recovery), the
 * machines its Computer makes and every landing step read it, so editing Task
 * defaults never reaches a task already running. The task's own edits sit
 * above it (its own params, its agents' retunes) and so always take effect.
 *
 * Stored in kv `task-start-params:<id>`, written once (`Store.claimTaskStart`).
 */
export interface TaskStart {
  /** When it was recorded. */
  at: number;
  /** Each field's value by name, as `inputParamValues` reads it from the run's input. */
  values: Record<string, unknown>;
  /** start: recorded as the first run started. first-run: a task started before
   *  these records, read from its first Temporal run's input. resolved: such a
   *  task whose first run Temporal no longer keeps, fixed at its next run from
   *  what the defaults gave then. Absent on records written before this field. */
  from?: 'start' | 'first-run' | 'resolved';
}

export const startParamsKey = (taskId: string) => `task-start-params:${taskId}`;

export function parseTaskStart(raw: string | undefined): TaskStart | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as TaskStart;
    return parsed && typeof parsed === 'object' && parsed.values && typeof parsed.values === 'object' && !Array.isArray(parsed.values)
      ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The Computer the task started on (the `computer` field's start value). */
export function startComputer(start: TaskStart | undefined): ComputerSpec | undefined {
  const value = start?.values.computer;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ComputerSpec : undefined;
}
