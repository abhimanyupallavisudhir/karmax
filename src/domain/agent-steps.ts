import { createHash } from 'node:crypto';

/** One step of a turn as its events add up, without their payloads. */
export interface AgentStep {
  /** `<turnId>/<attempt>`; undefined for events from before turns were recorded (each is its own step). */
  turn?: string;
  step: string;
  /** Its first event, its latest one, and the latest with a detail: folded in
   * order, they give what all of them would. */
  first: number;
  last: number;
  detail?: number;
  startedAt: number;
  endedAt: number;
  /** Not ended yet, as far as its events say. */
  open: boolean;
  role?: string;
  participant?: string;
}

/** A whole turn, however many of its steps a page was given. */
export interface StepTurn {
  turn: string;
  role?: string;
  participant?: string;
  /** Its first and latest events. `steps` counts those up to `last`. */
  first: number;
  last: number;
  startedAt: number;
  endedAt: number;
  steps: number;
}

/** A step's id is whatever its harness says, of any length: Claude's thinking
 * blocks once used their signature, up to 94 KB, which every such event then
 * carried, and which PostgreSQL could not index, failing the event's insert and
 * with it the agent's turn (wiki incidents/lessons, tavya-error 109153baee9d0eb3).
 * One longer than `STEP_ID_MAX_BYTES` is known by its digest instead, which is
 * shorter, so no id kept as it is equals one. */
export const STEP_ID_MAX_BYTES = 128;
export const boundedStepId = (id: string): string => Buffer.byteLength(id) <= STEP_ID_MAX_BYTES ? id
  : `sha256:${createHash('sha256').update(id).digest('hex')}`;
