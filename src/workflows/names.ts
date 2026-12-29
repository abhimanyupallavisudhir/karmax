/**
 * Pure name constants for task workflows. Client/gateway/test code references
 * workflows and their signals/queries by string so it never imports a workflow
 * module (which runs `proxyActivities` at import time and throws outside the
 * deterministic sandbox).
 */
export const WF = {
  softwareDev: 'softwareDev',
  justDo: 'justDo',
  scriptExec: 'scriptExec',
  goal: 'goal',
  mergeOnly: 'mergeOnly',
} as const;

export type WorkflowName = (typeof WF)[keyof typeof WF];

/** Map a workflow definition name (as stored on a task) to its Temporal type. */
export const WORKFLOW_TYPE: Record<string, WorkflowName> = {
  'software-dev': WF.softwareDev,
  'just-do': WF.justDo,
  'script-exec': WF.scriptExec,
  goal: WF.goal,
  'merge-only': WF.mergeOnly,
};

/**
 * The Temporal workflow type for a specific version of a workflow (§21b). The
 * worker registers each version under `type@version` (see workflows/index.ts),
 * so starting an execution with this string pins it to that code version for the
 * life of the execution — Temporal replays the type recorded in history.
 */
export function qualifiedType(type: WorkflowName | string, version: string): string {
  return `${type}@${version}`;
}

/**
 * The version-qualified task-workflow types the bundled worker registers. MUST
 * mirror the `type@version` exports in workflows/index.ts (the Temporal bundler
 * needs static export syntax there, so this list can't be derived from it).
 */
export const BUNDLED_QUALIFIED = new Set<string>([
  qualifiedType(WF.softwareDev, '1.0.0'),
  qualifiedType(WF.softwareDev, '1.1.0'),
  qualifiedType(WF.softwareDev, '1.2.0'),
  qualifiedType(WF.softwareDev, '1.3.0'),
  qualifiedType(WF.softwareDev, '1.4.0'),
  qualifiedType(WF.softwareDev, '1.5.0'),
  qualifiedType(WF.softwareDev, '1.6.0'),
  qualifiedType(WF.softwareDev, '1.7.0'),
  qualifiedType(WF.softwareDev, '1.8.0'),
  qualifiedType(WF.softwareDev, '1.9.0'),
  qualifiedType(WF.softwareDev, '1.10.0'),
  qualifiedType(WF.softwareDev, '1.11.0'),
  qualifiedType(WF.softwareDev, '1.12.0'),
  qualifiedType(WF.softwareDev, '1.13.0'),
  qualifiedType(WF.softwareDev, '1.14.0'),
  qualifiedType(WF.softwareDev, '1.15.0'),
  qualifiedType(WF.softwareDev, '1.16.0'),
  qualifiedType(WF.softwareDev, '1.17.0'),
  qualifiedType(WF.softwareDev, '1.18.0'),
  qualifiedType(WF.softwareDev, '1.19.0'),
  qualifiedType(WF.softwareDev, '1.20.0'),
  qualifiedType(WF.softwareDev, '1.21.0'),
  qualifiedType(WF.softwareDev, '1.22.0'),
  qualifiedType(WF.softwareDev, '1.23.0'),
  qualifiedType(WF.softwareDev, '1.24.0'),
  qualifiedType(WF.softwareDev, '1.25.0'),
  qualifiedType(WF.softwareDev, '1.26.0'),
  qualifiedType(WF.softwareDev, '1.27.0'),
  qualifiedType(WF.softwareDev, '1.28.0'),
  qualifiedType(WF.softwareDev, '1.29.0'),
  qualifiedType(WF.softwareDev, '1.30.0'),
  qualifiedType(WF.justDo, '1.0.0'),
  qualifiedType(WF.justDo, '1.1.0'),
  qualifiedType(WF.justDo, '1.2.0'),
  qualifiedType(WF.justDo, '1.3.0'),
  qualifiedType(WF.justDo, '1.4.0'),
  qualifiedType(WF.justDo, '1.5.0'),
  qualifiedType(WF.justDo, '1.6.0'),
  qualifiedType(WF.justDo, '1.7.0'),
  qualifiedType(WF.scriptExec, '1.0.0'),
  qualifiedType(WF.goal, '1.0.0'),
  qualifiedType(WF.goal, '1.1.0'),
  qualifiedType(WF.goal, '1.2.0'),
  qualifiedType(WF.goal, '1.3.0'),
  qualifiedType(WF.goal, '1.4.0'),
  qualifiedType(WF.goal, '1.5.0'),
  qualifiedType(WF.goal, '1.6.0'),
  qualifiedType(WF.goal, '1.7.0'),
  qualifiedType(WF.goal, '1.8.0'),
  qualifiedType(WF.goal, '1.9.0'),
  qualifiedType(WF.goal, '1.10.0'),
  qualifiedType(WF.goal, '1.11.0'),
  qualifiedType(WF.goal, '1.12.0'),
  qualifiedType(WF.goal, '1.13.0'),
  qualifiedType(WF.goal, '1.14.0'),
  qualifiedType(WF.goal, '1.15.0'),
  qualifiedType(WF.goal, '1.16.0'),
  qualifiedType(WF.goal, '1.17.0'),
  qualifiedType(WF.goal, '1.18.0'),
  qualifiedType(WF.goal, '1.19.0'),
  qualifiedType(WF.goal, '1.20.0'),
  qualifiedType(WF.goal, '1.21.0'),
  qualifiedType(WF.goal, '1.22.0'),
  qualifiedType(WF.goal, '1.23.0'),
  qualifiedType(WF.goal, '1.24.0'),
  qualifiedType(WF.goal, '1.25.0'),
  qualifiedType(WF.goal, '1.26.0'),
  qualifiedType(WF.goal, '1.27.0'),
  qualifiedType(WF.goal, '1.28.0'),
  qualifiedType(WF.goal, '1.29.0'),
  qualifiedType(WF.goal, '1.30.0'),
  qualifiedType(WF.mergeOnly, '1.0.0'),
  qualifiedType(WF.mergeOnly, '1.1.0'),
  qualifiedType(WF.mergeOnly, '1.2.0'),
  qualifiedType(WF.mergeOnly, '1.3.0'),
  qualifiedType(WF.mergeOnly, '1.4.0'),
  qualifiedType(WF.mergeOnly, '1.5.0'),
  qualifiedType(WF.mergeOnly, '1.6.0'),
  qualifiedType(WF.mergeOnly, '1.7.0'),
]);

/**
 * The Temporal type to start a task with: the version-pinned type when that
 * version is registered. Missing registrations fail closed: silently falling
 * back to the mutable bare name would claim a task is pinned while recording an
 * entirely different Temporal type in its history.
 */
export function pinnedType(type: WorkflowName, version: string): string {
  const q = qualifiedType(type, version);
  if (!BUNDLED_QUALIFIED.has(q)) throw new Error(`bundled workflow type is not registered: ${q}`);
  return q;
}

/** Every workflow's workflow-task timeout (Temporal's default is 10 s): task
 * workflows, the coordinators (account, agent queue, merge queue, resource
 * publish) and the watchers tasks start. A workflow task includes replaying the
 * whole run when the worker no longer caches it, and a replay that outlasts the
 * timeout is discarded and repeated from scratch, each attempt a full replay of
 * CPU, until one fits (pramana#111: three 31 s replays, 2 min 5 s before a
 * Confirm took effect). After a restart every cached run replays at once,
 * queued for the worker's one workflow thread, so a replay that alone takes
 * seconds can still take tens. While a workflow task is being retried the
 * workflow answers no query (`FAILED_PRECONDITION: Unable to query workflow due
 * to Workflow Task in failed state`), so a coordinator stuck so answers no turn
 * (tavya-error 96e3847f19e1b000: the account coordinator's 1.8 MB history
 * replayed in 15-22 s after the 2026-12-16 02:45 deploy, timed out six times,
 * and two tasks' turns failed for a person).
 *
 * The cost is in one case only: a worker that dies holding a started workflow
 * task leaves it unretried until the timeout, here a minute. An idle worker's
 * death moves its sticky queue's tasks after the sticky schedule-to-start
 * timeout (the worker's `stickyQueueScheduleToStartTimeout`), not this one.
 *
 * Every client start defaults to it (`src/temporal/client.ts`); workflow code
 * names it on `startChild` and continues as new with
 * `continueAsNewWithTaskTimeout`, because a continued run otherwise inherits the
 * timeout its run started with (`tests/workflow-task-timeout.test.ts`). */
export const WORKFLOW_TASK_TIMEOUT = '60s';
/** The same timeout, by the name task workflows have always used. */
export const TASK_WORKFLOW_TASK_TIMEOUT = WORKFLOW_TASK_TIMEOUT;

export const SIG = {
  followUp: 'followUp',
  /** A sub-task's request was passed on to people: it no longer waits on its parent. */
  subtaskRedirected: 'subtaskRedirected',
  /** A draft sub-task was queued: its parent prepares and starts it. */
  queueSubTask: 'queueSubTask',
  collaborationRequested: 'collaborationRequested',
  collaborationSettled: 'collaborationSettled',
  resourceResolved: 'resourceResolved',
  /** One of the task's app-connection requests changed without a message for
   * its agent (it was ignored): a task waiting on its requests checks again. */
  connectionsChanged: 'connectionsChanged',
  providerChanged: 'providerChanged',
  confirm: 'confirm',
  openPr: 'openPr',
  /** Historical: marked one branch of a multi-PR task reviewed. The API refuses
   *  it since pramana#102; workflows still handle it for replay. */
  approveCheckout: 'approveCheckout',
  cancel: 'cancel',
  retry: 'retry',
  /** Publish again, keeping this task's version of the files a newer version changed differently. */
  keepOwnResources: 'keepOwnResources',
  /** A CI hold (`waitingFor.reason` `ci`): send the failure to the agent to repair. */
  repairCi: 'repairCi',
  /** A landing hold reads GitHub again now and decides afresh if what it was
   * about has moved on (a new run attempt, head or check result). Harmless
   * anywhere else; how tasks parked before holds watched GitHub are woken (#1861). */
  recheckLanding: 'recheckLanding',
} as const;

/** Activity → owning workflow transition after host agent-slot admission. */
export const SIG_AGENT_TURN_STATE = 'agentTurnState';

export const QRY = { view: 'view' } as const;
export const UPD = { setTarget: 'setTarget', updateParams: 'updateParams', changeWorkflow: 'changeWorkflow' } as const;
