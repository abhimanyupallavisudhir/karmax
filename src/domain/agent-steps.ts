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

/** A turn some of whose steps a page was not given. */
export interface StepTurn {
  turn: string;
  role?: string;
  participant?: string;
  /** Of the whole turn, not of what was read of it. */
  startedAt: number;
  endedAt: number;
  steps: number;
}
