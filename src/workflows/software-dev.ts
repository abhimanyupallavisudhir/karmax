import type { TurnPreparationActivities } from '../activities/turn-preparation.js';
import type { AgentCheckoutActivities } from '../activities/agent-checkouts.js';
import { routeAgentSpec } from './route-agent.js';
import { githubLandingWatch } from './github-landing-watch.js';
import { mergeQueueWatch } from './merge-queue-watch.js';
import { createTaskWorld } from './world-setup.js';
import { publishTaskView } from './view-publication.js';
import {
  proxyActivities,
  defineSignal,
  defineUpdate,
  defineQuery,
  setHandler,
  condition,
  startChild,
  getExternalWorkflowHandle,
  workflowInfo,
  CancellationScope,
  isCancellation,
  ApplicationFailure,
  TemporalFailure,
  ParentClosePolicy,
  log,
  patched,
  allHandlersFinished,
  type ChildWorkflowHandle,
} from '@temporalio/workflow';
import { ActivityCancellationType, msToNumber, type Duration } from '@temporalio/common';
import type { childActivities } from '../activities/children.js';
import type { coreActivities } from '../activities/core.js';
import type { WorldHandle } from '../world/types.js';
import type { coordinatorActivities } from '../activities/coordinator.js';
import { SIG_MERGE_GRANTED, SIG_ACCOUNT_GRANTED, SIG_AGENT_SLOT_GRANTED, RELIST_ACCOUNT_GRANT } from '../coordinators/names.js';
import { editableInFlight } from '../platform/mutability.js';
import { renderConfirmPrompt, CONFIRM_PROMPT_DEFAULT, REPORT_REVIEW_NOTE } from '../domain/confirm-prompt.js';
import { renderRespondPrompt, RESPOND_PROMPT_DEFAULT } from '../domain/respond-prompt.js';
import { confirmLayersOf } from '../domain/confirm.js';
import { FINISH_LABEL, finishTip } from '../domain/finish-action.js';
import { failureAudience, failureCause, NO_MACHINE_FOR_A_DAY, RESOURCES_NOT_PUBLISHED, type FailureCause } from '../domain/escalation.js';
import {
  MAIN_AGENT, QUIET_NOTICE, addressedTo, agentSelector, calledAgents, callsAgent, enqueueAgents, isParticipantKey, isQuietNotice,
  messageAuthor, participantLabel, participantRole, reviewerKey, selectorAgent,
} from '../domain/participants.js';
import { resetAtFromHint } from '../agent/limits.js';
import { describeFailure, innermostMessage } from '../domain/failure-text.js';
import { coordinatorSetting, coordinatorCheckIn, coordinatorRetryMinutes, wakeIntervalText } from '../domain/coordinator.js';
import { isCapacityFailure, isInfraFailure, limitFailureClassification, providerOutage, providerOutageGiveUp, jitteredWait, CAPACITY_WAIT_MS, CAPACITY_BACKOFF_MS, CAPACITY_WAIT_LIMIT_MS, INFRA_BACKOFF_MS, PROVIDER_WAIT_MS, PROVIDER_RECOVERED_MS, PROVIDER_UNAVAILABLE, WORLD_WAIT_MS, WORLD_WAIT_LIMIT_MS, DISK_MOVE_WAIT_MS, DISK_MOVE_WAITS, MOVING_TO_BIGGER_COMPUTER } from './failures.js';
import {
  TaskInput,
  TaskView,
  Stage,
  AgentRole,
  AgentSpec,
  ConfirmConfig,
  ConfirmLayer,
  ResponderConfig,
  Message,
  ReviewInfo,
  DeclaredAction,
  WorldHandleLike,
  ChildRaise,
  SubTaskAction,
  ParentResponse,
  SubTaskRequest,
  QueuedSubTask,
  SubTaskResponse,
  TaskPullRequest,
  GithubLandingParticipant,
  GitHubMergeAuthorization,
  TaskLandingState,
  TaskContinuation,
  TaskRecoveryCheckpoint,
  ViewQueryOptions,
  TaskParticipant,
  AgentCheckout,
  AgentSettle,
  AgentLanded,
  ShareGuardOverwrite,
  TaskShipment,
  ShipBranchRequest,
  ShipBranchOutcome,
  PullRequestData,
  AdoptedRepositories,
  KeptWorkspace,
} from './contract.js';
import { mergeQueueDomains, releaseWorldOnCompletion, remotePolicyOf, remoteWorldProvider,
  landingAuthorityOf, samePosition, MERGE_POLL, reviewCheckouts, approveAll, worldRepos, landedNote } from './contract.js';
import type { AgentWait, CheckoutApprovals, ParticipantWait, RaiseType, Urgency } from './contract.js';
import { SIG, SIG_AGENT_TURN_STATE, TASK_WORKFLOW_TASK_TIMEOUT } from './names.js';
import { continueAsNewWithTaskTimeout } from './continue-as-new.js';
import { agentTurnId } from './turn-id.js';
import { taskBranch } from '../domain/brand.js';
import { withChangedFiles } from '../domain/changed-files.js';
import { asksWithForm } from '../domain/message-forms.js';
import { conversationPublisher, OUT_OF_CREDITS, type TurnConversationBase } from '../domain/view-publication.js';
import { markAsked, unattendedJobsReminder, waitForAgent, type AgentWaitHooks } from './agent-wait.js';
import { CREATOR_ASK_PATIENCE_MS, messageAskIds, patienceWords } from '../domain/task-asks.js';
import { ADOPT_ATTACHED_REPOSITORIES, KEEP_FINAL_WORKSPACE, adoptedProjectConfig, adoptedRepositoriesNote, keptWorkspaceNote } from '../domain/adopted-repositories.js';

const coreChild = proxyActivities<childActivities>({ startToCloseTimeout: '20 seconds' });
const resourceActivities = proxyActivities<coreActivities>({
  startToCloseTimeout: '45 minutes', heartbeatTimeout: '2 minutes', retry: { maximumAttempts: 3 },
});
// A multi-GB output takes many minutes to snapshot out of a remote sandbox, and
// a deploy restarts the worker under it. A retry resumes from what the previous
// attempt saved, so retries are cheap; only the last one gives a candidate up.
const resourceStaging = proxyActivities<coreActivities>({
  // Heartbeats carry a cancel to the activity; a short timeout delivers it soon.
  startToCloseTimeout: '12 hours', heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '30 seconds' },
  // A cancel must not move on to suspend or destroy the world mid-upload.
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
/** Publishing a Confirm's data runs under {@link resourceStaging}'s limits. */
const RESOURCE_SETTLE_AS_STAGING = 'resource-settle-as-staging-v1';
const core = proxyActivities<coreActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 3 },
});
// Preparing a sub-task saves the parent's writable project data, gigabytes
// at times (pramana#22: 11 GB outlived the 5 minutes above). It heartbeats
// with restic's progress, so only a dead worker times it out; a cancel waits
// for the save in the world to stop.
const childPreparation = proxyActivities<coreActivities>({
  startToCloseTimeout: '12 hours', heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds' },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
// World provisioning is a long provider operation just like an agent turn. A
// cancellation must wait until the activity has aborted its provider request
// and released admission capacity; older pins retain the historical proxy.
const cancellationAwareCore = proxyActivities<coreActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 3 },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
// Merges + checks can be long-running (test suites) but don't heartbeat.
const long = proxyActivities<coreActivities>({
  startToCloseTimeout: '45 minutes',
  retry: { maximumAttempts: 1 },
});
// Adopting a repository attached mid-task clones it into the world (each clone
// is bounded at 10 minutes); a failure is recorded and tried again next turn.
const enrollment = proxyActivities<coreActivities>({
  startToCloseTimeout: '30 minutes',
  retry: { maximumAttempts: 2 },
});
// An agent turn has no wall-clock limit: long investigations and builds are
// normal work. The 2-minute heartbeat timeout is what detects a dead worker or
// a slept host. Temporal requires some start-to-close bound, so this one is
// deliberately beyond any real turn.
const AGENT_TURN_START_TO_CLOSE = '30 days';
// Agent turns heartbeat every ~1s (runtime.ts), so a 2-minute gap means the
// worker/host died or slept. Temporal then retries the turn, and the next
// attempt RESUMES the interrupted session from heartbeat details (runAgentTurn)
// — a retry is "continue where you left off", not a full re-run. Only
// 'agent-infra' failures and timeouts retry here; limits and agent errors are
// tagged non-retryable by the activity and flow to account rotation / Resolve
// exactly as before (see failures.ts).
// Concurrent agents' own checkouts: Git and file operations in the world.
const agentCheckouts = proxyActivities<AgentCheckoutActivities>({
  startToCloseTimeout: '30 minutes',
  retry: { maximumAttempts: 3, initialInterval: '5s' },
});
// The share guard's watch: a long poll that heartbeats; cancelled when fewer
// than two agents work.
const shareGuards = proxyActivities<AgentCheckoutActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '1 minute',
  retry: { maximumAttempts: 2, initialInterval: '5s' },
});
const turns = proxyActivities<coreActivities>({
  startToCloseTimeout: AGENT_TURN_START_TO_CLOSE,
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10s', backoffCoefficient: 2 },
});
// A cancelled task is not settled until its activity has acknowledged cancellation.
// TRY_CANCEL/unspecified behavior lets the workflow destroy the world and complete
// while the provider subprocess is still running — exactly the task-296 failure.
// Keep the old proxy for replay-pinned histories; v1.6+ schedules turns with this one.
const cancellationAwareTurns = proxyActivities<coreActivities>({
  startToCloseTimeout: AGENT_TURN_START_TO_CLOSE,
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10s', backoffCoefficient: 2 },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
// The task's own command (v1.29) runs as a durable job that may take as long
// as any job; the watch heartbeats and returns at its own deadline.
const commandWatch = proxyActivities<coreActivities>({
  startToCloseTimeout: '8 days',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 10, initialInterval: '10s', backoffCoefficient: 2, maximumInterval: '5 minutes' },
});
const coord = proxyActivities<coordinatorActivities>({ startToCloseTimeout: '30s' });
// Coordinator calls with a BOUNDED retry budget. With Temporal's default
// (`maximumAttempts: 0` = unlimited) a deterministically-failing enqueueMerge /
// requestAgentSlot retries every ~100 s forever: the task freezes in place and
// never reaches `withResolve` or a human. Failing after a few attempts turns it
// into an ordinary stage error that auto-resolve, then escalation, can act on.
// Pinned to its own behavior version — activity retry options are part of the
// recorded command, so an in-flight execution must keep scheduling with the proxy
// its history was written against.
const boundedCoord = proxyActivities<coordinatorActivities>({
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: 5, initialInterval: '1s', backoffCoefficient: 2 },
});

const turnPreparation = proxyActivities<TurnPreparationActivities>({
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: 5, initialInterval: '1s', backoffCoefficient: 2 },
});

// ─── Signals / updates / query (SPEC §5.6) ───────────────────────────────────
// The optional second arg is the agent the follow-up addresses (`do` | `merge` |
// `resolve`); omitted / unknown routes to the Do agent, so old single-arg signals
// (and the other single-agent workflows) keep working unchanged.
export const followUpSignal = defineSignal<[Message, string?]>('followUp');
/** Escalate: redirect the request this task is waiting on to other people
 * (v1.27). A Responder agent's own escalation takes effect when its turn ends.
 * `message`: the new wording, said in the conversation as its author's own (the
 * task's agent rewording its question); histories before it carry none, so
 * their replay is unchanged. */
export const rerouteSignal = defineSignal<[{ audience: string[]; detail?: string; message?: Message }]>('reroute');
/** Stop one agent, like Ctrl+C (v1.27): its turn ends now — working, or still
 * waiting for a credential, host capacity, a retry or people — or, if it is
 * only queued, it does not run. The task goes on; a stopped main agent waits
 * for the next message. `by` names who stopped it, for the conversation. */
export const stopAgentSignal = defineSignal<[{ key: string; by?: string; byLabel?: string }]>('stopAgent');
export const collaborationRequestedSignal = defineSignal<[string]>('collaborationRequested');
export const collaborationSettledSignal = defineSignal<[string, Message]>('collaborationSettled');
export const resourceResolvedSignal = defineSignal(SIG.resourceResolved);
export const connectionsChangedSignal = defineSignal(SIG.connectionsChanged);
export const providerChangedSignal = defineSignal(SIG.providerChanged);
export const confirmSignal = defineSignal('confirm');
/** Explicit transition into PR preparation. Only the platform supplies a human
 * identity; historical and agent signals have no deferred confirmation. */
export const openPrSignal = defineSignal<[{ userId: string }?]>('openPr');
/** Marks one branch of a multi-PR task reviewed at its current head. The API no
 *  longer sends it (Confirm PR approves every branch, pramana#102); kept for
 *  executions whose history carries it. */
export const approveCheckoutSignal = defineSignal<[{ name: string }]>('approveCheckout');
export const cancelSignal = defineSignal('cancel');
/** v1.30, a task with several branches once one of its pull requests has
 * landed: end it as done — what landed stays, the rest is closed. Offered in
 * place of Cancel, which could no longer undo it. */
export const finishSignal = defineSignal('finish');
/** Its task finished (v1.30): a pull request not yet approved closes; one
 * approved or landing goes on and lands as reviewed. */
export const closePullRequestSignal = defineSignal('closePullRequest');
/** Graceful stop used only when the platform is about to replace this run.
 * Unlike user cancellation it preserves open PRs, but it still checkpoints and
 * releases execution-owned activity before the replacement starts. */
export const lifecycleReplacementSignal = defineSignal('prepareLifecycleReplacement');
export const retrySignal = defineSignal('retry');
export const keepOwnResourcesSignal = defineSignal(SIG.keepOwnResources);
/** A CI hold's "Send to the agent": the failure goes to Do for a repair. */
export const repairCiSignal = defineSignal(SIG.repairCi);
/** A landing hold reads GitHub again now (`SIG.recheckLanding`). */
export const recheckLandingSignal = defineSignal(SIG.recheckLanding);
export const mergeGrantedSignal = defineSignal(SIG_MERGE_GRANTED);
type CredentialKind = 'login' | 'ambient' | 'key';
/** A sub-task to start: one an agent asked for this turn, or a queued draft
 * whose saved record (`draftTaskId`) holds its title, prompt and agents. */
type SpawnRequest = SubTaskRequest & { draftTaskId?: string };
export const accountGrantedSignal = defineSignal<[{
  turnId: string;
  accountId: string;
  configHome?: string;
  apiKeyHandle?: string;
  credentialKind?: CredentialKind;
  credentialProvider?: string;
}]>(SIG_ACCOUNT_GRANTED);
export const agentSlotGrantedSignal = defineSignal<[{ turnId: string }]>(SIG_AGENT_SLOT_GRANTED);
export const agentTurnStateSignal = defineSignal<[{
  turnId: string;
  role: AgentRole;
  provider?: 'claude' | 'codex' | 'opencode' | 'kimi' | 'grok' | 'mock';
  state: 'running' | 'waiting-host';
  detail?: string;
}]>(SIG_AGENT_TURN_STATE);
/** A child raises UP to its parent when it reaches a decision point (SPEC §5.3). */
const REPLY_TO_SPEAKERS = 'software-dev-reply-to-speakers-v1';
/** A top-level reply to people that no human wait carries (a pause, sub-tasks). */
const UNASKED_REPLY_TO_SPEAKERS = 'software-dev-unasked-reply-to-speakers-v1';
/** A sub-task's reply to people is an ask only when its turn ends waiting for an answer. */
const SUBTASK_UNASKED_REPLY = 'software-dev-subtask-unasked-reply-v1';
/** A top-level reply that no human wait carries mentions nobody: the agent
 * notifies whoever must act on it (krmax#752). */
const AGENT_DECIDES_MENTIONS = 'software-dev-agent-decides-mentions-v1';
/** …and since pramana#231 it reaches them again, as routine news (`ask: false`):
 * agents almost never notified the person they had just answered (0 of 143
 * such replies in a week), so answers to questions reached nobody. */
const UNASKED_REPLY_NEWS = 'software-dev-unasked-reply-news-v1';
export const raiseFromChildSignal = defineSignal<[ChildRaise]>('raiseFromChild');
export const subtaskRedirectedSignal = defineSignal<[{ childTaskId: string }]>(SIG.subtaskRedirected);
/** A draft sub-task of this task was queued (POST /api/tasks/:id/queue): the
 * task prepares and starts it like one its agent creates, after the agent's
 * current turn. */
export const queueSubTaskSignal = defineSignal<[QueuedSubTask]>(SIG.queueSubTask);
/** A parent answers a child that raised to it — maps onto the same confirm/retry/
 *  cancel/follow-up transitions a human would drive (SPEC §5.3). */
export const parentResponseSignal = defineSignal<[ParentResponse]>('parentResponse');
/** A pull request of a task with several branches (SPEC §11.1) tells its task:
 * Review or landing needs a change (its agent makes it), or an update the agent
 * sent came after Review and is not in it. */
export const pullRequestNoticeSignal = defineSignal<[{ childTaskId: string; kind: 'needs-work' | 'update-refused'; text: string }]>('pullRequestNotice');
/** The task's agent opened the pull request again at `head`: it returns to Review with it. */
export const pullRequestUpdatedSignal = defineSignal<[{ head: string; data?: PullRequestData[]; description?: string }]>('pullRequestUpdated');
export const setTargetUpdate = defineUpdate<boolean, [string]>('setTarget');
/** The Do agent opens (or updates) one branch's pull request while it keeps
 * working (`open_pr` with `branch`, SPEC §11.1). Answered once that pull
 * request's sub-task has it, or with why it cannot. */
export const shipBranchUpdate = defineUpdate<ShipBranchOutcome, [ShipBranchRequest & { requestId: string }]>('shipBranch');
/**
 * Generic in-flight param edit (SPEC §4.5/§5.5). Validated: the validator rejects
 * (before admission, SPEC §2) any field not currently editable per its declared
 * `mutable` window; the handler applies the accepted fields to live state and
 * returns what it applied. `setTarget` above is the back-compat shim for `target`.
 */
export const updateParamsUpdate = defineUpdate<{ applied: string[] }, [Record<string, unknown>]>('updateParams');
/**
 * In-flight authorization edit (SPEC §5.5, PLAN-authorization). Re-points the
 * task's live grant so later turns mint their scoped credential from the newly
 * selected authorization profile + per-task vault-item grants. The gateway
 * computes the attenuated capability package (it needs the authorization service
 * and the editing principal); the workflow just swaps it into live state.
 * Rejected once cancelled or past the point of no return, like every other edit.
 */
export const updateAuthorizationUpdate = defineUpdate<
  { applied: boolean },
  [{ grant: string[]; grantPrincipal: string; authorizationProfile: string }]
>('updateAuthorization');
/** Switch between the two compatible policies sharing this execution. This is a
 * mode update, not a Temporal workflow-type hot swap; the execution stays pinned. */
export const changeWorkflowUpdate = defineUpdate<{ workflow: 'software-dev' | 'goal' }, ['software-dev' | 'goal']>('changeWorkflow');
export const viewQuery = defineQuery<TaskView, [ViewQueryOptions?]>('view');
/**
 * Live follow-up feed for in-flight injection (SPEC §5.6). A running agent turn
 * (the activity) polls this to pull messages queued in the addressed role's
 * transcript AT OR AFTER `fromIndex`, and injects them into the live session
 * WITHOUT waiting for the next turn. Returns the raw `msgs` slice (indices stay
 * aligned with the workflow's array); the adapter skips the agent's own replies.
 */
export const pendingMessagesQuery = defineQuery<Message[], [string, number]>('pendingMessages');
/**
 * Whether the Responder works now to answer an agent's question (`responderTurn`,
 * shared conversations), not as an agent called in with @. While it does, the
 * task's view shows its turn, not the wait on it, so the platform asks: the
 * Responder's `escalate` then passes that question on to people (the `reroute`
 * signal), instead of posting a mention and closing it with its reply (#1687,
 * 2026-12-22: ask-27 reached nobody). A query records nothing in history.
 */
export const responderAnsweringQuery = defineQuery<boolean>('responderAnswering');

export interface SoftwareDevInput extends TaskInput {
  /** Sub-tasks run with the parent as confirmer. Only top-level goal tasks (no parent)
   *  auto-confirm; a child with a `parentTaskId` always routes its Review to the parent. */
  autoConfirm?: boolean;
  /** Goal workflow (SPEC §4.7): auto-confirm a verified successful provider turn. */
  goalMode?: boolean;
  /** How often (ms) a parent re-enters Do to re-prompt itself while a child is still
   *  awaiting its response, so an unanswered raise never dead-parks the parent (SPEC
   *  §5.3 "keep prompting"). Overridable so tests don't wait the full interval. */
  subtaskNagMs?: number;
  /** How often (ms) a Review waiting on a live reviewer task (ConfirmLayer.live)
   *  checks that it is still working, else a fork of it reviews. Overridable for tests. */
  liveReviewCheckMs?: number;
  /** How long (ms) a question waits on a working agent above before it goes to
   *  people (CREATOR_ASK_PATIENCE; default CREATOR_ASK_PATIENCE_MS). Overridable for tests. */
  creatorAskPatienceMs?: number;
  /** Backoff (ms) the task waits in Do before re-prompting an agent whose own in-harness
   *  sub-agents were still running when its turn returned — interruptible by a human
   *  follow-up. Overridable so tests don't wait the full interval. */
  subagentWaitMs?: number;
  /** Length of one `pause` minute (ms), and of a minute of the waits for an
   * unavailable model provider (PROVIDER_WAIT_MS). Overridable so tests don't wait real minutes. */
  waitMinuteMs?: number;
  /** How long a stage waits for room in a full provider limit before asking
   * (CAPACITY_WAIT_LIMIT_MS, a day). Overridable so tests don't wait a day. */
  capacityWaitLimitMs?: number;
  /** Test/embedding override for GitHub policy polling. Production uses the
   * durable 30-second poll from the domain contract. */
  githubPollMs?: number;
  /** Test override for how many events a run records before it continues as
   * new (CONTINUE_AFTER_EVENTS). */
  continueAfterEvents?: number;
  /** Test override for how many history bytes a run records before it
   * continues as new (CONTINUE_AFTER_BYTES). */
  continueAfterBytes?: number;
  /** Test override for the first reread of the pull requests a task waits for
   * (PULL_REQUEST_RECHECK_MS); later rereads double it, up to a day. */
  pullRequestRecheckMs?: number;
}

const MAX_RESOLVE_ATTEMPTS = 2;
/** Historical workflow pins loop rejected merges through their Merge agent this
 * many times. Current explicit-PR runs return to Do and replay PR + Review. */
const MAX_MERGE_ATTEMPTS = 3;
/** Rounds the agent gets to combine resource files that conflict at
 * publication (pramana#56), before a person is asked. */
const MAX_RESOURCE_MERGE_ROUNDS = 3;
/** However many sub-tasks' deliveries conflict in turn, at most this many rounds. */
const MAX_RESOURCE_MERGE_ROUNDS_TOTAL = 10;
/** pramana#59: one conflicting delivery at a time, each with its own rounds. */
const MERGE_ROUNDS_PER_CONFLICT = 'resource-merge-rounds-per-conflict-v1';
/** Times in a row a conflict found before Review sends the task back to the
 * agent; then Review goes ahead and publication merges again. */
const MAX_INTEGRATION_BOUNCES = 2;
/** Default re-prompt cadence for a parent holding an unanswered child raise (SPEC §5.3).
 *  Bounds the subtask-wait so an ignored raise re-enters Do instead of parking forever. */
const DEFAULT_SUBTASK_NAG_MS = 60_000;
/** A Review asks the agent that created its task while that task works, and a
 * fork of it reviews once it no longer does (ConfirmLayer.live). */
const LIVE_CREATOR_REVIEW = 'software-dev-live-creator-review-v1';
/** A question that names no one, on a task an agent created, is that agent's
 * to answer before any person's: a Responder's own question included, which
 * went to the person behind it (#1391). */
const ASK_CREATOR_AGENT = 'software-dev-ask-creator-agent-v1';
/** That agent is the nearest one still working up the chain of tasks that
 * created the task, not only the one that created it: once that task ended,
 * its question went straight to a person although an agent above it worked
 * (#1610, 8 h). One whose asked agent stops before answering goes to the next
 * one above that works, then to people. */
const ASK_CREATOR_CHAIN = 'software-dev-ask-creator-chain-v1';
/** A question put to another task's agent (a sub-task's parent, the agent above that created it) names that
 * task on itself (`to: ['task:<id>']`): once its wait is over and that agent stops, it reaches people
 * (src/domain/task-asks.ts askReach; wiki features/task-status § Every open ask reaches someone). */
const ASK_ROUTE_RECORDED = 'software-dev-ask-route-recorded-v1';
/** A question put to an agent above that is still working, but answered by
 * neither a message nor an escalate within CREATOR_ASK_PATIENCE_MS, goes on to
 * people (the person the task acts for): an agent that read it and moved on
 * never comes back to it (#1687's Part 2 design, 2026-12-22; a CEO's blind-use
 * form, 2026-12-26). It keeps how loudly it was asked. */
const CREATOR_ASK_PATIENCE = 'software-dev-creator-ask-patience-v1';
/** At most this many moves up the creator chain for one question (as CREATOR_CHAIN_MAX in src/domain/creator-chain.ts). */
const CREATOR_ASK_MOVES = 16;
/** An agent waiting for the answer to its question wakes on any message to it,
 * whoever's pause holds the stage meanwhile: a Responder's or Reviewer's own
 * pause no longer hides it (#1391: two answers sat unread for 46 h). */
const ASKER_WAKES = 'software-dev-asker-wakes-v1';
/** How often such a Review checks that its reviewer task still works, and
 * that its request reached it. */
const LIVE_REVIEW_CHECK_MS = 5 * 60_000;
/** How many checks a reviewer stopped on a failed turn has to be retried
 * before a fork of it reviews in its place (REVIEW_HANDOFF). */
const LIVE_REVIEW_BLOCKED_CHECKS = 2;
/**
 * A Review's hand-off between reviewers (#1121):
 * - its request to a live reviewer has an id no later run of this task
 *   repeats. A reviewer drops a message whose id it already holds, and the
 *   per-run counter restarted at every continue-as-new, so #1098's and
 *   #1104's second requests never reached the CEO, for 7 hours;
 * - a reviewer stopped on a failed turn in Do (a permanent co-ordinator is
 *   retried) is still asked, and reads the request on its next turn; only
 *   if it stays stopped for LIVE_REVIEW_BLOCKED_CHECKS checks does a fork
 *   review. #1120 went to a fork at once while the CEO waited 7 minutes for
 *   its retry;
 * - a request the reviewer's conversation does not show at a check goes to a
 *   fork of its agent, as one it can no longer answer does;
 * - the fork is told plainly that it is this task's reviewer and decides with
 *   confirm_decision, and the live agent may still decide while it reviews:
 *   the first decision wins and the fork stops;
 * - a Reviewer turn that ends without a decision is asked once more; then the
 *   person is asked, told that the agent reviewer did not decide.
 */
const REVIEW_HANDOFF = 'software-dev-review-handoff-v1';
/**
 * A landing hold goes first to the agent the task answers to (#1230): a
 * sub-task's parent, as any request it raises; a task an agent created (its
 * Review route resumes that agent) to that agent, as #1121 hands it a Review:
 * asked in its conversation with an id no run repeats, rechecked every
 * LIVE_REVIEW_CHECK_MS, and decided by a fork of it once it no longer works,
 * never got the request or stays stuck on a failed turn. It answers with
 * respond_to_sub_task — "confirm" lands again (Retry CI on a CI hold),
 * "comment" sends its guidance to the task's agent, "cancel" abandons it —
 * or escalates it to people. People are asked only when it cannot decide,
 * never at the same time.
 */
const LANDING_HOLD_TO_AGENT = 'software-dev-landing-hold-to-agent-v1';
/** A landing hold keeps reading GitHub while it waits (#1861): a new run
 * attempt, head or check result ends it, and landing decides again. */
const LANDING_HOLD_RECHECKS = 'software-dev-landing-hold-rechecks-v1';
/**
 * GitHub errors while landing (a 5xx, a timeout, an inspection GitHub could
 * not answer) back off from the poll interval up to GITHUB_ERROR_BACKOFF_MAX_MS
 * for MAX_GITHUB_ERROR_BACKOFF_POLLS attempts (about 5½ hours) instead of
 * holding the task on a person after three (#1210, #1214). Only then is it
 * held, through LANDING_HOLD_TO_AGENT.
 */
const GITHUB_ERROR_BACKOFF = 'software-dev-github-error-backoff-v1';
/** A run recovered into landing runs Do when it returns there: after a repair
 * request, and after a follow-up to a landing hold (#1230). */
const RECOVERED_LANDING_DO = 'software-dev-recovered-landing-do-v1';
const MAX_GITHUB_ERROR_BACKOFF_POLLS = 16;
const GITHUB_ERROR_BACKOFF_MAX_MS = 30 * 60_000;
/** What a fork deciding a landing hold in place of the agent that created the
 * task is told (LANDING_HOLD_TO_AGENT), in words a model reads. */
export function landingHoldForkNote(agent: string, why: string, task: string, title: string, hold: string, ci: boolean): string {
  return `${agent} ${why}, so you decide in its place why ${task} "${title}", which it created, can't land. You are a fork of `
    + `that agent, but here you are not it: you decide this one landing hold of ${task}, and nothing else is asked of you.\n\n`
    + `${hold}\n\nEnd by calling confirm_decision: "confirm" to ${ci ? 'run its failed CI jobs again' : 'try landing it again'}, `
    + '"revise" with guidance to send it back to its agent, or "reject" to cancel it. '
    + 'If only a person can resolve it, say exactly what they must do and do not decide: it then goes to them.';
}
/** "45 s", "8 min": how long a retry waits, said to people. */
function waitPhrase(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}
/** What the person is told when that agent did not decide a landing hold. */
export const LANDING_HOLD_UNDECIDED = "Its agent didn't decide";
/** What a fork reviewing in place of a live reviewer is told: the system note
 * saying so never reaches a model (adapters drop system messages). It carries
 * that agent's whole conversation, so it is told whose role it now has. */
export function reviewForkNote(reviewer: string, why: string, task: string, title: string): string {
  return `${reviewer} ${why}, so you review ${task} "${title}" in its place. You are a fork of that agent, but here you are `
    + `not it: you are the REVIEWER of ${task}, and nothing else is asked of you. Review its work, then end by calling `
    + 'confirm_decision: "confirm" to approve it, "revise" with what to change, or "reject" to cancel it. '
    + 'A report without confirm_decision decides nothing.';
}
/** What a Reviewer whose turn ended without a decision is told, once. */
export const REVIEWER_UNDECIDED_NOTE = 'You are the reviewer of this task, and your turn ended without a decision on its Review. '
  + 'Decide now by calling confirm_decision: "confirm" to approve it, "revise" with what to change, or "reject" to cancel it. '
  + 'Only a report that still asks what only a person can answer stays undecided: say what they must answer, and it goes to them.';
/** What the person sees when it ended without one again. */
export const REVIEWER_UNDECIDED = "The agent reviewer didn't decide";
/** How much of a child's last message its parent sees in the raise for a Do
 *  turn that ended without a PR; the rest is in the child's conversation. */
const PARENT_RAISE_OUTPUT_CHARS = 2_000;
/** Several branches: finishing lands the task's own repositories together,
 * through its own Review, not as a pull request each. */
const FINISH_TOGETHER = 'several-branches-finish-together-v1';
/** A person's Open PR publishes the proposal without first running the agent
 * on messages it had not read (a stopped turn's). */
const OPEN_PR_AS_IT_STANDS = 'software-dev-open-pr-as-it-stands-v1';
/** A Confirm sent while a Reviewer agent worked approved the next human step
 * unseen; each human step now waits for its own. */
const HUMAN_STEP_OWN_CONFIRM = 'software-dev-human-step-own-confirm-v1';
/** A person who confirms a Review another task's agent holds (ConfirmLayer.live)
 * is named in this task's conversation, and that agent is told its review is no
 * longer needed, so it neither reviews on nor answers for nothing (#1629). */
const PERSON_CONFIRMS_LIVE_REVIEW = 'software-dev-person-confirms-live-review-v1';
/** A maintainer's Confirm of a Review waiting on others is noted in its conversation (#1704). */
const MAINTAINER_CONFIRMS_NOTE = 'software-dev-maintainer-confirms-note-v1';
/** A person's Finish of a task's own Review says who, in its conversation ("Finished by Ada."). */
const PERSON_FINISHED_NOTE = 'software-dev-person-finished-note-v1';
/** A message to the agent at a failed landing returns the proposal to Do,
 * as at every other Merge wait on people, instead of retrying the merge. */
const ESCALATED_MERGE_MESSAGE_TO_DO = 'software-dev-escalated-merge-message-to-do-v1';
/** Open PR's checks wake a parked world, and wait out one that cannot wake (pramana#56). */
const OPEN_PR_WAITS_FOR_WORLD = 'software-dev-open-pr-waits-for-world-v1';
/** A refusal of the leased login (its sign-in or subscription: a plan that
 * ended, a payment past due) that the host could not confirm: the task asks
 * that login no more and runs the same turn on the next allowed one at once;
 * it asks a person only once every allowed login has refused it (#1803).
 * Before, such a failure was retried on the same login until the resolve
 * attempts ran out. */
const TASK_SCOPED_REFUSAL_ROTATES = 'software-dev-task-scoped-refusal-rotates-v1';
/** Saving and publishing resources wait for a machine the provider cannot
 * start yet instead of escalating (pramana#79). */
const RESOURCES_WAIT_FOR_WORLD = 'resources-wait-for-world-v1';
/** That wait's three hours run from the first failure, the attempts' own time
 * included: counting only the pauses between them, attempts of 45 minutes
 * each kept a task retrying for days (pramana#276). */
const WORLD_WAIT_WALL_CLOCK = 'resources-wait-for-world-wall-clock-v1';
/** A cancel while a landing step runs (publishing data, merging) is kept and
 * honoured once the step ends, unless it landed; it was dropped, though the
 * API answered ok (pramana#276). */
const CANCEL_AFTER_LANDING_STEP = 'software-dev-cancel-after-landing-step-v1';
/** A stage whose provider limit is full waits for room for a day (failures.ts CAPACITY_WAIT_MS). */
const STAGES_WAIT_FOR_CAPACITY = 'stages-wait-for-capacity-v1';
/** …for a day of wall-clock time, and once it is spent asks at once instead of waiting out outage retries too. */
const CAPACITY_WAIT_ENDS_IN_ASK = 'stages-capacity-wait-ends-in-ask-v1';
/** A turn whose model provider was unavailable waits PROVIDER_WAIT_MS and
 * continues its session, then asks a person (failures.ts providerOutage). */
const PROVIDER_OUTAGE_WAITS = 'provider-outage-waits-v1';
/** A pause a message interrupted goes on after the turn that answered it. */
const PAUSE_GOES_ON = 'pause-goes-on-after-interruption-v1';
/** …also after a turn that opened one branch's pull request (open_pr with a
 * branch says "keep working"): only open_pr alone finishes (pramana#230). */
const SHIPPING_KEEPS_PAUSE = 'pause-goes-on-after-shipping-v1';
/** A `needs_input` question asked only through pause's `message` is said in
 * the conversation, so it (and its form) outlives the wait (#1060). */
const ASK_IN_CONVERSATION = 'needs-input-asked-in-conversation-v1';
/** A task whose branches all landed as their own pull requests still reviews
 * the data it changed, instead of finishing and losing it with its world. */
const SEVERAL_BRANCHES_DATA_REVIEW = 'several-branches-data-review-v1';
/** A sub-task whose parent world cannot be reached is waited out, then a
 * person's, never the asking agent's (pramana#39/#43). */
const SUBTASK_PREPARE_WAITS_FOR_WORLD = 'software-dev-subtask-prepare-waits-for-world-v1';
/** The save before sub-tasks start, and a pull request's move to its new
 * head, wait for a machine the provider cannot start yet, as resource work
 * does, instead of failing the task (pramana#137: Hetzner's CPUs were full). */
const WORLD_REOPENS_WAIT = 'software-dev-world-reopens-wait-v1';
/** A message that comes while Review sets up returns to the agent before
 * Review waits on anyone. Setup used to publish a wait, which parked the world
 * first, and its message started nothing until the park ended (legibench3 #20). */
const REVIEW_SETUP_FOLLOW_UP = 'software-dev-review-setup-follow-up-v1';
/** A Confirm that came while Review set up (merging newer published data in
 * can take an hour) goes on at once when setup ends. It used to be shown
 * "Waiting for you" first, which parked the world, only for the next step to
 * wake it again (pramana#231: Confirm at 01:59, a park at 02:57). */
const REVIEW_EARLY_CONFIRM = 'software-dev-review-early-confirm-v1';
/** A message in Review that the agent answers without touching the proposal
 * (every checkout at the head Review showed, nothing uncommitted) returns to
 * Review: there is nothing new to propose, so no Open PR is asked (#1020). */
const UNCHANGED_PROPOSAL_RETURNS = 'software-dev-unchanged-proposal-returns-to-review-v1';
/** "Changed files" lists only work that has not landed: a branch's pull
 * request landing rebuilds it, leaving that pull request's work out, and the
 * whole task landing empties it (it had been the last Review's snapshot). */
const CHANGED_FILES_AFTER_LANDING = 'software-dev-changed-files-after-landing-v1';
/** A message to the agent at a failed pull request returns the proposal to
 * Do, where the agent reads it, as at a failed landing. It used to re-run the
 * failing pull request only: on tavya.io (2026-11-14, caren/formatter #2) a
 * person's two messages were never read while the same refusal repeated. */
const PR_ESCALATION_MESSAGE_TO_DO = 'software-dev-pr-escalation-message-to-do-v1';
/** A Do turn that ends saying nothing, and handing nothing over, is resumed
 * once and told so; silent again, the person is told it did not reply and
 * offered Retry, never "The agent finished its turn" in place of an answer
 * (#1114: an OpenCode model reasoned up to its output cap, which OpenCode
 * 1.18.35 reports as an ordinary end_turn). */
const SILENT_TURN_RETRY = 'software-dev-silent-turn-retry-v1';
/** A Do turn that leaves a "Turn on browsing through your computer" step open
 * waits for that computer to come online (the hub settles the step and
 * messages the agent), not on the task's Responder, which cannot turn on
 * someone's computer (#1481: #1456's agent asked "reply 'on'" in prose). */
const RELAY_ONLINE_WAIT = 'relay-online-wait-v1';
/** A Do turn that opened its pull request (or a person's Open PR) finished
 * without the device: the task leaves every device step it waits on and goes
 * to Review, and Open PR is offered while it waits on one (tavya-error
 * 30025cdc780b9978: admin-docs #13's open_pr was held in Do by an "Update the
 * tavya extension" step an earlier turn had asked, with only Cancel offered). */
const OPEN_PR_ENDS_DEVICE_WAIT = 'open-pr-ends-device-wait-v1';
/** What tavya tells an agent whose turn ended without a reply. */
export const SILENT_TURN_NOTE = 'Your turn ended without a reply, so nobody saw an answer. Reply now: answer the last message, or say what you did and what is left. Don\'t redo the work.';
/** What the person sees when it ended without one again. */
export const SILENT_TURN_DETAIL = 'The agent ended its turn without replying.';
/**
 * A Do turn waits for an answer only when the agent asked explicitly: a
 * `needs_input` pause, escalate_to_human, a raise to its parent, a question
 * form in its final message, or a request someone must still approve (a
 * permission, a credential, an app connection, a payment). Any other turn
 * that opens no pull request is its report, and goes to Review as a proposal
 * with no changes: auto-confirm completes it, a Reviewer agent reviews it, a
 * person sees it in Review. It used to wait as Needs input, guessing that the
 * final message might be a question (#1119: repeatable tasks with nothing to
 * propose, "Process submissions", reached people as Needs input every run).
 */
const EXPLICIT_ASKS = 'software-dev-explicit-asks-v1';
/**
 * EXPLICIT_ASKS at the decision itself, for runs that began before it: those
 * read it once, at their start, and so parked every report turn in Do as Needs
 * input for as long as they lived (thesis #12, begun the day before #1119
 * deployed, a week later; 127 of 168 running runs on 2026-12-08). Their next turn's end records this marker and takes
 * the explicit-asks rule from then on; what they decided before stays replayed.
 */
const EXPLICIT_ASKS_LIVE = 'software-dev-explicit-asks-live-v1';
/**
 * A landing that sent an approved proposal back to Do for a repair the
 * person's approval still covers (a conflict with the target, failed CI, a
 * required branch update: `repairValidationPending` with the intent
 * authorized) takes the repair turn's end as its open_pr, unless the agent
 * asked something. Only front-held landing (v1.17–v1.19) did; under fair
 * landing a repair whose agent forgot open_pr parked in Do on a person's
 * "Back to review" (thesis #12, 2026-12-07: 48 minutes and a click for work
 * already approved). The repaired head still goes through proposal
 * validation, CI and the repository's rules before it lands.
 */
const LANDING_REPAIR_RESUBMITS = 'software-dev-landing-repair-resubmits-v1';
/**
 * A turn that asked nothing is a finished report only when the agent's own
 * work on its Status card is finished too. While an item there is still Not
 * started, Working or Blocked, the agent is resumed once and told so; ending
 * the same way again, it waits for a person in Do (Open PR still offered),
 * never a Review whose Confirm lands everything and ends the task (pramana
 * #137, 2026-12-04: "Next, I'll …" with 16 items open went to Review as the
 * final proposal of a task with several branches).
 */
const UNFINISHED_WORK_NOT_REPORT = 'software-dev-unfinished-work-not-report-v1';
/**
 * Every agent of the one conversation can pause (owner, 2026-12-08: a called-in
 * agent on pramana #231 held its turn open for a long fit because `pause` was
 * the Do agent's alone). An agent called in waits beside the task — its job,
 * time or question watched in the background — and is resumed in its own
 * session when it ends, while the others keep working; a Reviewer's or
 * Responder's pause is waited on by the stage that called it. A main turn that
 * asks nothing while another agent still waits is not the task's finished
 * report: the task waits for that agent, as it does for sub-tasks.
 */
const PARTICIPANT_WAITS = 'software-dev-participant-waits-v1';
/** Agents called in with @ run their turns at the same time as the main line,
 * each in its own checkout (wiki planned/concurrent-agents). Read once, at the
 * run's start, and only when its input asks for it (`concurrent-agents` flag). */
const CONCURRENT_AGENTS = 'software-dev-concurrent-agents-v1';
/** A called-in agent whose turn failed is shown Stopped until it runs again;
 * one that fails after the main agent asked for Review holds the task in Do,
 * stopped, with Retry (that agent's turn again), a message, and Review anyway
 * (so-arena#6: Agent 1's no-progress stop slid into Review unseen, its caller
 * a person no message reached). */
const LINE_STOP_HOLDS = 'software-dev-line-stop-holds-v1';
/** While two or more agents work at once, the share guard watches the task's
 * writable project data and both agents hear of a cross-agent overwrite
 * (wiki planned/concurrent-agents § Data, part C). */
const SHARE_GUARD = 'software-dev-share-guard-v1';
/** A concurrent agent's second (or later) live turn starts only with this much
 * free memory in the world (wiki planned/concurrent-agents § Decided 3). */
const LINE_MIN_FREE_MB = 1500;
/** Each pair of agents may exchange this many messages until a person speaks. */
const AGENT_PAIR_CAP = 20;
/** Rounds of a conflict handed back before its caller decides. */
const LANDING_ROUNDS = 3;
/** A called-in agent's session carried to another login, as the main agent's is. */
const PARTICIPANT_CARRY_SESSION = 'software-dev-participant-carry-session-v1';
/** A wait on the concurrent agents takes its snapshot of them before it
 * publishes the view (an activity), and Review's waits on the agents' state
 * itself: a line that ended during that publish bumped `linesVersion` before
 * the snapshot, so nothing woke the wait, and the task sat in "Review after
 * Agent 1" with no agent at work and its work landed (CI, 2026-12-27). */
const LINES_WAKE = 'software-dev-lines-wake-v1';
/** An agent queued by something that arrives while another agent works (a
 * person's message, a parent's answer, a pull request notice, the end of its
 * own pause) is saved in the view at once, so the page shows it called
 * ("runs when the current turn ends") instead of idle until that turn ends
 * (pramana#231: the queue was right, the page said nothing). */
const CALLED_AGENT_SHOWN = 'software-dev-called-agent-shown-v1';
/** A Reviewer's or Responder's pauses inside one stage turn, at most. */
const STAGE_PAUSE_RESUMES = 20;
/** What the agent is told when its turn asked nothing while its work is open. */
export function unfinishedWorkNote(titles: readonly string[], severalBranches: boolean): string {
  const shown = titles.slice(0, 10).map((title) => `"${title}"`).join(', ');
  return `Your turn ended without open_pr, a pause or a question while your Status card still lists ${titles.length} item${titles.length === 1 ? '' : 's'} of your work as not done: ${shown}${titles.length > 10 ? ', …' : ''}. `
    + 'Ending a turn like that hands the whole task to Review, and its Finish lands it and ends the task, so it was not sent. '
    + 'Keep working on them now. Waiting on someone: pause with needs_input (or for a job: pause with its id). '
    + (severalBranches ? 'Part of it ready to land: open_pr with that branch, and keep working. ' : '')
    + 'Finished: set each item done, or dropped with a note why, then call open_pr.';
}
/**
 * A landing failure seen again unchanged after its repair (same pull request
 * head, same target, same failure) means the repair did not reach it. It used
 * to wait silently "outside every admission queue" for GitHub to change, with
 * nobody asked (pramana #137, 2026-12-04: the agent merged the target into
 * another checkout, so #273 kept conflicting). Now it is a landing hold like
 * exhausted repairs: the agent this task answers to, else the person, decides
 * — try another repair, Retry CI, guidance, or Cancel.
 */
const REPEATED_LANDING_FAILURE_HOLD = 'software-dev-repeated-landing-failure-hold-v1';
const REPEATED_FAILURE_SUMMARY = 'The repair left the pull request unchanged';
/** What the agent hears when such a hold sends it back. */
export const REPEATED_REPAIR_NOTE = 'Your last repair did not change this pull request: its head, its target and the failure are the same as before it. '
  + 'Repair the branch of the pull request named below (with several checkouts, check which one it is), push it, verify it, then call open_pr.';
/** What a repeated landing failure's hold says to whoever decides it. */
export function repeatedLandingFailureDetail(detail: string | undefined, ci: boolean, frontHeld: boolean): string {
  return `The agent's last repair did not change what fails: the pull request's head, its target and the failure are the same as before, so landing stopped instead of repeating it.\n\n${detail?.slice(0, 2_000) ?? 'GitHub did not provide more detail.'}\n\n`
    + `${frontHeld ? 'Its landing slot has been released, so this blocks nothing. ' : 'It is outside every queue and blocks nothing. '}`
    + (ci ? 'Retry CI runs the failed jobs again; Send to the agent asks it for one more repair.'
      : 'Authorize GitHub merge sends it back to the agent for one more repair; or send the agent guidance.');
}
/**
 * A turn that said nothing and handed nothing over: no text, and none of the
 * calls that rightly end a turn in silence (open_pr, pause, signal_completion,
 * a raise, a decision, sub-tasks or answers to them, a branch's pull request).
 * An escalation never gets here: it stops the turn. A question form is text.
 */
export function silentTurn(turn: { output?: string; raise?: unknown; wait?: unknown; completed?: boolean; openPrRequested?: boolean;
  confirmDecision?: unknown; resolution?: unknown; subTasks?: unknown[]; subTaskResponses?: unknown[]; shipped?: unknown[];
  waitForSubtasks?: boolean }): boolean {
  return !turn.output?.trim() && !turn.raise && !turn.wait && !turn.completed && !turn.openPrRequested
    && !turn.confirmDecision && !turn.resolution && !turn.subTasks?.length && !turn.subTaskResponses?.length
    && !turn.shipped?.length && !turn.waitForSubtasks;
}
const quietNotice = (m: Message): boolean => isQuietNotice(m);
/** "1 file", "3 files". */
const filesText = (count: number): string => `${count} file${count === 1 ? '' : 's'}`;
/** The main agent's uncommitted edits were committed for it so an agent's
 * work could land: where they are now (short sha, per repository). */
function keptEditsNotice(label: string, kept: Array<{ repo: string; sha: string }>): string {
  const where = kept.length > 1 ? kept.map((one) => `${one.repo}: ${one.sha.slice(0, 10)}`).join(', ')
    : kept[0] ? kept[0].sha.slice(0, 10) : '';
  return `Your uncommitted edits overlapped ${label}'s work, so they were committed for you before it landed${where ? ` (${where})` : ''}, `
    + `with the merge of ${label}'s work on top: \`git diff\` no longer shows them; \`git show${kept.length === 1 ? ` ${kept[0]!.sha.slice(0, 10)}` : ''}\` does.`;
}
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;
/** The same checkouts at the same commits. */
const sameHeads = (a: Record<string, string>, b: Record<string, string>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, head]) => b[name] === head);
/** A turn can return while the agent's own in-harness sub-agents (Claude Agent SDK
 *  Task tool) are still running. We hold in Do and re-prompt so it waits for them,
 *  but bound the re-prompts so a wedged sub-agent can't park the task forever. */
const MAX_SUBAGENT_NUDGES = 5;
/** Backoff before re-prompting an agent still waiting on its in-harness sub-agents.
 *  Avoids a hot re-prompt loop and gives the waiting state a visible dwell; a human
 *  follow-up wakes it early. Overridable via `input.subagentWaitMs`. */
const DEFAULT_SUBAGENT_WAIT_MS = 10_000;
/** A turn can also return while a `run_in_background` shell (e.g. `npm test &`) is
 *  still running — the agent ends its turn meaning to fold in the result later (task
 *  130). We nudge it to wait, but with a SMALLER budget than sub-agents: a shell may
 *  be a dev server the task deliberately left running, so we must not park on it long.
 *  After the budget we proceed to Review with a note. */
const MAX_SHELL_NUDGES = 3;
/** Transient GitHub/API failures are retried automatically, but unlike a real
 * pending check they are not allowed to disguise a permanent outage forever. */
const MAX_GITHUB_ERROR_POLLS = 3;
/** How often a final integration verification that ends by pausing (for its
 * tests) is resumed for its decision before it goes to human Review instead. */
const INTEGRATION_REVIEW_RESUMES = 3;
/** Landing repairs are automatic, but after this many consecutive failures a
 * person is asked for guidance instead of spending agent turns—and, from v1.17,
 * blocking the front landing slot—forever. */
const MAX_AUTOMATED_LANDING_REPAIRS = 5;
/** A run continues as new at the top of Do once it has grown by this much since
 * it started (or loaded a predecessor's conversation), so however many turns a
 * task takes its history stays far inside Temporal's 51,200-event / 50 MB
 * limits. That bounds turns, not waits: a run continues only when it reaches
 * the top of Do, so a run parked anywhere, the sub-task barrier inside Do
 * included, grows until it is woken. Many waits record nothing meanwhile:
 * they wake on signals, or on child watchers that poll GitHub and the merge
 * queue (githubLandingWatch, mergeQueueWatch) and return only on a change.
 * These still poll in the task:
 * - the sub-task barrier, while it waits on children it holds no handle for,
 *   rereads them at intervals doubling from an hour to a day;
 * - a GitHub wait in a state the watcher cannot serve, and every GitHub wait
 *   before v1.21, backing off to ten minutes: a v1.20 landing pass records
 *   about 51 events, about 7,300 a day, so the limit in about seven days;
 * - a merge-queue wait before v1.9, every 5 s.
 *
 * The limits also bound what a worker replays when a run's next workflow task
 * finds it evicted from the cache, and that replay must finish inside the
 * workflow-task timeout (TASK_WORKFLOW_TASK_TIMEOUT). A run that started before
 * CONTINUE_SOONER kept growing to 4,000 events / 8 MB (pramana#111: 3,964 events,
 * 6.1 MB, a 31 s replay retried three times after every eviction). */
const CONTINUE_AFTER_EVENTS = 2_000;
const CONTINUE_AFTER_BYTES = 4 * 1024 * 1024;
const CONTINUE_AFTER_EVENTS_BEFORE = 4_000;
const CONTINUE_AFTER_BYTES_BEFORE = 8 * 1024 * 1024;
const CONTINUE_SOONER = 'software-dev-continue-sooner-v1';
/** A run that fails publishes why, and the stage Retry resumes, before it
 * closes: the reconciler used to settle it a minute later as "workflow
 * failed", with the cause left in Temporal's history (pramana#13, #137). */
const FAILURE_NAMES_CAUSE = 'software-dev-failure-names-cause-v1';
/** A cancel is final (karmax#1737, xatra#21): once a run has accepted one,
 * whatever fails after it, the cancelled Setup's own provisioning ("… failed:
 * CANCELLED") or the cleanup after it (pramana#276: a world's suspension
 * timing out), ends the run cancelled, never failed. */
const CANCEL_IS_FINAL = 'software-dev-cancel-is-final-v1';
/** The snapshot before sub-tasks heartbeats instead of a 5-minute limit, and
 * a failure goes to the asking agent as a failed create_sub_task (pramana#137). */
const SUBTASK_SNAPSHOT_TO_AGENT = 'software-dev-subtask-snapshot-to-agent-v1';
/** A pull request that cannot move to the head its task's agent opened it at
 * tells that agent and stays where it was (pramana#137's pull request). */
const PR_MOVE_FAILURE_TO_AGENT = 'software-dev-pr-move-failure-to-agent-v1';
/** A pull request's agent Reviewer that asks for changes ("revise": an agent's
 * message to the main agent) reaches its task's agent, as a person's request
 * does. Before, only non-agent messages went on, so the pull request waited
 * for an update its task's agent was never asked for (Deploy run 48490688215,
 * canary land-several, 2026-12-10). */
const PR_AGENT_REVISE_TO_AGENT = 'software-dev-pr-agent-revise-to-agent-v1';
/** An edit that hands an open Review or question to an agent says so in the
 * conversation, in one line: the person who was asked sees who took over, and
 * the draft they were typing stays theirs (wiki features/automation-tips). */
const ROUTE_TAKEOVER_NOTE = 'software-dev-route-takeover-note-v1';
/** A continuation input is recorded by value: stay well inside the 2 MB payload limit. */
const MAX_CONTINUATION_BYTES = 1024 * 1024;
const CONTINUE_RETRY_EVENTS = 500;
/** A parent waiting on children it holds no handle for rereads them after an
 * hour, then at doubling intervals up to a day: about 11 history events per
 * reread, so once daily the event limit is over a decade away. */
const CHILD_SETTLEMENT_RECHECK_MS = 60 * 60 * 1000;
const CHILD_SETTLEMENT_RECHECK_MAX_MS = 24 * 60 * 60 * 1000;
/** A wait may last days, so it records only what happens, never the time
 * passing (tavya-error 418ba394d9ba31f1, News Platform #6, 2026-12-22): a task
 * waiting for its pull requests reread them every 5 minutes and republished
 * its whole view (40 KB with 338 changed files) and parked its world again
 * each time, 19 MB of history a day, so a pull request in Review for three
 * days ended its task at Temporal's 50 MB limit. Now the wait is published
 * when what it shows changes, and the reread (for a settlement signal that
 * went missing) backs off from PULL_REQUEST_RECHECK_MS to a day. */
const QUIET_PULL_REQUEST_WAITS = 'software-dev-quiet-pull-request-waits-v1';
const PULL_REQUEST_RECHECK_MS = 5 * 60 * 1000;
/** A Do turn retried every few minutes for room or credit (CAPACITY_WAIT_MS)
 * records some 60 events a round, and a person's Retry starts another day of
 * rounds within the same stage, so it never reached the top of Do to continue
 * as new: two CEO tasks out of credits were ended at the 51,200-event limit
 * seven times (2026-11-25 to 2026-12-17). The wait now continues as new
 * between rounds once the run has grown, carrying its day's clock. */
const CAPACITY_WAIT_CONTINUES = 'software-dev-capacity-wait-continues-v1';
/** The same wait in Setup and Review never reaches a boundary where the run
 * could continue as new, and each round re-ran the stage: ~75 events and
 * ~130 KB a round in Review, so a day of 5-minute rounds was 20,000 events and
 * 38 MB (Uuu #9 reached 75% of the limit on 2026-12-27; Setup waits grew
 * ~6,000 events a day). Rounds now back off to half an hour (CAPACITY_BACKOFF_MS):
 * a day's wait costs ~53 rounds in any stage. Nothing waits longer for it: the
 * compute queue's waker asks the task to try again the moment room frees, and
 * the credit waker the moment its organization's credit grows. */
const CAPACITY_WAITS_BACK_OFF = 'software-dev-capacity-waits-back-off-v1';

/**
 * Internal sentinel for cancellation. Throwing a plain Error out of workflow
 * code triggers a workflow-TASK failure that Temporal retries forever; we never
 * do that. Cancellation is caught and routed to a graceful `abort()`.
 */
class Cancelled extends Error {}
/** A failed stage a person answered with a message for the agent: back to Do. */
class BackToDo extends Error {}
const BACK_TO_DO = Symbol('back to Do');

/** No usable credential for a turn — every allowed login/key needs human action
 *  (funding, re-auth, or re-enable). Escalates straight to a human (SPEC §5.2, #5). */
class CredentialDenied extends Error {}

/** A credential's name as people know it: `login:org_x:claude:mats` → `mats`. */
function credentialLabel(id: string): string {
  return id.split(':').pop() || id;
}

/** What a login that refused a turn needs, in the provider's words when it gave them. */
function refusalNeed(limit: { kind?: string; diagnostic?: { message?: string; code?: string } }): string {
  return limit.diagnostic?.message
    ?? (limit.kind === 'credential' ? 'its sign-in was refused' : 'its billing or plan is unavailable')
      + (limit.diagnostic?.code ? ` (${limit.diagnostic.code})` : '');
}

/**
 * The software-development workflow (SPEC §5): Setup → Do/wait → explicit PR
 * → Review → Landing → End. Ordinary input waits never publish a proposal;
 * landing repair returns to the same Do agent. Only the provider merge/ref
 * update crosses the point of no return.
 */
export async function softwareDev(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.1.0');
}

/** Current provider-terminal semantics. Kept separate from the bare/back-compat
 * export so executions recorded as `softwareDev` continue replaying v1.1. */
export async function softwareDevV1_2(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.2.0');
}

/** Compatible software-dev/goal mode switching. */
export async function softwareDevV1_3(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.3.0');
}

/** Durable non-blocking agent admission and bounded coordinator history. */
export async function softwareDevV1_4(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.4.0');
}

/** Resumable platform lifecycle transitions (human hold / terminal restoration). */
export async function softwareDevV1_5(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.5.0');
}

/** Resumable lifecycle transitions plus acknowledged provider cancellation. */
export async function softwareDevV1_6(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.6.0');
}

/** Human holds wake on the action that supplies their input. */
export async function softwareDevV1_7(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.7.0');
}

/** Full GitHub pull-request lifecycle under remote policy 'pr': the PR is
 *  reconciled with the merge outcome and closed when the task is cancelled. */
export async function softwareDevV1_8(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.8.0');
}

/** Multi-PR: a task may partition its change across several branches, each landing
 *  as its own pull request, and Review tracks approval per branch (SPEC §11.1).
 *  A task parked in a merge queue also no longer republishes its whole view every
 *  five seconds — see `boundedMergeWait`. */
export async function softwareDevV1_9(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.9.0');
}

/**
 * Bounded coordinator-activity retries (a deterministically failing merge-queue /
 * agent-slot call surfaces as a stage error instead of freezing the task forever),
 * every merge-queue domain published in the view, the confirm latch cleared on
 * entry to each Review gate, and an escalation that wakes on a follow-up.
 *
 * These landed on a branch that had also numbered them 1.9.0, concurrently with
 * master publishing a DIFFERENT 1.9.0 (multi-PR + the bounded merge wait). Two
 * behaviour sets cannot share one version number: an execution records its type
 * at start and replays it forever, so folding both into 1.9.0 would have replayed
 * master's in-flight 1.9.0 executions against commands they never recorded. They
 * are therefore 1.10.0, and 1.9.0 above means exactly what master shipped.
 */
export async function softwareDevV1_10(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.10.0');
}

/** Prepare a branch with the Merge agent before the PR activity needs committed
 * history. The protected-target merge remains after PR creation. */
export async function softwareDevV1_11(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.11.0');
}

/** Human Review sees the GitHub proposal, and GitHub applies repository policy
 * under the consenting human's own authorization. */
export async function softwareDevV1_12(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.12.0');
}

/** Explicit Open PR lifecycle; ordinary Do turns wait for input, and the Do
 * agent owns proposal preparation plus any landing repair. */
export async function softwareDevV1_13(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.13.0');
}

/** GitHub policy states are classified into Do repair, targeted human input,
 * bounded infrastructure retry, or a genuine checks/queue wait. */
export async function softwareDevV1_14(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.14.0');
}

/** Conflict-message fallback and recovery for executions pinned before the
 * complete GitHub state classifier shipped. */
export async function softwareDevV1_15(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.15.0');
}

/** Intent-scoped authorization, candidate-scoped integration validation, and
 * provider-owned non-blocking merge queues. */
export async function softwareDevV1_16(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.16.0');
}

/** The durable karmax queue owns final integration: every exact candidate is
 * agent-checked at the front, and bounded automated repair retains that slot. */
export async function softwareDevV1_17(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.17.0');
}

/** Final exact-candidate verification is another turn in the existing Do
 * conversation; it never selects or displays a separate integration reviewer. */
export async function softwareDevV1_18(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.18.0');
}

/** Review-gated adoption of task-created durable project resources. */
export async function softwareDevV1_19(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.19.0');
}

/** Repository-less completion, or one provider/fallback landing authority with
 * mechanical stale-branch updates and fair ejection before repair. */
export async function softwareDevV1_20(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.20.0');
}

/** Per-PR landing ownership, all-participant preflight, and canonical remote
 * fallback domains for multi-repository proposals. */
export async function softwareDevV1_21(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.21.0');
}

/** Replacement executions rebuild proposal prerequisites, preserve exact human
 * routes, and bind restored Review approval to the reopened PR heads. */
export async function softwareDevV1_22(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.22.0');
}

/** Cancellation and GitHub webhook reconciliation preserve GitHub's actual PR
 * outcome instead of flattening every terminal pull request into "closed". */
export async function softwareDevV1_23(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.23.0');
}

/** A configured single human/agent Responder owns ordinary input pauses. */
export async function softwareDevV1_24(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.24.0');
}

/** The Responder remains editable and can reroute an already-open input pause. */
export async function softwareDevV1_25(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.25.0');
}

/** Setup provisioning is cancellable and acknowledges provider/lease cleanup
 * before the workflow publishes a terminal result. */
export async function softwareDevV1_26(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.26.0');
}

/** One conversation with several agents (main, Responder, Reviewers, agents
 * called with @), an agent queue, and errors that hold in their stage. */
export async function softwareDevV1_27(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.27.0');
}

/** Work on a fork is proposed to its upstream after Review. */
export async function softwareDevV1_28(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.28.0');
}

/** v1.29: Do can run the task's own command instead of the agent. */
export async function softwareDevV1_29(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.29.0');
}

/** v1.30: every branch of a task allowing several lands as its own pull
 * request, opened whenever its agent is ready and reviewed and landed on its
 * own from the task's one world; the task is done once all have settled. */
export async function softwareDevV1_30(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.30.0');
}

/** Replay-compatible entry for executions already recorded as
 * `softwareDev@1.0.0`. v1 published Resolve before invoking autoResolve. */
export async function softwareDevV1(input: SoftwareDevInput): Promise<{ stage: Stage; sha?: string }> {
  return softwareDevImpl(input, '1.0.0');
}

type BehaviorVersion = '1.0.0' | '1.1.0' | '1.2.0' | '1.3.0' | '1.4.0' | '1.5.0' | '1.6.0' | '1.7.0' | '1.8.0' | '1.9.0' | '1.10.0' | '1.11.0' | '1.12.0' | '1.13.0' | '1.14.0' | '1.15.0' | '1.16.0' | '1.17.0' | '1.18.0' | '1.19.0' | '1.20.0' | '1.21.0' | '1.22.0' | '1.23.0' | '1.24.0' | '1.25.0' | '1.26.0' | '1.27.0' | '1.28.0' | '1.29.0' | '1.30.0';


/** The minor of a behavior version. Every feature gate below is a `>=` test on
 * this rather than a list of versions to remember to extend, for the same
 * reason `childWorkflowType` is: a newly bundled version is then correct by
 * construction instead of needing an edit nobody would notice was missing. */
function behaviorMinor(behaviorVersion: BehaviorVersion): number {
  return Number(behaviorVersion.split('.')[1] ?? 0);
}

/**
 * Activity results recorded before GitHub merge refusals were classified used
 * the generic `waiting` status even when the detail was a permanent proposal
 * conflict. Keep this deliberately narrow: pending checks and merge queues are
 * real waits, while these messages can only be resolved by changing the head.
 */
export function githubWaitNeedsProposalRevision(
  decision: Pick<GitHubMergeAuthorization, 'status' | 'detail'>,
): boolean {
  return decision.status === 'waiting'
    && /(?:merge conflicts?|conflict(?:ing|s)? with (?:the )?(?:base|target)|not mergeable|base branch was modified|update (?:the )?branch)/i
      .test(decision.detail ?? '');
}

/** One terminal provider observation may authorize at most one automated
 * repair. Republishing the identical candidate is an external wait, not a new
 * repair attempt. */
export function landingRepairProgress(
  landing: TaskLandingState,
  repair: NonNullable<GitHubMergeAuthorization['repair']>,
): { attempts: number; duplicate: boolean; lastRepairFingerprint?: string } {
  const current = landing.repairAttempts ?? 0;
  const duplicate = Boolean(repair.preserveAuthorization && repair.fingerprint
    && repair.fingerprint === landing.lastRepairFingerprint);
  return {
    attempts: repair.preserveAuthorization && !duplicate ? current + 1 : current,
    duplicate,
    ...(repair.fingerprint ? { lastRepairFingerprint: repair.fingerprint }
      : landing.lastRepairFingerprint ? { lastRepairFingerprint: landing.lastRepairFingerprint } : {}),
  };
}

export function landingRepairExhaustionDetail(
  attempts: number,
  repair: NonNullable<GitHubMergeAuthorization['repair']>,
  detail: string | undefined,
  frontHeld: boolean,
): string {
  const cause = detail?.slice(0, 2_000) ?? 'GitHub did not provide more detail';
  return `This ${frontHeld ? 'task' : 'pull request'} exhausted ${attempts} substantive automated landing repairs. Last cause: ${repair.kind} — ${cause}. ${frontHeld
    ? 'Its landing slot has been released so human input blocks nothing. Authorize GitHub merge allows another queued repair attempt; or send guidance to the Do agent.'
    : 'It is outside every queue and blocks nothing. Authorize GitHub merge allows another automated repair attempt; or send guidance to the Do agent.'}`;
}

/**
 * Open PR may reuse the proposal produced by the completed Do turn only when no
 * newer conversation input is waiting. Otherwise the synthetic completed turn
 * leaves `seen` behind `messages.length`; the unread-message guard loops back to
 * Do, sees the same Open-PR latch, synthesizes again, and publishes forever.
 * `fixActive=false` is the replay path for histories recorded before the patch.
 */
export function mayReuseCompletedProposalForOpenPr(
  explicitPrCycle: boolean,
  prRequested: boolean,
  messagesLength: number,
  seen: number,
  fixActive = true,
): boolean {
  return explicitPrCycle && prRequested && (!fixActive || messagesLength === seen);
}

/**
 * The workflow type a sub-task child is started as. From 1.5.0 on a child
 * inherits its parent's behavior version, so it gets the same cancellation
 * semantics (and everything since) rather than silently dropping to the bare
 * type. Parents older than that keep the bare v1.1 child type, because their
 * recorded StartChildWorkflow command has to stay replay-compatible.
 *
 * Expressed as a comparison, not a list of versions: a new bundled version is
 * then correct here by construction instead of needing an edit nobody would
 * notice was missing.
 *
 * The comparison is on (major, minor) NUMERICALLY. Comparing the minor alone —
 * `split('.')[1] >= 5` — is only accidentally right inside the 1.x line: a future
 * `2.0.0` has minor 0 and would have silently dropped its children back to the
 * bare (v1.1) type, quietly losing every semantic gained since 1.5.
 */
export function childWorkflowType(behaviorVersion: BehaviorVersion): string {
  const parts = behaviorVersion.split('.').map((p) => Number(p) || 0);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const inheritsVersion = major > 1 || (major === 1 && minor >= 5);
  return inheritsVersion ? `softwareDev@${behaviorVersion}` : 'softwareDev';
}

async function softwareDevImpl(
  input: SoftwareDevInput,
  behaviorVersion: BehaviorVersion,
): Promise<{ stage: Stage; sha?: string }> {
  const minor = behaviorMinor(behaviorVersion);
  // A pull request of a task's (v1.30) lands a branch; its task's data stays its task's.
  const resourceCandidateReview = minor >= 19 && !(minor >= 30 && !!input.shippedFrom);
  const liveAgentStates = behaviorVersion !== '1.0.0';
  const providerTerminalCompletion = minor >= 2;
  const modeSwitching = minor >= 3;
  const durableAgentAdmission = minor >= 4;
  const responsiveHumanHold = minor >= 7;
  const cancellableSetup = minor >= 26;
  // New activity calls in an existing stage would break replay for executions
  // recorded before them, so the PR lifecycle is pinned to its own version.
  const githubPrLifecycle = minor >= 8;
  // v1.15 carried the feature on this task branch before later versions
  // independently landed on master. Preserve that exact type for replay and
  // expose the combined current behavior from v1.20.
  const repositoryless = (minor === 15 || minor >= 20)
    && !(input.project.repos ?? []).some((repo) => typeof repo === 'string' && repo.trim().length > 0);
  // A PR can only name committed history. Earlier versions allowed Do to leave
  // a dirty tree for Merge, but opened the PR before the Merge agent ran; GitHub
  // therefore rejected exactly that valid workflow state with "no commits".
  // Split Merge into branch preparation before the PR and the protected-target
  // landing afterwards. This adds agent/activity commands and must stay pinned.
  const prepareBranchBeforePr = minor >= 11;
  // GitHub is the authoritative merge surface for PR-policy repositories. The
  // PR is opened before Review so the decision binds to its exact head SHA; the
  // merge itself uses a consenting human's user token and GitHub rules.
  const githubAuthoritativeMerge = !repositoryless && minor >= 12 && remotePolicyOf(input.project) === 'pr';
  const proposalBeforeReview = !repositoryless && minor >= 12;
  const explicitPrCycle = !repositoryless && minor >= 13;
  const classifiedGithubStates = minor >= 14;
  /** Waiting out GitHub errors with backoff (GITHUB_ERROR_BACKOFF), which takes a follow-up. */
  let githubBackoffWait = false;
  const intentAuthorizedLanding = !repositoryless && minor >= 16;
  // v1.17-v1.19 made Karmax's front-held queue authoritative. v1.20 replaces
  // that model with provider ownership and a fair fallback admission turn;
  // historical executions keep the commands and leases they recorded.
  const frontHeldLanding = !repositoryless && minor >= 17 && minor < 20;
  const fairLanding = !repositoryless && minor >= 20;
  // v1.21 models each PR/target as an independent landing participant.  A
  // task-wide scalar owner cannot represent a native queue in one repository
  // and guarded fallback in another.
  const participantLanding = !repositoryless && minor >= 21;
  // v1.28 proposes a reviewed fork branch to the repository it was forked from:
  // a pull request there opens only after Review, and its maintainers land it.
  const upstreamProposals = !repositoryless && minor >= 28;
  const restoresStagePrerequisites = minor >= 22;
  const preservesHumanHoldContext = minor >= 22;
  const interlocksLandingTransitions = minor >= 22;
  const githubAuthoritativeCancellation = minor >= 23;
  const routedInputResponder = minor >= 24;
  const mutableInputResponder = minor >= 25;
  const configuredLandingAuthority = landingAuthorityOf(input.project);
  // The exact-candidate check belongs to the agent that authored and repaired
  // the proposal. Re-enter its Do conversation so it retains both context and
  // configured provider; no synthetic Confirm/integration-review role exists.
  const doOwnsIntegrationReview = minor >= 18;
  // Waiting for a merge slot is unbounded in wall-clock time, so the wait loop's
  // cost per tick is load-bearing: before 1.9 it re-ran two activities AND
  // republished the entire TaskView (messages + every agent transcript) every
  // 5s. Temporal caps a workflow's history at 50MB, so a task queued behind a
  // slow or wedged coordinator accumulated its way to a hard TERMINATE in a few
  // hours — the queue stall silently became permanent task death. The grant
  // still arrives by signal, which wakes the condition immediately, so a longer
  // poll costs no latency; it only refreshes the displayed position.
  const boundedMergeWait = minor >= 9;
  // Multi-PR (SPEC §11.1): adopting a branch the Do agent added, and the
  // per-checkout Review gate. Gated from 1.9 on so an execution recorded before
  // it keeps the single-branch Review semantics on replay.
  const multiPrEnabled = !repositoryless && minor >= 9 && !!input.project.multiPr;
  // v1.30: every branch of a task allowing several lands as its own pull
  // request (SPEC §11.1). The agent opens one with `open_pr({branch})` whenever
  // it is ready and keeps working; `open_pr` alone opens the rest. Each is a
  // sub-task that reviews and lands a snapshot of the branch from a worktree in
  // THIS world; changes it needs come back to this task's one agent. The task
  // is done once its agent has finished and every pull request has settled.
  const shipsBranches = multiPrEnabled && minor >= 30;
  // This task is such a pull request: it lands through its parent's world and
  // has no agent of its own; its Review follows its own (inherited) routes.
  const shippedBranch = !repositoryless && minor >= 30 && !!input.shippedFrom;
  const managedByParent = !!input.parentTaskId && !shippedBranch;
  // A permanent co-ordinator (wiki features/coordinator): it never finishes —
  // its own work lands branch by branch — and whenever it stops, other than
  // for a pause or a job, it is woken again within its interval. Carried in
  // the input from its first run, so no execution recorded without it changes.
  let permanentCoordinator = !managedByParent && !shippedBranch ? coordinatorSetting({ coordinator: input.coordinator }) : undefined;
  // Moves when its interval is edited, so a rest under way is re-timed.
  let coordinatorEpoch = 0;
  // How many times in a row it has failed: its retries back off with this,
  // and reaching a rest clears it. Published, so a run started after this one
  // failed goes on from here.
  let coordinatorFailures = input.coordinator?.failures ?? 0;
  const agentTurns = minor >= 6 ? cancellationAwareTurns : turns;
  // Activity retry options are recorded with the ScheduleActivityTask command, so
  // bounding the coordinator's unlimited default is a versioned behavior change.
  const coordinator = minor >= 10 ? boundedCoord : coord;
  // `publish` is an activity, so its argument is recorded in history — adding a
  // field to the published view is a versioned change too. From 1.10.0 the view
  // carries EVERY merge-queue domain the task holds, not just the first: a
  // multi-repo task takes one slot per repo, and `mergeDomain` (singular) left
  // the console able to show and reorder only the first of them.
  const publishesAllMergeDomains = minor >= 10;
  // Clearing the `confirmed` gate token on entry to Review, and waking the
  // escalation park on a follow-up, both change which commands a workflow task
  // emits at a point older executions have already recorded — an execution that
  // was confirmed mid-Do recorded the Review gate returning INSTANTLY, and one
  // parked at `escalated` recorded a follow-up producing no commands at all.
  // Replaying either against the new code parks (or resumes) where history says
  // otherwise, which is a NonDeterminismError that wedges the execution for good.
  const clearsConfirmOnGate = minor >= 10;
  // A new activity ARGUMENT is a recorded-input change, so it is versioned too.
  const identifiedAccountReturns = minor >= 10;
  const followUpWakesEscalation = minor >= 10;
  // Continuing as new restores a run from the recovery checkpoint, whose Do
  // entry is complete from v1.22 (restoresStagePrerequisites).
  const continuesAsNew = minor >= 22;
  // A repository attached to the project while this top-level task runs without
  // one joins its world, and the task continues as new as a task with
  // repositories (ADOPT_ATTACHED_REPOSITORIES): every repository-dependent
  // behavior above is fixed for the life of a run.
  const adoptsAttachedRepositories = repositoryless && continuesAsNew && !input.parentTaskId && !input.shippedFrom;
  const taskId = input.taskId;
  const recovery = input.recovery;
  // A continued run starts from what its predecessor carried: signals and
  // updates buffered for it run at `setHandler`, before the run can restore
  // anything, and must act on that state, not overwrite it.
  const continued = recovery?.continued;
  const carried = continued?.flags;
  const carriedCount = continued?.counters;
  let recoveryStage = recovery?.resumeStage ?? (recovery ? 'do' : 'setup');
  let stage: Stage = recoveryStage;
  let status: TaskView['status'] = 'active';
  const msgs: Message[] = recovery
    ? recovery.messages.map((m) => ({ ...m }))
    : input.prompt || input.images?.length || input.files?.length
      ? [{ id: 'm0', role: 'user', text: input.prompt ?? '', ts: input.createdAt ?? Date.now(), ...(input.images?.length ? { images: input.images } : {}), ...(input.files?.length ? { files: input.files } : {}) }]
      : [];
  let target = recovery?.target ?? input.target ?? input.project.defaultTarget ?? input.base ?? input.project.defaultBase ?? 'main';
  let base = input.base ?? input.project.defaultBase ?? 'main';
  let goalMode = !!input.goalMode;
  let confirmed = carried?.confirmed ?? false;
  /** Who sent the last Confirm, as the gateway names them (a person by name). */
  let confirmedBy: string | undefined;
  /** A maintainer confirmed a Review waiting on others: whom it waited on (#1704). */
  let confirmedFor: string | undefined;
  /** "Send to the agent" on a CI hold, not yet acted on. */
  let ciRepairRequested = false;
  let manualPrConfirmer: string | undefined = continued?.manualPrConfirmer;
  let escalationAction: 'openPr' | 'confirm' | undefined = continued?.escalationAction;
  /** A publication refused over files both sides changed: the person may keep this task's versions. */
  let resourceConflict = false;
  let keepOwnRequested = false;
  let manualEscalationRequested = carried?.manualEscalationRequested ?? false;
  // A pull request arrives committed and ready: it opens at once.
  let prRequested = carried?.prRequested ?? (recoveryStage === 'pr' || (shippedBranch && !recovery));
  /** How much of the conversation there was when a person (or the parent)
   * asked for Open PR: they took the proposal as it stood, so what the agent
   * had not read by then does not make it run first (#659). */
  let openPrAskedAt: number | undefined = continued?.openPrAskedAt;
  /** Messages an Open PR answered: they wake nothing, but the agent still
   * reads them on its next turn (`seen` is what it has been given). */
  let heardThrough = continued?.heardThrough ?? 0;
  /** A pause that was interrupted, to go on after the turn that answers (PAUSE_GOES_ON). */
  let interruptedPause: { wait: AgentWait; until: number } | undefined;
  // v1.29: Do runs the task's own command instead of the agent — once per run
  // of the task; a revise, or a failure handed to the agent, continues with it.
  const taskCommand = minor >= 29 ? input.command?.trim() || undefined : undefined;
  let commandRan = carried?.commandRan ?? false;
  /** The command finished cleanly and changed no repository: nothing to review. */
  let commandUnchanged = carried?.commandUnchanged ?? false;
  // checkout name -> head sha it was approved at (multi-PR Review).
  let checkoutApprovals: CheckoutApprovals = recovery?.checkoutApprovals ?? {};
  let checkoutHeads: Record<string, string> = { ...continued?.checkoutHeads };
  /** The clean heads of the proposal Review is showing; dropped once Review
   * approves it or asks for a change (UNCHANGED_PROPOSAL_RETURNS). */
  let reviewedHeads: Record<string, string> | undefined = continued?.reviewedHeads;
  let cancelled = false;
  let lifecycleReplacement = false;
  let retryRequested = carried?.retryRequested ?? false;
  let resourceResolutionEpoch = 0;
  let providerChangeEpoch = 0;
  let landingWatcher: ChildWorkflowHandle<typeof githubLandingWatch> | undefined;
  /** What ended a landing hold from GitHub's side: a look that found its
   * evidence moved on (LANDING_HOLD_RECHECKS), or `true` for a recheck asked
   * for (`recheckLandingSignal`). Only ever set by those two, so a history
   * from before them replays its holds unchanged. */
  let holdRecheck: true | GitHubMergeAuthorization | undefined;
  /** Whether the landing hold now waiting ends on `holdRecheck` (a GitHub
   * landing hold, not a local merge's). */
  let holdRechecks = false;
  let landingWatchSequence = carriedCount?.landingWatchSequence ?? 0;
  let awaitingResourceDecision = false;
  let resourceReviewSequence = carriedCount?.resourceReviewSequence ?? 0;
  let applyingResources = false;
  let stagingResources = false;
  let refreshingResources = false;
  /** The agent is combining resource files that conflict at publication. */
  let mergingResources = false;
  /** Newer published data is being merged into this world before Review. */
  let integratingResources = false;
  let integrationBounces = 0;
  /** Saving this task's data for a sub-task about to start. */
  let preparingSubTask = false;
  let resourcesApplied = carried?.resourcesApplied ?? false;
  let humanPauseActive = !!recovery?.pausedForHuman;
  let humanPauseWake: { kind: 'retry' | 'followUp' | 'confirm' | 'openPr' | 'workflowChange'; role?: string } | undefined;
  /** v1.27: the stage a failure holds in (the view shows it instead of `escalated`). */
  let escalatedFrom: Stage | undefined;
  // The last failure was a full disk (wiki features/computers): the view says
  // "Out of disk" and offers a bigger one instead of a code fix or a retry loop.
  let outOfDisk = false;
  let world: WorldHandleLike | undefined = recovery?.world ?? (shippedBranch ? input.shippedFrom?.world : undefined);
  // A released sandbox is no longer addressable, but the branch and checkouts it
  // carried stay part of the finished task's record.
  let releasedWorld: WorldHandleLike | undefined;
  let session: string | undefined = recovery?.session;
  // The config home that minted `session`. Provider sessions are login-bound, so a
  // later turn leased a DIFFERENT home must NOT resume this session — we drop it and
  // let the turn start fresh (karmax's own `msgs` carries the conversation). §2.5.
  let sessionHome: string | undefined = recovery?.sessionHome;
  // What a parked turn is waiting on (surfaced in the view; SPEC §6.2).
  let waitingFor: TaskView['waitingFor'];
  let agentTurn: TaskView['agentTurn'];
  let agentTurnResumeStatus: TaskView['status'] = 'active';
  // A branch's pull request starts with the description its agent wrote for it.
  let reviewInfo: ReviewInfo | undefined = recovery?.reviewInfo
    ?? (input.shippedFrom?.description ? { pullRequestDescription: input.shippedFrom.description } : undefined);
  let error: string | undefined = continued?.error;
  let terminalOrigin: Stage | undefined;
  let failedFrom: Stage | undefined;
  let prs: TaskPullRequest[] = recovery?.prs?.map((candidate) => ({ ...candidate })) ?? [];
  let pr: TaskPullRequest | undefined = prs[0];
  const prHeadMap = (items: TaskPullRequest[]): Record<string, string> => Object.fromEntries(
    items.filter((candidate) => candidate.headSha)
      .map((candidate) => [`${candidate.slug}#${candidate.number}`, candidate.headSha!]),
  );
  const prKey = (candidate: Pick<TaskPullRequest, 'slug' | 'number'>) =>
    `${candidate.slug.toLowerCase()}#${candidate.number}`;
  const mergePrSnapshots = (all: TaskPullRequest[], updates: TaskPullRequest[]) => {
    const byKey = new Map(updates.map((candidate) => [prKey(candidate), candidate]));
    return all.map((candidate) => byKey.get(prKey(candidate)) ?? candidate);
  };
  const participantRecord = (items: GithubLandingParticipant[]) => Object.fromEntries(
    items.map((candidate) => [candidate.key, candidate]),
  );
  let landing: TaskLandingState = recovery?.landing
    ? { ...recovery.landing, authorizedHeads: { ...(recovery.landing.authorizedHeads ?? {}) },
        ...(recovery.landing.participants
          ? { participants: Object.fromEntries(Object.entries(recovery.landing.participants)
            .map(([key, value]) => [key, { ...value }])) }
          : {}) }
    : { authorization: 'none', validation: 'none', provider: 'none' };
  let repairValidationPending = intentAuthorizedLanding && !!recovery?.repairValidationPending;
  let forceHumanRepairReview = carried?.forceHumanRepairReview ?? false;
  let providerQueueAccepted = carried ? carried.providerQueueAccepted : !frontHeldLanding && intentAuthorizedLanding
    && recoveryStage === 'merge'
    && (landing.provider === 'queued' || landing.provider === 'validating')
    && (!fairLanding || landing.authority === 'provider' || landing.authority === 'external');
  // v1.16's in-process coordinator is only a short admission mutex. Once a PR
  // has been handed to GitHub's queue, publishing its domains would make the UI
  // falsely present it as occupying karmax's own durable merge queue.
  let internalMergeAdmissionActive = false;
  // v1.17-v1.19 carry these leases across Do repair. v1.20 may retain the same
  // storage only across one live fallback update/check/merge attempt; every Do
  // or human transition releases it before leaving Landing.
  let retainedMergeDomains: string[] = [];
  let branchPreparedForPr = carried ? carried.branchPreparedForPr : explicitPrCycle && (recoveryStage === 'review' || recoveryStage === 'merge');
  let mergeQueuePos: { position: number; total: number } | undefined;
  // How many times we've re-prompted the agent to wait for its own in-harness
  // sub-agents this Do phase (bounded by MAX_SUBAGENT_NUDGES).
  let subagentNudges = carriedCount?.subagentNudges ?? 0;
  // Same, for backgrounded shells the agent left running (bounded by MAX_SHELL_NUDGES).
  let shellNudges = carriedCount?.shellNudges ?? 0;
  // A silent turn was resumed once since the conversation last moved on
  // (SILENT_TURN_RETRY); and whether Do now waits after a second silence.
  let silentTurnRetried = false;
  let silentHold = false;
  /** A turn that asked nothing with its work open was resumed once since a
   * person last answered (UNFINISHED_WORK_NOT_REPORT). */
  let unfinishedWorkNudged = false;
  /** The Do turn whose report is going to Review because it asked nothing
   * (EXPLICIT_ASKS): its final message reaches a parent that reviews it. */
  let reportedTurn: { output: string } | undefined;
  /** Reports in a row whose proposal was refused (uncommitted work, a
   *  conflict): after two, the next turn that asks nothing waits for a person
   *  instead, so an agent that does not fix it cannot loop. */
  let refusedReports = 0;
  const subTaskIds: string[] = [...continued?.subTasks.ids ?? []];
  // Sub-task hierarchy (SPEC §5.3). Children are managed, not blindly awaited: their
  // handles let us await completion, raised requests queue in `raises`, settlements in
  // `settled`, `outstanding` is the not-yet-finished set, and `awaitingResponse` is the
  // children currently parked on a reply from us.
  const childHandles = new Map<string, ChildWorkflowHandle<typeof softwareDev>>();
  // Handles dropped for replaced children: a barrier already waiting without a
  // timer chooses again, since only a reread can see such a child settle.
  let droppedChildHandles = 0;
  // Children started before detached sub-tasks close with this run, so they
  // rule out continuing as new while outstanding.
  const attachedChildren = new Set<string>();
  const raises: ChildRaise[] = [...continued?.subTasks.raises ?? []];
  const settled: { childTaskId: string; stage: string; detail?: string }[] = [...continued?.subTasks.settled ?? []];
  const outstanding = new Set<string>(continued?.subTasks.outstanding);
  // Branches shipped as their own pull requests (v1.30), and how many ships
  // are being made right now (an update runs alongside the agent's turn).
  // A replacement run takes them from its checkpoint (pramana#102), or below
  // rebuilds them from their records when an earlier replacement lost them.
  const shipments: TaskShipment[] = (continued?.subTasks.shipments ?? recovery?.shipments ?? []).map((shipment) => ({ ...shipment }));
  let shipping = 0;
  /** A person chose Cancel after a landing: the task ends done after its pull requests settle. */
  let finishing = false;
  /** The agent finished (`open_pr` alone) and its pull requests are open. */
  let pullRequestsOpened = carried?.pullRequestsOpened ?? false;
  let finishRounds = 0;
  /** The whole world, while `world` is narrowed to the task's own proposal. */
  let fullWorld: WorldHandleLike | undefined;
  /** A pull request landed since "Changed files" was built: it still lists that work. */
  let changedFilesStale = false;
  /** Per pull request, the heads it was opened at that it took; an update it
   * refused (it came after approval) is not what lands. */
  const shippedHeads = new Map<string, string[]>(Object.entries(continued?.subTasks.shippedHeads ?? {}));
  /** A pull request (v1.30): the commit its agent opened it at again, not yet
   * in its worktree. Carried across continue-as-new with the request it came
   * with: a run that continued between the two took the request alone, and
   * reviewed and pushed its branch at the old commit (tavya-error
   * e5a9fbaf44022fa3, #1342's karmax PR 1368). */
  let pendingHead: string | undefined = continued?.pullRequest?.pendingHead;
  // A pull request opened with its task's data (SPEC §11.1): what it publishes
  // when approved. Undefined for one opened before pull requests carried data.
  // An update's data travels into the next run as its input's.
  let pullRequestData: PullRequestData[] | undefined = input.shippedFrom?.data;
  const pullRequestDataKey = input.shippedFrom ? `${input.shippedFrom.taskId}:${input.shippedFrom.checkout}` : '';
  /** Review says what data a pull request publishes with its code. */
  const withPullRequestData = (info: ReviewInfo | undefined): ReviewInfo | undefined => {
    if (!pullRequestData?.length) return info;
    const counts = (summary: PullRequestData['summary']) => ([['added', summary.added], ['modified', summary.modified], ['deleted', summary.deleted]] as const)
      .filter(([, n]) => n).map(([label, n]) => `${n} ${label}`).join(', ');
    const note = `Publishes data: ${pullRequestData.map((item) => `${item.path} (${counts(item.summary)})`).join('; ')}.`;
    return { ...info, summary: info?.summary ? `${info.summary}\n\n${note}` : note };
  };
  const awaitingResponse = new Set<string>(continued?.subTasks.awaitingResponse);
  /** Draft sub-tasks queued and not yet started (`queueSubTaskSignal`). */
  const queuedSubTasks: QueuedSubTask[] = [...continued?.subTasks.queued ?? []];
  // Cross-task collaboration is a durable, event-driven join. The requesting
  // agent keeps working for the rest of its current turn; if it finishes before
  // the target publishes, the workflow parks here and wakes on settlement.
  /** Requests already settled — guards against a settle that beats its request. */
  const settledCollaborations = new Set<string>(continued?.collaborations.settled);
  const pendingCollaborations = new Set<string>(continued?.collaborations.pending
    .filter((id) => !settledCollaborations.has(id)));
  // A replacement of a partly landed run starts past the point of no return,
  // so it never offers the cancellation or reset that would strand the rest.
  let pointOfNoReturnPassed = carried?.pointOfNoReturnPassed ?? !!recovery?.pointOfNoReturnPassed;
  let lifecycleTransitionBlocked = false;
  /** Cancel asked during a landing step, honoured when it ends (CANCEL_AFTER_LANDING_STEP). */
  let cancelPending = false;
  /** Whether the last landing step ended having landed what it was for (publishing data). */
  let landingStepLanded = false;
  // Flips true when `target` becomes load-bearing — a PR opened against it, or the
  // merge enqueue keyed by it — closing the in-flight target-edit window (SPEC §5.5).
  let targetLocked = carried ? carried.targetLocked : restoresStagePrerequisites && !!recovery
    && (['pr', 'review', 'merge'].includes(recoveryStage) || !!recovery.prs?.length);
  let mergeGranted = false;
  // messages the Do agent has already processed. A pull request has no agent:
  // what it was told before it opened is not a request for a change.
  let seen = recovery?.seen ?? (shippedBranch ? msgs.length : 0);
  // Per-role transcripts surfaced in the view-model (SPEC §5.5): the Do agent's
  // conversation is `msgs`; auxiliary agents run on their own message arrays.
  // `resolveMsgs` remains only for historical executions created before the
  // process-wide Resolve-agent flag was disabled.
  const recoveredTranscript = (role: string): Message[] =>
    recovery?.transcripts?.find((t) => t.role === role)?.messages.map((m) => ({ ...m })) ?? [];
  const mergeMsgs: Message[] = continued?.mergeMessages?.map((m) => ({ ...m })) ?? recoveredTranscript('merge');
  const resolveMsgs: Message[] = recoveredTranscript('resolve');
  const confirmMsgs: Message[] = recoveredTranscript('confirm');
  const responderMsgs: Message[] = recoveredTranscript('responder');
  // Who drives the Review gate (SPEC §5.2): the ordered confirm layers, played
  // sequentially at each Review — every layer must approve; [] ⇒ auto-confirm.
  // Legacy shapes ({mode} configs, the goal-task `autoConfirm` flag) normalize to
  // their layer equivalents. A child with a `parentTaskId` always routes Review to
  // its parent regardless (parent-as-confirmer, SPEC §5.3), so this only governs
  // top-level tasks.
  // Goal owns the zero-layer policy dynamically. Keeping the normal Software Dev
  // layers separately means switching back restores the task's original gate.
  // Mutable: the Review route is `untilUsed`, so an in-flight edit replaces these
  // layers and the gate below re-reads them on every iteration (SPEC §4.5/§5.5).
  let softwareDevConfirmLayers = continued?.confirmLayers
    ?? confirmLayersOf(input.confirm, modeSwitching ? false : !!input.autoConfirm);
  // Bumped by every accepted `confirm` edit. The Review gate captures it before it
  // parks; a change while parked means the route it was playing is stale, so the
  // gate replays from its first layer rather than crediting layers approved under
  // the old route.
  let confirmEpoch = 0;
  // Unlike Review, ordinary input can recur after the route has already been
  // used. The current route is therefore live for the whole reversible lifetime.
  // The epoch wakes a human pause so an accepted edit reroutes that same question.
  let liveResponder = input.responder;
  let responderEpoch = 0;
  let responderRounds = carriedCount?.responderRounds ?? 0;
  let subtaskNags = carriedCount?.subtaskNags ?? 0;
  /** A sub-task landed since this world last took in what sub-tasks published. */
  let childLandedSinceRefresh = false;
  /** A failed refresh is tried once more before the next turn (a deploy that
   * restarts the worker mid-transfer ends its last attempt). */
  let refreshRetries = 1;
  // Account/token leasing (SPEC §6.2): per-turn lease of a connected login.
  type AccountGrant = {
    accountId: string;
    configHome?: string;
    apiKeyHandle?: string;
    credentialKind?: CredentialKind;
    credentialProvider?: string;
  };
  const accountGrants = new Map<string, AccountGrant>();
  const agentSlotGrants = new Set<string>();
  // The last failed turn's provider limit was reported against its leased
  // credential, so its re-lease parks until that credential recovers.
  let limitReportedToCoordinator = false;
  // The login the last failed turn hit a limit on that only this task saw (the
  // host could not confirm it), and the logins this task avoids, each until its
  // reported reset: unconfirmed, a limit parks nothing shared (AD-7), but this
  // task goes on elsewhere instead of sleeping until one login's reset.
  let taskScopedLimitAccount: string | undefined;
  const avoidedAccounts = new Map<string, number>();
  /** The logins that refused this task (TASK_SCOPED_REFUSAL_ROTATES), each with
   * what it needs in the provider's words; avoided until a person's Retry. */
  const refusedAccounts = new Map<string, string>();
  let turnSeq = 0;
  let accountPool = continued?.accountPool ?? 0; // populated after setup; 0 ⇒ no leasing (zero behavior change)
  // Mid-turn cancel (SPEC §5.6): the running turn's cancellation scope, so a cancel
  // signal aborts the in-flight agent turn instead of waiting for it to finish.
  let activeTurn: CancellationScope | undefined;
  // The agents in a turn right now, innermost last (v1.27): a called agent can
  // run inside the main agent's wait. `stopping` is a stop not yet honoured.
  const turnOwners: string[] = [];
  let stopping: { key: string; by?: string; byLabel?: string } | undefined;
  let lastStoppedBy: string | undefined;
  /** Whether the innermost turn was asked to stop: its waits end and it throws. */
  const halted = (): boolean => !!stopping && stopping.key === turnOwners[turnOwners.length - 1];
  let activeSetup: CancellationScope | undefined;
  let activeStaging: CancellationScope | undefined;

  const kind = input.project.worldProvider ?? 'worktree';

  // ── in-flight param edits (SPEC §4.5/§5.5) ──
  // A working copy of the per-role agent overrides that later turns re-read, so a
  // model/effort retune — or, before its turn, a full swap — actually takes effect.
  // Every role re-reads `liveInput.agents[role]` at turn start, so a change lands at
  // the next best convenience in the conversation: the next turn that role runs
  // (e.g. a Do follow-up, a merge retry, or the next resolve attempt).
  const liveInput: SoftwareDevInput = { ...input, agents: { ...(input.agents ?? {}) } };
  if (patched('software-dev-omit-recovery-input-v1')) delete liveInput.recovery;

  // ── One conversation, several agents (v1.27) ──
  // Every agent — the main one, the Responder, each Reviewer, and agents called
  // in with @ — speaks in `msgs` and works in this world with its own provider
  // session. Each reads the conversation as it happened (participants.ts
  // `conversationFor`, applied by the activity), not a templated digest. Only one
  // agent works at a time: agents called while another is mid-turn wait in
  // `agentQueue` and run, in call order, at the next turn boundary or at once
  // while the task is parked. The main agent keeps `session`/`sessionHome`/`seen`.
  const multiAgent = minor >= 27;
  /** Agent Review layers may ask another task's working agent (ConfirmLayer.live). */
  const liveReviews = multiAgent && patched(LIVE_CREATOR_REVIEW);
  /** A Do turn waits only on an explicit ask (EXPLICIT_ASKS). Read as the run
   *  starts; a run that was already going when it shipped takes it at its next
   *  turn's end instead (EXPLICIT_ASKS_LIVE), and replays what it decided before. */
  const explicitAsks = patched(EXPLICIT_ASKS);
  const asksExplicitly = () => explicitAsks || patched(EXPLICIT_ASKS_LIVE);
  /** The live reviewer this Review waits on, and its answer once given. While
   * a fork of it reviews (`fork`: that Reviewer's key; REVIEW_HANDOFF), the
   * live agent may still answer: the first decision wins. */
  let liveReview: { taskId: string; decision?: ParentResponse; fork?: string; label?: string; stopped?: boolean } | undefined;
  /** The last Reviewer turn that ended (not failed, not stopped), and what it said. */
  let reviewerTurnEnded: { report?: string } | undefined;
  /** Read through a call: TypeScript would keep the narrowing of an assignment
   * across the awaited turn that sets it. */
  const lastReviewerTurn = () => reviewerTurnEnded;
  let liveReviewAsks = 0;
  /** People (`user:<id>`) who spoke to the main agent in what its last turn
   * answered (v1.27). */
  let speakers: string[] = [];
  /** The main agent's reply to `speakers`, until something delivers it. */
  let speakersReply: Message | undefined;
  const participantSessions: Record<string, { session?: string; home?: string; seen: number }> =
    Object.fromEntries(Object.entries(continued?.participants?.sessions ?? {}).map(([key, value]) => [key, { ...value }]));
  let agentQueue: string[] = [...(continued?.participants?.queue ?? [])];
  /** Who last called each agent, so its reply goes back to them. */
  const calledBy: Record<string, string> = { ...continued?.participants?.calledBy };
  let runningParticipant: string | undefined;
  /** The Responder works to answer an agent's question (responderAnsweringQuery). */
  let responderAnswering = false;
  // ── Concurrent agents (wiki planned/concurrent-agents) ──
  // With the `concurrent-agents` flag (read when the run started, so a run
  // keeps its mode) an agent called in with @ starts at once: it runs on its
  // own *line* beside the main line (the main agent, and the Responder and
  // Reviewers acting for it, which still take turns), in its own checkout.
  // Its work lands in the task's checkout between main-line turns, and a
  // conflict goes back to it. Runs started before CONCURRENT_AGENTS stay
  // one-at-a-time for their whole life.
  const concurrentAgents = multiAgent && !!input.concurrentAgents && patched(CONCURRENT_AGENTS);
  /** A called-in agent's line while it has one: its turn, its own waits and
   * its own stop, apart from the task's (`status`, `waitingFor`, `stopping`). */
  type AgentLine = {
    key: string;
    /** In its turn's activity: messages to it reach it live. */
    live?: boolean;
    /** Preparing, in or settling a turn: its checkout is in use. */
    busy?: boolean;
    turn?: NonNullable<TaskParticipant['turn']>;
    wait?: TaskView['waitingFor'];
    scope?: CancellationScope;
    stop?: { by?: string; byLabel?: string };
    checkout?: AgentCheckout;
    /** The input its turn runs with: its own spec as `agents.agent`. */
    task?: SoftwareDevInput;
  };
  type AgentLanding = NonNullable<NonNullable<TaskContinuation['participants']>['landings']>[string];
  const lines = new Map<string, AgentLine>();
  /** Work of each agent not yet in the task's checkout. */
  const landings: Record<string, AgentLanding> = { ...continued?.participants?.landings };
  /** Agents whose own checkout could not be made: they take turns as before. */
  const serialAgents = new Set<string>(continued?.participants?.serialAgents ?? []);
  /** Messages between each pair of agents (`a|b`, sorted) since a person spoke. */
  let pairCounts: Record<string, number> = { ...continued?.participants?.pairs };
  /** Main-line turns in their activity: the checkout is theirs. */
  let mainLineTurns = 0;
  /** When each agent's work that could not land is tried again. */
  const landRetryAt: Record<string, number> = {};
  /** The agent whose work is landing in the checkout now. */
  let landingNow: string | undefined;
  /** Bumped when a line starts or ends a turn, or work becomes ready to land. */
  let linesVersion = 0;
  /** Continue-as-new waits for a moment with no live line; none starts meanwhile. */
  let drainingLines = false;
  /** Called-in agents whose last turn failed (LINE_STOP_HOLDS): why, and
   * whether the main agent had asked for Review then (it holds Review). */
  const stoppedAgents: Record<string, { error: string; at: number; holdsReview?: boolean }> = { ...continued?.participants?.stopped };
  /** The task is held for a stopped agent: Review anyway takes it on. */
  let lineStopHold: string | undefined;
  let reviewAnyway = false;
  const lineStops = (): boolean => concurrentAgents && patched(LINE_STOP_HOLDS);
  /** Whether agent `key` runs on its own line. */
  const lineAgent = (key: string): boolean => concurrentAgents && /^agent-\d+$/.test(key) && !serialAgents.has(key);
  /** Agents to call next: a line in its turn hears the message live instead. */
  const queueAgents = (keys: string[], running?: string): void => {
    agentQueue = enqueueAgents(agentQueue, keys.filter((key) => !lines.get(key)?.live), running);
  };
  /** Reviewer "revise" rounds in a row since a person last spoke, per
   * Reviewer: a layer's `maxRevisions` stops two agents passing a proposal
   * back and forth without anyone deciding. */
  let automatedRevisions: Record<string, number> = { ...continued?.participants?.revisions };
  /** Agents other than the main one waiting on their own pause, beside the
   * task's own state (PARTICIPANT_WAITS): what each waits on, carried across
   * continue-as-new. A called-in agent's is watched in the background
   * (`watchParticipantWait`); a Reviewer's or Responder's, inside the stage
   * that called it (`stagePause`), which `stagePaused` names. */
  const participantWaits: Record<string, ParticipantWait> = { ...continued?.participants?.waits };
  /** How each of those waits is shown (its `waitingFor`), once it parked. */
  const participantWaitViews: Record<string, NonNullable<TaskView['waitingFor']>> = {};
  const stagePaused = new Set<string>();
  /** Bumped whenever an agent's wait starts or ends, to repaint what the
   * task says it waits for. */
  let participantWaitsVersion = 0;
  /** The agent whose question this sub-task's parent answers next. */
  let parentAsker: string | undefined = continued?.participants?.parentAsker;
  /** A redirect of the request a Responder agent is answering (v1.27 `reroute`). */
  let pendingReroute: { audience: string[]; detail?: string } | undefined;
  /** Whether anything after `from` calls the main agent. Before 1.27 every
   * message did; now a message only for other agents is context it reads on
   * its next turn, not a reason to run it. */
  const mainUnreadSince = (from: number): boolean => multiAgent
    ? msgs.slice(Math.max(0, from)).some((m) => callsAgent(m, MAIN_AGENT))
    : shipsBranches ? msgs.slice(Math.max(0, from)).some((m) => !quietNotice(m)) : msgs.length > from;
  const unreadFrom = (): number => Math.max(seen, heardThrough);
  const mainUnread = (): boolean => mainUnreadSince(unreadFrom());
  /** The agents this task lists right now, main agent first. */
  const participantKeys = (): string[] => {
    const keys = [MAIN_AGENT];
    if (liveResponder?.kind === 'agent') keys.push('responder');
    let reviewers = 0;
    for (const layer of softwareDevConfirmLayers) if (layer.kind === 'agent') keys.push(reviewerKey(reviewers++));
    for (const key of Object.keys(liveInput.agents ?? {})) if (/^agent-\d+$/.test(key) && isParticipantKey(key)) keys.push(key);
    // An agent that spoke stays listed after the route that called it changed.
    for (const m of msgs) {
      const author = m.role === 'agent' ? messageAuthor(m) : undefined;
      if (author && !keys.includes(author)) keys.push(author);
    }
    return keys;
  };
  /** What people call agent `key` now: the main agent is "Agent 0" once the
   * task lists an Agent 1 (participants.ts mainAgentLabel). */
  const agentLabel = (key: string): string => participantLabel(key, participantKeys());
  /** The harness selection an agent runs with (its authority is the activity's). */
  const participantSpec = (key: string): (Partial<AgentSpec> & { prompt?: string }) | undefined => {
    if (key === 'responder') return liveResponder?.kind === 'agent' ? liveResponder : undefined;
    if (key.startsWith('confirm')) {
      const index = key === 'confirm' ? 0 : Number(key.slice('confirm-'.length)) - 1;
      return softwareDevConfirmLayers.filter((layer) => layer.kind === 'agent')[index];
    }
    return liveInput.agents?.[key];
  };
  /** A message's sender as a recipient selector (for replies). */
  const senderSelector = (m: Message): string | undefined => {
    if (m.role === 'agent') return agentSelector(messageAuthor(m)!);
    return m.author && !m.author.startsWith('task:') ? m.author : undefined;
  };
  // Params the workflow has already consumed (value now load-bearing). `target` is
  // consumed once locked (PR open / merge enqueue); an auxiliary agent's IDENTITY
  // (provider/session) once its turn runs — its model/effort stay retunable after;
  // `confirm` once the Review gate it drives has fully passed (a gate that sends the
  // task back to Do will play again, so the route is not consumed yet).
  const consumed = new Set<string>(continued?.consumed);
  if (restoresStagePrerequisites && recoveryStage === 'merge') consumed.add('confirm');
  const isConsumed = (name: string): boolean => (name === 'target' ? targetLocked : consumed.has(name));
  const paramEditable = (name: string): boolean =>
    !cancelled && editableInFlight(input.paramWindows?.[name], { consumed: isConsumed(name), pointOfNoReturnPassed });
  const editableParamsNow = (): string[] => [...Object.keys(input.paramWindows ?? {}).filter(paramEditable),
    ...(permanentCoordinator && !cancelled ? ['coordinator'] : [])];

  // The role behind an `agent:<role>` param (or undefined for a non-agent field).
  const agentRoleOf = (name: string): string | undefined => (name.startsWith('agent:') ? name.slice('agent:'.length) : undefined);
  /** Whether a role's IDENTITY (provider / resumed session) may still be swapped now.
   *  The Do agent runs on a live resumable session from turn one, so its identity is
   *  frozen in-flight; auxiliary agents can be swapped until their own turn runs. Model
   *  and effort are NOT gated here — they retune whenever `paramEditable` allows. */
  /** An agent someone called in with @ (v1.27): it can be added, retuned or
   * swapped until it first speaks, then retuned, up to the point of no return. */
  const calledInAgent = (role: string): boolean => multiAgent && /^agent-\d+$/.test(role) && isParticipantKey(role);
  const calledInEditable = (): boolean => !cancelled && !pointOfNoReturnPassed;
  const agentIdentityEditable = (role: string): boolean => calledInAgent(role)
    ? calledInEditable() && !participantSessions[role] && !msgs.some((m) => m.role === 'agent' && messageAuthor(m) === role)
    : role !== 'do' && paramEditable(`agent:${role}`) && !isConsumed(`agent:${role}`);
  type AgentPlan = { ok: false; reason: string } | { ok: true; next: AgentSpec };
  /** Resolve an `agent:<role>` patch against live state (SPEC §5.5). While the role's
   *  identity is still editable, a full swap is accepted; once locked, only its model
   *  and effort may change — overlaid onto the current spec so provider/session stay
   *  pinned. Shared by the validator (reject) and the applier (apply) so they agree. */
  function planAgentPatch(role: string, raw: unknown): AgentPlan {
    if (!raw || typeof raw !== 'object') return { ok: false, reason: `"agent:${role}" must be an agent spec` };
    const spec = raw as AgentSpec;
    const cur = liveInput.agents?.[role];
    // A retune (like any edit) stops at cancel and the point of no return.
    if (!(calledInAgent(role) ? calledInEditable() : paramEditable(`agent:${role}`)))
      return { ok: false, reason: `the ${role} agent can't be changed now — the task is ${cancelled ? 'cancelled' : 'past the point of no return'}` };
    if (agentIdentityEditable(role)) {
      if (!spec.provider) return { ok: false, reason: `the ${role} agent override needs a provider` };
      return { ok: true, next: spec };
    }
    // Identity locked → only model/effort may change. The provider (the agent
    // itself) and the resumed session stay pinned to whatever the running turn
    // used and are NEVER taken from the incoming patch — a provider that clearly
    // differs is rejected outright; when the turn ran on the role's profile default
    // (no explicit override) we simply keep that default, ignoring the patch's
    // provider. So the provider is only editable while the role is un-consumed —
    // exactly as before this change.
    if (spec.resumeFrom || (!!spec.provider && !!cur?.provider && spec.provider !== cur.provider))
      return {
        ok: false,
        reason:
          role === 'do'
            ? `the Do agent's provider/session is frozen in-flight — only its model and effort can change (they apply to the next turn); send a follow-up to redirect it`
            : `the ${role} agent's provider/session is locked once its turn has started — only its model and effort can still change`,
      };
    const modelChanged = spec.model !== undefined && spec.model !== cur?.model;
    const effortChanged = spec.effort !== undefined && spec.effort !== cur?.effort;
    if (!modelChanged && !effortChanged) return { ok: false, reason: `no model/effort change for the ${role} agent` };
    const model = spec.model !== undefined ? spec.model : cur?.model;
    const effort = spec.effort !== undefined ? spec.effort : cur?.effort;
    // `provider` may be absent when the turn ran on the profile default — omit it so
    // the activity keeps falling back to that default (core.ts: spec.provider ?? base).
    return {
      ok: true,
      next: {
        ...(cur?.provider ? { provider: cur.provider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(cur?.resumeFrom ? { resumeFrom: cur.resumeFrom } : {}),
      } as AgentSpec,
    };
  }
  /** Update validator: reject (before admission, SPEC §2) any edit not allowed now. */
  function validateParamPatch(patch: Record<string, unknown>): void {
    const names = Object.keys(patch);
    if (!names.length) throw ApplicationFailure.nonRetryable('no params to edit', 'ParamEditEmpty');
    for (const name of names) {
      const role = agentRoleOf(name);
      if (role) {
        const plan = planAgentPatch(role, patch[name]);
        if (!plan.ok) throw ApplicationFailure.nonRetryable(plan.reason, 'ParamLocked', name);
        continue;
      }
      // Its interval is the platform-validated setting, editable all its life.
      if (name === 'coordinator' && permanentCoordinator && !cancelled) continue;
      if (!paramEditable(name))
        throw ApplicationFailure.nonRetryable(
          name === 'confirm'
            ? `the Review route can't be changed now — this task's Review gate has already passed`
            : `"${name}" can't be edited now — it's frozen after queue, already in use, or past the point of no return`,
          'ParamLocked',
          name,
        );
      // Shape check only. Whether a human audience resolves to real people is a
      // store question the deterministic sandbox can't answer — the platform
      // asserts that (assertHumanRoutes) before it sends the update.
      if (name === 'confirm' && (!patch.confirm || typeof patch.confirm !== 'object'))
        throw ApplicationFailure.nonRetryable('the Review route must be a confirm config', 'ParamLocked', name);
      if (name === 'responder') {
        const route = patch.responder as ResponderConfig | undefined;
        if (!route || typeof route !== 'object' || (route.kind !== 'human' && route.kind !== 'agent'))
          throw ApplicationFailure.nonRetryable('the Responder must be a human or agent route', 'ParamLocked', name);
      }
    }
  }
  /** Apply an already-validated patch to live state. `target` is re-read at PR/merge;
   *  `agent:<role>` overrides are re-read when that role's turn runs; `confirm` is
   *  re-read on every Review-gate iteration. */
  function applyParamPatch(patch: Record<string, unknown>): { applied: string[] } {
    const applied: string[] = [];
    if (typeof patch.target === 'string' && patch.target) {
      target = patch.target;
      applied.push('target');
    }
    // What waits on a person now, before the edit reroutes it.
    const personReviews = stage === 'review' && status === 'waiting' && waitingFor?.kind === 'human';
    const personAnswers = status === 'waiting' && waitingFor?.kind === 'human' && waitingFor.route === 'responder' && !waitingFor.participant;
    if (patch.confirm && typeof patch.confirm === 'object') {
      softwareDevConfirmLayers = confirmLayersOf(patch.confirm as ConfirmConfig);
      confirmEpoch++;
      applied.push('confirm');
      if (personReviews && softwareDevConfirmLayers[0]?.kind === 'agent' && patched(ROUTE_TAKEOVER_NOTE))
        msgs.push({ id: `takeover-${msgs.length}`, role: 'system', to: [], ts: Date.now(), text: 'An agent Reviewer took over this Review.' });
    }
    if (mutableInputResponder && patch.responder && typeof patch.responder === 'object') {
      liveResponder = patch.responder as ResponderConfig;
      responderEpoch++;
      responderRounds = 0;
      applied.push('responder');
      if (personAnswers && liveResponder.kind === 'agent' && routedInputResponder && patched(ROUTE_TAKEOVER_NOTE))
        msgs.push({ id: `takeover-${msgs.length}`, role: 'system', to: [], ts: Date.now(), text: 'The agent Responder took over this question.' });
    }
    if (permanentCoordinator && patch.coordinator) {
      permanentCoordinator = coordinatorSetting({ coordinator: patch.coordinator });
      liveInput.coordinator = permanentCoordinator;
      coordinatorEpoch++;
      applied.push('coordinator');
    }
    for (const name of Object.keys(patch)) {
      const role = agentRoleOf(name);
      if (!role) continue;
      const plan = planAgentPatch(role, patch[name]);
      if (!plan.ok) continue; // the validator already rejected illegal patches
      liveInput.agents = { ...(liveInput.agents ?? {}), [role]: plan.next };
      applied.push(name);
    }
    return { applied };
  }

  // ── view-model ──
  function allowed(): DeclaredAction[] {
    const actions = allowedNow();
    // v1.30: after a landing, keep the Cancel label but use the finish signal
    // to preserve landed work and let approved pull requests settle.
    return shipsBranches && shipments.some((shipment) => shipment.state === 'landed')
      ? actions.map((action) => action.name === 'cancel'
        ? { name: 'finish', kind: 'signal', label: 'Cancel', enabled: action.enabled && !cancelled, danger: true }
        : action)
      : actions;
  }
  /** A Do wait on people that Open PR cannot end (sub-tasks outstanding, an
   * app to connect): it is not offered there. */
  let openPrInert = false;
  /** A person approved the Review step whose Reviewer agent failed. */
  let stepConfirmedByPerson = false;
  /** A Reviewer agent of this task is deciding: a Confirm now would pass its
   * step unseen. Another task's agent holding the Review (ConfirmLayer.live,
   * `reviewerTask`) is not: a person may step in there, as its wait says (#1629). */
  const reviewerWorking = (): boolean => (waitingFor?.kind === 'confirm' && !waitingFor.reviewerTask)
    || (!!runningParticipant && participantRole(runningParticipant) === 'confirm');
  function allowedNow(): DeclaredAction[] {
    if (applyingResources || stagingResources || mergingResources) return [];
    const pausedRole: AgentRole | undefined =
      stage === 'do' || stage === 'review'
        ? 'do'
        : stage === 'merge' && mergeMsgs.length
          ? 'merge'
        : undefined;
    const followUp: DeclaredAction = {
      name: 'followUp',
      kind: 'signal',
      label: 'Send follow-up',
      enabled: true,
      args: [{ name: 'text', type: 'text', label: 'Message', required: true }],
      ...(responsiveHumanHold && humanPauseActive && pausedRole ? { roles: [pausedRole] } : {}),
    };
    const cancel: DeclaredAction = {
      name: 'cancel', kind: 'signal', label: 'Cancel',
      // During a landing step it is kept until the step ends (CANCEL_AFTER_LANDING_STEP).
      enabled: !pointOfNoReturnPassed && !cancelPending,
      danger: true,
    };
    // A report with nothing to propose (EXPLICIT_ASKS) has no PR to confirm.
    const nothingProposed = !!reportedTurn && stage === 'review' && !prs.length && reviewInfo?.changedFiles?.length === 0;
    // Finish (the signal keeps its name, `confirm`) ends the Review: it lands the
    // pull requests, or accepts a report with nothing to land, and ends the task.
    const tip = finishTip({ nothingToLand: nothingProposed || repositoryless, pullRequests: explicitPrCycle,
      openPrs: prs.filter((pr) => pr.state === 'open' && !pr.merged).length });
    const confirm: DeclaredAction = { name: 'confirm', kind: 'signal', label: FINISH_LABEL, tip, enabled: true };
    const openPr: DeclaredAction = { name: 'openPr', kind: 'signal', label: 'Open PR', enabled: true };
    const setTarget: DeclaredAction = {
      name: 'setTarget',
      kind: 'update',
      label: 'Change target branch',
      enabled: paramEditable('target'),
      args: [{ name: 'branch', type: 'string', label: 'Target branch', default: target }],
    };
    if (responsiveHumanHold && humanPauseActive) {
      return [
        ...(explicitPrCycle && stage === 'do' ? [openPr] : []),
        ...(stage === 'review' && !awaitingResourceDecision ? [confirm] : []),
        ...(pausedRole ? [followUp] : []),
        ...(!repositoryless && (stage === 'do' || stage === 'review') ? [setTarget] : []),
        cancel,
      ];
    }
    const retry: DeclaredAction = { name: 'retry', kind: 'signal', label: 'Retry', enabled: true };
    const keepOwnResources: DeclaredAction = { name: SIG.keepOwnResources, kind: 'signal', label: 'Keep this task’s version', enabled: true };
    switch (stage) {
      case 'setup':
        return [cancel];
      case 'do':
        if (lineStopHold) return [retry, { ...openPr, label: 'Review anyway' }, followUp, ...(!repositoryless ? [setTarget] : []), cancel];
        return [...(silentHold ? [retry] : []),
          ...(explicitPrCycle && waitingFor?.kind === 'human' && !openPrInert ? [openPr] : []), followUp,
          ...(!repositoryless ? [setTarget] : []), cancel];
      case 'review':
        // A Reviewer agent is deciding: wait for its verdict, or stop it to decide.
        return [...(awaitingResourceDecision || reviewerWorking() ? [] : [confirm]), followUp,
          ...(!repositoryless ? [setTarget] : []), cancel];
      case 'pr':
        return [cancel];
      case 'merge':
        // Backing off GitHub errors for hours (GITHUB_ERROR_BACKOFF): a message returns it to Do.
        if (waitingFor?.kind === 'github' && githubBackoffWait) return [followUp, cancel];
        // A CI hold: Retry CI (the confirm signal), Send to the agent, Cancel. At Merge
        // the signal no longer finishes a Review: each hold names what it does.
        return waitingFor?.kind === 'human'
          ? [{ ...confirm, label: waitingFor.reason === 'ci' ? 'Retry CI' : waitingFor.reason === 'merge' ? 'I opened it' : 'Authorize GitHub merge',
            tip: waitingFor.reason === 'ci' ? 'Run the failed CI jobs again' : waitingFor.reason === 'merge' ? 'Check the pull request again'
              : 'Merge it on GitHub as you' },
            ...(waitingFor.reason === 'ci' ? [{ name: SIG.repairCi, kind: 'signal' as const, label: 'Send to the agent', enabled: true }] : []),
            ...(classifiedGithubStates ? [followUp] : []), cancel]
          : [cancel];
      case 'resolve':
        return [cancel];
      case 'escalated':
        // Publishing again cannot settle a conflict: someone must choose.
        return [...(resourceConflict ? [keepOwnResources] : [retry]), ...(escalationAction === 'openPr'
          ? [{ ...openPr, label: 'Commit changes and open PR' }]
          : escalationAction === 'confirm' ? [confirm] : []), followUp, cancel];
      default:
        return [];
    }
  }

  /** Every agent of the one conversation (v1.27), main agent first. */
  function buildParticipants(): TaskParticipant[] {
    const authored = new Map<string, number>();
    for (const m of msgs) if (m.role === 'agent') {
      const author = messageAuthor(m)!;
      authored.set(author, (authored.get(author) ?? 0) + 1);
    }
    return participantKeys().map((key) => {
      const spec = key === MAIN_AGENT ? liveInput.agents?.do : participantSpec(key);
      const { kind: _kind, audience: _audience, prompt: _prompt, ...harness } = (spec ?? {}) as Partial<ConfirmLayer>;
      // In a turn: working, or waiting in it (for a credential, capacity, a
      // retry, people, its own pause, or an agent it is waiting on).
      const innermost = turnOwners[turnOwners.length - 1] === key;
      // Between its turns, an agent may wait on its own pause (PARTICIPANT_WAITS).
      const ownWait = !turnOwners.includes(key) && participantWaits[key] ? participantWaitViews[key] : undefined;
      const state: TaskParticipant['state'] = !turnOwners.includes(key)
        ? (agentQueue.includes(key) ? 'queued' : participantWaits[key] ? 'waiting' : 'idle')
        : innermost && (agentTurn ? agentTurn.state === 'running' : status === 'active') ? 'running' : 'waiting';
      // A concurrent agent on its own line: its own turn, waits and landing.
      const line = lines.get(key);
      const landing = landings[key];
      const lineState: TaskParticipant['state'] | undefined = !line ? undefined
        : line.turn?.state === 'running' ? 'running' : line.turn || line.wait || line.busy ? 'waiting' : undefined;
      const lineWait = line?.wait ? { ...line.wait, participant: key } : undefined;
      return {
        key, label: agentLabel(key), role: participantRole(key),
        ...(Object.keys(harness).length ? { spec: harness } : {}),
        state: lineState ?? state,
        messages: authored.get(key) ?? 0,
        ...(lineWait ?? ownWait ? { waitingFor: lineWait ?? ownWait } : {}),
        ...(line?.turn ? { turn: line.turn } : {}),
        ...(stoppedAgents[key] ? { stopped: { error: stoppedAgents[key]!.error, at: stoppedAgents[key]!.at } } : {}),
        ...(landing ? { landing: { state: landing.state, files: landing.files,
          ...(landing.state === 'ready' && mainLineTurns > 0 ? { after: MAIN_AGENT } : {}) } } : {}),
      };
    });
  }

  /** All per-role transcripts, omitting roles that haven't run a turn yet. */
  function buildTranscripts(): { role: string; label: string; messages: Message[] }[] {
    // v1.27 speaks in one conversation; only historical roles keep their own.
    if (multiAgent) {
      const t = [{ role: 'do', label: 'Do agent', messages: msgs }];
      if (resolveMsgs.length) t.push({ role: 'resolve', label: 'Resolve agent', messages: resolveMsgs });
      return t;
    }
    const t = [{ role: 'do', label: 'Do agent', messages: msgs }];
    if (!explicitPrCycle && mergeMsgs.length) t.push({ role: 'merge', label: 'Merge agent', messages: mergeMsgs });
    if (resolveMsgs.length) t.push({ role: 'resolve', label: 'Resolve agent', messages: resolveMsgs });
    if (confirmMsgs.length) t.push({ role: 'confirm', label: 'Reviewer', messages: confirmMsgs });
    if (responderMsgs.length) t.push({ role: 'responder', label: 'Responder agent', messages: responderMsgs });
    return t;
  }

  async function releaseRetainedLandingDomains(): Promise<void> {
    const domains = retainedMergeDomains;
    retainedMergeDomains = [];
    for (const domain of domains)
      await coordinator.releaseMerge(domain, taskId).catch(() => undefined);
    internalMergeAdmissionActive = false;
    mergeQueuePos = undefined;
  }

  function buildView(): TaskView {
    const workflowSwitchable =
      modeSwitching &&
      !confirmed &&
      !cancelled &&
      !pointOfNoReturnPassed &&
      (stage === 'setup' || stage === 'do' || stage === 'review');
    const visibleMergeDomains = participantLanding && githubAuthoritativeMerge
      ? retainedMergeDomains
      : world ? mergeQueueDomains(world, target, input.projectId) : [];
    const recordWorld = world ?? releasedWorld;
    return {
      taskId,
      title: input.title,
      workflow: modeSwitching ? (goalMode ? 'goal' : 'software-dev') : 'software-dev',
      ...(modeSwitching
        ? { workflowOptions: ['software-dev', 'goal'], workflowSwitchable }
        : {}),
      stage: multiAgent && stage === 'escalated' && escalatedFrom ? escalatedFrom : stage,
      status,
      messages: msgs,
      transcripts: buildTranscripts(),
      ...(multiAgent ? { participants: buildParticipants() } : {}),
      reviewInfo: withPullRequestData(reviewInfo),
      actions: allowed(),
      state: {
        confirmed,
        ...(applyingResources ? { applyingResources: true } : {}),
        ...(stagingResources ? { stagingResources: true } : {}),
        ...(refreshingResources ? { refreshingResources: true } : {}),
        ...(mergingResources ? { mergingResources: true } : {}),
        ...(integratingResources ? { integratingResources: true } : {}),
        ...(preparingSubTask ? { preparingSubTask: true } : {}),
        cancelled,
        ...(lifecycleReplacement ? { lifecycleReplacement: true } : {}),
        turnsSeen: seen,
        worldReady: !!world,
        mergeGranted,
        targetLocked,
        mergeDomain: world && !repositoryless
          && (!intentAuthorizedLanding || !githubAuthoritativeMerge || internalMergeAdmissionActive)
          ? visibleMergeDomains[0]
          : undefined,
        ...(publishesAllMergeDomains && world && !repositoryless
          && (!intentAuthorizedLanding || !githubAuthoritativeMerge || internalMergeAdmissionActive)
          ? { mergeDomains: visibleMergeDomains }
          : {}),
        // A failed Temporal execution is terminal. Persist the full handle needed
        // for a replacement run to OPEN this world; reconstructing it through
        // createWorld would force-remove the dirty worktree and lose work.
        recoveryWorld: world,
        ...(terminalOrigin ? { cancelledFrom: terminalOrigin } : {}),
        ...(failedFrom ? { failedFrom } : {}),
        ...(humanPauseActive ? { humanPauseOrigin: recoveryStage } : {}),
        ...(permanentCoordinator ? { coordinatorFailures } : {}),
        ...(interlocksLandingTransitions && lifecycleTransitionBlocked ? { lifecycleTransitionBlocked: true } : {}),
        ...(cancelPending ? { cancelPending: true } : {}),
      },
      ...(!repositoryless ? { branch: recordWorld?.branch, base, targetBranch: target } : {}),
      world,
      worldPath: world?.workdir ?? world?.root,
      pr,
      ...(prs.length ? { prs } : {}),
      ...(multiPrEnabled && recordWorld ? { checkouts: reviewCheckouts(worldRepos(recordWorld as any), checkoutHeads, checkoutApprovals, prs) } : {}),
      ...(shipments.length ? { shipments: shipments.map((shipment) => ({ ...shipment })) } : {}),
      mergeQueue: mergeQueuePos,
      ...(intentAuthorizedLanding ? { landing } : {}),
      subTasks: subTaskIds.length ? subTaskIds : undefined,
      parentTaskId: input.parentTaskId,
      error,
      ...(outOfDisk && status === 'blocked' ? { outOfDisk: true } : {}),
      waitingFor,
      // Who may still decide this Review with respond_to_sub_task: the live
      // reviewer, also while a fork of it reviews, until anyone has decided.
      ...(liveReview && !liveReview.decision ? { reviewerTask: liveReview.taskId } : {}),
      agentTurn,
      pointOfNoReturnPassed,
      // The task-scope params the UI may edit right now (SPEC §5.5): declared
      // `untilUsed` fields not yet consumed. `queue` fields never appear here.
      editableParams: editableParamsNow(),
      updatedAt: (continued?.updatedAtBase ?? 0) + workflowInfo().historyLength,
    };
  }

  // Deltas and turn references keep each turn's history cost to its new
  // messages instead of re-recording the whole transcript (WF-4).
  const publishConversation = conversationPublisher(workflowInfo().runId,
    (view, reference) => publishTaskView(core, taskId, view, reference),
    { patches: () => patched('software-dev-conversation-delta-v1') });
  /** `holder`: whose turn keeps the base (a concurrent agent's own key; else the role). */
  const turnMessages = (messages: Message[], role: AgentRole, holder?: string): { messages: Message[]; messagesBase?: TurnConversationBase } => {
    if (!patched('software-dev-turn-conversation-reference-v1')) return { messages };
    const { base, messages: rest } = publishConversation.turnBase(messages, role, holder);
    return base ? { messages: rest, messagesBase: base } : { messages };
  };
  // Until a continued run has loaded its conversation, the view would show an
  // empty one: the view query refuses, publications wait, and messages that
  // arrive meanwhile are appended after the loaded conversation.
  // A replacement run (a stage move, an escalation, a recovery) carries its
  // conversation by reference too, when the platform stored it for it.
  let loadingConversation = !!continued || !!recovery?.conversation;
  const afterLoad: (() => void)[] = [];
  const whenLoaded = (append: () => void) => { if (loadingConversation) afterLoad.push(append); else append(); };
  /** Concurrent agents publish from several coroutines: one write at a time,
   * each of the view as it stands when it goes. */
  let publishTail: Promise<unknown> = Promise.resolve();
  async function publish(): Promise<void> {
    if (!concurrentAgents) return publishNow();
    const mine = publishTail.then(publishNow);
    publishTail = mine.catch(() => undefined);
    return mine;
  }
  async function publishNow() {
    if (loadingConversation) await condition(() => !loadingConversation);
    // Apply at the live edge of existing executions as well as new task pins.
    if (patched('software-dev-conversation-publication-v1')) {
      await publishConversation(buildView());
    } else {
      await publishTaskView(core, taskId, buildView());
    }
  }

  /** Publish an honest point-of-no-return interlock only around an activity that
   * may actually land a reviewed head. Queue/CI/policy waits remain movable. */
  async function runLandingActivity<T>(operation: () => Promise<T>, options: { landsOnSuccess?: boolean } = {}): Promise<T> {
    if (!interlocksLandingTransitions) return operation();
    lifecycleTransitionBlocked = true;
    landingStepLanded = false;
    try {
      await publish();
      const result = await operation();
      landingStepLanded = !!options.landsOnSuccess;
      return result;
    } finally {
      lifecycleTransitionBlocked = false;
    }
  }

  /** Cancel once no landing step runs (CANCEL_AFTER_LANDING_STEP), unless
   * the step landed: published the task's data, or passed the point of no
   * return (a merge, set from its result before the workflow waits again). */
  function cancelAfterLandingStep(apply: () => void): void {
    if (cancelPending || cancelled || !patched(CANCEL_AFTER_LANDING_STEP)) return;
    cancelPending = true;
    // Conditions are looked at once the workflow waits again: past the step's result.
    void condition(() => !lifecycleTransitionBlocked || cancelled).then(() => {
      cancelPending = false;
      if (!cancelled && !pointOfNoReturnPassed && !landingStepLanded) apply();
    }, () => undefined);
  }

  /** Snapshot proposed outputs while their world is still live: at the start
   * of Review (before the world parks), and again before applying them, which
   * refreshes anything changed and covers a restored approval and candidates
   * from older executions. A failure never fails the task; settlement discards
   * what is unstaged. A cancel or replacement interrupts staging at once and
   * leaves the candidates pending for a restore. True when staging is part of
   * this execution. */
  async function stageResources(): Promise<boolean> {
    if (!resourceCandidateReview || !patched('resource-candidate-staging-v1')) return false;
    if (cancelled) return true;
    // Most tasks propose none. If even the count fails, staging reports for itself.
    const pending = await core.pendingResourceCandidates(taskId)
      .catch((err) => { if (isCancellation(err)) throw err; return 1; });
    if (!pending) return true;
    await savingResources(() => waitingForWorld(() => resourceStaging.stageResourceCandidates(taskId)));
    return true;
  }
  /** Review lists the writable resources whose files this task changed: each
   * copy is saved and compared by content with the version it forked. If that
   * fails, they are all listed; Confirm publishes what differs either way. */
  async function inspectResources(forks: number): Promise<void> { // none in a history from before it was counted
    if (!forks || cancelled || !patched('review-resource-changes-v1')) return;
    await savingResources(() => resourceStaging.inspectReviewResources(taskId));
  }
  /** Work that saves this task's data before Review goes on. A failure is its own to report. */
  async function savingResources(work: () => Promise<unknown>): Promise<void> {
    stagingResources = true;
    const priorStatus = status;
    status = 'active';
    await publish();
    const scope = new CancellationScope({ cancellable: true });
    activeStaging = scope; // from here a cancel reaches the activity; before, it is seen below
    try { if (!cancelled) await scope.run(work); }
    catch (err) { if (isCancellation(err) && !cancelled) throw err; }
    finally { activeStaging = undefined; stagingResources = false; status = priorStatus; }
  }

  /** Proposed output that failed every staging attempt escalates the task with
   * the reason, like a provider failure: Retry stages it again (resuming what was
   * uploaded). Nothing is discarded; only a person excluding it gives it up, and
   * the world keeps it meanwhile (pramana#1 lost raw_data to a silent discard). */
  async function ensureResourcesSaved(): Promise<'saved' | 'cancelled' | 'do'> {
    for (;;) {
      const unsaved = await core.unsavedResourceCandidates(taskId);
      if (!unsaved.length) return 'saved';
      const priorStage = stage;
      stage = 'escalated';
      status = 'blocked';
      retryRequested = false;
      error = `Could not save ${unsaved.map((item) => item.path).join(', ')}`
        + `${unsaved[0]!.error ? `: ${unsaved[0]!.error}` : ''}. Nothing was deleted; Retry saves it again.`;
      if (managedByParent) {
        waitingFor = { kind: 'parent' };
        await notifyParent('blocked', error);
      }
      const seenAtEscalation = msgs.length;
      await publish();
      await waitServing(() => retryRequested || cancelled || (followUpWakesEscalation && mainUnreadSince(seenAtEscalation)));
      waitingFor = undefined;
      error = undefined;
      stage = priorStage;
      status = 'active';
      if (cancelled) return 'cancelled';
      if (!retryRequested) return 'do'; // a follow-up goes to the agent, with the world as it is
      retryRequested = false;
      if (await stageResources() && cancelled) return 'cancelled';
    }
  }

  /** `cancelled` when a cancel stopped it: nothing is adopted for a cancelled
   * task. Files another task changed differently that do not merge line by
   * line go to the agent, as a git conflict at landing does, and publishing
   * resumes after its turn. A publication that still fails escalates with the
   * reason instead of failing the task, whose world keeps the output: Retry
   * publishes again (or, for a conflict, this task's version is kept), and
   * with `followUpReturnsToDo` a follow-up goes to the agent. */
  async function applyReviewedResources(stageFirst = true, followUpReturnsToDo = false): Promise<'applied' | 'cancelled' | 'do'> {
    if (stageFirst && await stageResources() && cancelled) return 'cancelled';
    let mergeRounds = 0;
    // MERGE_ROUNDS_PER_CONFLICT: rounds count per unchanged conflict, so each
    // sub-task's delivery that conflicts in turn gets its own; bounded overall.
    let lastGuide: string | undefined;
    let totalMergeRounds = 0;
    let diskMoves = 0;
    for (;;) {
      applyingResources = true;
      status = 'active';
      await publish();
      let failure: string;
      let guide: string | undefined;
      let noRoom: 'moving' | 'stopped' | undefined;
      try {
        // Publishing saves what changed since Review, as long as staging may
        // take: under 45 minutes it was cut short and began again for days
        // (pramana#276). It heartbeats, so only a dead worker times it out.
        const settling = patched(RESOURCE_SETTLE_AS_STAGING) ? resourceStaging : resourceActivities;
        await waitingForWorld(() => runLandingActivity(() => keepOwnRequested
          ? settling.settleResourceReview(taskId, { keepOwn: true })
          : settling.settleResourceReview(taskId), { landsOnSuccess: true }));
        resourcesApplied = true;
        return 'applied';
      } catch (err) {
        if (isCancellation(err) || !patched('resource-publish-escalates-v1')) throw err;
        failure = innermostMessage(err);
        resourceConflict = failureType(err) === 'resource-conflict';
        guide = resourceConflict ? conflictGuide(err) : undefined;
        // No room on its computer's disk for what publishing writes (the
        // activity's dataNeedsRoom): never "Retry publishes again", which
        // cannot fit either (tavya-error 17ae45333697ebd9). New failure types
        // here: no history holds them, so no patch marker is needed.
        noRoom = failureHasType(err, 'world-disk-outgrown') ? 'moving'
          : failureHasType(err, 'world-disk-full') || failureHasType(err, 'resource-no-room') ? 'stopped' : undefined;
      } finally { applyingResources = false; keepOwnRequested = false; }
      // It was given a bigger computer: wait while its world parks and moves
      // there (as a turn's full disk does), then publish again, with no person.
      if (noRoom === 'moving' && diskMoves < DISK_MOVE_WAITS) {
        diskMoves++;
        const wait = DISK_MOVE_WAIT_MS * ((input.waitMinuteMs ?? 60_000) / 60_000);
        status = 'waiting';
        waitingFor = { kind: 'retry', summary: MOVING_TO_BIGGER_COMPUTER, detail: failure, until: Date.now() + wait };
        retryRequested = false;
        await publish();
        await condition(() => cancelled || retryRequested || halted(), wait);
        waitingFor = undefined;
        status = 'active';
        retryRequested = false;
        if (cancelled) return 'cancelled';
        if (halted()) throw new Cancelled();
        continue;
      }
      const perConflict = !!guide && !!world && patched(MERGE_ROUNDS_PER_CONFLICT);
      const roundsLeft = perConflict
        ? (guide === lastGuide ? mergeRounds : 0) < MAX_RESOURCE_MERGE_ROUNDS && totalMergeRounds < MAX_RESOURCE_MERGE_ROUNDS_TOTAL
        : mergeRounds < MAX_RESOURCE_MERGE_ROUNDS;
      if (guide && world && roundsLeft && patched('resource-conflict-agent-v1')) {
        if (perConflict) { mergeRounds = guide === lastGuide ? mergeRounds + 1 : 1; lastGuide = guide; totalMergeRounds++; }
        else mergeRounds++;
        resourceConflict = false;
        msgs.push({ id: `resource-merge-${msgs.length}`, role: 'user', ts: Date.now(),
          text: `This task's Review is finished, but publishing its resources needs you first.\n${guide}\nDo only that, then end your turn: publishing resumes after it.` });
        mergingResources = true;
        await publish();
        // The proposal is already confirmed: an open_pr in this turn changes nothing.
        const proposal = prRequested;
        try { await doTurn(); }
        catch (err) { if (isCancellation(err)) throw err; log.warn('resource merge turn failed', { err: String(err) }); }
        finally { mergingResources = false; prRequested = proposal; }
        if (cancelled) return 'cancelled';
        continue;
      }
      const priorStage = stage;
      stage = 'escalated';
      status = 'blocked';
      retryRequested = false;
      error = resourceConflict
        ? `${RESOURCES_NOT_PUBLISHED} ${failure} ${mergeRounds ? 'The agent did not combine them. ' : ''}Nothing was lost: keep this task’s version of those files, or send a follow-up.`
        : noRoom === 'moving'
          ? `${RESOURCES_NOT_PUBLISHED} ${failure} Its computer has not moved after ${DISK_MOVE_WAITS} tries. Nothing was lost; Retry tries again, and Parameters → Computer chooses another.`
          : noRoom
            ? `${RESOURCES_NOT_PUBLISHED} ${failure} Nothing was lost; it publishes by itself once its disk is bigger, or Retry.`
            : `${RESOURCES_NOT_PUBLISHED} ${failure} Nothing was lost; Retry publishes again.`;
      // The console offers Bigger disk, and the sweep that gives it one retries (api resumeOutOfDisk).
      outOfDisk = !!noRoom;
      if (managedByParent) {
        waitingFor = { kind: 'parent' };
        await notifyParent('blocked', error, resourceConflict ? ['keep_own'] : undefined);
      }
      const seenAtEscalation = msgs.length;
      await publish();
      await waitServing(() => retryRequested || cancelled
        || (followUpReturnsToDo && followUpWakesEscalation && mainUnreadSince(seenAtEscalation)));
      waitingFor = undefined;
      error = undefined;
      resourceConflict = false;
      outOfDisk = false;
      diskMoves = 0;
      stage = priorStage;
      status = 'active';
      if (cancelled) return 'cancelled';
      if (!retryRequested) return 'do';
      retryRequested = false;
    }
  }

  /** Before Review, as a branch takes in its target: what was published
   * since this world's copies of writable resources forked is merged into
   * them, so Review shows what would be published. Files that conflict send
   * the task back to the agent (`do`), a few times in a row at most. */
  async function integratePublishedResources(): Promise<'do' | undefined> {
    let reports: Awaited<ReturnType<coreActivities['integratePublishedResources']>>;
    integratingResources = true;
    // Merging works in the world: not yet a wait, which would park it.
    const priorStatus = status;
    if (patched(REVIEW_SETUP_FOLLOW_UP)) status = 'active';
    await publish();
    try { reports = (await resourceStaging.integratePublishedResources(taskId)) ?? []; }
    catch (err) {
      if (isCancellation(err)) throw err;
      // Publication merges again at Confirm; Review need not wait for this.
      log.warn('merging newer published resources before Review failed', { err: String(err) });
      return undefined;
    } finally { integratingResources = false; status = priorStatus; }
    const conflicted = reports.filter((report) => report.conflicts?.length);
    if (!conflicted.length || integrationBounces >= MAX_INTEGRATION_BOUNCES) { integrationBounces = 0; return undefined; }
    integrationBounces++;
    msgs.push({ id: `resource-integrate-${msgs.length}`, role: 'user', ts: Date.now(),
      text: `Before Review, newer published versions of this task's resources were merged into your world, except:\n${conflicted
        .map((report) => report.guide ?? `${report.path}: ${report.conflicts!.join(', ')} also changed in a newer published version.`).join('\n\n')}\nThen finish as you were going to.` });
    return 'do';
  }

  /** Once a sub-task has landed, this world takes in what it handed over
   * (SPEC §11.4) before the agent's next turn: its changes to the writable
   * resources this world forked, and the output it proposed. */
  async function refreshResourcesFromChildren(): Promise<void> {
    let refreshed: Awaited<ReturnType<coreActivities['refreshResourceForks']>>;
    // A multi-GB delivery takes minutes: the task says so rather than showing
    // the wait it left (pramana#3 read "Waiting 90 min" for hours, and a
    // follow-up sent meanwhile seemed ignored).
    if (patched('subtask-resource-refresh-visible-v1')) {
      refreshingResources = true;
      await publish();
    }
    try { refreshed = await resourceStaging.refreshResourceForks(taskId); }
    catch (err) {
      if (isCancellation(err)) throw err;
      const retry = patched('subtask-resource-refresh-retry-v1') && refreshRetries-- > 0;
      if (retry) childLandedSinceRefresh = true;
      msgs.push({ id: `st-${msgs.length}`, role: 'user', ts: Date.now(),
        text: `Could not bring sub-tasks' saved data into your world: ${innermostMessage(err)} It is kept, and ${retry
          ? 'is tried again before your next turn.' : 'comes in when the next sub-task finishes or when your Review is finished.'}` });
      return;
    } finally { refreshingResources = false; }
    refreshRetries = 1;
    for (const r of refreshed) {
      // A conflict the agent was already told of, still the same: nothing new.
      if (r.again) continue;
      const text = r.conflicts && r.guide
        ? `${r.path} was not updated with a sub-task's data.\n${r.guide}\nIt comes in when the next sub-task finishes, or when this task's Review is finished.`
        : r.conflicts
        ? `${r.path} was not updated with a sub-task's data: ${r.conflicts.length === 1 ? 'a file you changed differs' : `${r.conflicts.length} files you changed differ`} from the sub-task's (${r.conflicts.slice(0, 5).join(', ')}${r.conflicts.length > 5 ? ', …' : ''}). Keep one version (rename or remove yours); it comes in when the next sub-task finishes, and your publication fails until it does.`
        : `${r.path} now includes a sub-task's data: ${r.added} new, ${r.modified} changed, ${r.deleted} removed file${r.deleted === 1 ? '' : 's'}${r.unheldParts
          ? `, and newer versions of ${r.unheldParts} part${r.unheldParts === 1 ? '' : 's'} this world does not hold (\`tavya-data get\` fetches them)` : ''}.`;
      msgs.push({ id: `st-${msgs.length}`, role: 'user', ts: Date.now(), text });
    }
  }

  /** Play the one canonical Review route. Restored proposals call this after
   * their PRs have been reopened and reconciled; ordinary proposals call it at
   * the end of Do. Keeping the gate here prevents restoration from silently
   * degrading an agent/parent/multi-layer route into a creator-only prompt. */
  async function playReviewGate(options: {
    turnFinished: boolean;
    raise?: { type: ChildRaise['type'] };
    messagesSeen: number;
  }): Promise<'approved' | 'do' | 'cancelled'> {
    let manualConfirmer = manualPrConfirmer;
    manualPrConfirmer = undefined; // applies only to this proposal and one human layer
    if (clearsConfirmOnGate) confirmed = false;
    // GitHub changes Review has checked, counted from the moment the task shows
    // Review (before any await), so none arriving while it gets there is lost.
    let providerChecked = providerChangeEpoch;

    const automaticResources = resourceCandidateReview && patched('automatic-resource-review-v1');
    if (automaticResources && world && patched('resource-integrate-before-review-v1')) {
      const integration = await integratePublishedResources();
      if (integration) return integration;
    }
    let reviewedForks = 0;
    if (automaticResources) {
      reviewedForks = await core.beginResourceReview(taskId, `${workflowInfo().runId}:${++resourceReviewSequence}`);
      await inspectResources(reviewedForks);
    }
    if (await stageResources() && cancelled) return 'cancelled';
    // Review shows saved output only: a save that failed every retry is an
    // infrastructure error, escalated like any other, never a routine question.
    if (automaticResources && patched('unsaved-resources-escalate-v1')) {
      const saved = await ensureResourcesSaved();
      if (saved !== 'saved') return saved;
    }
    if (resourceCandidateReview && !automaticResources) {
      let resolutionAtWait = resourceResolutionEpoch;
      let pending = await core.pendingResourceCandidates(taskId);
      if (pending) manualConfirmer = undefined;
      const messagesAtWait = msgs.length;
      while (pending && !cancelled && msgs.length === messagesAtWait) {
        if (resourceResolutionEpoch !== resolutionAtWait) {
          resolutionAtWait = resourceResolutionEpoch;
          pending = await core.pendingResourceCandidates(taskId);
          continue;
        }
        awaitingResourceDecision = true;
        waitingFor = {
          kind: 'human', audience: ['@creator'],
          detail: `${pending} staged project resource candidate${pending === 1 ? '' : 's'} must be Adopted or Discarded before this proposal can continue.`,
        };
        await publish();
        await condition(() => cancelled || msgs.length > messagesAtWait
          || resourceResolutionEpoch !== resolutionAtWait);
        if (cancelled || msgs.length > messagesAtWait) break;
        resolutionAtWait = resourceResolutionEpoch;
        pending = await core.pendingResourceCandidates(taskId);
      }
      awaitingResourceDecision = false;
      waitingFor = undefined;
      if (cancelled) return 'cancelled';
      if (msgs.length > messagesAtWait) return 'do';
    }

    // While the proposal waits for its reviewer, a GitHub change (a check
    // finished, the target moved) is checked the way landing would check it: a
    // failure or conflict the agent must repair goes back to Do now rather than
    // after someone approved a red proposal (#612: CI red at 19:50, approved at
    // 20:33, repaired only then). Returns the repair request, if any.
    async function awaitReview(ready: () => boolean): Promise<string | undefined> {
      const watchesCi = fairLanding && githubAuthoritativeMerge && prs.length > 0 && !!world
        && patched('software-dev-review-ci-repair-v1');
      // Before this patch a change that came while Review was being set up, or
      // during a check, was absorbed unchecked until someone approved.
      const sinceGate = watchesCi && patched('software-dev-review-ci-since-gate-v1');
      for (;;) {
        const providerSeen = sinceGate ? providerChecked : providerChangeEpoch;
        await waitServing(() => ready() || (watchesCi && providerChangeEpoch !== providerSeen));
        if (!watchesCi || ready()) return undefined;
        providerChecked = providerChangeEpoch;
        const ci = await core.mergeGithubPrs(world!, prs, { mode: 'review-ci' }).catch(() => undefined);
        if (ready()) return undefined;
        if (ci?.status === 'needs-revision')
          return `${ci.detail ?? 'The pull request needs a repair.'}\nThis came up while the proposal waited for Review, so it goes back to you before anyone approves it. Repair it, verify it, then call open_pr again; Review will show the repaired head.`;
      }
    }
    const repairBeforeReview = (text: string): 'do' => {
      msgs.push({ id: `review-ci-${msgs.length}`, role: 'user', text, ts: Date.now() });
      reviewedHeads = undefined;
      return 'do';
    };
    // A message the agent has not read ends Review before it waits on anyone:
    // a wait parks the world, and only then would the message be seen.
    const answerFirst = (): boolean => !confirmed && !cancelled && mainUnreadSince(options.messagesSeen)
      && patched(REVIEW_SETUP_FOLLOW_UP);

    if (managedByParent) {
      if (answerFirst()) return 'do';
      waitingFor = { kind: 'parent' };
      // A report (EXPLICIT_ASKS) is what the parent reviews: it reads only this.
      const report = reportedTurn?.output;
      await notifyParent(options.raise?.type ?? 'needs_confirmation', report
        ? `Its Do turn ended without a question, so its report is in Review for you. Finish to accept it, or comment to send it back.\n\nIts report${alsoSentTo()}:\n${clip(report, PARENT_RAISE_OUTPUT_CHARS)}`
        : reviewInfo?.summary);
      await publish();
      const repair = await awaitReview(() => confirmed || cancelled || mainUnreadSince(options.messagesSeen));
      waitingFor = undefined;
      if (cancelled) return 'cancelled';
      if (repair) return repairBeforeReview(repair);
      if (!confirmed) return 'do';
      if (multiPrEnabled && world)
        checkoutApprovals = approveAll(worldRepos(world as any), checkoutHeads, checkoutApprovals);
    } else {
      const gatesNow = (): ConfirmLayer[] => {
        if (commandUnchanged && !forceHumanRepairReview) return [];
        if (forceHumanRepairReview) {
          const humanLayers = softwareDevConfirmLayers.filter((layer) => layer.kind === 'human');
          return humanLayers.length ? humanLayers : [{ kind: 'human', audience: ['@creator'] }];
        }
        const layers: ConfirmLayer[] = modeSwitching
          ? (goalMode ? (options.raise ? [{ kind: 'human', audience: ['@creator'] }] : []) : softwareDevConfirmLayers)
          : softwareDevConfirmLayers;
        return layers.length || options.turnFinished || options.raise
          ? layers
          : [{ kind: 'human', audience: ['@creator'] }];
      };
      let layerIndex = 0;
      for (;;) {
        const epoch = confirmEpoch;
        const gates = gatesNow();
        if (layerIndex >= gates.length) break;
        if (answerFirst()) return 'do';
        const layer = gates[layerIndex]!;
        const gateDetail = gates.length > 1 ? `Review step ${layerIndex + 1} of ${gates.length}` : undefined;
        const reviewer = reviewerKey(gates.slice(0, layerIndex).filter((candidate) => candidate.kind === 'agent').length);
        const revisionBound = multiAgent && layer.kind === 'agent' && layer.maxRevisions !== undefined
          && (automatedRevisions[reviewer] ?? 0) >= layer.maxRevisions;
        if (layer.kind === 'agent' && !revisionBound && liveReviews && layer.live && layer.resumeFrom?.taskId) {
          const live = await liveReviewTurn(layer.resumeFrom.taskId, layer.resumeFrom.role ?? MAIN_AGENT, epoch);
          if (live === 'cancelled') return 'cancelled';
          if (live === 'do') return 'do';
          if (live === 'restart') { layerIndex = 0; confirmed = false; continue; }
          if (live === 'confirm') { layerIndex++; continue; }
          // The reviewer no longer works or never got the request: a fork of
          // it reviews below, told so in words a model reads, while the live
          // agent may still decide (REVIEW_HANDOFF).
          if (patched(REVIEW_HANDOFF)) {
            msgs.push({ id: `review-fork-${msgs.length}`, role: 'user', to: [agentSelector(reviewer)], ts: Date.now(),
              text: reviewForkNote(live.reviewer, live.fork, live.task, input.title) });
            liveReview = { taskId: layer.resumeFrom.taskId, fork: reviewer, label: live.reviewer };
          }
        }
        // Set when this step's Reviewer ended its turns without deciding: its report.
        let undecided: string | undefined;
        if (layer.kind === 'agent' && !revisionBound) {
          waitingFor = { kind: 'confirm', ...(gateDetail ? { detail: gateDetail } : {}) };
          await publish();
          stepConfirmedByPerson = false;
          reviewerTurnEnded = undefined;
          let decision = liveReview?.decision ? undefined : await confirmTurn(layer, reviewer);
          // A Reviewer that ended its turn without a decision is asked once
          // more; then the person decides, told so (REVIEW_HANDOFF).
          if (multiAgent && !decision && lastReviewerTurn() && !liveReview?.decision && !cancelled && confirmEpoch === epoch
            && !confirmed && !mainUnreadSince(options.messagesSeen) && patched(REVIEW_HANDOFF)) {
            msgs.push({ id: `undecided-${msgs.length}`, role: 'user', to: [agentSelector(reviewer)], ts: Date.now(),
              text: REVIEWER_UNDECIDED_NOTE });
            reviewerTurnEnded = undefined;
            decision = await confirmTurn(layer, reviewer);
            if (!decision && lastReviewerTurn()) undecided = lastReviewerTurn()!.report ?? '';
          }
          // It works in the task's world: what it left there is what is published.
          if (decision?.action !== 'revise' && decision?.action !== 'reject') await inspectResources(reviewedForks);
          // The live reviewer decided first: its fork was stopped, or had not decided.
          const handedOff = liveReview;
          liveReview = undefined;
          const liveFirst = handedOff?.decision && (!decision || handedOff.stopped) ? handedOff.decision : undefined;
          if (liveFirst) { decision = undefined; undecided = undefined; }
          // A Confirm that came while the Reviewer worked is not the next
          // human step's: its people decide, the gate shown first. A person
          // approving this step when its Reviewer failed is.
          if (confirmed && !stepConfirmedByPerson && patched(HUMAN_STEP_OWN_CONFIRM)) confirmed = false;
          waitingFor = undefined;
          if (cancelled) return 'cancelled';
          if (confirmEpoch !== epoch) { layerIndex = 0; continue; }
          if (liveFirst) {
            const outcome = liveDecision(liveFirst, handedOff!.label ?? 'Its reviewer', handedOff!.taskId);
            if (outcome === 'confirm') { layerIndex++; continue; }
            return outcome;
          }
          if (decision?.action === 'confirm') { layerIndex++; continue; }
          if (decision?.action === 'reject') {
            if (decision.text) msgs.push({
              id: `cr-${msgs.length}`, role: 'system',
              text: `The Reviewer rejected the work: ${decision.text}`, ts: Date.now(),
            });
            cancelled = true;
            return 'cancelled';
          }
          if (decision?.action === 'revise') {
            automatedRevisions = { ...automatedRevisions, [reviewer]: (automatedRevisions[reviewer] ?? 0) + 1 };
            if (!multiAgent) msgs.push({
              id: `cv-${msgs.length}`, role: 'user',
              text: decision.text || 'Please revise the work per the reviewer feedback.', ts: Date.now(),
            });
            reviewedHeads = undefined;
            return 'do';
          }
          // Undecided because a message sent the work back meanwhile: straight to the agent, not via a person's step.
          if (!decision && answerFirst() && multiAgent && patched(ASKER_WAKES)) return 'do';
        }
        // Already confirmed (during setup): nothing to wait for, so no wait is shown or parks the world.
        const confirmedEarly = confirmed && !cancelled && !mainUnreadSince(options.messagesSeen) && patched(REVIEW_EARLY_CONFIRM);
        if (!confirmedEarly) {
          if (patched('human-confirm-waiting-status-v1')) status = 'waiting';
          waitingFor = {
            kind: 'human',
            ...(undecided !== undefined ? { summary: REVIEWER_UNDECIDED, detail: undecided.trim() || `${REVIEWER_UNDECIDED}.` }
              : revisionBound ? { detail: `${agentLabel(reviewer)} asked for changes ${automatedRevisions[reviewer]} times in a row. Finish, or send guidance.` }
              : gateDetail ? { detail: gateDetail } : {}),
            audience: layer.kind === 'human' && layer.audience?.length ? layer.audience : ['@creator'],
          };
          await publish();
        }
        // No new commands are emitted for historical openPr signals (no payload),
        // so existing histories retain their original Review behavior.
        if (manualConfirmer && confirmEpoch === epoch && !mainUnreadSince(options.messagesSeen) && !cancelled) {
          const userId = manualConfirmer;
          manualConfirmer = undefined;
          const approved = await core.confirmManualPr(taskId, userId);
          if (approved && confirmEpoch === epoch && !mainUnreadSince(options.messagesSeen) && !cancelled)
            confirmed = true;
        }
        const repair = await awaitReview(() => confirmed || cancelled || mainUnreadSince(options.messagesSeen) || confirmEpoch !== epoch);
        waitingFor = undefined;
        if (cancelled) return 'cancelled';
        if (repair) return repairBeforeReview(repair);
        if (confirmEpoch !== epoch) { layerIndex = 0; confirmed = false; continue; }
        if (!confirmed) return 'do';
        // Someone it did not wait on decided, as a maintainer: its conversation says so to those it did.
        // (Only a signal carrying `for` reaches the patch: earlier histories never do.)
        if (confirmedFor && patched(MAINTAINER_CONFIRMS_NOTE))
          msgs.push({ id: `review-note-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
            text: `Finished by ${confirmedBy ?? 'a maintainer'} for ${confirmedFor}, as a maintainer of this project.` });
        // Who finished the Review, in its conversation (the last step's person; an earlier step only passes it on).
        else if (!confirmedFor && confirmedBy && layerIndex === gates.length - 1 && patched(PERSON_FINISHED_NOTE))
          msgs.push({ id: `review-note-${msgs.length}`, role: 'system', to: [], ts: Date.now(), text: `Finished by ${confirmedBy}.` });
        confirmedFor = undefined;
        if (multiPrEnabled && world)
          checkoutApprovals = approveAll(worldRepos(world as any), checkoutHeads, checkoutApprovals);
        confirmed = false;
        layerIndex++;
      }
    }

    if (automaticResources && patched('unsaved-resources-escalate-v1')) {
      // Confirm refreshes what changed; output that still will not save escalates
      // rather than being lost with the task's world when it completes.
      if (await stageResources() && cancelled) return 'cancelled';
      const saved = await ensureResourcesSaved();
      if (saved !== 'saved') return saved;
      const applied = await applyReviewedResources(false, true);
      if (applied !== 'applied') return applied;
    } else if (automaticResources) {
      const applied = await applyReviewedResources(true, true);
      if (applied !== 'applied') return applied;
    }
    // A pull request with its task's data publishes it as approved, before its
    // code lands; a newer version goes back to the agent, which opens it again.
    if (shippedBranch && pullRequestData?.length) {
      const published = await resourceActivities.publishPullRequestData(input.shippedFrom!.taskId, pullRequestDataKey);
      if (!published.ok) {
        msgs.push({ id: `prd-${msgs.length}`, role: 'user', ts: Date.now(), text: `Its data could not be published: ${published.reason}` });
        reviewedHeads = undefined;
        return 'do';
      }
    }
    confirmed = true;
    reviewedHeads = undefined;
    if (intentAuthorizedLanding) {
      landing = {
        authorization: 'authorized', validation: 'pending', provider: 'admitting',
        authorizedHeads: prHeadMap(prs),
        repairAttempts: forceHumanRepairReview ? 0 : landing.repairAttempts ?? 0,
        detail: forceHumanRepairReview
          ? 'A person reauthorized the repaired proposal.'
          : 'The proposal intent is authorized; exact integration validation is pending.',
      };
      forceHumanRepairReview = false;
      repairValidationPending = false;
    }
    consumed.add('confirm');
    return 'approved';
  }

  // ── handlers ──
  // Which conversation an addressed role reads/writes (Do is the default).
  const conversationFor = (role?: string): Message[] =>
    role === 'merge' ? mergeMsgs : role === 'resolve' ? resolveMsgs : role === 'confirm' ? confirmMsgs
      : role === 'responder' ? responderMsgs : msgs;
  setHandler(viewQuery, (options?: ViewQueryOptions) => {
    // Without its conversation (the platform's lifecycle reads): a long
    // conversation is larger than any query answer may be (gRPC's 4 MB), and
    // the store holds it already. `conversationRef` names the publication
    // that holds exactly this conversation; `conversationPatch` says what it
    // adds to the last one, as a message that arrived mid-turn does until the
    // turn ends (tavya-error afc5c00300b75c52). Neither while loading it.
    // A query commands nothing, so running histories read it as they replay.
    if (options?.conversation === false) {
      const { messages, transcripts, ...lifecycle } = buildView();
      const reading = loadingConversation ? undefined : publishConversation.reading({ messages, transcripts });
      return { ...lifecycle, ...reading } as TaskView;
    }
    if (loadingConversation) throw new Error('The task is loading its conversation after continuing as new; try again.');
    return buildView();
  });
  setHandler(agentTurnStateSignal, async (next) => {
    // A concurrent agent's turn shows on its own chip.
    const line = concurrentAgents ? [...lines.values()].find((candidate) => candidate.turn?.turnId === next.turnId) : undefined;
    if (line) {
      line.turn = { turnId: next.turnId, state: next.state === 'waiting-host' ? 'waiting-slot' : 'running',
        ...(next.provider ? { provider: next.provider } : {}) };
      line.wait = next.state === 'waiting-host' ? { kind: 'agentSlot', provider: next.provider, detail: next.detail ?? 'Starting agent' } : undefined;
      linesVersion++;
      await publish();
      return;
    }
    // Ignore a late state signal from an activity that was cancelled/retried after
    // a newer turn took ownership of the view.
    if (!liveAgentStates || !agentTurn || next.turnId !== agentTurn.turnId) return;
    if (next.state === 'waiting-host') {
      agentTurn = { turnId: next.turnId, role: next.role, provider: next.provider, state: 'waiting-slot' };
      waitingFor = {
        kind: 'agentSlot',
        provider: next.provider,
        detail: next.detail ?? 'Starting agent',
      };
      status = 'waiting';
      await publish();
      return;
    }
    agentTurn = { turnId: next.turnId, role: next.role, provider: next.provider, state: 'running' };
    waitingFor = undefined;
    status = agentTurnResumeStatus;
    await publish();
  });
  setHandler(responderAnsweringQuery, () => responderAnswering);
  setHandler(pendingMessagesQuery, (role, fromIndex) => {
    // The raw slice from `fromIndex` (indices align with the array the activity is
    // tracking). A negative/over-range index clamps to a safe empty/whole slice.
    if (concurrentAgents && isParticipantKey(role)) {
      // Several agents work at once: each hears what is addressed to it,
      // with what others said before it as context, in order; what follows
      // its last message waits for its next turn or a later poll.
      const pending = msgs.slice(Math.max(0, fromIndex));
      return pending.slice(0, pending.findLastIndex((m) => addressedTo(m, role)) + 1);
    }
    if (multiAgent && isParticipantKey(role)) {
      // `role` is the running agent. Deliver only what calls it, and stop at the
      // first message that does not: that one waits for its own agent's turn and
      // the running agent reads it as context next time, so delivered counts
      // stay contiguous indices into `msgs`.
      const pending = msgs.slice(Math.max(0, fromIndex));
      const stop = pending.findIndex((m) => !addressedTo(m, role));
      return stop < 0 ? pending : pending.slice(0, stop);
    }
    const target = conversationFor(role);
    return target.slice(Math.max(0, fromIndex));
  });
  /** Queue every agent `m` calls (except the main one, which `mainUnread`
   * wakes) and remember who called it. */
  /** The loop cap (concurrent agents): each pair of agents may exchange
   * AGENT_PAIR_CAP messages until a person (or another task) speaks. A
   * message over it still shows, but no longer reaches or calls that agent,
   * and its sender is told why, at once. */
  const capAgentPairs = (m: Message): void => {
    const from = concurrentAgents && m.role === 'agent' ? messageAuthor(m) : undefined;
    if (!from || !m.to?.length) return;
    const refused: string[] = [];
    m.to = m.to.filter((selector) => {
      const key = selectorAgent(selector);
      if (!key || key === from) return true;
      const pair = [from, key].sort().join('|');
      if ((pairCounts[pair] ?? 0) >= AGENT_PAIR_CAP) { refused.push(agentLabel(key)); return false; }
      pairCounts[pair] = (pairCounts[pair] ?? 0) + 1;
      return true;
    });
    if (refused.length) msgs.push({ id: `${QUIET_NOTICE}pair-cap-${msgs.length}`, role: 'system', to: [agentSelector(from)], ts: Date.now(),
      text: `Not delivered to ${refused.join(', ')}: you exchanged ${AGENT_PAIR_CAP} messages since a person spoke. Finish your part, or ask a person.` });
  };
  const callAgents = (m: Message) => {
    const listed = participantKeys();
    for (const key of calledAgents(m)) {
      if (key === MAIN_AGENT || !listed.includes(key)) continue;
      const sender = senderSelector(m);
      // An answer to the question it waits on is not a new call: its reply
      // still goes to whoever called it (PARTICIPANT_WAITS). Otherwise an
      // agent Responder's answer made it reply to the Responder, and so on.
      if (participantWaits[key]?.ask && calledBy[key]) { /* keep its caller */ }
      else if (sender && sender !== agentSelector(key)) calledBy[key] = sender;
      else delete calledBy[key];
      queueAgents([key], runningParticipant);
    }
  };
  /** Save the view after something that arrived on its own queued an agent
   * (CALLED_AGENT_SHOWN): the page reads the saved view, which otherwise
   * keeps saying idle until the turn in progress ends. Turn ends publish
   * already. A failed save is not this call's to report: the next one
   * carries the same state. */
  const showQueued = (before: readonly string[]): void => {
    if (agentQueue.length === before.length && agentQueue.every((key, i) => key === before[i])) return;
    if (!patched(CALLED_AGENT_SHOWN)) return;
    void publish().catch(() => undefined);
  };
  /** callAgents for a signal: whoever it calls shows as queued now. */
  const callAgentsShown = (m: Message): void => {
    const before = agentQueue;
    callAgents(m);
    showQueued(before);
  };
  setHandler(followUpSignal, (m, role) => {
    if (multiAgent && role !== 'merge' && role !== 'resolve') {
      // A follow-up addressed by role (the pre-1.27 API) calls that agent.
      const message: Message = !m.to && role && role !== MAIN_AGENT && isParticipantKey(role)
        ? { ...m, to: [agentSelector(role)] } : m;
      const forMain = addressedTo(message, MAIN_AGENT);
      if (forMain) {
        manualPrConfirmer = undefined;
        responderRounds = 0;
        subtaskNags = 0;
      }
      if (message.role === 'user') automatedRevisions = {};
      if (message.role === 'user' && concurrentAgents) pairCounts = {};
      whenLoaded(() => {
        if (msgs.some((candidate) => candidate.id === message.id)) return;
        const said: Message = { ...message, ts: message.ts || Date.now() };
        msgs.push(said);
        capAgentPairs(said);
        callAgentsShown(said);
      });
      if (forMain && responsiveHumanHold && humanPauseActive)
        humanPauseWake = { kind: 'followUp', role: MAIN_AGENT };
      return;
    }
    manualPrConfirmer = undefined;
    responderRounds = 0;
    subtaskNags = 0;
    // Route the follow-up into the addressed agent's transcript (SPEC §5.5/§5.6).
    // Do is the default; merge/resolve queue it so it reaches that agent on its
    // next turn (each turn is fed its own accumulated transcript). A turn currently
    // running polls `pendingMessagesQuery` and injects it live (in-flight).
    whenLoaded(() => {
      const target = conversationFor(role);
      if (!target.some((candidate) => candidate.id === m.id))
        target.push({ ...m, ts: m.ts || Date.now() });
    });
    if (responsiveHumanHold && humanPauseActive)
      humanPauseWake = { kind: 'followUp', role };
  });
  setHandler(rerouteSignal, async ({ audience, detail, message }) => {
    if (!multiAgent || !Array.isArray(audience) || !audience.length) return;
    // A redirect's new wording is said in the conversation, once: addressed to
    // the people asked, it wakes no agent, and its author has seen its own words.
    const say = () => whenLoaded(() => {
      if (!message?.text?.trim() || msgs.some((m) => m.id === message.id)) return;
      if (msgs.findLast((m) => m.role === 'agent')?.text.trim() === message.text.trim()) return;
      const caughtUp = !mainUnread();
      msgs.push({ ...message, role: 'agent', ts: message.ts || Date.now() });
      if (caughtUp && messageAuthor(message) === MAIN_AGENT) seen = msgs.length;
    });
    if (runningParticipant === 'responder') {
      pendingReroute = { audience: [...audience], ...(detail ? { detail } : {}) };
      say();
      return;
    }
    if (waitingFor?.kind !== 'human' && waitingFor?.kind !== 'parent') return;
    waitingFor = { ...waitingFor, kind: 'human', audience: [...audience], ...(detail ? { detail } : {}) };
    say();
    await publish();
  });
  setHandler(stopAgentSignal, async ({ key, by, byLabel }) => {
    if (!multiAgent || cancelled || typeof key !== 'string') return;
    // A concurrent agent's line: only its own turn ends; its unlanded work
    // stays in its checkout and on its branch.
    const line = concurrentAgents ? lines.get(key) : undefined;
    if (line) {
      line.stop = { ...(by ? { by } : {}), ...(byLabel ? { byLabel } : {}) };
      agentQueue = agentQueue.filter((queued) => queued !== key);
      line.scope?.cancel();
      linesVersion++;
      await publish();
      return;
    }
    if (turnOwners.includes(key)) {
      stopping = { key, ...(by ? { by } : {}), ...(byLabel ? { byLabel } : {}) };
      if (halted()) activeTurn?.cancel();
    } else if (agentQueue.includes(key)) {
      agentQueue = agentQueue.filter((queued) => queued !== key);
      delete calledBy[key];
      whenLoaded(() => noteStopped(key, { by, byLabel }));
      await publish();
    } else if (participantWaits[key] && !stagePaused.has(key)) {
      // Paused on its own (PARTICIPANT_WAITS): its pause ends without resuming
      // it; jobs it started keep running until stopped.
      endParticipantWait(key);
      delete calledBy[key];
      whenLoaded(() => noteStopped(key, { by, byLabel }));
      await publish();
    }
  });
  // The "requested" and "settled" signals are sent by two independent code paths
  // over two concurrent RPCs, so they can arrive in either order: a target that
  // publishes while our request signal is still in flight settles it first. A
  // bare delete-then-add would then leave an id in `pending` that nothing ever
  // removes, and the requester parks on it forever (no timeout, and the durable
  // row is already notified so no recovery path re-delivers it). Remember what
  // has settled so the join-set is order-tolerant.
  setHandler(collaborationRequestedSignal, (requestId) => {
    if (!settledCollaborations.has(requestId)) pendingCollaborations.add(requestId);
  });
  setHandler(collaborationSettledSignal, (requestId, message) => {
    settledCollaborations.add(requestId);
    pendingCollaborations.delete(requestId);
    whenLoaded(() => {
      if (!msgs.some((candidate) => candidate.id === message.id))
        msgs.push({ ...message, ts: message.ts || Date.now() });
    });
  });
  setHandler(resourceResolvedSignal, () => {
    resourceResolutionEpoch++;
  });
  // No history before this signal existed carries it, so the wait below may
  // read it unpatched: replay sees the epoch unchanged, as it was.
  let connectionEpoch = 0;
  setHandler(connectionsChangedSignal, () => { connectionEpoch++; });
  if (fairLanding) setHandler(providerChangedSignal, async () => {
    providerChangeEpoch++;
    await landingWatcher?.signal('providerChanged').catch(() => undefined);
  });
  setHandler(confirmSignal, (request?: { by?: string; for?: string }) => {
    automatedRevisions = {};
    confirmedBy = typeof request?.by === 'string' && request.by ? request.by : undefined;
    confirmedFor = typeof request?.for === 'string' && request.for ? request.for : undefined;
    if (awaitingResourceDecision) return;
    // Held for a stopped agent: nothing is in Review to confirm.
    if (lineStopHold) return;
    if (stage === 'escalated' && escalationAction) {
      if (escalationAction === 'confirm') manualEscalationRequested = true;
      return;
    }
    confirmed = true;
    if (responsiveHumanHold && humanPauseActive)
      humanPauseWake = { kind: 'confirm' };
  });
  setHandler(openPrSignal, (request) => {
    if (stage === 'escalated' && escalationAction) {
      if (escalationAction === 'openPr') {
        manualEscalationRequested = true;
        manualPrConfirmer = request?.userId;
      }
      return;
    }
    if (!explicitPrCycle || stage !== 'do') return;
    if (lineStopHold) reviewAnyway = true;
    prRequested = true;
    manualPrConfirmer = request?.userId;
    whenLoaded(() => { openPrAskedAt = msgs.length; });
    if (responsiveHumanHold && humanPauseActive)
      humanPauseWake = { kind: 'openPr' };
  });
  // A mark that one branch was reviewed at its current head. Nothing sends it
  // any more (Confirm PR approves every branch; a branch's own pull request is
  // approved on it); kept for executions whose history carries it.
  setHandler(approveCheckoutSignal, ({ name }) => {
    const head = checkoutHeads[name];
    if (head) checkoutApprovals = { ...checkoutApprovals, [name]: head };
  });
  function cancelNow(): void {
    cancelled = true;
    activeSetup?.cancel(); // abort provider allocation/provisioning during Setup
    activeTurn?.cancel(); // abort an in-flight agent turn immediately (SPEC §5.6)
    activeStaging?.cancel();
    cancelChildren(); // and tear down any running sub-task agents
  }
  setHandler(cancelSignal, () => {
    if (pointOfNoReturnPassed) return;
    if (!lifecycleTransitionBlocked) cancelNow();
    // A landing step must not stop halfway: the cancel waits for it to end.
    else cancelAfterLandingStep(cancelNow);
  });
  setHandler(finishSignal, () => {
    if (!shipsBranches || cancelled || pointOfNoReturnPassed || lifecycleTransitionBlocked
      || !shipments.some((shipment) => shipment.state === 'landed')) return;
    finishing = true;
    cancelled = true;
    activeSetup?.cancel();
    activeTurn?.cancel();
    activeStaging?.cancel();
  });
  // This task is a pull request whose task finished (v1.30): close unless it
  // has been approved — what was approved lands as reviewed.
  setHandler(closePullRequestSignal, () => {
    // Waiting for its agent (Review asked a change, or landing a repair), it
    // closes whatever it was: that agent has stopped.
    if (!shippedBranch || cancelled || pointOfNoReturnPassed || lifecycleTransitionBlocked
      || (waitingFor?.kind !== 'parent' && (consumed.has('confirm') || stage === 'merge'))) return;
    cancelled = true;
    activeTurn?.cancel();
  });
  setHandler(lifecycleReplacementSignal, () => {
    if (restoresStagePrerequisites && !pointOfNoReturnPassed && !lifecycleTransitionBlocked) {
      lifecycleReplacement = true;
      cancelled = true;
      activeSetup?.cancel();
      activeTurn?.cancel();
      activeStaging?.cancel();
      if (!patched('software-dev-preserve-replacement-children-v1')) cancelChildren();
    }
  });
  setHandler(keepOwnResourcesSignal, () => {
    if (!resourceConflict) return;
    keepOwnRequested = true;
    retryRequested = true;
  });
  // A CI hold (`waitingFor.reason` 'ci') a person sends to the agent. The
  // hold's own wait sees it; anywhere else it means nothing.
  setHandler(repairCiSignal, () => {
    if (waitingFor?.kind === 'human' && waitingFor.reason === 'ci') ciRepairRequested = true;
  });
  // Read only by a landing hold's waits; a hold clears it as it starts.
  setHandler(recheckLandingSignal, () => { holdRecheck ??= true; });
  setHandler(retrySignal, () => {
    retryRequested = true;
    avoidedAccounts.clear();
    refusedAccounts.clear();
    if (responsiveHumanHold && humanPauseActive)
      humanPauseWake = { kind: 'retry' };
  });
  // A child raised to us: queue it so the Do agent can answer (SPEC §5.3).
  // A child settles when its durable view does, which the publish activity
  // signals here (platform/child-settlement.ts); that follows the task across
  // lifecycle replacements of its run. A replaced run's own result is not a
  // settlement: the task goes on in a successor run (WF-31).
  const durableChildSettlement = patched('software-dev-durable-child-settlement-v1');
  if ((recovery && patched('software-dev-preserve-replacement-children-v1')) || durableChildSettlement)
    setHandler(defineSignal<[ { childTaskId: string; stage: Stage } ]>('childSettled'), (result) => {
      settled.push(result);
      noteShipmentSettled(result.childTaskId, result.stage);
    });
  setHandler(raiseFromChildSignal, (r) => {
    if (!awaitingResponse.has(r.childTaskId)) subtaskNags = 0;
    raises.push(r);
    awaitingResponse.add(r.childTaskId);
  });
  // A child's request passed on to people (escalate) waits for them, not us:
  // stop prompting our agent to answer it. A later raise asks us again.
  setHandler(subtaskRedirectedSignal, ({ childTaskId }) => {
    if (awaitingResponse.delete(childTaskId)) subtaskNags = 0;
  });
  setHandler(queueSubTaskSignal, (queued) => {
    if (!queued?.taskId || subTaskIds.includes(queued.taskId)
      || queuedSubTasks.some((q) => q.taskId === queued.taskId)) return;
    queuedSubTasks.push({ taskId: queued.taskId, title: String(queued.title ?? '') });
  });
  // Our parent answered a raise. Map its decision onto the SAME flags a human drives
  // (confirm/retry/cancel/follow-up) so the parent is literally our confirmer.
  setHandler(parentResponseSignal, (resp) => {
    // A task of its own is answered only by the reviewer it waits on, and only
    // with a verdict on Review; anything else (a late answer) is dropped.
    if (liveReviews && !input.parentTaskId) {
      if (liveReview && !liveReview.decision && ['confirm', 'comment', 'cancel'].includes(resp.action)) {
        liveReview.decision = resp;
        // Its fork is reviewing: this decision came first, so the fork stops.
        if (liveReview.fork && turnOwners.includes(liveReview.fork)) {
          liveReview.stopped = true;
          stopping = { key: liveReview.fork, ...(liveReview.label ? { byLabel: liveReview.label } : {}) };
          if (halted()) activeTurn?.cancel();
        }
      }
      return;
    }
    if (resp.action === 'open_pr') {
      if (stage === 'escalated' && escalationAction) {
        if (escalationAction === 'openPr') manualEscalationRequested = true;
        return;
      }
      prRequested = true;
      whenLoaded(() => { openPrAskedAt = msgs.length; });
      if (responsiveHumanHold && humanPauseActive)
        humanPauseWake = { kind: 'openPr' };
    } else if (resp.action === 'confirm') {
      if (stage === 'escalated' && escalationAction) {
        if (escalationAction === 'confirm') manualEscalationRequested = true;
        return;
      }
      // A Do turn that ended without open_pr asks its parent to approve what it
      // has. Approving it there opens the PR, as Open PR would; setting only
      // `confirmed` left the child parked in Do with its parent waiting on it.
      if (explicitPrCycle && stage === 'do' && waitingFor?.kind === 'parent'
        && patched('software-dev-parent-confirm-opens-pr-v1')) {
        prRequested = true;
        return;
      }
      confirmed = true;
      if (responsiveHumanHold && humanPauseActive)
        humanPauseWake = { kind: 'confirm' };
    } else if (resp.action === 'retry' || resp.action === 'keep_own') {
      // keep_own: as "Keep this task's version" on a refused publication; otherwise a retry.
      if (resp.action === 'keep_own' && resourceConflict) keepOwnRequested = true;
      retryRequested = true;
      if (responsiveHumanHold && humanPauseActive)
        humanPauseWake = { kind: 'retry' };
    }
    else if (resp.action === 'cancel') {
      if (!pointOfNoReturnPassed && !lifecycleTransitionBlocked) {
        cancelled = true;
        activeTurn?.cancel();
      } else if (!pointOfNoReturnPassed) cancelAfterLandingStep(() => { cancelled = true; activeTurn?.cancel(); });
    } else if (resp.action === 'comment') {
      // The answer to a question another agent of this task asked its parent
      // goes to that agent (PARTICIPANT_WAITS), and wakes nobody else.
      const asker = parentAsker;
      parentAsker = undefined;
      if (asker && asker !== MAIN_AGENT) {
        if (resp.text) whenLoaded(() => {
          const answer: Message = { id: `p-${msgs.length}`, role: 'user', text: resp.text!, ts: Date.now(), to: [agentSelector(asker)] };
          msgs.push(answer);
          callAgentsShown(answer);
        });
        return;
      }
      if (resp.text) whenLoaded(() => msgs.push({ id: `p-${msgs.length}`, role: 'user', text: resp.text!, ts: Date.now() }));
      retryRequested = true; // unblocks an escalated child; at Review the new msg drives it
      if (responsiveHumanHold && humanPauseActive)
        humanPauseWake = { kind: 'followUp', role: 'do' };
    }
  });
  setHandler(mergeGrantedSignal, () => {
    mergeGranted = true;
  });
  setHandler(accountGrantedSignal, (g) => {
    accountGrants.set(g.turnId, {
      accountId: g.accountId,
      configHome: g.configHome,
      apiKeyHandle: g.apiKeyHandle,
      credentialKind: g.credentialKind,
      credentialProvider: g.credentialProvider,
    });
  });
  setHandler(agentSlotGrantedSignal, ({ turnId }) => {
    agentSlotGrants.add(turnId);
  });
  setHandler(shipBranchUpdate, async (request): Promise<ShipBranchOutcome> => {
    if (!shipsBranches) return { ok: false, reason: multiPrEnabled
      ? 'this task runs an earlier version of its workflow, which lands all its branches together: finish with open_pr'
      : 'this task has a single branch, which lands when you finish with open_pr; work that needs its own review belongs in a sub-task (create_sub_task)' };
    if (stage !== 'do' || cancelled) return { ok: false, reason: 'a branch\'s pull request can open on its own only while the task is working' };
    shipping++;
    try {
      const outcome = await openPullRequestOf(request);
      return outcome.ok ? outcome : { ok: false, reason: outcome.reason };
    }
    catch (err) {
      if (isCancellation(err)) throw err;
      return { ok: false, reason: `its pull request could not be opened: ${innermostMessage(err)}` };
    } finally { shipping--; }
  });
  // One of this task's pull requests (v1.30) needs its agent: a change Review or
  // landing asks for, or an update that came too late to be in it.
  setHandler(pullRequestNoticeSignal, ({ childTaskId, kind, text }) => {
    const shipment = shipments.find((candidate) => candidate.childTaskId === childTaskId);
    if (!shipsBranches || !shipment) return;
    if (kind === 'update-refused') shippedHeads.get(childTaskId)?.pop();
    // Finishing: the agent has stopped, so a pull request needing it closes.
    if (finishing) {
      if (kind === 'needs-work') void getExternalWorkflowHandle(childTaskId).signal(closePullRequestSignal).catch(() => undefined);
      return;
    }
    const name = `the pull request for "${shipment.checkout}"`;
    const said = kind === 'needs-work'
      ? `Changes are needed in ${name}:\n\n${text}\n\nMake them in "${shipment.checkout}", commit, and call open_pr with branch "${shipment.checkout}" to update it.`
      : `Your latest commits for "${shipment.checkout}" are not in ${name}, which was already approved and lands as reviewed: ${text}\nOnce it has landed, bring "${shipment.checkout}" up to date with ${shipment.target} and open its pull request again.`;
    // Said to the agent that opened it (an agent called in), else the main one.
    const by = shipment.by && participantKeys().includes(shipment.by) ? shipment.by : undefined;
    whenLoaded(() => {
      const notice: Message = { id: `pr-${msgs.length}`, role: 'user', text: said, ts: Date.now(), ...(by ? { to: [agentSelector(by)] } : {}) };
      msgs.push(notice);
      if (by) callAgentsShown(notice);
    });
  });
  // This task is a pull request (v1.30): its agent opened it again at `head`.
  // Before approval it goes back through Review with it; after, it lands as
  // approved and the agent is told the update is not in it.
  setHandler(pullRequestUpdatedSignal, ({ head, data, description }) => {
    if (!shippedBranch) return;
    // Its description is part of the proposal: it reaches the pull request with it.
    if (description && (stage === 'setup' || stage === 'do' || stage === 'review' || (stage === 'pr' && !consumed.has('confirm'))))
      reviewInfo = { ...reviewInfo, pullRequestDescription: description };
    if (stage === 'setup' || stage === 'do' || stage === 'review' || (stage === 'pr' && !consumed.has('confirm'))) {
      pendingHead = head;
      if (data) pullRequestData = data;
      prRequested = true;
      whenLoaded(() => msgs.push({ id: `pru-${msgs.length}`, role: 'user', ts: Date.now(),
        text: `The task's agent updated this pull request to ${head.slice(0, 8)}; it goes through Review again.` }));
      return;
    }
    if (input.parentTaskId) void getExternalWorkflowHandle(input.parentTaskId).signal(pullRequestNoticeSignal,
      { childTaskId: taskId, kind: 'update-refused', text: `${head.slice(0, 8)} arrived while it was ${stage === 'merge' ? 'landing' : stage}.` }).catch(() => undefined);
  });
  setHandler(setTargetUpdate, (b) => {
    // Back-compat shim over the same window as updateParams({ target }), but
    // keeps the legacy boolean contract (returns false rather than rejecting).
    if (!paramEditable('target')) return false;
    target = b;
    return true;
  });
  setHandler(updateParamsUpdate, (patch) => applyParamPatch(patch), { validator: validateParamPatch });
  setHandler(
    updateAuthorizationUpdate,
    (next) => {
      // Later turns re-read `liveInput` at turn start (runAgentTurn mints the token
      // from `task.grant`/`grantPrincipal`), so this lands at the next turn any role
      // runs — exactly like the model/effort retune above.
      liveInput.grant = next.grant;
      liveInput.grantPrincipal = next.grantPrincipal;
      liveInput.authorizationProfile = next.authorizationProfile;
      return { applied: true };
    },
    {
      validator: (_next) => {
        if (cancelled || pointOfNoReturnPassed)
          throw ApplicationFailure.nonRetryable(
            `authorization can't be changed now — the task is ${cancelled ? 'cancelled' : 'past the point of no return'}`,
            'AuthorizationLocked',
          );
      },
    },
  );
  setHandler(
    changeWorkflowUpdate,
    async (workflow) => {
      const nextGoalMode = workflow === 'goal';
      if (nextGoalMode === goalMode) return { workflow };
      goalMode = nextGoalMode;
      liveInput.goalMode = goalMode;
      liveInput.workflow = workflow;
      if (goalMode) {
        // This both redirects an in-flight Do turn (the adapter polls follow-ups)
        // and wakes a Software Dev task already waiting at Review. In the latter
        // case the workflow returns to Do instead of auto-approving potentially
        // partial work that pre-dated the mode switch.
        whenLoaded(() => msgs.push({
          id: `mode-${msgs.length}`,
          role: 'user',
          text: 'Workflow switched to Goal. Continue autonomously until the entire task is complete; do not stop after partial progress.',
          ts: Date.now(),
        }));
        if (responsiveHumanHold && humanPauseActive)
          humanPauseWake = { kind: 'workflowChange', role: 'do' };
      }
      await publish();
      return { workflow };
    },
    {
      validator: (workflow) => {
        if (workflow !== 'software-dev' && workflow !== 'goal')
          throw ApplicationFailure.nonRetryable(`unsupported workflow mode "${workflow}"`, 'WorkflowModeInvalid');
        if (workflow === (goalMode ? 'goal' : 'software-dev')) return;
        if (
          !modeSwitching ||
          confirmed ||
          cancelled ||
          pointOfNoReturnPassed ||
          (stage !== 'setup' && stage !== 'do' && stage !== 'review')
        )
          throw ApplicationFailure.nonRetryable(
            'the workflow can only switch between Software Dev and Goal before Review begins',
            'WorkflowModeLocked',
          );
      },
    },
  );

  // ── Resolve wrapper (SPEC §5.2) ──
  async function withResolve<T>(stageName: string, fn: () => Promise<T>, manual?: {
    action: 'openPr' | 'confirm';
    finish: () => Promise<T>;
  }, options: { messageReturnsToDo?: boolean; continuesWhileWaiting?: boolean } = {}): Promise<T> {
    // Usually identical to stageName, except the Confirm agent runs inside the
    // public Review stage. Preserve the actual UI stage for a later human retry.
    const resumeStage = stage;
    let lastError = '';
    // What the last failure says about who can fix it (v1.27 routing).
    let cause: FailureCause = 'task';
    for (;;) {
      let attempt = 0;
      let infraRetries = 0;
      let capacityWaited = 0;
      let capacityRounds = 0;
      /** When this stage first met a full limit: its day of waiting is wall-clock time. */
      let capacitySince: number | undefined;
      // The run continued as new from this wait: it goes on with its day.
      if (options.continuesWhileWaiting && capacityWaitCarry) {
        ({ since: capacitySince, rounds: capacityRounds } = capacityWaitCarry);
        capacityWaitCarry = undefined;
      }
      let freshContext = false;
      // Waits for an unavailable model provider (PROVIDER_WAIT_MS), and how long they took.
      let providerRetries = 0;
      let providerSince: number | undefined;
      // Waits for a task's world to move to the bigger computer its full disk needs.
      let diskMoves = 0;
      for (; attempt <= MAX_RESOLVE_ATTEMPTS; attempt++) {
        limitReportedToCoordinator = false;
        taskScopedLimitAccount = undefined;
        const tried = Date.now();
        try {
          return await fn();
        } catch (err) {
          if (cancelled || halted() || isCancellation(err)) throw err; // mid-turn cancel or stop: don't resolve/retry
          // The model provider was unavailable (task #1250: an OpenRouter 502 sat
          // 21 h waiting for a person). No agent can fix that and the harness has
          // retried the request already: wait 1, 5, 15, 30 minutes (±20%), each
          // time continuing the session where it stopped (the activity's
          // stopped-turn record), then ask a person. The wait shows quietly as
          // "Provider unavailable"; a Retry, a cancel or a message for the agent
          // ends it at once. A retry that worked a while before failing again
          // shows the provider came back: the next outage starts over.
          const outage = providerOutage(err);
          if (outage && patched(PROVIDER_OUTAGE_WAITS)) {
            const minute = (input.waitMinuteMs ?? 60_000) / 60_000;
            if (providerRetries && Date.now() - tried >= PROVIDER_RECOVERED_MS * minute) { providerRetries = 0; providerSince = undefined; }
            providerSince ??= tried;
            if (providerRetries < PROVIDER_WAIT_MS.length) {
              const wait = jitteredWait(PROVIDER_WAIT_MS[providerRetries++]! * minute, Math.random);
              attempt--; // waiting out a provider is not a resolve attempt
              const resume = { status, waitingFor };
              const heard = msgs.length;
              status = 'waiting';
              waitingFor = { kind: 'retry', summary: PROVIDER_UNAVAILABLE, until: Date.now() + wait,
                detail: `${outage.reason || innermostMessage(err)} (retry ${providerRetries} of ${PROVIDER_WAIT_MS.length})` };
              retryRequested = false;
              await publish();
              await condition(() => cancelled || retryRequested || halted() || mainUnreadSince(heard), wait);
              ({ status, waitingFor } = resume);
              if (cancelled || halted()) throw new Cancelled();
              retryRequested = false;
              await publishRetried();
              continue;
            }
            cause = 'infrastructure';
            lastError = providerOutageGiveUp(outage.reason, Date.now() - providerSince);
            error = lastError;
            break; // → a person, with Retry; Resolve can't reach a provider
          }
          // This new failure type has no historical command sequence. A safety
          // decision is task-local: never rotate accounts or ask Resolve to retry.
          if (failureHasType(err, 'agent-policy')) {
            cause = 'task';
            lastError = describeError(err);
            error = lastError;
            break;
          }
          // The model kept answering without doing anything (no-progress.ts,
          // task #1337; between tasks #1243 and #1250 also a provider that sent
          // nothing through a request and its retry, which since fails as a
          // provider outage and waits above): the task says so and waits for a
          // person's Retry, which continues the session.
          if (failureHasType(err, 'agent-stalled')) {
            cause = 'task';
            lastError = describeError(err);
            error = lastError;
            break;
          }
          // A full disk that tavya gave a bigger computer (the activity's
          // outgrewDisk, wiki features/computers § Out of disk): wait while the
          // world parks and the sweep moves it there (as an agent's pause(3)
          // does), then run the stage again on it, with no person. A world that
          // did not move in DISK_MOVE_WAITS waits is a person's to look at. The
          // type is new: no history holds it, so no patch marker is needed.
          if (failureHasType(err, 'world-disk-outgrown')) {
            if (diskMoves < DISK_MOVE_WAITS) {
              diskMoves++;
              attempt--; // moving to a bigger computer is not a resolve attempt
              const wait = DISK_MOVE_WAIT_MS * ((input.waitMinuteMs ?? 60_000) / 60_000);
              const resume = { status, waitingFor };
              status = 'waiting';
              waitingFor = { kind: 'retry', summary: MOVING_TO_BIGGER_COMPUTER, detail: innermostMessage(err), until: Date.now() + wait };
              retryRequested = false;
              await publish();
              await condition(() => cancelled || retryRequested || halted(), wait);
              ({ status, waitingFor } = resume);
              if (cancelled || halted()) throw new Cancelled();
              retryRequested = false;
              await publishRetried();
              continue;
            }
            cause = 'task';
            lastError = `Out of disk: ${innermostMessage(err)}, but its computer has not moved after ${DISK_MOVE_WAITS} tries. `
              + 'Retry tries again; Parameters → Computer chooses another.';
            error = lastError;
            outOfDisk = true;
            break;
          }
          // World setup failed the same way twice in a row, each time on a fresh
          // computer (src/world/setup-repeats.ts): a third would too. Stop for a
          // person with the activity's one plain line — no outage waits, no
          // Resolve turn (pramana #316: 18 setups of 30 minutes, 9 hours). A new
          // type: no history holds it, so no patch marker is needed.
          if (failureHasType(err, 'world-setup-repeated')) {
            cause = 'infrastructure';
            lastError = innermostMessage(err);
            error = lastError;
            break;
          }
          // A full disk is the computer's, not the code's: no Resolve turn and no
          // blind retry, which would only fail again. Like a policy rejection this
          // type has no historical command sequence, so no patch marker is needed.
          if (failureHasType(err, 'world-disk-full')) {
            cause = 'task';
            lastError = describeError(err);
            error = lastError;
            outOfDisk = true;
            break;
          }
          // A Do session the provider refuses (larger than the model's context or
          // than it accepts, or holding content it cannot read: isUnsendableSession)
          // fails the same way on every retry and follow-up (legibench3#18). The
          // turn activity itself renews any refused session at once, handing it
          // less each time down to the newest message alone (wiki
          // features/long-running § A conversation never outgrows the model), so
          // this is reached only when even that was refused. Run the stage once
          // more on a fresh session, as after a login change; refused again, the
          // model cannot take this task's newest message: no Resolve turn, and the
          // person is told the one thing that helps.
          if (failureHasType(err, 'agent-context') && stageName === 'do'
            && patched('software-dev-context-overflow-fresh-session-v1')) {
            if (!freshContext && session) {
              freshContext = true;
              session = undefined;
              sessionHome = undefined;
              // The new session is told why, or it repeats what overflowed the last.
              freshSessionCause = describeError(err);
              attempt--;
              continue;
            }
            cause = 'task';
            lastError = `${describeError(err)} — tavya started fresh, shortened sessions down to the newest message alone, and this model refused each: choose a model with a larger context window`;
            error = lastError;
            break;
          }
          // Repository/App permission changes are genuine human decisions. A
          // Resolve agent cannot grant them and retrying the same Git push only
          // repeats GitHub's rejection. New histories therefore park directly
          // with the activity's actionable settings/approval links. The patch
          // marker preserves command order for executions that already handled
          // this failure through the historical Resolve path.
          if (failureHasType(err, 'github-workflows-permission')
            && patched('software-dev-human-github-workflow-permission-v1')) {
            cause = 'project';
            lastError = describeError(err);
            error = lastError;
            break;
          }
          // A credential wall (all logins/keys need a human) won't fix on retry —
          // escalate straight to a human (#5).
          if (err instanceof CredentialDenied) {
            cause = 'organization';
            lastError = describeError(err);
            error = lastError;
            break;
          }
          // Infrastructure died under the turn (stream cut, host slept, activity
          // timed out) — no agent can fix that, so don't burn a Resolve turn. The
          // activity already retried quickly with session resume; this handles an
          // outage that outlived those retries: park with backoff and re-run the
          // stage. Doesn't consume resolve attempts. A human Retry or a cancel
          // wakes the park early.
          // A provider limit that is full frees only as other tasks' machines
          // stop: wait for room, trying again every few minutes, for a day.
          // The day is wall-clock time since the first refusal. It used to add
          // up each round's planned wait, but a Retry (a person's, or the
          // compute waker's every 15–30 s) ends a round early: pramana's day
          // was spent in 16 hours, then waited out again as an outage below.
          const capacityLimit = input.capacityWaitLimitMs ?? CAPACITY_WAIT_LIMIT_MS;
          const capacityClock = isCapacityFailure(err) && patched(CAPACITY_WAIT_ENDS_IN_ASK);
          if (capacityClock) capacitySince ??= Date.now();
          const capacitySpent = capacityClock ? Date.now() - capacitySince! >= capacityLimit : capacityWaited >= capacityLimit;
          if (isCapacityFailure(err) && !capacitySpent && patched(STAGES_WAIT_FOR_CAPACITY)) {
            const rounds = patched(CAPACITY_WAITS_BACK_OFF) ? CAPACITY_BACKOFF_MS : CAPACITY_WAIT_MS;
            const wait = rounds[Math.min(capacityRounds++, rounds.length - 1)]!;
            capacityWaited += wait;
            attempt--; // waiting for room is not a resolve attempt
            const resume = { status, waitingFor };
            status = 'waiting';
            const detail = innermostMessage(err);
            // Spent managed compute credit waits the same way (src/world/managed-compute.ts).
            waitingFor = { kind: 'retry', summary: OUT_OF_CREDITS.test(detail) ? 'Out of credits' : 'Waiting for a machine', detail, until: Date.now() + wait };
            retryRequested = false;
            await publish();
            await condition(() => cancelled || retryRequested || halted(), wait);
            ({ status, waitingFor } = resume);
            if (cancelled || halted()) throw new Cancelled();
            retryRequested = false;
            // Between rounds a run grown long goes on in a new one, whose Do
            // turn is this wait's next round (CAPACITY_WAIT_CONTINUES).
            if (options.continuesWhileWaiting && capacitySince !== undefined)
              await continueFromCapacityWait({ since: capacitySince, rounds: capacityRounds });
            await publish();
            continue;
          }
          // The day is spent: ask at once, saying so. It used to fall through
          // to the outage waits below, five more over twenty minutes, and ask
          // as "infrastructure: … (still failing after 5 waits)", hiding the
          // day it had waited (pramana, 2026-11-09).
          if (capacityClock && capacitySpent) {
            cause = 'infrastructure';
            lastError = `${NO_MACHINE_FOR_A_DAY}: ${innermostMessage(err)}`;
            error = lastError;
            break;
          }
          if (isInfraFailure(err)) {
            if (infraRetries < INFRA_BACKOFF_MS.length) {
              const wait = INFRA_BACKOFF_MS[infraRetries++]!;
              attempt--; // an infra park is not a resolve attempt
              error = `infrastructure: ${describeError(err)} — retrying ${stageName} in ${Math.round(wait / 1000)}s (${infraRetries}/${INFRA_BACKOFF_MS.length})`;
              // Say plainly that nothing runs until the retry: a stage that read
              // "working" through 23 minutes of identical failures looked like it
              // would retry forever (legibench3#18). A waiting publication may
              // schedule world maintenance, so older histories keep `active`.
              const resumeStatus = status;
              const visibleWait = patched('software-dev-infra-retry-wait-v1');
              if (visibleWait) {
                status = 'waiting';
                waitingFor = { kind: 'retry', detail: `Retry ${infraRetries} of ${INFRA_BACKOFF_MS.length}`, until: Date.now() + wait };
              }
              await publish();
              await condition(() => cancelled || retryRequested || halted(), wait);
              if (visibleWait) { waitingFor = undefined; status = resumeStatus; }
              if (cancelled || halted()) throw new Cancelled();
              retryRequested = false;
              error = undefined;
              await publishRetried();
              continue;
            }
            cause = 'infrastructure';
            lastError = `infrastructure: ${describeError(err)} (still failing after ${INFRA_BACKOFF_MS.length} waits)`;
            error = lastError;
            break; // → escalate to a human; Resolve can't fix infrastructure
          }
          lastError = describeError(err);
          error = lastError;
          const providerLimit = limitFailureClassification(err);
          cause = failureCause({ stage: stageName, hardLimit: !!providerLimit?.hard,
            types: failureTypes(err) });
          const prevStage = stage;
          // v1 command order is recorded in existing histories: publish Resolve,
          // then invoke autoResolve. The improved no-flicker order belongs to the
          // distinct v1.1 Temporal type and must never rewrite v1 replay.
          let auto;
          if (behaviorVersion === '1.0.0' && input.resolveAgentEnabled !== false) {
            stage = 'resolve';
            await publish();
            auto = await core.autoResolve({ taskId, stage: stageName, error, ...(providerLimit ? { limit: providerLimit } : {}) });
          } else {
            auto = await core.autoResolve({ taskId, stage: stageName, error, ...(providerLimit ? { limit: providerLimit } : {}) });
            if (auto.resolved) {
              log.info('auto-resolve matched', { stage: stageName, action: auto.action, note: auto.note });
              error = undefined;
              // A limit reported against the leased credential re-leases through a
              // coordinator park lasting until that credential recovers: a wait for
              // quota or a sign-in, not a failed attempt (task 381 escalated after
              // two early quota retries).
              if (providerLimit && limitReportedToCoordinator && patched('software-dev-provider-limit-wait-v1')) attempt--;
              // The login refused this task and the host could not confirm it:
              // nothing shared changes (AD-7), but this task leaves that login
              // and runs the turn again at once on the next one (#1803).
              if (providerLimit?.taskScoped && providerLimit.hard && taskScopedLimitAccount
                && patched(TASK_SCOPED_REFUSAL_ROTATES)) {
                attempt--;
                refusedAccounts.set(taskScopedLimitAccount, refusalNeed(providerLimit));
                avoidedAccounts.set(taskScopedLimitAccount, Number.MAX_SAFE_INTEGER);
                continue;
              }
              // An unconfirmed limit from inside a sandbox parks nothing shared, so
              // this task waits for the reported reset itself (audit R-4). A person's
              // Retry or a cancel ends the wait early.
              if (providerLimit?.taskScoped && !providerLimit.hard && patched('software-dev-task-scoped-limit-wait-v1')) {
                attempt--;
                const until = resetAtFromHint(providerLimit.resetHint, providerLimit.window ?? '5h', Date.now());
                // This task avoids that login until then and asks for another at
                // once; it waits only when every login it may use is avoided
                // (funding-analysis#2 slept 59 h on one login's weekly reset).
                if (taskScopedLimitAccount && patched('software-dev-task-scoped-limit-avoid-v1')) {
                  avoidedAccounts.set(taskScopedLimitAccount, until);
                  continue;
                }
                const resumeStatus = status;
                status = 'waiting';
                waitingFor = { kind: 'account', ...(providerLimit.provider ? { provider: providerLimit.provider } : {}), earliestResetAt: until };
                await publish();
                await condition(() => cancelled || retryRequested || halted(), Math.max(1_000, until - Date.now()));
                if (cancelled) throw new Cancelled();
                if (halted()) { waitingFor = undefined; status = resumeStatus; throw new Cancelled(); }
                retryRequested = false;
                waitingFor = undefined;
                status = resumeStatus;
                await publishRetried();
              }
              continue;
            }
            // Scripted recovery missed. With the process-wide Resolve-agent flag
            // off, go directly to the existing parent/human escalation path.
            if (input.resolveAgentEnabled === false) break;
            stage = 'resolve';
            await publish();
          }
          if (!auto.resolved && world) {
            // The resolve agent is about to run — freeze `agent:resolve` (SPEC §5.5).
            consumed.add('agent:resolve');
            // Escalate to the Resolve agent with a context bundle, accumulating its
            // conversation into resolveMsgs so it's inspectable in the UI (SPEC §5.5).
            const rin: Message = {
              id: `r-in-${resolveMsgs.length}`,
              role: 'user',
              text: `Fix the ${stageName} failure. Error: ${error ?? ''}`,
              ts: Date.now(),
            };
            resolveMsgs.push(rin);
            let r;
            try {
              r = await leasedTurn('resolve', (
                accountConfigHome,
                accountApiKeyHandle,
                agentTurnId,
                accountCredentialKind,
                accountCredentialProvider,
                admission,
              ) =>
                agentTurns.runAgentTurn({
                  taskId,
                  role: 'resolve',
                  worldHandle: world as any,
                  // Include the resolve agent's full transcript so a human follow-up
                  // addressed to it (SPEC §5.6) reaches it on this turn.
                  ...turnMessages(resolveMsgs, 'resolve'),
                  task: liveInput,
                  bindings: { stage: stageName, error: error ?? '', transcript: lastOutputs(msgs), skills: '' },
                  accountConfigHome,
                  accountApiKeyHandle,
                  accountCredentialKind,
                  accountCredentialProvider,
                  ...(agentTurnId ? { agentTurnId } : {}),
                  ...admission,
                }),
              );
            } catch (resolveErr) {
              // An exception thrown while handling a catch is NOT caught by that
              // same catch. This missing boundary made a quota/error in the Resolve
              // agent escape withResolve and terminally fail the Temporal execution
              // (tasks #130/#133/#150). Resolution machinery exhausting itself is a
              // human escalation, never an unhandled workflow failure.
              lastError = `Resolve agent failed while handling the ${stageName} error: ${describeError(resolveErr)}`;
              error = lastError;
              break;
            }
            if (r.output?.trim()) resolveMsgs.push({ id: `r-out-${resolveMsgs.length}`, role: 'agent', text: r.output, ts: Date.now(),
              ...(r.finalActivity ? { sourceActivity: r.finalActivity } : {}) });
            // Consume the agent's structured verdict (SPEC §5.2, RESOLVE-PLAN §3.2)
            // instead of blindly retrying. This is the fix for "the resolve agent's
            // decision is ignored".
            const decision = r.resolution;
            if (decision) {
              const detail =
                decision.do === 'escalate' ? ` — ${decision.reason}` : decision.do === 'gotoStage' ? ` → ${decision.stage}` : '';
              resolveMsgs.push({ id: `r-dec-${resolveMsgs.length}`, role: 'system', text: `Resolve decision: ${decision.do}${detail}`, ts: Date.now() });
              log.info('resolve decision', { decision: decision.do });
              if (decision.do === 'escalate') {
                lastError = decision.reason || lastError;
                break; // agent gives up → escalate to a human now (don't burn retries)
              }
              if (decision.do !== 'resume' && decision.do !== 'retryStage') {
                // gotoStage / parkUntil need the stage-machine executor (a later phase);
                // until then escalate to a human rather than silently ignore the request.
                lastError = `Resolve agent requested "${decision.do}"${decision.do === 'gotoStage' ? ` → ${decision.stage}` : ''}, which isn't auto-applied yet — escalating to a human.`;
                break;
              }
              // resume / retryStage → fall through and re-run the originating stage.
            } else {
              log.info('resolve agent ran (no explicit decision)', { completed: r.completed });
            }
          }
          stage = prevStage as Stage;
          error = undefined; // clear for the retry display
          await publish();
        }
      }
      // Attempts exhausted → escalate. A child raises `blocked` to its parent (which
      // can retry/answer/cancel it); a top-level task escalates to a human. Either way
      // it stays resolvable — the v1 bug was a child blocking on a hidden human (§5.3).
      if (manual && world && patched('software-dev-manual-error-proposal-v1')) {
        const preserved = await core.buildReview(world as any, base).catch(() => undefined);
        if (preserved?.changedFiles.length) {
          reviewInfo = withChangedFiles(reviewInfo, preserved);
          escalationAction = manual.action;
        }
      }
      manualEscalationRequested = false;
      stage = 'escalated';
      status = 'blocked';
      error = lastError;
      retryRequested = false;
      // From 1.27 a failure is not a stage: the view keeps the stage that failed
      // and asks whoever can fix its cause (domain/escalation.ts). A sub-task's
      // parent still hears every failure first; it can escalate further.
      escalatedFrom = multiAgent ? resumeStage : undefined;
      if (managedByParent) {
        waitingFor = { kind: 'parent' };
        await notifyParent('blocked', lastError);
      } else if (multiAgent) {
        waitingFor = { kind: 'human', reason: 'error', audience: failureAudience(cause), detail: lastError };
      } else if (escalationAction) {
        waitingFor = { kind: 'human', audience: ['@creator'] };
      }
      // Escalation keeps Retry and follow-up alongside any manual action, so a
      // follow-up MUST wake this park too. It used to sit invisibly in `msgs` until
      // someone separately clicked Retry — while the parent path already got this
      // right (a `comment` response sets `retryRequested`). Snapshot the transcript
      // length before parking and treat a new message as the retry it plainly is:
      // the resumed stage re-runs with the follow-up already in the conversation.
      const seenAtEscalation = msgs.length;
      // A permanent co-ordinator retries on its own, waiting longer each time
      // it fails in a row (wiki features/coordinator); each failure is a critical ask.
      const retryAt = permanentCoordinator
        ? Date.now() + coordinatorRetryMinutes(++coordinatorFailures) * (input.waitMinuteMs ?? 60_000) : undefined;
      if (retryAt !== undefined && waitingFor) waitingFor = { ...waitingFor, until: retryAt };
      await publish();
      for (;;) {
        const woke = await waitServing(() =>
          retryRequested || cancelled || manualEscalationRequested || halted()
          || (followUpWakesEscalation && mainUnreadSince(seenAtEscalation)),
        retryAt === undefined ? undefined : Math.max(0, retryAt - Date.now()));
        if (!woke) retryRequested = true;
        if (!manualEscalationRequested || cancelled || !manual) break;
        manualEscalationRequested = false;
        try {
          const result = await manual.finish();
          escalationAction = undefined;
          waitingFor = undefined;
          escalatedFrom = undefined;
          stage = resumeStage;
          status = 'active';
          error = undefined;
          return result;
        } catch (err) {
          if (cancelled || isCancellation(err)) throw err;
          error = `Manual recovery failed: ${describeError(err)}`;
          await publish();
        }
      }
      escalationAction = undefined;
      waitingFor = undefined;
      escalatedFrom = undefined;
      outOfDisk = false;
      if (cancelled) throw new Cancelled();
      if (halted()) { stage = resumeStage; status = 'active'; error = undefined; throw new Cancelled(); }
      // A message for the agent, not a Retry: the agent reads it in Do.
      if (options.messageReturnsToDo && !retryRequested && mainUnreadSince(seenAtEscalation)
        && patched(PR_ESCALATION_MESSAGE_TO_DO)) {
        stage = 'do';
        status = 'active';
        error = undefined;
        throw new BackToDo();
      }
      // A human/parent retry resumes the stage that failed. Leaving this as
      // `escalated` made the live view claim the task was still escalated while
      // its replacement agent turn was already running (task #240). This is a
      // pure state correction before the existing next publish/activity, so it
      // does not insert a new Temporal command into historical workflow replay.
      stage = resumeStage;
      status = 'active';
      error = undefined;
      await publishRetried();
    }
  }

  /** A stage that runs again — after a person's Retry, or a wait it ends — shows
   * so at once. Without this the view kept the error (or the wait) until the
   * stage's next publication: pramana#39's Retry looked dead for the 2.5 minutes
   * its Hetzner world took to make, and was pressed again. */
  async function publishRetried(): Promise<void> {
    if (patched('software-dev-publish-retried-stage-v1')) await publish();
  }

  /** Opening the pull request, as `withResolve('pr', …)`; at its failure a
   * person's message for the agent ends it with `BACK_TO_DO` (PR_ESCALATION_MESSAGE_TO_DO). */
  async function openingPr<T>(fn: () => Promise<T>): Promise<T | typeof BACK_TO_DO> {
    try { return await withResolve('pr', fn, undefined, { messageReturnsToDo: true }); }
    catch (err) { if (err instanceof BackToDo) return BACK_TO_DO; throw err; }
  }

  /** Open PR's readiness check, which wakes a parked world. A provider can
   * refuse that wake for a while (pramana#56: the Hetzner project's CPU limit
   * was full, and the task failed). So the click shows at once as the
   * proposal being prepared (`announce`), and a world that cannot wake is
   * waited out like any stage's infrastructure, then escalated with Retry. */
  async function checkProposal(announce = true): ReturnType<coreActivities['checkProposal']> {
    if (!patched(OPEN_PR_WAITS_FOR_WORLD)) return core.checkProposal(world as any);
    if (announce) {
      stage = 'pr';
      status = 'active';
      waitingFor = undefined;
      await publish();
    }
    return withResolve('pr', () => core.checkProposal(world as any));
  }

  /** Run work that needs the task's world, waiting while its provider cannot
   * start it (an outage, a full account limit: pramana#79's Hetzner IP limit
   * escalated a publication at once). The wait shows why, and ends early on
   * Retry; {@link WORLD_WAIT_LIMIT_MS} after the first failure it goes to
   * the caller, which asks a person as before. */
  async function waitingForWorld<T>(work: () => Promise<T>): Promise<T> {
    if (!patched(RESOURCES_WAIT_FOR_WORLD)) return work();
    let waited = 0;
    let failingSince: number | undefined;
    for (let round = 0; ; round++) {
      try { return await work(); }
      catch (err) {
        if (cancelled || halted() || isCancellation(err) || !isInfraFailure(err)) throw err;
        failingSince ??= Date.now();
        // The waits alone, else (WORLD_WAIT_WALL_CLOCK) all the time since the first failure.
        if (Math.max(waited, patched(WORLD_WAIT_WALL_CLOCK) ? Date.now() - failingSince : 0) >= WORLD_WAIT_LIMIT_MS) throw err;
        const wait = WORLD_WAIT_MS[Math.min(round, WORLD_WAIT_MS.length - 1)]!;
        waited += wait;
        const resume = { status, waitingFor };
        status = 'waiting';
        waitingFor = { kind: 'retry', detail: innermostMessage(err), until: Date.now() + wait };
        retryRequested = false;
        await publish();
        await condition(() => cancelled || retryRequested || halted(), wait);
        ({ status, waitingFor } = resume);
        retryRequested = false;
        if (cancelled || halted()) throw new Cancelled();
        await publish();
      }
    }
  }

  /** May `session` (minted under `sessionHome`) be resumed under `home` now? Only
   *  if the homes match — provider sessions are login-bound (§2.5). Passthrough
   *  (no leased home) is tracked as '(profile)'. */
  const sessionMatchesHome = (home: string | undefined): boolean =>
    sessionHome === undefined || sessionHome === (home ?? '(profile)');

  /**
   * A lease's allow-list without the logins this task avoids (a limit only it
   * saw, until that login's reported reset). When every login it may use is
   * avoided, or there is no list to narrow, it waits for the earliest of those
   * resets (a Retry ends the wait and forgets them), then asks with the list as is.
   */
  async function avoiding(list: string[] | undefined, provider: string): Promise<string[] | undefined> {
    for (const [id, until] of avoidedAccounts) if (until <= Date.now()) avoidedAccounts.delete(id);
    if (!avoidedAccounts.size || (list && !list.length)) return list;
    const rest = list?.filter((id) => !avoidedAccounts.has(id));
    if (rest?.length) return rest;
    // Every allowed login refused this task: nothing recovers by itself, so a
    // person is asked, told which login needs what (TASK_SCOPED_REFUSAL_ROTATES).
    const refused = (list ?? [...avoidedAccounts.keys()]).filter((id) => refusedAccounts.has(id));
    if (refused.length && refused.length === (list ?? [...avoidedAccounts.keys()]).length)
      throw new CredentialDenied(`No usable ${provider} credential — every login this task may use refused it: `
        + refused.map((id) => `${credentialLabel(id)}: ${refusedAccounts.get(id)}`).join('; ')
        + '. Renew its plan or sign it in again in Settings → Agents, then Retry.');
    const until = Math.min(...(list ?? [...avoidedAccounts.keys()]).map((id) => avoidedAccounts.get(id) ?? Infinity));
    const resumeStatus = status;
    status = 'waiting';
    waitingFor = { kind: 'account', provider, earliestResetAt: until };
    await publish();
    await condition(() => cancelled || retryRequested || halted(), Math.max(1_000, until - Date.now()));
    waitingFor = undefined;
    status = resumeStatus;
    if (cancelled || halted()) throw new Cancelled();
    retryRequested = false;
    for (const [id, at] of avoidedAccounts) if (at <= Date.now()) avoidedAccounts.delete(id);
    return list;
  }

  /**
   * Lease a connected login for one turn (SPEC §6.2), then return it. Leases only
   * an account of the turn's provider (claude logins for claude agents, codex for
   * codex). Activates only when the account pool is non-empty — otherwise the turn
   * runs with the profile's own home (zero behavior change). While parked for a
   * grant the task shows "waiting for a login" (that IS "waiting for quota refresh"
   * when the pool is exhausted). If the leased turn fails on a usage/session limit,
   * the leased account is reported exhausted so the coordinator marks it unavailable
   * and arms a refresh timer, then the error is rethrown so withResolve re-leases a
   * different available login — or parks until one refreshes.
   */
  async function leasedTurn<T>(
    role: AgentRole,
    fn: (
      accountConfigHome?: string,
      accountApiKeyHandle?: string,
      agentTurnId?: string,
      accountCredentialKind?: CredentialKind,
      accountCredentialProvider?: string,
      admission?: { agentAdmissionManaged: true; agentSlotGranted?: true },
    ) => Promise<T>,
    line?: AgentLine,
  ): Promise<T> {
    const compactStart = patched('software-dev-compact-turn-start-v1');
    // A concurrent agent's line waits on its own chip, and only its own stop
    // ends it; the main line shows its waits as the task's, as before.
    // A line runs with its own agent's spec (`agents.agent`), not the shared input's.
    const turnTask = line?.task ?? liveInput;
    const stopRequested = (): boolean => line ? !!line.stop : halted();
    const showWait = (view: TaskView['waitingFor']): void => { if (line) line.wait = view; else waitingFor = view; };
    /** v1.1 publishes the host-admission state before scheduling the turn. The
     * activity changes it to `running` only after it actually acquires a slot. */
    const admittedTurn = async (
      turnId: string,
      provider: 'claude' | 'codex' | 'opencode' | 'kimi' | 'grok' | 'mock' | undefined,
      resumeStatus: TaskView['status'],
      home?: string,
      key?: string,
      credentialKind?: CredentialKind,
      credentialProvider?: string,
    ): Promise<T> => {
      if (line) {
        line.turn = { turnId, state: 'waiting-slot', ...(provider ? { provider } : {}) };
        line.wait = { kind: 'agentSlot', provider, detail: 'Starting agent' };
      } else if (liveAgentStates) {
        agentTurnResumeStatus = resumeStatus === 'waiting' ? 'active' : resumeStatus;
        agentTurn = { turnId, role, provider, state: 'waiting-slot' };
        status = 'waiting';
        waitingFor = {
          kind: 'agentSlot',
          provider,
          detail: durableAgentAdmission ? 'Starting agent' : 'Waiting for host capacity to run the agent',
        };
        if (!compactStart) await publish();
      }
      let slotHeld = false;
      let slotRequested = false;
      let agentQueueIdentity: string | undefined;
      const runTurn = (): Promise<T> => fn(
        home,
        key,
        liveAgentStates ? turnId : undefined,
        credentialKind,
        credentialProvider,
        durableAgentAdmission
          ? {
              agentAdmissionManaged: true,
              ...(slotHeld ? { agentSlotGranted: true } : {}),
            }
          : undefined,
      );
      const admitted = async (): Promise<T> => {
        if (durableAgentAdmission) {
          if (!world) throw new Error('agent world is not ready');
          const usesHostCapacity = await core.agentUsesHostCapacity({
            role,
            task: turnTask,
            worldHandle: world as any,
            accountConfigHome: home,
            accountApiKeyHandle: key,
            accountCredentialKind: credentialKind,
            accountCredentialProvider: credentialProvider,
          });
          if (usesHostCapacity) {
            slotRequested = true;
            let admission;
            for (;;) {
              admission = await coordinator.requestAgentSlot({
                taskId,
                turnId,
                role,
                provider,
                title: input.title,
                projectId: input.projectId,
              });
              agentQueueIdentity = admission.queueId;
              if (!admission.blocked) break;
              showWait({ kind: 'agentSlot', provider, detail: admission.detail });
              await publish();
              await condition(() => cancelled || stopRequested(), '30 seconds');
              if (cancelled || stopRequested()) throw new Cancelled();
            }
            slotHeld = admission.granted || agentSlotGrants.delete(turnId);
            if (!slotHeld) {
              showWait({
                kind: 'agentSlot',
                provider,
                detail: admission.detail ?? 'Waiting for host capacity to start agent',
              });
              await publish();
              await condition(() => agentSlotGrants.has(turnId) || cancelled || stopRequested());
              slotHeld = agentSlotGrants.delete(turnId);
            }
            if ((cancelled || stopRequested()) && !slotHeld) throw new Cancelled();
            showWait({ kind: 'agentSlot', provider, detail: 'Starting agent' });
            if (!compactStart) await publish();
          }
        }
        if (patched('agent-turn-cancel-before-start-v1') && (cancelled || stopRequested())) throw new Cancelled();
        if (compactStart && liveAgentStates) {
          showWait({ kind: 'agentSlot', provider, detail: 'Starting agent' });
          await publish();
          // A cancel delivered while that view was being published must still
          // stop the turn before it starts (WF-11).
          if (cancelled || stopRequested()) throw new Cancelled();
        }
        // The checkout is the main line's while its turn runs: no agent's
        // work lands in it meanwhile, and its turn waits for a landing that
        // already started (concurrent agents).
        if (concurrentAgents && !line) {
          const speaker = role === 'do' ? MAIN_AGENT : role;
          const roots = world ? worldRepos(world as WorldHandle).map((repo) => repo.root) : [];
          mainLineTurns++;
          try {
            await condition(() => landingNow === undefined || cancelled);
            if (cancelled) throw new Cancelled();
            notePeer(speaker, true, roots);
            return await runTurn();
          } finally {
            mainLineTurns--;
            notePeer(speaker, false, roots);
          }
        }
        return await runTurn();
      };
      try {
        return await (line ? lineCancellable(line, admitted) : runCancellable(admitted));
      } finally {
        agentSlotGrants.delete(turnId);
        if (durableAgentAdmission && slotRequested) {
          if (slotHeld) await coordinator.releaseAgentSlot(taskId, turnId, agentQueueIdentity).catch(() => undefined);
          else await coordinator.cancelAgentSlot(taskId, turnId, agentQueueIdentity).catch(() => undefined);
        }
        if (line) {
          line.turn = undefined;
          line.wait = undefined;
          await publish();
        } else if (liveAgentStates && agentTurn?.turnId === turnId) {
          agentTurn = undefined;
          waitingFor = undefined;
          if (status === 'waiting') status = agentTurnResumeStatus;
          await publish();
        }
      }
    };

    const prepared = compactStart
      ? await turnPreparation.prepareAgentTurn({ taskId, role, task: turnTask }) : undefined;
    if (prepared) accountPool = prepared.accountPool;
    else if (patched('agent-turn-account-pool-refresh-v1')) accountPool = await coordinator.accountPoolSize();
    // v1 took this exact zero-activity passthrough. v1.1 still exposes host-slot
    // admission even when there is no configured account pool.
    if (accountPool <= 0) {
      if (!liveAgentStates) return await runCancellable(() => fn(undefined, undefined));
      return await admittedTurn(agentTurnId(taskId, turnSeq++), undefined, status);
    }
    const prov = compactStart ? prepared?.provider
      : await core.resolveProvider({ role, task: turnTask }).catch(() => undefined);
    const credentialProvider = typeof prov === 'string' && prov ? prov : undefined;
    if (!credentialProvider) {
      if (!liveAgentStates) return await runCancellable(() => fn(undefined, undefined));
      return await admittedTurn(agentTurnId(taskId, turnSeq++), undefined, status);
    }
    const displayProvider =
      credentialProvider === 'claude' || credentialProvider === 'codex' || credentialProvider === 'opencode'
      || credentialProvider === 'kimi' || credentialProvider === 'grok' || credentialProvider === 'mock'
        ? credentialProvider
        : undefined;
    // Credential-policy allow-list for real providers (precedence + enable/disable,
    // resolved global→project→task); mock uses the coordinator's provider fallback.
    const resolveAllowed = async () => credentialProvider !== 'mock'
      ? await core.resolveCredentialOrder({ taskId, projectId: input.projectId, provider: credentialProvider, role, task: turnTask }).catch(() => undefined)
      : undefined;
    // Histories recorded before credential re-listing resolved the first allow-list
    // BEFORE this turn's id; later ones resolve it after. Only the run's first
    // `agent-turn-run-identity-v1` marker is a command, so only it can tell them
    // apart: replay reports the marker unknown here exactly when the history
    // recorded it after that resolution, or not at all (both resolved first then).
    // Live executions take the current order.
    const resolvedFirst = !compactStart && !patched('agent-turn-run-identity-v1');
    const firstAllowed = resolvedFirst ? await resolveAllowed() : undefined;
    const turnId = agentTurnId(taskId, turnSeq++);
    let priorStatus = status;
    let requests = 0;
    let grant: AccountGrant | undefined;
    // The coordinator hands a parked request back when credentials change under
    // it (a new login, a policy edit); resolve the allow-list again and re-ask.
    for (;;) {
      // The first ask may use a list resolved above (by a compact start, with the
      // provider); a re-ask must not reuse that stale list.
      const allowed = await avoiding(requests === 0 && compactStart ? prepared?.allowed
        : requests === 0 && resolvedFirst ? firstAllowed
        : await resolveAllowed(), credentialProvider);
      const lease = await coordinator.leaseAccount(taskId, turnId, credentialProvider, allowed);
      if (requests++ === 0) priorStatus = status;
      if (!line) status = 'waiting';
      // The existing publication command is retained for replay. New activity
      // results say whether the request really parked; old recorded void results
      // keep the historical account-wait state.
      showWait(lease?.waiting === false
        ? { kind: 'agentSlot', provider: displayProvider, detail: 'Starting agent' }
        : { kind: 'account', provider: credentialProvider,
            ...(lease?.earliestResetAt !== undefined ? { earliestResetAt: lease.earliestResetAt } : {}),
            ...(lease?.detail ? { detail: lease.detail } : {}) });
      if (!compactStart || lease?.waiting !== false) await publish();
      if (liveAgentStates) {
        // The coordinator owns refresh timers and signals every grant. An arbitrary
        // workflow-side timeout used to fall through with no grant and accidentally
        // run on the profile credential, bypassing the exhausted account policy.
        await condition(() => accountGrants.has(turnId) || cancelled || stopRequested());
      } else {
        // Immutable v1 command history: extant executions recorded this timer.
        await condition(() => accountGrants.has(turnId) || cancelled, '6 hours');
      }
      grant = accountGrants.get(turnId);
      accountGrants.delete(turnId);
      if (grant?.accountId !== RELIST_ACCOUNT_GRANT || cancelled || stopRequested()) break;
    }
    // A stopped agent gives up its place in the credential queue, as a cancel does.
    const stopped = cancelled || stopRequested();
    if (liveAgentStates && stopped && !grant) await coordinator.cancelAccount(taskId, turnId).catch(() => undefined);
    if (line) {
      if (stopped || grant?.accountId === '(denied)') { line.wait = undefined; await publish(); }
    } else if (!liveAgentStates) {
      // Preserve v1's in-memory transition. It intentionally did not publish here;
      // changing that command sequence would break every extant v1 history.
      waitingFor = undefined;
      if (status === 'waiting') status = priorStatus === 'waiting' ? 'active' : priorStatus;
    } else if (stopped || grant?.accountId === '(denied)') {
      // No model turn follows these paths, so explicitly clear the account wait.
      waitingFor = undefined;
      if (status === 'waiting') status = priorStatus === 'waiting' ? 'active' : priorStatus;
      await publish();
    }
    if (liveAgentStates && stopped) {
      if (grant && grant.accountId !== '(passthrough)' && grant.accountId !== '(denied)'
        && grant.accountId !== RELIST_ACCOUNT_GRANT && patched('software-dev-return-cancelled-grant-v1'))
        await coordinator.returnAccount(grant.accountId, { taskId, turnId }).catch(() => undefined);
      throw new Cancelled();
    }
    // A coordinator replaying pre-credential-wait history denies a turn whose every
    // allowed credential needs human action (#5): escalate rather than run/park.
    // Current coordinators park that request until a credential recovers.
    if (grant?.accountId === '(denied)') {
      if (cancelled) throw new Cancelled();
      throw new CredentialDenied(`No usable ${credentialProvider} credential — every allowed login/key needs attention: top it up, sign in again, or switch it back on in Settings → Agents.`);
    }
    const passthrough = !grant || grant.accountId === '(passthrough)';
    const leasedHome = passthrough ? undefined : grant?.configHome;
    const leasedKey = passthrough ? undefined : grant?.apiKeyHandle;
    const leasedKind = passthrough ? undefined : grant?.credentialKind;
    const leasedProvider = passthrough ? undefined : grant?.credentialProvider;
    try {
      // This publish happens immediately after the lease grant and replaces the
      // stale account-wait view with the distinct host-slot state.
      return await admittedTurn(turnId, displayProvider, priorStatus, leasedHome, leasedKey, leasedKind, leasedProvider);
    } catch (err) {
      // Limit failure → update the coordinator so it re-leases the next allowed
      // credential: a transient window arms a refresh timer; a HARD billing/auth
      // failure is flagged needs-attention (won't self-refresh → a human must act).
      if (grant && !passthrough && !cancelled && !isCancellation(err)) {
        const cls = limitFailureClassification(err);
        // A sandbox's unconfirmed report never changes the shared login (AD-7);
        // withResolve makes this task wait instead.
        if (cls?.taskScoped) {
          // Nothing to report; this task avoids the login (withResolve).
          taskScopedLimitAccount = grant.accountId;
        } else if (cls?.hard) {
          limitReportedToCoordinator = await coordinator.setAccountAvailability({
            accountId: grant.accountId,
            status: 'needs-attention',
            ...(cls.diagnostic ? { failure: {
              kind: cls.kind, provider: cls.provider, diagnostic: cls.diagnostic,
            } } : {}),
          }).then(() => true, () => false);
        } else if (cls?.limited) {
          // Must use the same version-selected proxy as `setAccountAvailability`
          // above: on the unbounded `coord` this retries forever, and the activity
          // is a raw `executeUpdate` that does not swallow its own errors — so a
          // coordinator that keeps rejecting freezes the task here with no route to
          // a human. `.catch()` cannot save it; an unlimited-retry activity never
          // rejects, it just never returns.
          limitReportedToCoordinator = await coordinator
            .reportAccountExhausted({
              accountId: grant.accountId,
              window: cls.window ?? '5h',
              resetHint: cls.resetHint,
              note: cls.note,
              ...(cls.diagnostic ? { failure: {
                kind: cls.kind, provider: cls.provider, diagnostic: cls.diagnostic,
              } } : {}),
            })
            .then(() => true, () => false);
        }
      }
      throw err;
    } finally {
      // returnAccount runs in the parent (uncancelled) scope so the lease is freed.
      // Naming the lease matters: without it the coordinator drops the OLDEST record
      // for the credential, which may belong to another live task, and its dead-lease
      // sweep then over-releases (see coordinators/account.ts).
      //
      // VERSIONED, like every other change here: the identity is a new ARGUMENT, and
      // an activity's input is recorded with its ScheduleActivityTask command. Left
      // ungated it also altered older pins at runtime — the coordinator can only
      // match an identified return against a record carrying the same identity, so
      // on an older execution the return found nothing and quietly released nothing,
      // holding the login's capacity and stalling whatever asked for it next. That
      // showed up as ~20% flakiness in the parent/child cancellation test on 1.6.0.
      if (grant && !passthrough) {
        await (identifiedAccountReturns
          ? coordinator.returnAccount(grant.accountId, { taskId, turnId })
          : coordinator.returnAccount(grant.accountId)).catch(() => undefined);
      }
    }
  }

  // Run one agent turn in a cancellable scope; a cancel signal aborts it at once.
  async function runCancellable<T>(fn: () => Promise<T>): Promise<T> {
    const scope = new CancellationScope({ cancellable: true });
    activeTurn = scope;
    try {
      return await scope.run(async () => {
        if (patched('agent-turn-cancel-before-start-v1') && (cancelled || halted())) throw new Cancelled();
        return await fn();
      });
    } finally {
      activeTurn = undefined;
    }
  }

  /** A concurrent agent's turn in its own cancellable scope: its own Stop
   * ends only it; the task's cancel ends every line (`watchLines`). */
  async function lineCancellable<T>(line: AgentLine, fn: () => Promise<T>): Promise<T> {
    const scope = new CancellationScope({ cancellable: true });
    line.scope = scope;
    try {
      return await scope.run(async () => {
        if (cancelled || line.stop) throw new Cancelled();
        return await fn();
      });
    } finally {
      line.scope = undefined;
    }
  }

  // ── The task's own command (v1.29) ──
  /**
   * Do runs code instead of the agent (wiki features/events-and-automations):
   * the command runs as a durable job in the world with the
   * agent's authority (`startTaskCommand`). Exit 0 continues exactly like an
   * agent that called open_pr — its changes are committed and reviewed, and with
   * none its Review confirms itself. A failure ends the task, or hands it to
   * the agent with the output when the task says so.
   */
  async function commandTurn(): Promise<AgentTurnResult & { stopped?: true; commandFailed?: string }> {
    commandRan = true;
    const handle = world as unknown as WorldHandle;
    const command = taskCommand!;
    const runKey = workflowInfo().runId;
    const { jobId } = await core.startTaskCommand({ taskId, worldHandle: handle, task: liveInput, command, runKey });
    status = 'active';
    waitingFor = { kind: 'job', detail: 'Running the task command', summary: 'Task command', jobs: [jobId] };
    await publish();
    let result: { state: 'running' | 'exited' | 'lost'; exitCode?: number; tail: string } = { state: 'running', tail: '' };
    while (result.state === 'running' && !cancelled) {
      const scope = new CancellationScope();
      let settled = false;
      let failure: unknown;
      const watching = scope.run(() => commandWatch.awaitJobs(handle, [jobId], Date.now() + 24 * 3600_000))
        .catch((error) => { if (!isCancellation(error)) failure = error; })
        .finally(() => { settled = true; });
      await condition(() => settled || cancelled);
      if (!settled) { scope.cancel(); await watching; break; }
      if (failure) throw failure;
      result = await core.taskCommandResult({ taskId, worldHandle: handle, runKey });
    }
    waitingFor = undefined;
    if (cancelled) return { completed: false, providerCompleted: false, output: '' };
    const outcome = result.state === 'exited' ? `exited ${result.exitCode}` : 'stopped without an exit code';
    msgs.push({ id: `command-${msgs.length}`, role: 'system', text: `\`${command}\` ${outcome}${result.tail ? `\n\n${result.tail}` : ''}`, ts: Date.now() });
    if (result.state === 'exited' && result.exitCode === 0) {
      // The output is a record for people; an agent called in later reads it there.
      seen = msgs.length;
      await core.commitWork(handle, `${input.title}: ran the task command`.slice(0, 200));
      const review = await core.buildReview(handle, base);
      commandUnchanged = !review.changedFiles.length;
      if (explicitPrCycle) prRequested = true;
      return { completed: true, providerCompleted: true, output: '', openPrRequested: true };
    }
    if (liveInput.onCommandFailure === 'agent') {
      msgs.push({ id: `command-fix-${msgs.length}`, role: 'user', ts: Date.now(),
        text: `The task's command \`${command}\` ${outcome} (output above). Find and fix the cause, run the command again to check, then finish the task.` });
      return await doTurn();
    }
    return { completed: false, providerCompleted: false, output: '', commandFailed: `The command ${outcome}.` };
  }

  /** A failed command ends the task: there is no agent to repair it. */
  async function commandFailed(detail: string) {
    stage = 'done';
    status = 'failed';
    reviewInfo = { ...reviewInfo, summary: detail };
    await publish();
    if (world) {
      const remoteWorld = releaseWorldOnCompletion(world);
      await core.destroyWorld(world as unknown as WorldHandle);
      if (remoteWorld) {
        releasedWorld = world;
        world = undefined;
        await publish();
      }
    }
    return { stage };
  }

  // ── Do turn + sub-task hierarchy (SPEC §5.2/§5.3) ──
  /** Run one Do-agent turn (leased login, resolve-wrapped) and fold its result into
   *  the running conversation. Shared by the main loop and sub-task management. */
  /** Why Do's session was just replaced by a fresh one (agent-context): said
   *  to that fresh session's first turn. */
  let freshSessionCause: string | undefined;
  async function doTurn() {
    let doHome: string | undefined;
    // How many leading `msgs` were actually handed to the agent this turn. Captured
    // at activity-schedule time (the instant Temporal snapshots the args) — NOT after
    // the turn — so a follow-up that arrives WHILE the turn runs is not mistaken for
    // "already delivered". Advancing `seen` to `msgs.length` afterwards was the bug:
    // a mid-turn follow-up landed in `msgs` but got marked consumed, so it silently
    // never reached the agent (SPEC §5.6 — a queued follow-up must reach the agent).
    let deliveredNow = seen;
    const answeredFrom = seen;
    const ran = await stoppableTurn(MAIN_AGENT, () => withResolve('do', () =>
      leasedTurn('do', (
        accountConfigHome,
        accountApiKeyHandle,
        agentTurnId,
        accountCredentialKind,
        accountCredentialProvider,
        admission,
      ) => {
        doHome = accountConfigHome ?? '(profile)';
        // Resume only when the leased login matches the one that minted the session
        // (§2.5). When we do, the session already holds the first `seen` messages
        // (everything delivered on prior turns), so send only the delta after them —
        // a follow-up reaches the agent as a follow-up, not the whole conversation.
        // Another login's session is handed over with the home that made it: the
        // turn carries it to this login (a Claude transcript), else starts afresh.
        const matches = sessionMatchesHome(accountConfigHome);
        const carryFrom = !matches && session && sessionHome && patched('software-dev-carry-session-v1') ? sessionHome : undefined;
        const resume = matches || carryFrom ? session : undefined;
        deliveredNow = msgs.length; // everything queued up to this instant is delivered
        return agentTurns.runAgentTurn({
          taskId,
          role: 'do',
          ...(multiAgent ? { participant: MAIN_AGENT } : {}),
          worldHandle: world as any,
          ...turnMessages(msgs, 'do'),
          ...(concurrentAgents && peersOf(MAIN_AGENT) ? { peers: peersOf(MAIN_AGENT) } : {}),
          ...(concurrentAgents ? { concurrent: true } : {}),
          session: resume,
          ...(carryFrom ? { sessionHome: carryFrom } : {}),
          deliveredMessages: resume ? seen : 0,
          ...(freshSessionCause && !resume ? { freshSessionCause } : {}),
          task: liveInput,
          accountConfigHome,
          accountApiKeyHandle,
          accountCredentialKind,
          accountCredentialProvider,
          ...(agentTurnId ? { agentTurnId } : {}),
          ...admission,
        });
      }),
      explicitPrCycle && stage === 'do' ? {
        action: 'openPr',
        finish: async () => {
          const readiness = await core.checkProposal(world as any);
          if (!readiness.ready && !readiness.dirty)
            throw new Error(readiness.conflict ?? readiness.note ?? 'proposal validation failed');
          if (readiness.dirty) {
            const result = await core.commitWork(world as any, `Recover completed work: ${input.title}`);
            if (!result.committed) throw new Error('could not commit the preserved changes');
            const committed = await core.checkProposal(world as any);
            if (!committed.ready)
              throw new Error(committed.conflict ?? committed.dirty ?? committed.note ?? 'proposal validation failed');
          }
          return { completed: true, providerCompleted: true, output: '', openPrRequested: true };
        },
      } : undefined,
      { continuesWhileWaiting: true },
    ));
    // Stopped: nothing it did this turn is folded in; it waits for a message.
    if (!ran) {
      speakers = [];
      speakersReply = undefined;
      return { completed: false, providerCompleted: false, output: '', stopped: true } as AgentTurnResult & { stopped?: true };
    }
    const turn: AgentTurnResult & { stopped?: true } = ran.value;
    freshSessionCause = undefined;
    session = turn.session ?? session;
    sessionHome = doHome ?? sessionHome;
    // The turn reports how many `msgs` it actually delivered — the batch captured at
    // schedule PLUS any follow-ups it injected in-flight (SPEC §5.6). Fall back to the
    // schedule snapshot for adapters that don't inject. Clamp within the array in case
    // more follow-ups landed after the turn's final poll (they stay after the boundary
    // → delivered on the next turn, never dropped, never re-sent).
    const delivered = Math.min(Math.max(turn.delivered ?? deliveredNow, deliveredNow), msgs.length);
    // Insert the agent's reply right after exactly the messages it answered — BEFORE
    // any follow-up that arrived after the last poll. This keeps the transcript honest
    // and leaves that follow-up AFTER `seen`, so the NEXT turn delivers it.
    if (turn.output?.trim()) {
      const reply: Message = { id: `a${delivered}`, role: 'agent', text: turn.output, ts: Date.now(),
        ...(turn.finalActivity ? { sourceActivity: turn.finalActivity } : {}) };
      seen = placeReply(reply, delivered);
      // The people who spoke to the agent hear its answer. A sub-task's turn
      // ends with its parent, so it goes back to them now (#533); a top-level
      // question also asks them (`askOf`).
      speakers = multiAgent ? [...new Set(msgs.slice(answeredFrom, delivered)
        .filter((m) => m.role === 'user' && m.author?.startsWith('user:') && addressedTo(m, MAIN_AGENT))
        .map((m) => m.author!))] : [];
      speakersReply = speakers.length ? reply : undefined;
      if (managedByParent && speakers.length && patched(REPLY_TO_SPEAKERS)) {
        await deliverReply(reply, speakers, !goesOnAfter(turn) || !patched(SUBTASK_UNASKED_REPLY));
        speakersReply = undefined;
      }
    } else {
      seen = delivered;
      speakers = [];
      speakersReply = undefined;
    }
    if (turn.reviewInfo) {
      // A proposal-readiness/landing refusal resumes the SAME Do conversation.
      // A later turn may provide only a completion summary; do not erase useful
      // review affordances (caption/actions/links) from the proposal it repaired.
      // Fields the later turn actually supplies remain last-write-wins.
      reviewInfo = { ...reviewInfo, ...turn.reviewInfo };
    }
    // A branch the agent added with `create_branch` already exists in the world;
    // adopt the handle that now names it so the PR and merge stages see it. The
    // handle rides back on the turn RESULT, so this is journaled state, not a
    // second source of truth — and older pinned versions never set it, so their
    // replay is unaffected.
    if (multiPrEnabled && turn.worldHandle) world = turn.worldHandle as WorldHandleLike;
    if (explicitPrCycle && turn.openPrRequested) prRequested = true;
    return turn;
  }

  /** The judgment-bearing half of Merge: decide what belongs in the change,
   * commit it, integrate the target into the task branch, resolve conflicts and
   * test. The deterministic protected-target landing is deliberately separate. */
  async function mergeTurn(text: string) {
    const mergeIn: Message = {
      id: `m-in-${mergeMsgs.length}`,
      role: 'user',
      text,
      ts: Date.now(),
    };
    mergeMsgs.push(mergeIn);
    const mt = await leasedTurn('merge', (
      accountConfigHome,
      accountApiKeyHandle,
      agentTurnId,
      accountCredentialKind,
      accountCredentialProvider,
      admission,
    ) =>
      agentTurns.runAgentTurn({
        taskId,
        role: 'merge',
        worldHandle: world as any,
        // Feed the Merge agent its full transcript so a retry has the rejection
        // context and role-addressed human follow-ups are not lost.
        ...turnMessages(mergeMsgs, 'merge'),
        session: sessionMatchesHome(accountConfigHome) ? session : undefined,
        task: liveInput,
        bindings: { reviewInfo: reviewInfo?.summary ?? '' },
        accountConfigHome,
        accountApiKeyHandle,
        accountCredentialKind,
        accountCredentialProvider,
        ...(agentTurnId ? { agentTurnId } : {}),
        ...admission,
      }),
    ).catch((e) => {
      if (isCancellation(e)) throw e;
      log.warn('merge agent turn failed; proceeding to authoritative check', { e: String(e) });
      return undefined;
    });
    if (mt?.output?.trim()) {
      mergeMsgs.push({ id: `m-out-${mergeMsgs.length}`, role: 'agent', text: mt.output, ts: Date.now(),
        ...(mt.finalActivity ? { sourceActivity: mt.finalActivity } : {}) });
    }
    return mt;
  }

  /** Run one Confirm-agent turn at the Review gate (SPEC §5.2): it reviews the work and
   *  returns a structured verdict (confirm / revise / reject) — the same three moves a
   *  human makes. Leased + resolve-wrapped like every other role. Returns the verdict,
   *  or undefined if the agent turn failed or declined to decide (caller falls back to
   *  the human gate so nothing is silently auto-confirmed). */
  /**
   * A Review step whose reviewer is another task's agent, asked while that task
   * still works (ConfirmLayer.live) — as a parent reviews its sub-task: one
   * message in its conversation, and its respond_to_sub_task verdict. A person
   * may still decide (Confirm, a message to this task's agent). 'fork' when
   * that task does not work, or stops working before it answers.
   */
  async function liveReviewTurn(reviewerTaskId: string, role: string, epoch: number)
    : Promise<'confirm' | 'do' | 'cancelled' | 'restart' | { fork: string; reviewer: string; task: string }> {
    const handoff = patched(REVIEW_HANDOFF);
    const names = await (handoff ? coreChild.liveReviewer(reviewerTaskId, taskId, {}) : coreChild.liveReviewer(reviewerTaskId, taskId));
    if (!names.live) return { fork: 'is not working now', reviewer: names.reviewer, task: names.task };
    const askNumber = ++liveReviewAsks;
    const ask: Message = {
      // The run makes it unique: the reviewer drops an id it already holds,
      // and the counter restarts with every run of this task (REVIEW_HANDOFF).
      id: handoff ? `u-review-${taskId}-${workflowInfo().runId}-${askNumber}` : `u-review-${taskId}-${askNumber}`,
      role: 'user', author: `task:${taskId}`, authorLabel: names.task,
      to: [agentSelector(role)], ts: Date.now(),
      text: `${names.task} "${input.title}", which you created, is ready for your review.`
        + `${reviewInfo?.summary ? `\n\n${reviewInfo.summary}` : ''}\n\n`
        + `Review its work (get_task "${taskId}" shows its branch and changed files`
        // Its wiki edits are read as it has them, not as the reviewer's own task does.
        + `${patched('software-dev-review-ask-wiki-v1') ? `; read_memory and search_memory with task: "${taskId}" read its version of the project Memory` : ''}`
        // Its files, as it has them, without waking it; its branch, to build and test (wiki features/task-files).
        + `${patched('software-dev-review-ask-files-v1') ? `; read_task_file, list_task_files and search_task_files with task: "${taskId}" read its files, and import_task_branch("${taskId}") copies its branch into your world to build and test it` : ''}`
        + `), then answer with respond_to_sub_task `
        + `(child_task_id: "${taskId}"): "confirm" to approve it, "comment" with what to change, or "cancel" to abandon it.`,
    };
    try {
      await getExternalWorkflowHandle(reviewerTaskId).signal(followUpSignal, ask, role);
    } catch {
      return { fork: 'could not be asked', reviewer: names.reviewer, task: names.task };
    }
    liveReview = { taskId: reviewerTaskId };
    stepConfirmedByPerson = false;
    status = 'waiting';
    waitingFor = { kind: 'confirm', reviewerTask: reviewerTaskId, detail: `${names.reviewer} reviews it` };
    await publish();
    // A message to this task's own agent ends the Review, as at any Review step.
    const reviewAskedAt = msgs.length;
    const answered = () => !!liveReview?.decision || confirmed || cancelled || confirmEpoch !== epoch
      || mainUnreadSince(reviewAskedAt);
    let fork: string | undefined;
    const checkMs = input.liveReviewCheckMs ?? LIVE_REVIEW_CHECK_MS;
    // Since when it has been stopped on a failed turn: it reads the request
    // once retried, unless that takes longer than two checks (#1120).
    let blockedSince = 'blocked' in names && names.blocked ? Date.now() : undefined;
    while (!(await waitServing(answered, checkMs))) {
      const now = await (handoff ? coreChild.liveReviewer(reviewerTaskId, taskId, { askId: ask.id }) : coreChild.liveReviewer(reviewerTaskId, taskId));
      if (!now.live) { fork = 'stopped working before it answered'; break; }
      // Its conversation does not show the request: it will never answer it.
      if ('delivered' in now && now.delivered === false) { fork = "didn't get the request"; break; }
      if (!('blocked' in now && now.blocked)) blockedSince = undefined;
      else if (blockedSince === undefined) blockedSince = Date.now();
      else if (Date.now() - blockedSince >= LIVE_REVIEW_BLOCKED_CHECKS * checkMs) { fork = 'is stuck on a failed turn'; break; }
    }
    const decision = liveReview.decision;
    liveReview = undefined;
    waitingFor = undefined;
    status = 'active';
    if (cancelled) return 'cancelled';
    if (confirmEpoch !== epoch) return 'restart';
    if (decision) return liveDecision(decision, names.reviewer, reviewerTaskId);
    // A person approved this step themselves.
    if (confirmed) {
      confirmed = false;
      if (patched(PERSON_CONFIRMS_LIVE_REVIEW)) {
        const by = confirmedBy ?? 'A person';
        msgs.push({ id: `review-note-${msgs.length}`, role: 'system', to: [], ts: Date.now(), text: `Finished by ${by}.` });
        // Its request stands in its conversation: withdraw it. A later answer
        // is dropped (the Review no longer names it), never acted on twice.
        await getExternalWorkflowHandle(reviewerTaskId).signal(followUpSignal, {
          id: `${ask.id}-withdrawn`, role: 'user', author: `task:${taskId}`, authorLabel: names.task,
          to: [agentSelector(role)], ts: Date.now(),
          text: `${by} finished ${names.task} "${input.title}" themselves: it no longer needs your review, and needs no answer.`,
        } satisfies Message, role).catch(() => undefined);
      }
      return 'confirm';
    }
    if (fork) {
      if (!handoff) msgs.push({ id: `review-note-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
        text: `${names.reviewer} stopped working before it answered, so a fork of its agent reviews.` });
      return { fork, reviewer: names.reviewer, task: names.task };
    }
    return 'do';
  }

  /** Act on a live reviewer's decision (ConfirmLayer.live), as its own or
   * while a fork of it reviewed. */
  function liveDecision(decision: ParentResponse, reviewer: string, reviewerTaskId: string): 'confirm' | 'do' | 'cancelled' {
    const note = (text: string) => msgs.push({ id: `review-note-${msgs.length}`, role: 'system', to: [], ts: Date.now(), text });
    if (decision.action === 'confirm') { note(`${reviewer} approved it.`); return 'confirm'; }
    if (decision.action === 'cancel') {
      note(`${reviewer} cancelled it${decision.text ? `: ${decision.text}` : '.'}`);
      cancelled = true;
      return 'cancelled';
    }
    msgs.push({ id: `review-${msgs.length}`, role: 'user', author: `task:${reviewerTaskId}`, authorLabel: reviewer,
      ts: Date.now(), text: decision.text || 'Please revise the work.' });
    reviewedHeads = undefined;
    return 'do';
  }

  /**
   * A landing hold, first for the agent this task answers to (LANDING_HOLD_TO_AGENT).
   * `decided`: that agent decided, by the flags a person's answer sets —
   * `confirmed` (land again), `cancelled`, or its guidance in `msgs` (`revise`,
   * with `ciRepairRequested` on a CI hold). `rerouted`: it passed the hold on
   * to people (escalate), whose wait is now `waitingFor`. `people`: there is no
   * such agent, or it did not decide (`undecided`: its last report).
   */
  async function landingHoldByAgent(hold: { detail: string; summary?: string; ci?: boolean })
    : Promise<{ to: 'decided'; revise: boolean } | { to: 'rerouted' } | { to: 'people'; undecided?: string }> {
    const asked = msgs.length;
    // Guidance for this task's agent (its answer, or a person's message) is
    // an answer too.
    const flagged = () => confirmed || retryRequested || cancelled || ciRepairRequested;
    const decided = () => flagged() || mainUnreadSince(asked);
    const rerouted = () => waitingFor?.kind === 'human';
    // `revise`: whether this task's agent now has guidance to act on.
    const settle = (revise = mainUnreadSince(asked)): { to: 'decided'; revise: boolean } | { to: 'rerouted' } => {
      const { reviewerTask: _asked, ...rest } = waitingFor ?? { kind: 'human' as const };
      if (rerouted() && !decided()) {
        waitingFor = { ...rest, kind: 'human', detail: rest.detail && rest.detail !== hold.detail
          ? `${rest.detail}\n\n${hold.detail}` : hold.detail };
        return { to: 'rerouted' };
      }
      // A sub-task's parent answers `retry` to land again.
      if (retryRequested && !revise) confirmed = true;
      retryRequested = false;
      if (revise && hold.ci) ciRepairRequested = true;
      return { to: 'decided', revise };
    };
    retryRequested = false;
    if (managedByParent) {
      waitingFor = { kind: 'parent', ...(hold.summary ? { summary: hold.summary } : {}), detail: hold.detail };
      const raised = await notifyParent('blocked', `${hold.detail}\n\nAnswer with respond_to_sub_task: "retry" to `
        + `${hold.ci ? 'run its failed CI jobs again' : 'try landing it again'}, "comment" with guidance to send it back to its agent, `
        + 'or "cancel" to abandon it. If only a person can resolve it, escalate it to them.');
      if (!raised) { waitingFor = undefined; return { to: 'people' }; }
      await publish();
      await condition(() => decided() || rerouted() || (holdRechecks && holdRecheck !== undefined));
      return settle();
    }
    const agentLayers = softwareDevConfirmLayers.filter((layer) => layer.kind === 'agent');
    const index = agentLayers.findIndex((layer) => !!layer.resumeFrom?.taskId);
    const layer = agentLayers[index];
    if (!liveReviews || !layer?.resumeFrom?.taskId) return { to: 'people' };
    const agentTask = layer.resumeFrom.taskId;
    const reviewer = reviewerKey(index);
    const names = await coreChild.liveReviewer(agentTask, taskId, {});
    let fork: string | undefined = layer.live ? undefined : 'is not working now';
    if (!fork && !names.live) fork = 'is not working now';
    const shown = { ...(hold.summary ? { summary: hold.summary } : {}), detail: hold.detail };
    if (!fork) {
      const ask: Message = {
        // Unique across runs, as a Review's request (REVIEW_HANDOFF).
        id: `u-hold-${taskId}-${workflowInfo().runId}-${++liveReviewAsks}`,
        role: 'user', author: `task:${taskId}`, authorLabel: names.task,
        to: [agentSelector(layer.resumeFrom.role ?? MAIN_AGENT)], ts: Date.now(),
        text: `${names.task} "${input.title}", which you created, can't land by itself:\n\n${hold.detail}\n\n`
          + `Decide with respond_to_sub_task (child_task_id: "${taskId}"): "confirm" to `
          + `${hold.ci ? 'run its failed CI jobs again' : 'try landing it again'}, "comment" with guidance to send it back to its agent, `
          + `or "cancel" to abandon it. If only a person can resolve it, escalate it to them (escalate with task_id: "${taskId}").`,
      };
      try {
        await getExternalWorkflowHandle(agentTask).signal(followUpSignal, ask, layer.resumeFrom.role ?? MAIN_AGENT);
      } catch { fork = 'could not be asked'; }
      if (!fork) {
        liveReview = { taskId: agentTask };
        status = 'waiting';
        waitingFor = { kind: 'parent', reviewerTask: agentTask, ...shown };
        await publish();
        const answered = () => !!liveReview?.decision || decided() || rerouted() || (holdRechecks && holdRecheck !== undefined);
        const checkMs = input.liveReviewCheckMs ?? LIVE_REVIEW_CHECK_MS;
        let blockedSince = 'blocked' in names && names.blocked ? Date.now() : undefined;
        while (!(await waitServing(answered, checkMs))) {
          const now = await coreChild.liveReviewer(agentTask, taskId, { askId: ask.id });
          if (!now.live) { fork = 'stopped working before it answered'; break; }
          if ('delivered' in now && now.delivered === false) { fork = "didn't get the request"; break; }
          if (!('blocked' in now && now.blocked)) blockedSince = undefined;
          else if (blockedSince === undefined) blockedSince = Date.now();
          else if (Date.now() - blockedSince >= LIVE_REVIEW_BLOCKED_CHECKS * checkMs) { fork = 'is stuck on a failed turn'; break; }
        }
        const decision = liveReview.decision;
        liveReview = undefined;
        if (decision) applyHoldDecision(decision, names.reviewer, agentTask);
        if (!fork || decided() || rerouted()) return settle();
        status = 'active';
      }
    }
    // A fork of it decides; the agent itself may still answer first.
    msgs.push({ id: `hold-fork-${msgs.length}`, role: 'user', to: [agentSelector(reviewer)], ts: Date.now(),
      text: landingHoldForkNote(names.reviewer, fork!, names.task, input.title, hold.detail, !!hold.ci) });
    const forkAsked = msgs.length;
    const forkDecided = () => flagged() || mainUnreadSince(forkAsked);
    liveReview = { taskId: agentTask, fork: reviewer, label: names.reviewer };
    status = 'waiting';
    waitingFor = { kind: 'parent', reviewerTask: agentTask, ...shown };
    await publish();
    reviewerTurnEnded = undefined;
    let verdict = await confirmTurn(layer, reviewer);
    if (!verdict && lastReviewerTurn() && !liveReview?.decision && !forkDecided() && !rerouted()) {
      msgs.push({ id: `hold-undecided-${msgs.length}`, role: 'user', to: [agentSelector(reviewer)], ts: Date.now(),
        text: 'Your turn ended without a decision on this landing hold. Decide now by calling confirm_decision: "confirm", '
          + '"revise" with guidance, or "reject". Only a report that says what only a person can do stays undecided: it goes to them.' });
      reviewerTurnEnded = undefined;
      verdict = await confirmTurn(layer, reviewer);
    }
    const handedOff = liveReview;
    liveReview = undefined;
    // The live agent decided first: its fork was stopped, or had not decided.
    if (handedOff?.decision && (!verdict || handedOff.stopped)) {
      applyHoldDecision(handedOff.decision, names.reviewer, agentTask);
      return settle(handedOff.decision.action === 'comment');
    }
    // Its "revise" reached this task's agent as its reply (confirmTurn); the
    // fork's other messages are not guidance.
    if (verdict?.action === 'confirm') confirmed = true;
    else if (verdict?.action === 'reject' && !pointOfNoReturnPassed) cancelled = true;
    if (verdict || forkDecided() || rerouted()) return settle(verdict?.action === 'revise' || mainUnreadSince(forkAsked));
    return { to: 'people', undecided: lastReviewerTurn()?.report ?? '' };
  }

  /** The agent a landing hold asked decided it (respond_to_sub_task). */
  function applyHoldDecision(decision: ParentResponse, agent: string, agentTaskId: string): void {
    if (decision.action === 'confirm' || decision.action === 'retry') confirmed = true;
    else if (decision.action === 'cancel') {
      if (!pointOfNoReturnPassed) cancelled = true;
    } else if (decision.action === 'comment')
      msgs.push({ id: `hold-${msgs.length}`, role: 'user', author: `task:${agentTaskId}`, authorLabel: agent,
        to: [agentSelector(MAIN_AGENT)], ts: Date.now(), text: decision.text || 'Please repair the proposal so it can land.' });
  }

  /**
   * Holds landing until it is decided: by the agent this task answers to when
   * `toAgent` (LANDING_HOLD_TO_AGENT), else — or when it cannot decide — by
   * people, waiting as `peopleWait`. Returns the message count from which a
   * message is a follow-up that returns the task to Do.
   */
  async function landingHold(peopleWait: NonNullable<typeof waitingFor>, toAgent: boolean, ci: boolean, waitSeen: number): Promise<number> {
    // Not shown while its agent may still decide: never both at once.
    if (toAgent) waitingFor = undefined;
    const routed = toAgent
      ? await landingHoldByAgent({ detail: peopleWait.detail ?? 'The pull request needs attention before it can land.',
        ...(peopleWait.summary ? { summary: peopleWait.summary } : {}), ci })
      : { to: 'people' as const };
    if (routed.to === 'decided') return routed.revise ? waitSeen : msgs.length;
    if (routed.to === 'people') {
      if (toAgent) waitSeen = msgs.length;
      waitingFor = 'undecided' in routed && routed.undecided !== undefined
        ? { ...peopleWait, summary: LANDING_HOLD_UNDECIDED,
          detail: `${peopleWait.detail ?? ''}${routed.undecided.trim() ? `\n\n${routed.undecided.trim()}` : ''}`.trim() }
        : peopleWait;
      status = 'waiting';
    }
    await publish();
    await condition(() => confirmed || cancelled || msgs.length > waitSeen || ciRepairRequested || (holdRechecks && holdRecheck !== undefined));
    return waitSeen;
  }

  /**
   * While a landing hold waits, GitHub keeps being read: the same read-only
   * preflight the landing loop runs, by a watcher a webhook wakes at once
   * (LANDING_HOLD_RECHECKS). When what the hold was about has moved on — a
   * new run attempt, head, check result, or the pull request merged — the
   * hold ends (`holdRecheck`) and landing decides again: a flake is rerun, the
   * proposal's own failure goes back to Do. #1861: a hold on a rerun GitHub
   * refused stayed with its owner for 18 h after the rerun had failed on the
   * pull request's own test. Returns what stops the watcher.
   */
  function watchLandingHold(previous: GitHubMergeAuthorization): () => void {
    const identity = (decision: GitHubMergeAuthorization) => JSON.stringify([decision.status, decision.detail ?? '',
      decision.waitReason ?? '', decision.observationKey ?? '', decision.repair?.fingerprint ?? '',
      decision.prs.map((candidate) => [candidate.slug, candidate.number, candidate.headSha ?? '', !!candidate.merged])]);
    const held = identity(previous);
    const pollMs = input.githubPollMs ?? 30_000;
    const scope = new CancellationScope({ cancellable: true });
    void scope.run(async () => {
      let last = previous;
      for (;;) {
        const watcher = await startChild(githubLandingWatch, {
          workflowId: `${workflowInfo().workflowId}/landing-watch/${landingWatchSequence++}`,
          workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
          args: [{ world: world!, previous: last, authority: configuredLandingAuthority, pollMs }],
          parentClosePolicy: ParentClosePolicy.TERMINATE,
        });
        landingWatcher = watcher;
        let seen: GitHubMergeAuthorization;
        try { seen = await watcher.result(); }
        finally { if (landingWatcher === watcher) landingWatcher = undefined; }
        // GitHub not answering is no news: look again later.
        if (seen.status === 'retryable-error') { await condition(() => cancelled, Math.max(pollMs, 60_000)); continue; }
        if (identity(seen) !== held) { holdRecheck ??= seen; return; }
        // Only the snapshot changed: the hold still stands.
        last = seen;
      }
    }).catch(() => undefined);
    return () => scope.cancel();
  }

  async function confirmTurn(layer: ConfirmLayer, reviewer?: string): Promise<import('./contract.js').ConfirmDecision | undefined> {
    if (multiAgent && reviewer) {
      // The Reviewer reads the conversation and says what it thinks; its verdict
      // is the structured decision. "Revise" is its message to the main agent.
      const reviewFrom = msgs.length;
      let turn = await participantTurn(reviewer);
      // A Reviewer that pauses — for a long test run, a set time, or an
      // answer — is resumed for its verdict when that ends; Review waits for
      // it (PARTICIPANT_WAITS). Reviewers had skipped long reruns before.
      const reviewing = stage;
      // A message to the main agent meanwhile sends the work back to it, as at any Review step (ASKER_WAKES).
      const sentBack = () => mainUnreadSince(reviewFrom) && patched(ASKER_WAKES);
      for (let resumes = 0; turn?.wait && !turn.confirmDecision && !cancelled && resumes < STAGE_PAUSE_RESUMES
        && !sentBack() && patched(PARTICIPANT_WAITS); resumes++) {
        const note = await stagePause(reviewer, turn, () => confirmed || stage !== reviewing);
        if (cancelled || confirmed || stage !== reviewing || sentBack()) return undefined;
        if (stopping?.key === reviewer) {
          noteStopped(reviewer, stopping);
          stopping = undefined;
          return undefined;
        }
        if (note) msgs.push({ id: `wait-${msgs.length}`, role: 'user', to: [agentSelector(reviewer)], ts: Date.now(),
          text: `${note}\n\nFinish your review: decide with confirm_decision.` });
        turn = await participantTurn(reviewer);
      }
      const decision = turn?.confirmDecision;
      if (turn) reviewerTurnEnded = turn.reply?.text ? { report: turn.reply.text } : {};
      let reply = turn?.reply;
      if (decision?.action === 'revise' && !reply) {
        reply = { id: `${reviewer}-${msgs.length}`, role: 'agent', author: reviewer, ts: Date.now(),
          text: decision.text || 'Please revise the work.' };
        msgs.push(reply);
        participantSessions[reviewer] = { ...participantSessions[reviewer]!, seen: msgs.length };
      }
      await deliverReply(reply, decision?.action === 'revise' ? [agentSelector(MAIN_AGENT)] : []);
      return decision;
    }
    // The layer's own agent spec drives this turn (each agent layer can run a
    // different reviewer): land it on liveInput.agents.confirm so the shared
    // machinery (provider lease + runAgentTurn's per-role override) picks it up;
    // a spec-less layer clears the slot and falls back to the confirm profile.
    const { kind: _kind, prompt: _prompt, ...layerSpec } = layer;
    const { confirm: _prev, ...otherAgents } = liveInput.agents ?? {};
    const confirmSpec = routeAgentSpec(layerSpec);
    liveInput.agents = confirmSpec ? { ...otherAgents, confirm: confirmSpec } : otherAgents;
    // Each Review appends a fresh review-request to the Confirm transcript — the task
    // prompt + the Do agent's latest response, rendered from the (user-editable)
    // confirm prompt template — so repeated Reviews read as ONE conversation:
    // request, verdict, request with the new response, ad recursum.
    const response =
      [...msgs].reverse().find((m) => m.role === 'agent')?.text ?? reviewInfo?.summary ?? '(the agent produced no final message)';
    const request = renderConfirmPrompt(layer.prompt ?? input.confirm?.prompt, {
      title: input.title,
      prompt: input.prompt,
      response,
      reviewInfo: reviewInfo?.summary ?? '',
      changedFiles: (reviewInfo?.changedFiles ?? []).join('\n'),
      transcript: lastOutputs(msgs),
    });
    confirmMsgs.push({ id: `c-in-${confirmMsgs.length}`, role: 'user', text: reportedTurn ? `${request}\n\n${REPORT_REVIEW_NOTE}` : request, ts: Date.now() });
    const ct = await withResolve<Awaited<ReturnType<typeof agentTurns.runAgentTurn>>>('confirm', () =>
      leasedTurn('confirm', (
        accountConfigHome,
        accountApiKeyHandle,
        agentTurnId,
        accountCredentialKind,
        accountCredentialProvider,
        admission,
      ) =>
        // Each Review runs a FRESH confirm turn (session left unset) so the reviewer
        // always gets an up-to-date system prompt (fresh reviewInfo / changed files);
        // continuity comes from `confirmMsgs`, replayed to the fresh session — prior
        // requests and verdicts included. A mid-turn activity retry still resumes via
        // heartbeat details inside runAgentTurn.
        agentTurns.runAgentTurn({
          taskId,
          role: 'confirm',
          worldHandle: world as any,
          ...turnMessages(confirmMsgs, 'confirm'),
          task: liveInput,
          bindings: {
            reviewInfo: reviewInfo?.summary ?? '',
            changedFiles: (reviewInfo?.changedFiles ?? []).join('\n'),
            transcript: lastOutputs(msgs),
          },
          accountConfigHome,
          accountApiKeyHandle,
          accountCredentialKind,
          accountCredentialProvider,
          ...(agentTurnId ? { agentTurnId } : {}),
          ...admission,
        }),
      ),
      stage === 'review' ? {
        action: 'confirm',
        finish: async () => {
          confirmed = true;
          stepConfirmedByPerson = true;
          return { completed: true, output: '' };
        },
      } : undefined,
    ).catch((e) => {
      if (isCancellation(e)) throw e;
      log.warn('confirm agent turn failed; falling back to the human gate', { e: String(e) });
      return undefined;
    });
    if (ct?.output?.trim()) confirmMsgs.push({ id: `c-out-${confirmMsgs.length}`, role: 'agent', text: ct.output, ts: Date.now(),
      ...(ct.finalActivity ? { sourceActivity: ct.finalActivity } : {}) });
    // Record the verdict itself in the transcript (the agent's prose may not state
    // it). System role: shown to humans, stripped by adapters on later rounds.
    if (ct?.confirmDecision) {
      const d = ct.confirmDecision;
      confirmMsgs.push({ id: `c-dec-${confirmMsgs.length}`, role: 'system', text: `confirm_decision: ${d.action}${d.text ? ` — ${d.text}` : ''}`, ts: Date.now() });
    }
    return ct?.confirmDecision;
  }

  /** Ask the configured response agent for the one piece of input that unblocks
   * Do. Its prose is returned to the caller and inserted as a user message in the
   * working transcript; it never receives Review authority. */
  async function responderTurn(route: ResponderConfig, question: string): Promise<string | undefined> {
    if (multiAgent) {
      // The question is the main agent's last message; the Responder reads the
      // conversation and answers it there. A Responder that redirected the
      // request (escalate) leaves `pendingReroute` for the caller instead.
      pendingReroute = undefined;
      const askedAt = msgs.length;
      // The asking agent has its input already: a message to it while the
      // Responder worked (the Responder's own message_agent, its creator's,
      // a person's). It reads that now, rather than waiting on whatever the
      // Responder paused for (ASKER_WAKES).
      const answeredMeanwhile = () => mainUnreadSince(askedAt) && patched(ASKER_WAKES);
      responderAnswering = true;
      try {
        let turn = await participantTurn('responder');
        // A Responder that pauses (a long check) is resumed for its answer when
        // that ends; the asking agent waits for it (PARTICIPANT_WAITS).
        for (let resumes = 0; turn?.wait && !pendingReroute && !cancelled && resumes < STAGE_PAUSE_RESUMES
          && !answeredMeanwhile() && patched(PARTICIPANT_WAITS); resumes++) {
          const note = await stagePause('responder', turn, () => false);
          if (cancelled) return undefined;
          if (answeredMeanwhile()) {
            // Its own question is moot now: the agent it answers for has moved on.
            for (const m of msgs.slice(askedAt)) if (m.asks && m.role === 'agent' && messageAuthor(m) === 'responder') delete m.asks;
            return undefined;
          }
          if (stopping?.key === 'responder') {
            noteStopped('responder', stopping);
            stopping = undefined;
            return undefined;
          }
          if (note) msgs.push({ id: `wait-${msgs.length}`, role: 'user', to: [agentSelector('responder')], ts: Date.now(),
            text: `${note}\n\nNow answer the question you were asked.` });
          turn = await participantTurn('responder');
        }
        if (pendingReroute) return undefined;
        await deliverReply(turn?.reply, [agentSelector(MAIN_AGENT)]);
        return turn?.reply?.text.trim() || undefined;
      } finally { responderAnswering = false; }
    }
    const { kind: _kind, prompt: _prompt, audience: _audience, ...routeSpec } = route;
    const { responder: _previous, ...otherAgents } = liveInput.agents ?? {};
    const responderSpec = routeAgentSpec(routeSpec);
    liveInput.agents = responderSpec ? { ...otherAgents, responder: responderSpec } : otherAgents;
    const request = renderRespondPrompt(route.prompt, {
      title: input.title,
      prompt: input.prompt,
      question,
      transcript: lastOutputs(msgs),
    });
    responderMsgs.push({ id: `r-in-${responderMsgs.length}`, role: 'user', text: request, ts: Date.now() });
    const rt = await withResolve('responder', () =>
      leasedTurn('responder', (
        accountConfigHome,
        accountApiKeyHandle,
        agentTurnId,
        accountCredentialKind,
        accountCredentialProvider,
        admission,
      ) => agentTurns.runAgentTurn({
        taskId,
        role: 'responder',
        worldHandle: world as any,
        ...turnMessages(responderMsgs, 'responder'),
        task: liveInput,
        bindings: { transcript: lastOutputs(msgs) },
        accountConfigHome,
        accountApiKeyHandle,
        accountCredentialKind,
        accountCredentialProvider,
        ...(agentTurnId ? { agentTurnId } : {}),
        ...admission,
      })),
    ).catch((e) => {
      if (isCancellation(e)) throw e;
      log.warn('responder agent turn failed; falling back to the task creator', { e: String(e) });
      return undefined;
    });
    const output = rt?.output?.trim();
    if (output) responderMsgs.push({ id: `r-out-${responderMsgs.length}`, role: 'agent', text: output, ts: Date.now(),
      ...(rt?.finalActivity ? { sourceActivity: rt.finalActivity } : {}) });
    return output || undefined;
  }

  type AgentTurnResult = Awaited<ReturnType<typeof agentTurns.runAgentTurn>>;

  /** A Responder/Reviewer instruction field, minus the request templates it
   * used to hold: 1.27 agents read the conversation, not a templated digest. */
  const agentInstructions = (prompt: string | undefined): string => {
    const text = prompt?.trim();
    if (!text || text === RESPOND_PROMPT_DEFAULT.trim() || text === CONFIRM_PROMPT_DEFAULT.trim()) return '';
    const instructions = text.replace(/\{\{\w+\}\}/g, '').trim();
    return instructions ? `Instructions for you:\n${instructions}` : '';
  };

  /**
   * Put agent `reply` into the conversation right after the `delivered`
   * messages it answered, and return how many its author has now read. While
   * several agents work at once their turns hold indices into `msgs`, so a
   * reply that is not the newest message goes at the end instead: its author
   * then reads what came between (and its own reply) as context next turn.
   */
  function placeReply(reply: Message, delivered: number): number {
    if (concurrentAgents && delivered < msgs.length) {
      msgs.push(reply);
      return delivered;
    }
    msgs.splice(delivered, 0, reply);
    return delivered + 1;
  }

  /**
   * One turn of agent `key` on the shared conversation (v1.27): it resumes its
   * own provider session, reads everything said since its last turn (the
   * activity labels each speaker), works in this world, and its reply joins
   * `msgs` right after what it answered. Returns the turn, with `reply` set when
   * it said something, or undefined when the turn failed.
   */
  async function participantTurn(key: string, line?: AgentLine): Promise<(AgentTurnResult & { reply?: Message }) | undefined> {
    const role = participantRole(key);
    const spec = participantSpec(key) as Partial<ConfirmLayer> | undefined;
    const { kind: _kind, audience: _audience, prompt, ...harness } = spec ?? {};
    // The role's turn machinery (credential lease, profile, provider) reads the
    // spec from `liveInput.agents[role]`, as for the historical auxiliary roles.
    // A concurrent agent's line has its own copy: another line may be in its
    // turn with the same role.
    const { [role]: _previous, ...otherAgents } = liveInput.agents ?? {};
    const participantAgent = routeAgentSpec(harness as Partial<AgentSpec>);
    const agents = participantAgent ? { ...otherAgents, [role]: participantAgent } : otherAgents;
    if (line) line.task = { ...liveInput, agents };
    else liveInput.agents = agents;
    const turnTask = line?.task ?? liveInput;
    const state = participantSessions[key] ?? { seen: 0 };
    let home: string | undefined;
    let deliveredNow = state.seen;
    agentQueue = agentQueue.filter((queued) => queued !== key);
    // Called while its own pause goes on: what called it answers a question it
    // asked, which ends that wait; any other pause goes on unless this turn
    // chooses otherwise (participantPauses), as the main agent's does.
    if (participantWaits[key]?.ask && !stagePaused.has(key)) endParticipantWait(key);
    // It runs again: no longer stopped (LINE_STOP_HOLDS).
    delete stoppedAgents[key];
    if (!line) runningParticipant = key;
    let turn: AgentTurnResult | undefined;
    try {
      const run = () => leasedTurn(role, (
        accountConfigHome,
        accountApiKeyHandle,
        agentTurnId,
        accountCredentialKind,
        accountCredentialProvider,
        admission,
      ) => {
        home = accountConfigHome ?? '(profile)';
        // Another login's session is handed over with the home that made it,
        // as the main agent's is (#1281): a pause of hours often ends on
        // another login, and starting afresh would forget its work.
        const matches = !!state.session && state.home === home;
        const carryFrom = !matches && state.session && state.home && patched(PARTICIPANT_CARRY_SESSION) ? state.home : undefined;
        const resume = matches || carryFrom ? state.session : undefined;
        deliveredNow = msgs.length;
        const peers = peersOf(key);
        if (line) {
          line.live = true;
          notePeer(key, true, line.checkout?.repos.map((repo) => repo.root) ?? []);
          deliveredNow = msgs.length;
        }
        return agentTurns.runAgentTurn({
          taskId,
          role,
          participant: key,
          worldHandle: world as any,
          ...turnMessages(msgs, 'do', line ? key : undefined),
          session: resume,
          ...(carryFrom ? { sessionHome: carryFrom } : {}),
          deliveredMessages: resume ? state.seen : 0,
          task: turnTask,
          ...(line?.checkout ? { agentCheckout: line.checkout } : {}),
          ...(peers ? { peers } : {}),
          ...(concurrentAgents ? { concurrent: true } : {}),
          bindings: {
            participant: agentLabel(key),
            agentInstructions: agentInstructions(prompt),
            reviewInfo: reviewInfo?.summary ?? '',
            changedFiles: (reviewInfo?.changedFiles ?? []).join('\n'),
          },
          accountConfigHome,
          accountApiKeyHandle,
          accountCredentialKind,
          accountCredentialProvider,
          ...(agentTurnId ? { agentTurnId } : {}),
          ...admission,
        });
      }, line);
      const ran = line ? await lineStoppable(line, () => lineResolve(line, run))
        : await stoppableTurn(key, () => withResolve(role, run));
      if (!ran) return undefined;
      turn = ran.value;
    } catch (e) {
      if (isCancellation(e)) throw e;
      log.warn('agent turn failed', { participant: key, e: String(e) });
      // Its caller hears why, rather than waiting on an agent that is not working.
      if (line) msgs.push({ id: `failed-${msgs.length}`, role: 'system', ts: Date.now(),
        to: calledBy[key] && selectorAgent(calledBy[key]!) ? [calledBy[key]!] : [],
        text: `${agentLabel(key)}'s turn failed: ${clip(innermostMessage(e), 600)}` });
      if (line && lineStops())
        stoppedAgents[key] = { error: clip(innermostMessage(e), 600), at: Date.now(), ...(prRequested ? { holdsReview: true } : {}) };
      return undefined;
    } finally {
      if (line?.live) {
        line.live = false;
        notePeer(key, false, line.checkout?.repos.map((repo) => repo.root) ?? []);
      } else if (!line) runningParticipant = undefined;
    }
    const delivered = Math.min(Math.max(turn.delivered ?? deliveredNow, deliveredNow), msgs.length);
    let reply: Message | undefined;
    let seenNow = delivered;
    if (turn.output?.trim()) {
      reply = { id: `${key}-${msgs.length}`, role: 'agent', author: key, text: turn.output, ts: Date.now(), to: [],
        ...(turn.finalActivity ? { sourceActivity: turn.finalActivity } : {}) };
      seenNow = placeReply(reply, delivered);
    }
    const session = turn.session ?? state.session;
    participantSessions[key] = { ...(session ? { session } : {}), ...(home ? { home } : {}), seen: seenNow };
    // A branch it added (create_branch) is in the world: adopt the handle that
    // names it, as for the main agent's, so Review and landing see it.
    if (multiPrEnabled && turn.worldHandle && patched(PARTICIPANT_WAITS)) world = turn.worldHandle as WorldHandleLike;
    // Someone called it again after its last delivery: it answers that next.
    // (A quiet notice to a concurrent agent is for reading, not a call: the
    // same rule its turn was ended early by, if it was.)
    if (msgs.slice(participantSessions[key]!.seen).some((m) => concurrentAgents ? callsAgent(m, key) : addressedTo(m, key)))
      queueAgents([key]);
    if (turn.subTasks?.length) await spawnSubTasks(turn.subTasks, key);
    await startQueuedSubTasks();
    if (turn.subTaskResponses?.length) await applySubTaskResponses(turn.subTaskResponses);
    return { ...turn, ...(reply ? { reply } : {}) };
  }

  /** Run agent `key`'s turn so `stopAgent` can end it (v1.27), including the
   * waits before and around it. Undefined when it was stopped: the
   * conversation says so and the stage it ran in is restored. */
  async function stoppableTurn<T>(key: string, fn: () => Promise<T>): Promise<{ value: T } | undefined> {
    const at = stage;
    turnOwners.push(key);
    try {
      return { value: await fn() };
    } catch (e) {
      if (cancelled || !halted()) throw e;
      stage = at;
      noteStopped(key, stopping);
      return undefined;
    } finally {
      turnOwners.pop();
      if (stopping?.key === key && !turnOwners.includes(key)) stopping = undefined;
    }
  }

  /** Say in the conversation that agent `key` was stopped. It is addressed to
   * no one: it calls no agent. */
  function noteStopped(key: string, stop?: { by?: string; byLabel?: string }): void {
    lastStoppedBy = stop?.by;
    msgs.push({ id: `stop-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
      text: `${stop?.byLabel ? `${stop.byLabel} stopped` : 'Stopped'} ${agentLabel(key)}.` });
  }

  /** Address `reply` and act on it: agents it names are called, people it names
   * are notified now — an ask in their inbox, or with `ask` false a reply they
   * need only read: the task goes on without them (#613). */
  async function deliverReply(reply: Message | undefined, to: string[], ask = true): Promise<void> {
    if (!reply) return;
    reply.to = [...new Set(to)];
    capAgentPairs(reply);
    callAgents(reply);
    const people = reply.to.filter((selector) => !selectorAgent(selector));
    if (people.length) await core.recordEvent(taskId, 'task.mentioned', {
      recipients: people, by: agentSelector(messageAuthor(reply)!), messageId: reply.id, text: clip(reply.text, 500),
      ...(ask ? {} : { ask: false }),
    });
  }

  /** Run every called agent, one at a time in call order (v1.27). While one
   * runs the task shows it working; the wait it interrupted is restored. */
  async function runCalledAgents(): Promise<void> {
    if (!multiAgent) return;
    for (;;) {
      // An agent whose stage holds its pause (stagePause) is resumed by that
      // stage, not here.
      // A concurrent agent runs on its own line instead (`dispatchLines`).
      const key = agentQueue.find((queued) => !stagePaused.has(queued) && !lineAgent(queued));
      if (key === undefined || cancelled || !world) break;
      if (!participantKeys().includes(key)) { agentQueue = agentQueue.filter((queued) => queued !== key); continue; }
      const resume = { status, waitingFor };
      status = 'active';
      waitingFor = undefined;
      await publish();
      const turn = await participantTurn(key);
      if (cancelled) return;
      // A called agent answers whoever called it; an agent it calls with notify
      // arrives as its own message. Reviewer and Responder replies are routed
      // by the stage that called them, not here.
      const caller = calledBy[key];
      // Paused (PARTICIPANT_WAITS): it is not done, so its caller hears from
      // it when it is; what it said now stays in the conversation.
      if (turn && await participantPauses(key, turn)) {
        status = resume.status;
        waitingFor = resume.waitingFor;
        await publish();
        continue;
      }
      delete calledBy[key];
      // A Responder that passed the question on (escalate): the asking agent's
      // question goes to those people, and its wait now shows them.
      const rerouted = key === 'responder' && caller ? takeReroute(caller) : undefined;
      if (rerouted) await rerouted;
      else await deliverReply(turn?.reply, caller ? [caller] : [], false);
      status = resume.status;
      waitingFor = resume.waitingFor;
      await publish();
    }
  }

  /** Agents queued that the queue would run now: not one its stage resumes. */
  function agentsQueued(): boolean { return agentQueue.some((queued) => !stagePaused.has(queued) && !lineAgent(queued)); }

  // ── Concurrent agents: lines, landings, the Review hold ──

  /** Start a line for each concurrent agent called and not on one yet. Runs
   * for the whole run; the task's cancel ends every line's turn at once. */
  async function dispatchLines(): Promise<void> {
    void condition(() => cancelled).then(() => { for (const line of lines.values()) line.scope?.cancel(); });
    for (;;) {
      await condition(() => cancelled || nextLine() !== undefined);
      if (cancelled) return;
      const line: AgentLine = { key: nextLine()! };
      lines.set(line.key, line);
      linesVersion++;
      void runLine(line);
    }
  }

  /** Turns working now: the main line's and each called-in agent's. */
  function liveTurns(): number {
    return mainLineTurns + [...lines.values()].filter((line) => line.live).length;
  }

  /** The share guard (part C): on while two or more turns are live, over the
   * task's writable project data. What it sees reaches both agents as a quiet
   * notice. Fail-open: a world where it cannot run (no root, no fanotify)
   * shares data unguarded — the turns' prompts say so. */
  async function guardSharedData(): Promise<void> {
    for (;;) {
      await condition(() => cancelled || (liveTurns() >= 2 && !!world));
      if (cancelled) return;
      let offset = -1;
      let over = false;
      let state: string | undefined;
      guardOn = true;
      const scope = new CancellationScope();
      const watching = scope.run(async () => {
        while (!cancelled && world) {
          const seen = await shareGuards.watchShareGuard({ taskId, worldHandle: world as WorldHandle, offset });
          offset = seen.offset;
          state = seen.state;
          for (const overwrite of seen.overwrites) noteOverwrite(overwrite);
          if (seen.overwrites.length) await publish();
          if (seen.state !== 'running') {
            if (seen.state === 'unavailable') log.info('share guard unavailable', { reason: seen.reason });
            return;
          }
        }
      }).catch((error) => {
        if (!isCancellation(error)) log.warn('share guard failed', { e: String(error) });
      }).finally(() => { over = true; });
      await condition(() => cancelled || liveTurns() < 2 || over);
      if (!over) scope.cancel();
      await watching;
      if (state === 'none' || state === 'unavailable') guardOn = false;
      else {
        // What it saw since the last watch returned (the stretch may end between two reads).
        for (const overwrite of await stopShareGuard(offset)) noteOverwrite(overwrite);
        await publish();
      }
      // It could not run: not again until this stretch of overlap ends.
      await condition(() => cancelled || liveTurns() < 2);
    }
  }

  /** Whether the share guard may be running (a stretch of overlap began). */
  let guardOn = false;
  /** Stop the share guard: its supervisor unmounts the data's bind mounts. */
  async function stopShareGuard(offset = -1): Promise<ShareGuardOverwrite[]> {
    if (!guardOn || !world) return [];
    guardOn = false;
    const handle = world as WorldHandle;
    return (await CancellationScope.nonCancellable(() => shareGuards.stopShareGuard({ taskId, worldHandle: handle, offset }))
      .catch(() => undefined))?.overwrites ?? [];
  }

  /** Agent `opener` opened for writing a file agent `writer` wrote: both hear
   * it, quietly (live if working, else at their next turn). */
  function noteOverwrite(overwrite: ShareGuardOverwrite): void {
    const known = (key: string) => key === MAIN_AGENT || participantKeys().includes(key);
    const to = [...new Set([overwrite.writer, overwrite.opener])].filter(known);
    if (!to.length) return;
    const root = (world as WorldHandle | undefined)?.root?.replace(/\/+$/, '') ?? '';
    const shown = (file: string) => root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
    const writer = known(overwrite.writer) ? agentLabel(overwrite.writer) : overwrite.writer;
    const opener = known(overwrite.opener) ? agentLabel(overwrite.opener) : overwrite.opener;
    msgs.push({ id: `${QUIET_NOTICE}shared-${msgs.length}`, role: 'system', to: to.map(agentSelector), ts: Date.now(),
      text: `${opener} is writing \`${shown(overwrite.path)}\`, which ${writer} wrote: `
        + (overwrite.kept && overwrite.shelf ? `${writer}'s version is kept at \`${shown(overwrite.shelf)}\`.`
          : `${writer}'s version was not kept (${overwrite.reason || 'not in time'}).`) });
  }

  /** The next agent to start on a line: called, not on one, not held by its
   * stage, and none starts while continue-as-new drains. */
  function nextLine(): string | undefined {
    if (drainingLines || !world || cancelled) return undefined;
    return agentQueue.find((key) => lineAgent(key) && !lines.has(key) && !stagePaused.has(key));
  }

  /** Agents at work on lines, or called to: what holds Review and the task's report. */
  function linesBusy(): boolean {
    return concurrentAgents && (lines.size > 0 || agentQueue.some((key) => lineAgent(key) && !stagePaused.has(key))
      || Object.values(landings).some((landing) => landing.state === 'ready'));
  }

  /**
   * Agent `line.key`'s line: its turns, one at a time, while it is called —
   * each in its own checkout, admitted by memory, then settled: work that
   * merges cleanly waits to land, a conflict goes back to it. Its reply goes
   * to its caller as from the queue (`runCalledAgents`); a pause it asks for
   * is watched beside the task, and ends the line until it is over.
   */
  async function runLine(line: AgentLine): Promise<void> {
    const key = line.key;
    try {
      while (!cancelled && !line.stop && agentQueue.includes(key) && world) {
        if (!participantKeys().includes(key)) { agentQueue = agentQueue.filter((queued) => queued !== key); break; }
        if (!(await admitLine(line))) break;
        // Its checkout: made at its first turn, refreshed at each (§ Decided 1-2).
        line.busy = true;
        await condition(() => landingNow !== key || cancelled);
        if (cancelled) break;
        try {
          line.checkout = await agentCheckouts.prepareAgentCheckout({ taskId, worldHandle: world as WorldHandle, agent: key,
            from: mainLineTurns > 0 ? 'head' : 'working-tree' });
        } catch (error) {
          if (cancelled) break;
          // No checkout of its own (a world without Git, say): it takes turns
          // with the others, as before.
          serialAgents.add(key);
          msgs.push({ id: `serial-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
            text: `${agentLabel(key)} could not get its own copy of the code (${clip(innermostMessage(error), 300)}): it takes turns with the others.` });
          break;
        }
        linesVersion++;
        await publish();
        const turn = await participantTurn(key, line);
        linesVersion++;
        if (cancelled) break;
        if (line.stop) break;
        if (!turn) { line.busy = false; continue; }
        const conflict = await settleLine(line, turn);
        line.busy = false;
        linesVersion++;
        // Handed back: it is not done, so its caller hears from it when it is.
        if (conflict) { await publish(); continue; }
        const caller = calledBy[key];
        if (await participantPauses(key, turn)) { await publish(); continue; }
        delete calledBy[key];
        await deliverReply(turn.reply, caller ? [caller] : [], false);
        await publish();
      }
    } catch (error) {
      if (!cancelled && !isCancellation(error)) {
        log.warn('agent line failed', { participant: key, e: String(error) });
        // Not started again on its own: the next message to it calls it.
        agentQueue = agentQueue.filter((queued) => queued !== key);
        msgs.push({ id: `line-failed-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
          text: `${agentLabel(key)} stopped: ${clip(innermostMessage(error), 300)}` });
      }
    } finally {
      if (line.stop && !cancelled) {
        noteStopped(key, line.stop);
        delete calledBy[key];
      }
      lines.delete(key);
      linesVersion++;
    }
    if (!cancelled) await publish();
  }

  /** A second or later live turn starts only with LINE_MIN_FREE_MB free in
   * the world (§ Decided 3): two harnesses and a build in a small computer
   * would kill both. Meanwhile the agent shows "Waiting for memory", checked
   * again when a turn ends and every minute. False when stopped or cancelled. */
  async function admitLine(line: AgentLine): Promise<boolean> {
    for (;;) {
      if (cancelled || line.stop) return false;
      const others = mainLineTurns + [...lines.values()].filter((other) => other !== line && other.live).length;
      if (!others) break;
      let freeMb: number | undefined;
      try { ({ freeMb } = await agentCheckouts.worldFreeMemory({ taskId, worldHandle: world as WorldHandle })); }
      catch { freeMb = undefined; }
      if (freeMb === undefined || freeMb >= LINE_MIN_FREE_MB) break;
      line.turn = { turnId: `${taskId}:${line.key}:memory`, state: 'waiting-memory' };
      line.wait = { kind: 'agentSlot', summary: 'Waiting for memory',
        detail: `${freeMb} MB free; another agent starts at ${LINE_MIN_FREE_MB} MB. A bigger computer runs more at once.` };
      linesVersion++;
      const wakes = patched(LINES_WAKE);
      let version = linesVersion;
      let main = mainLineTurns;
      await publish();
      if (!wakes) { version = linesVersion; main = mainLineTurns; }
      await condition(() => cancelled || !!line.stop || linesVersion !== version || mainLineTurns < main, '60 seconds');
    }
    if (line.turn?.state === 'waiting-memory') { line.turn = undefined; line.wait = undefined; }
    return !cancelled && !line.stop;
  }

  /** A concurrent agent's turn so its own Stop ends it: undefined when stopped. */
  async function lineStoppable<T>(line: AgentLine, fn: () => Promise<T>): Promise<{ value: T } | undefined> {
    try {
      return { value: await fn() };
    } catch (e) {
      if (cancelled || !line.stop) throw e;
      return undefined;
    }
  }

  /** A concurrent agent's failures: an outage of the world waits and tries
   * again, a provider limit re-leases another login; anything else ends its
   * turn, and its caller is told (participantTurn). It never escalates the
   * task: the main line's stages are not its to change. */
  async function lineResolve<T>(line: AgentLine, run: () => Promise<T>): Promise<T> {
    let infra = 0;
    let limits = 0;
    for (;;) {
      try {
        return await run();
      } catch (err) {
        if (cancelled || line.stop || isCancellation(err)) throw err;
        const limit = limitFailureClassification(err);
        if (limit?.limited && !limit.hard && !limit.taskScoped && limits++ < 3) continue;
        if (!isInfraFailure(err) || infra >= INFRA_BACKOFF_MS.length) throw err;
        const wait = INFRA_BACKOFF_MS[infra++]!;
        line.wait = { kind: 'retry', detail: `Retry ${infra} of ${INFRA_BACKOFF_MS.length}`, until: Date.now() + wait };
        await publish();
        await condition(() => cancelled || !!line.stop, wait);
        line.wait = undefined;
        if (cancelled || line.stop) throw new Cancelled();
      }
    }
  }

  /** After agent `line.key`'s turn: commit what it left and check it against
   * the checkout. Clean work waits to land (the main agent, if working, is
   * told live); a conflict goes back to it. True when handed back. */
  async function settleLine(line: AgentLine, turn: AgentTurnResult & { reply?: Message }): Promise<boolean> {
    const key = line.key;
    const label = agentLabel(key);
    const branch = line.checkout?.repos[0]?.branch;
    let settled: AgentSettle;
    try {
      settled = await agentCheckouts.settleAgentCheckout({ taskId, worldHandle: world as WorldHandle, agent: key,
        message: `${label}: ${clip(turn.reply?.text.split('\n').find((text) => text.trim())?.trim() ?? 'its work', 72)}` });
    } catch (error) {
      if (cancelled || isCancellation(error)) throw error;
      msgs.push({ id: `settle-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
        text: `${label}'s work could not be checked (${clip(innermostMessage(error), 300)}): it stays in its checkout${branch ? ` on ${branch}` : ''}.` });
      return false;
    }
    if (settled.state === 'nothing') { delete landings[key]; return false; }
    if (settled.state === 'conflict') return handBack(key, settled.files, settled.conflicts ?? [], branch);
    landings[key] = { state: 'ready', files: settled.files.length, rounds: 0, ...(branch ? { branch } : {}) };
    if (mainLineTurns > 0) msgs.push({ id: `${QUIET_NOTICE}ready-${msgs.length}`, role: 'system', to: [agentSelector(MAIN_AGENT)], ts: Date.now(),
      text: `${label}'s work is ready (${filesText(settled.files.length)}${branch ? `, branch ${branch}` : ''}): it lands in your checkout when your turn ends`
        + `${branch ? `; \`git merge ${branch}\` takes it now` : ''}.` });
    return false;
  }

  /** A conflict goes back to the agent whose work lands, in its own checkout
   * where the merge is left in progress; after LANDING_ROUNDS rounds in a row
   * its caller decides and the work stays on its branch. True when handed back. */
  function handBack(key: string, files: string[], conflicts: string[], branch: string | undefined): boolean {
    const label = agentLabel(key);
    const rounds = (landings[key]?.state === 'conflict' ? landings[key]!.rounds : 0) + 1;
    landings[key] = { state: 'conflict', files: files.length, conflicts, rounds, ...(branch ? { branch } : {}) };
    linesVersion++;
    const where = conflicts.length ? conflicts.slice(0, 8).map((file) => `\`${file}\``).join(', ')
      + (conflicts.length > 8 ? ` and ${conflicts.length - 8} more` : '') : 'its files';
    if (rounds > LANDING_ROUNDS) {
      const caller = calledBy[key];
      msgs.push({ id: `conflict-${msgs.length}`, role: 'system', ts: Date.now(), to: caller && selectorAgent(caller) ? [caller] : [],
        text: `${label}'s work still conflicts with the task's branch in ${where} after ${LANDING_ROUNDS} tries: it stays on ${branch ?? 'its branch'}, not merged.` });
      return false;
    }
    msgs.push({ id: `conflict-${msgs.length}`, role: 'system', to: [agentSelector(key)], ts: Date.now(),
      text: `${label}'s work conflicts with the task's branch in ${where}: back to ${label}. `
        + 'The merge is in progress in your checkout: resolve it, commit, and end your turn.' });
    queueAgents([key]);
    return true;
  }

  /** The next agent whose work may land now: only in Do, while no main-line
   * turn works in the checkout (a paused main agent is not working) and its
   * own line is not preparing or in a turn. */
  function landable(): string | undefined {
    if (!concurrentAgents || !world || cancelled || stage !== 'do' || mainLineTurns > 0 || landingNow) return undefined;
    return Object.keys(landings).find((key) => landings[key]!.state === 'ready' && !lines.get(key)?.busy
      && (landRetryAt[key] ?? 0) <= Date.now());
  }

  /** Land every agent's ready work in the task's checkout. The main line calls
   * it where it waits or before it works, so nothing else uses the checkout
   * meanwhile; a conflict found now (the checkout moved) goes back too. */
  async function landReady(): Promise<void> {
    for (let key = landable(); key !== undefined; key = landable()) {
      const label = agentLabel(key);
      const branch = landings[key]!.branch;
      landingNow = key;
      let landed: AgentLanded | undefined;
      try {
        landed = await agentCheckouts.landAgentCheckout({ taskId, worldHandle: world as WorldHandle, agent: key, label });
      } catch (error) {
        if (cancelled || isCancellation(error)) throw error;
        // Not now (the checkout has a merge in progress, say): it stays ready,
        // tried again a minute later at the main line's next wait or turn.
        if (!landRetryAt[key]) msgs.push({ id: `${QUIET_NOTICE}landing-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
          text: `${label}'s work could not land yet (${clip(innermostMessage(error), 300)}): tavya tries again.` });
        landRetryAt[key] = Date.now() + 60_000;
      } finally {
        landingNow = undefined;
      }
      if (landed) delete landRetryAt[key];
      if (landed?.state === 'landed') {
        delete landings[key];
        changedFilesStale = true;
        msgs.push({ id: `landed-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
          text: `${label}'s work landed · ${filesText(landed.files.length)}` });
        // Its uncommitted edits went into a commit it did not make: say where,
        // before it looks for them in `git diff` (read at its next turn).
        if (landed.keptEdits) msgs.push({ id: `${QUIET_NOTICE}kept-${msgs.length}`, role: 'system', to: [agentSelector(MAIN_AGENT)], ts: Date.now(),
          text: keptEditsNotice(label, landed.kept ?? []) });
      } else if (landed?.state === 'conflict') handBack(key, landed.files, landed.conflicts ?? [], branch);
      else if (landed) delete landings[key];
      linesVersion++;
      await publish();
    }
  }

  /** The task is ending: stop every concurrent agent's turn and wait (at
   * most two minutes) for each to stop, so nothing works in a world that is
   * about to go; say which agents' work never landed (it stays on its branch). */
  async function endLines(why: 'landed' | 'cancelled'): Promise<void> {
    if (!concurrentAgents) return;
    drainingLines = true;
    for (const line of lines.values()) {
      line.stop ??= {};
      line.scope?.cancel();
    }
    agentQueue = agentQueue.filter((key) => !lineAgent(key));
    if (lines.size) await condition(() => !lines.size, '2 minutes');
    // Nothing works beside anything now: the guard goes too (its lease would end it later).
    await stopShareGuard();
    const unlanded = Object.entries(landings).filter(([, landing]) => landing.files > 0);
    if (unlanded.length && why === 'landed') msgs.push({ id: `unlanded-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
      text: unlanded.map(([key, landing]) => `${agentLabel(key)}'s work did not land: it stays on ${landing.branch ?? 'its branch'}.`).join('\n') });
  }

  type TurnPeer = { agent: string; label: string; roots: Array<{ name: string; root: string }> };
  /** The other agents working in this world as agent `key`'s turn starts,
   * and their trees (concurrent agents; its prompt lists them read-only): the
   * task checkout while a main-line turn works, and each live line's worktree. */
  function peersOf(key: string): TurnPeer[] | undefined {
    if (!concurrentAgents || !world) return undefined;
    const peers: TurnPeer[] = [];
    if (lineAgent(key) ? mainLineTurns > 0 : false)
      peers.push({ agent: MAIN_AGENT, label: agentLabel(MAIN_AGENT),
        roots: worldRepos(world as WorldHandle).map((repo) => ({ name: repo.name, root: repo.root })) });
    for (const line of lines.values()) if (line.key !== key && line.live && line.checkout)
      peers.push({ agent: line.key, label: agentLabel(line.key), roots: line.checkout.repos.map((repo) => ({ name: repo.name, root: repo.root })) });
    return peers.length ? peers : undefined;
  }

  /** Tell every other agent working now that agent `key` started or stopped
   * working beside them, and where its tree is (read-only to them). Quiet:
   * it reaches them live and wakes no one. */
  function notePeer(key: string, started: boolean, roots: string[]): void {
    const to = [...(mainLineTurns > 0 && key !== MAIN_AGENT ? [MAIN_AGENT] : []),
      ...[...lines.values()].filter((line) => line.key !== key && line.live).map((line) => line.key)];
    if (!to.length) return;
    const label = agentLabel(key);
    msgs.push({ id: `${QUIET_NOTICE}peer-${msgs.length}`, role: 'system', to: to.map(agentSelector), ts: Date.now(),
      text: started ? `${label} started working in ${roots.map((root) => `\`${root}\``).join(', ')} (read-only to you: read its files, \`git -C <path> diff\` shows its uncommitted edits).`
        : `${label} stopped working${roots.length ? `; its tree stays at ${roots.map((root) => `\`${root}\``).join(', ')}` : ''}.` });
  }

  /** What the task shows while it waits for concurrent agents at work. */
  function linesWaitView(): NonNullable<TaskView['waitingFor']> {
    const first = [...lines.keys()][0] ?? agentQueue.find(lineAgent) ?? Object.keys(landings)[0];
    return { kind: 'subagent', summary: `Waiting for ${first ? agentLabel(first) : 'the agents'}`, ...(first ? { participant: first } : {}) };
  }

  /** Continue-as-new only at a moment with no live line (§ 4): while lines
   * work it waits for a later boundary, and only once history has grown twice
   * as far does it stop starting lines and wait for the live ones to end. */
  async function linesDrained(): Promise<boolean> {
    if (!concurrentAgents || (!lines.size && landingNow === undefined)) return true;
    const grown = workflowInfo().historyLength - runStart.events;
    if (grown < 2 * (input.continueAfterEvents ?? CONTINUE_AFTER_EVENTS)) return false;
    drainingLines = true;
    await condition(() => cancelled || (!lines.size && landingNow === undefined));
    return !cancelled;
  }

  /** open_pr while agents still work (concurrent agents): Review starts once
   * every running agent turn has ended and its work landed. Paused agents do
   * not hold it, nor does work handed back LANDING_ROUNDS times. Ends early
   * when the main agent has something to read. */
  async function reviewAfterLines(): Promise<void> {
    while (linesBusy() && !cancelled && !mainUnread()) {
      await landReady();
      if (!linesBusy()) break;
      const first = [...lines.keys()][0] ?? agentQueue.find(lineAgent) ?? Object.keys(landings)[0];
      status = 'waiting';
      waitingFor = { kind: 'subagent', summary: `Review after ${first ? agentLabel(first) : 'the agents'}`,
        ...(first ? { participant: first } : {}) };
      const wakes = patched(LINES_WAKE);
      let version = linesVersion;
      await publish();
      if (!wakes) version = linesVersion;
      // Work that could not land yet is tried again within a minute.
      const retry = Object.keys(landRetryAt).length > 0;
      const wake = () => cancelled || linesVersion !== version || landable() !== undefined || mainUnread() || (wakes && !linesBusy());
      if (retry) await condition(wake, '1 minute');
      else await condition(wake);
    }
    waitingFor = undefined;
    if (changedFilesStale) await refreshChangedFiles();
  }

  /** Before Review: a called-in agent whose turn failed after the main agent
   * asked for it holds the task in Do, stopped (LINE_STOP_HOLDS). Retry runs
   * that agent again, as does a message calling it; Review anyway goes on to
   * Review without it; a message for the main agent returns the task to Do.
   * 'review' to go on, 'do' when the main agent has something to read. */
  async function holdForStoppedAgents(): Promise<'review' | 'do' | 'cancelled'> {
    for (;;) {
      const key = Object.keys(stoppedAgents).find((agent) => stoppedAgents[agent]!.holdsReview);
      if (!key || cancelled) return cancelled ? 'cancelled' : 'review';
      const stop = stoppedAgents[key]!;
      const heard = msgs.length;
      lineStopHold = key;
      reviewAnyway = false;
      retryRequested = false;
      confirmed = false;
      status = 'blocked';
      error = `${agentLabel(key)} stopped: ${stop.error}`;
      waitingFor = { kind: 'human', reason: 'error', audience: ['@creator'], participant: key, detail: stop.error };
      await publish();
      await condition(() => cancelled || retryRequested || reviewAnyway || !stoppedAgents[key] || mainUnreadSince(heard));
      lineStopHold = undefined;
      waitingFor = undefined;
      error = undefined;
      status = 'active';
      if (cancelled) return 'cancelled';
      if (reviewAnyway) {
        reviewAnyway = false;
        for (const agent of Object.keys(stoppedAgents)) delete stoppedAgents[agent]!.holdsReview;
        return 'review';
      }
      if (retryRequested) {
        retryRequested = false;
        delete stoppedAgents[key];
        queueAgents([key]);
        linesVersion++;
      }
      if (mainUnreadSince(heard)) return 'do';
      // It runs again (Retry, or a message that called it): Review waits for it as before.
      await publish();
      if (linesBusy()) await reviewAfterLines();
      if (cancelled) return 'cancelled';
      if (mainUnread()) return 'do';
    }
  }

  /** Waits of agents other than the main one, beside the task's (PARTICIPANT_WAITS). */
  function agentsWaiting(): boolean { return Object.keys(participantWaits).some((key) => !stagePaused.has(key)); }

  /** What a continued run takes over: every wait watched in the background. */
  function carriedWaits(): Record<string, ParticipantWait> | undefined {
    const carried = Object.entries(participantWaits).filter(([key]) => !stagePaused.has(key));
    return carried.length ? Object.fromEntries(carried) : undefined;
  }

  /** How loudly an ask was asked (pause's urgency and headline), for the wait that shows it. */
  function askLoudness(needsInput: AgentWait['needsInput']): { urgency?: Urgency; headline?: string } {
    return { ...(needsInput?.urgency ? { urgency: needsInput.urgency } : {}), ...(needsInput?.headline ? { headline: needsInput.headline } : {}) };
  }

  /** The question an agent's wait asked, as `waitForAgent` shows it: an ask
   * of the Responder is answered from the queue, and shows as such. */
  function waitAsk(ask: ParticipantWait['ask']): AgentWaitHooks['ask'] {
    if (!ask || ask.kind === 'responder') return undefined;
    if (ask.kind === 'human') return ask;
    return { kind: 'parent', detail: ask.detail, ...(ask.items ? { items: ask.items } : {}),
      ...(ask.reviewerTask ? { reviewerTask: ask.reviewerTask } : {}) };
  }

  /** End agent `key`'s own wait without resuming it: what called it brings its own message. */
  function endParticipantWait(key: string): void {
    if (!participantWaits[key]) return;
    delete participantWaits[key];
    delete participantWaitViews[key];
    participantWaitsVersion++;
  }

  /**
   * Watch agent `key`'s own pause beside the task (PARTICIPANT_WAITS): the
   * shared `waitForAgent`, run as a background coroutine, or for
   * `wait_for_subtasks` the sub-tasks it named. When it ends, a note addressed
   * to the agent queues it, and it resumes its own session at the next turn
   * boundary (at once while the task is parked). A later turn of it replaces
   * the wait (a new pause) or ends it (an answer to its question).
   */
  function watchParticipantWait(key: string, entry: ParticipantWait): void {
    participantWaits[key] = entry;
    participantWaitsVersion++;
    const current = () => participantWaits[key] === entry && !cancelled;
    const show = async (view: NonNullable<TaskView['waitingFor']>) => {
      if (!current()) return;
      participantWaitViews[key] = { ...view, participant: key };
      participantWaitsVersion++;
      await publish();
    };
    let ended: Promise<string | undefined>;
    const subTasks = entry.subTasks;
    if (subTasks) {
      void show({ kind: 'subtask', detail: `Waiting for ${subTasks.length === 1 ? 'its sub-task' : `its ${subTasks.length} sub-tasks`}` });
      ended = condition(() => !current() || subTasks.some((id) => !outstanding.has(id))).then(() => {
        const done = subTasks.filter((id) => !outstanding.has(id));
        return `(Resumed: ${done.length === subTasks.length ? `your sub-task${done.length > 1 ? 's have' : ' has'} finished`
          : `${done.length} of your ${subTasks.length} sub-tasks ${done.length > 1 ? 'have' : 'has'} finished`}: ${done.join(', ')}. `
          + 'What they reported reaches the main agent; read their files with read_task_file, or their branches with import_task_branch.)';
      });
    } else {
      const ask = entry.ask;
      ended = waitForAgent(entry.wait, {
        world,
        ...(input.waitMinuteMs ? { minuteMs: input.waitMinuteMs } : {}),
        ...(entry.until !== undefined ? { untilMs: entry.until } : {}),
        // Its question's items, so a deadline with no answer says they stay open.
        ...(waitAsk(ask) ? { ask: waitAsk(ask) } : {}),
        park: async (next) => {
          if (next.until !== undefined) entry.until = next.until;
          // Asking the Responder: it answers at once, from the queue.
          await show(ask?.kind === 'responder'
            ? { kind: 'responder', detail: ask.detail, ...(next.until !== undefined ? { until: next.until } : {}), ...(next.jobs ? { jobs: next.jobs } : {}) }
            : next);
        },
        interrupted: () => !current(),
      });
    }
    void ended.then(async (note) => {
      if (!current()) return;
      endParticipantWait(key);
      msgs.push({ id: `wait-${msgs.length}`, role: 'user', to: [agentSelector(key)], ts: Date.now(),
        text: note ?? '(Resumed: your pause is over.)' });
      queueAgents([key], runningParticipant);
      await publish();
    }, (error) => {
      if (isCancellation(error)) return;
      log.warn('agent wait failed', { participant: key, e: String(error) });
      if (!current()) return;
      endParticipantWait(key);
      msgs.push({ id: `wait-${msgs.length}`, role: 'user', to: [agentSelector(key)], ts: Date.now(),
        text: `(Resumed: tavya could not keep watching your pause: ${String(error).slice(0, 300)}. Call pause again to keep waiting.)` });
      const before = agentQueue;
      queueAgents([key], runningParticipant);
      showQueued(before);
    });
  }

  /**
   * A question that names no one, on a task an agent created: put to that
   * agent (its task's main agent) as a sub-task's question goes to its parent,
   * in a message it answers with message_agent — to the agent that asked — or
   * passes to people with escalate. The wait names that task (`reviewerTask`),
   * which is what lets it escalate. Undefined when a person created the task,
   * its creator no longer works, or it could not be asked: people are asked
   * (ASK_CREATOR_AGENT). Since ASK_CREATOR_CHAIN, "its creator" is the nearest
   * agent still working up the chain of tasks that created it: people are
   * asked only when none works.
   */
  async function askCreatorAgent(asker: string, detail: string, items?: string[], loud?: { urgency?: Urgency; headline?: string })
    : Promise<{ kind: 'parent'; reviewerTask: string; detail: string; items?: string[] } | undefined> {
    if (managedByParent || !multiAgent || !patched(ASK_CREATOR_AGENT)) return undefined;
    const chain = patched(ASK_CREATOR_CHAIN);
    const creator = chain ? await coreChild.creatorAgent(taskId, { chain: true }) : await coreChild.creatorAgent(taskId);
    if (!creator?.live) return undefined;
    if (!(await sendCreatorAsk(creator, asker, detail))) return undefined;
    watchCreatorAsk(creator.taskId, asker, detail, chain, loud);
    return { kind: 'parent', reviewerTask: creator.taskId, detail, ...(items ? { items } : {}) };
  }

  /** Put agent `asker`'s question to `creator`'s agent (askCreatorAgent): false when it could not be told. */
  async function sendCreatorAsk(creator: { taskId: string; role: string; task: string; via?: string[] }, asker: string,
    detail: string, movedFrom?: string): Promise<boolean> {
    const asking = asker === MAIN_AGENT ? creator.task : `${creator.task}'s ${agentLabel(asker)}`;
    // Asked of an agent above the one that created it: the ended tasks between, as it reads them.
    const lineage = creator.via?.length ? `made by ${creator.via.join(', made by ')}, which you made` : 'which you created';
    const ask: Message = {
      id: `u-ask-${taskId}-${workflowInfo().runId}-${++liveReviewAsks}`,
      role: 'user', author: `task:${taskId}`, authorLabel: creator.task,
      to: [agentSelector(creator.role)], ts: Date.now(),
      text: `${asking} ("${input.title}", ${lineage}) asks you:\n\n${detail}\n\n`
        + (creator.via?.length ? `You are asked as the nearest agent above it still working${movedFrom ? ` (${movedFrom} stopped before it answered)` : ''}. ` : '')
        + `It waits for your answer: reply with message_agent (task_id: "${taskId}"${asker === MAIN_AGENT ? '' : `, role: "${asker}"`}). `
        + `If only a person can answer, escalate it to them (escalate with task_id: "${taskId}").`,
    };
    try {
      await getExternalWorkflowHandle(creator.taskId).signal(followUpSignal, ask, creator.role);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * While agent `asker` waits on the agent that created the task for an
   * answer, check every LIVE_REVIEW_CHECK_MS that its task still works, as a
   * live Review does: once it does not (finished, cancelled, failed), nothing
   * would ever answer, so the question goes to the person behind it ("the
   * creator"), and the wait is theirs from then on. With `chain`
   * (ASK_CREATOR_CHAIN) it first goes to the next agent above that still
   * works, and is watched there: only upward, so at most once per task in the
   * chain (CREATOR_ASK_MOVES bounds it besides).
   */
  function watchCreatorAsk(firstAsked: string, asker: string, detail: string, chain = false, loud?: { urgency?: Urgency; headline?: string }): void {
    let creatorTask = firstAsked;
    const own = (view: TaskView['waitingFor'] | undefined) => view?.kind === 'parent' && view.reviewerTask === creatorTask
      && (view.participant ?? MAIN_AGENT) === asker;
    const asked = () => !cancelled && (asker === MAIN_AGENT ? own(waitingFor)
      : participantWaits[asker]?.ask?.kind === 'parent' && (participantWaits[asker]!.ask as { reviewerTask?: string }).reviewerTask === creatorTask);
    const checkMs = input.liveReviewCheckMs ?? LIVE_REVIEW_CHECK_MS;
    const withoutReviewer = ({ reviewerTask: _gone, ...rest }: NonNullable<TaskView['waitingFor']>) => rest;
    let moves = 0;
    // Since when the agent asked now has had the question, if it answers within a bound (CREATOR_ASK_PATIENCE).
    const patience = patched(CREATOR_ASK_PATIENCE) ? input.creatorAskPatienceMs ?? CREATOR_ASK_PATIENCE_MS : undefined;
    let askedAt = Date.now();
    void (async () => {
      // The wait on it is set up just after it is asked (parked, or the asker's own entry).
      if (!(await condition(asked, checkMs))) return;
      while (asked()) {
        const left = patience === undefined ? checkMs : Math.max(0, Math.min(checkMs, askedAt + patience - Date.now()));
        if (await condition(() => !asked(), left)) return;
        const unanswered = patience !== undefined && Date.now() >= askedAt + patience;
        const now = unanswered ? undefined : chain ? await coreChild.creatorAgent(taskId, { chain: true, asked: creatorTask }) : await coreChild.creatorAgent(taskId);
        if (!asked()) return;
        if (!unanswered && now?.live !== false && (!chain || !now || now.taskId === creatorTask)) continue;
        if (!unanswered && chain && now?.live && moves < CREATOR_ASK_MOVES) {
          // The agent asked stopped before it answered: the next one above that works is asked instead.
          if (await sendCreatorAsk(now, asker, detail, 'the agent asked before you')) {
            moves++;
            askedAt = Date.now();
            const previous = creatorTask;
            creatorTask = now.taskId;
            routeQuestion(asker, now.taskId);
            if (asker !== MAIN_AGENT) {
              const entry = participantWaits[asker]!;
              entry.ask = { ...entry.ask!, reviewerTask: now.taskId } as typeof entry.ask;
              const view = participantWaitViews[asker];
              if (view) participantWaitViews[asker] = { ...view, reviewerTask: now.taskId };
              participantWaitsVersion++;
            }
            if (waitingFor?.kind === 'parent' && waitingFor.reviewerTask === previous && (waitingFor.participant ?? MAIN_AGENT) === asker)
              waitingFor = { ...waitingFor, reviewerTask: now.taskId };
            msgs.push({ id: `ask-moved-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
              text: `The agent asked stopped working before it answered, so the question goes to ${now.creator}, the nearest agent above still working.` });
            await publish();
            continue;
          }
        }
        // As loudly as it was asked (a code or phone prompt rings critical, #1784).
        const human = { kind: 'human' as const, audience: ['@creator'], detail,
          ...(loud?.urgency ? { urgency: loud.urgency } : {}), ...(loud?.headline ? { headline: loud.headline } : {}) };
        if (asker !== MAIN_AGENT) {
          const question = msgs.findLast((m) => m.role === 'agent' && messageAuthor(m) === asker && m.asks);
          if (question) await deliverReply(question, human.audience, true);
          const entry = participantWaits[asker]!;
          entry.ask = { ...human, ...(entry.ask?.items ? { items: entry.ask.items } : {}) };
          const view = participantWaitViews[asker];
          if (view) participantWaitViews[asker] = { ...withoutReviewer(view), ...human };
          participantWaitsVersion++;
        }
        if (own(waitingFor)) waitingFor = { ...withoutReviewer(waitingFor!), ...human };
        msgs.push({ id: `ask-moved-${msgs.length}`, role: 'system', to: [], ts: Date.now(),
          text: unanswered ? `The agent asked did not answer within ${patienceWords(patience!)}, so the question goes to people.`
            : chain ? 'The agent asked stopped working before it answered, and no agent above it still works, so the question goes to people.'
            : 'The task that created this one stopped working before it answered, so the question goes to people.' });
        await publish();
        return;
      }
    })();
  }

  /** Record on agent `asker`'s open question that it went to task `to`'s agent (ASK_ROUTE_RECORDED). */
  function routeQuestion(asker: string, to: string | undefined, text?: string): void {
    if (!to || !patched(ASK_ROUTE_RECORDED)) return;
    const question = msgs.findLast((m) => m.role === 'agent' && messageAuthor(m) === asker && (m.asks || (text !== undefined && m.text.trim() === text.trim())));
    // Never over people it was asked of (escalate_to_human's audience).
    if (question && (question.to ?? []).every((selector) => selector.startsWith('task:'))) question.to = [`task:${to}`];
  }

  /** Whether a question's route is just the default "the creator": the agent that created the task, if one did. */
  const creatorOnly = (audience: readonly string[]): boolean => audience.length === 1 && audience[0] === '@creator';

  /**
   * Agent `key` (not the main one) asks a question: said in the conversation
   * as its own words and marked as an ask (it stays open on the task's list
   * until answered), then put to the people it named, else the task's input
   * route — a sub-task's parent, else an agent Responder (from the queue),
   * else the Responder's people or the creator. Whoever answers, the answer is
   * addressed to it: a person's reply in the console goes to the agent that
   * asked them, a parent's comment to `parentAsker`, the Responder's reply to
   * its caller.
   */
  async function askFor(key: string, needsInput: NonNullable<AgentWait['needsInput']>, reply: Message | undefined,
    raiseType?: RaiseType): Promise<NonNullable<ParticipantWait['ask']>> {
    const text = needsInput.message?.trim();
    let question = reply;
    if (!question || (text && text !== question.text.trim())) {
      const state = participantSessions[key];
      const caughtUp = !!state && state.seen === msgs.length;
      question = { id: `ask-${msgs.length}`, role: 'agent', author: key, ts: Date.now(), to: [],
        text: text || `${agentLabel(key)} paused for your input.` };
      msgs.push(question);
      if (caughtUp) state!.seen = msgs.length;
    }
    question.asks = true;
    if (needsInput.attachments?.length) question.attachments = needsInput.attachments;
    const items = messageAskIds(question);
    const detail = question.text;
    const urgency = { ...(needsInput.urgency ? { urgency: needsInput.urgency } : {}), ...(needsInput.headline ? { headline: needsInput.headline } : {}) };
    if (needsInput.audience?.length) {
      await deliverReply(question, needsInput.audience, true);
      return { kind: 'human', audience: [...needsInput.audience], detail, ...urgency, items };
    }
    if (managedByParent && await notifyParent(raiseType ?? 'needs_info', `${agentLabel(key)} asks: ${detail}`)) {
      parentAsker = key;
      routeQuestion(key, input.parentTaskId);
      return { kind: 'parent', detail, items };
    }
    if (routedInputResponder && liveResponder?.kind === 'agent' && key !== 'responder' && participantKeys().includes('responder')) {
      question.to = [agentSelector('responder')];
      calledBy.responder = agentSelector(key);
      queueAgents(['responder'], runningParticipant);
      return { kind: 'responder', detail, items };
    }
    const audience = liveResponder?.kind === 'human' && liveResponder.audience?.length ? [...liveResponder.audience] : ['@creator'];
    // The Responder's own question, or anyone's routed to "the creator": the
    // agent above the task, if an agent created it — not the person behind it.
    const toCreator = creatorOnly(audience) ? await askCreatorAgent(key, detail, items, urgency) : undefined;
    if (toCreator) { routeQuestion(key, toCreator.reviewerTask); return toCreator; }
    await deliverReply(question, audience, true);
    // By the Responder route: an agent Responder could have answered it (wiki features/automation-tips).
    return { kind: 'human', audience, detail, ...urgency, items, route: 'responder' as const };
  }

  /** The Responder passed a question from agent `caller` on (escalate): the
   * question goes to those people, and the asker's wait shows them. */
  function takeReroute(caller: string): Promise<void> | undefined {
    const reroute = pendingReroute;
    const asker = selectorAgent(caller);
    if (!reroute || !asker || asker === MAIN_AGENT) return undefined;
    pendingReroute = undefined;
    return (async () => {
      const question = msgs.findLast((m) => m.role === 'agent' && messageAuthor(m) === asker && m.asks);
      if (question) await deliverReply(question, reroute.audience, true);
      const entry = participantWaits[asker];
      if (entry?.ask) {
        entry.ask = { kind: 'human', audience: [...reroute.audience], detail: entry.ask.detail, ...(entry.ask.items ? { items: entry.ask.items } : {}) };
        const view = participantWaitViews[asker];
        if (view) participantWaitViews[asker] = { ...view, kind: 'human', audience: [...reroute.audience], ...(reroute.detail ? { detail: reroute.detail } : {}) };
        participantWaitsVersion++;
      }
    })();
  }

  /**
   * After a turn of agent `key` run from the queue: start the pause it asked
   * for — `pause` (time, jobs, a question), `raise_to_parent`,
   * `wait_for_subtasks` — beside the task (PARTICIPANT_WAITS). True when it
   * now waits: its caller then hears from it when it is done. A turn that asks
   * for none leaves an earlier pause going on; one that left a job it started
   * running is reminded once, as the main agent is.
   */
  async function participantPauses(key: string, turn: AgentTurnResult & { reply?: Message }): Promise<boolean> {
    const subTasks = turn.waitForSubtasks ? [...outstanding] : [];
    if (!turn.wait && !turn.raise && !subTasks.length) {
      const reminder = unattendedJobsReminder(turn);
      if (reminder && patched(PARTICIPANT_WAITS)) {
        msgs.push({ id: `jobs-${msgs.length}`, role: 'user', to: [agentSelector(key)], text: reminder, ts: Date.now() });
        queueAgents([key]);
      }
      return false;
    }
    if (!patched(PARTICIPANT_WAITS)) return false;
    if (turn.wait) {
      const ask = turn.wait.needsInput ? await askFor(key, turn.wait.needsInput, turn.reply) : undefined;
      watchParticipantWait(key, { wait: turn.wait, ...(ask ? { ask } : {}) });
    } else if (turn.raise) {
      const message = turn.raise.detail?.trim() || turn.reply?.text.trim();
      const ask = await askFor(key, message ? { message } : {}, turn.reply, turn.raise.type);
      watchParticipantWait(key, { wait: { needsInput: {} }, ask });
    } else watchParticipantWait(key, { wait: {}, subTasks });
    await publish();
    return true;
  }

  /**
   * A Reviewer's or Responder's pause inside the stage that called it
   * (PARTICIPANT_WAITS): the stage waits — serving agents called meanwhile —
   * until its jobs finish, its time is up, or a message to it arrives (an
   * answer to its question), and returns the note to resume it with
   * (undefined: what interrupted it brings its own message). `ended` also
   * ends it: the stage was decided meanwhile (a person's Confirm).
   */
  async function stagePause(key: string, turn: AgentTurnResult & { reply?: Message }, ended: () => boolean): Promise<string | undefined> {
    const wait = turn.wait!;
    const mark = msgs.length;
    const ask = wait.needsInput ? await askFor(key, wait.needsInput, turn.reply) : undefined;
    const held = { status, waitingFor };
    const entry: ParticipantWait = { wait, ...(ask ? { ask } : {}) };
    participantWaits[key] = entry;
    stagePaused.add(key);
    participantWaitsVersion++;
    turnOwners.push(key);
    try {
      return await waitForAgent(wait, {
        world,
        ...(input.waitMinuteMs ? { minuteMs: input.waitMinuteMs } : {}),
        ...(waitAsk(ask) ? { ask: waitAsk(ask) } : {}),
        park: async (next) => {
          status = 'waiting';
          waitingFor = { ...(ask?.kind === 'responder' ? { kind: 'responder' as const, detail: ask.detail,
            ...(next.until !== undefined ? { until: next.until } : {}), ...(next.jobs ? { jobs: next.jobs } : {}) } : next), participant: key };
          participantWaitViews[key] = waitingFor;
          await publish();
        },
        // A message to the main agent ends it too: the asker has its answer (a
        // Responder's pause), or a person sent the work back (a Reviewer's, in
        // Review). Before, it sat unread until the pause ended (ASKER_WAKES, #1391).
        interrupted: () => cancelled || halted() || ended() || msgs.slice(mark).some((m) => addressedTo(m, key))
          || (key !== MAIN_AGENT && mainUnreadSince(mark) && patched(ASKER_WAKES)),
        serveable: () => agentsQueued() && !cancelled,
        serve: async () => { await runCalledAgents(); },
      });
    } finally {
      turnOwners.pop();
      stagePaused.delete(key);
      if (participantWaits[key] === entry) endParticipantWait(key);
      ({ status, waitingFor } = held);
    }
  }

  /** What the task shows while it waits for other agents' own pauses: the one
   * a person is most likely to act on (a question, then a job, then a time),
   * naming whose it is; every job any of them watches keeps the world awake. */
  function agentsWaitView(): NonNullable<TaskView['waitingFor']> {
    const rank = (view: NonNullable<TaskView['waitingFor']>) => ['human', 'parent', 'responder', 'job', 'subtask', 'timer'].indexOf(view.kind);
    const waiting = Object.keys(participantWaits).filter((key) => !stagePaused.has(key))
      .map((key) => participantWaitViews[key] ?? { kind: 'timer' as const, detail: 'Waiting', participant: key });
    const first = [...waiting].sort((a, b) => rank(a) - rank(b))[0]!;
    const jobs = [...new Set(waiting.flatMap((view) => view.jobs ?? []))];
    return { ...first, ...(jobs.length ? { jobs } : {}) };
  }

  /** The main agent's turn asked nothing while other agents still wait on their
   * own pauses: the task waits for them (as for sub-tasks), until the main
   * agent has something to read, Open PR, a sub-task's news, or none of them
   * waits or is queued any more. An agent whose wait just ended is queued, not
   * waiting: it runs here before anything is decided, or its result (often
   * for the main agent, which called it) would miss the report. */
  async function waitForAgents(): Promise<void> {
    const decided = () => cancelled || mainUnread() || prRequested || raises.length > 0 || settled.length > 0;
    // Concurrent agents at work hold it too (linesBusy), as their pauses do.
    const busy = () => agentsWaiting() || agentsQueued() || linesBusy();
    while (!decided() && busy()) {
      if (agentsQueued()) { await runCalledAgents(); continue; }
      const version = participantWaitsVersion;
      const lineVersion = linesVersion;
      status = 'waiting';
      waitingFor = agentsWaiting() ? agentsWaitView() : linesWaitView();
      await publish();
      await waitServing(() => decided() || agentsQueued() || !busy() || participantWaitsVersion !== version || linesVersion !== lineVersion,
        Object.keys(landRetryAt).length ? 60_000 : undefined);
    }
    waitingFor = undefined;
  }

  /** A permanent co-ordinator's longest rest (ms); undefined for any other task. */
  function coordinatorRestMs(): number | undefined {
    return permanentCoordinator ? permanentCoordinator.wakeHours * 60 * (input.waitMinuteMs ?? 60_000) : undefined;
  }

  /** Wait for `ready`, and for a permanent co-ordinator at most its interval
   * (the interval in force: an edit re-times the wait from when it began): a
   * rest that ran out wakes it with a check-in. True unless it ran out. */
  async function waitOrCheckIn(ready: () => boolean): Promise<boolean> {
    coordinatorFailures = 0; // it got here: it is healthy
    const restingSince = Date.now();
    for (;;) {
      const epoch = coordinatorEpoch;
      const restMs = coordinatorRestMs();
      const woke = await waitServing(() => ready() || coordinatorEpoch !== epoch,
        restMs === undefined ? undefined : Math.max(0, restingSince + restMs - Date.now()));
      if (coordinatorEpoch !== epoch && !ready()) {
        if (waitingFor?.kind === 'timer' && waitingFor.summary === 'Checks in') {
          waitingFor = coordinatorRestWait(restingSince);
          await publish();
        }
        continue;
      }
      if (!woke && permanentCoordinator && !cancelled)
        msgs.push({ id: `check-in-${msgs.length}`, role: 'user', text: coordinatorCheckIn(permanentCoordinator), ts: Date.now() });
      return woke;
    }
  }

  /** What a resting co-ordinator says it is waiting for. */
  function coordinatorRestWait(restingSince: number) {
    return { kind: 'timer' as const, summary: 'Checks in', detail: `Checks in again within ${wakeIntervalText(permanentCoordinator!.wakeHours)}`,
      until: restingSince + coordinatorRestMs()! };
  }

  /** A permanent co-ordinator's turn ended asking nothing: it rests until its
   * next check-in, a message to it, or Open PR. Nobody is asked; whoever it
   * answered hears its reply as news (UNASKED_REPLY_NEWS). */
  async function coordinatorRest(): Promise<void> {
    if (speakersReply && patched(UNASKED_REPLY_NEWS)) await replyUnasked();
    stage = 'do';
    status = 'waiting';
    waitingFor = coordinatorRestWait(Date.now());
    await publish();
    await waitOrCheckIn(() => cancelled || prRequested || mainUnread());
    waitingFor = undefined;
  }

  /** After the main agent was stopped: it waits, like a terminal after Ctrl+C,
   * for the next message to it (or Open PR). True when the task was cancelled. */
  async function waitAfterStop(): Promise<boolean> {
    const mark = msgs.length;
    stage = 'do';
    status = 'waiting';
    // Whoever stopped it is at the keyboard; an agent's stop asks the creator.
    const audience = lastStoppedBy?.startsWith('user:') ? [lastStoppedBy] : ['@creator'];
    waitingFor = { kind: 'human', audience, detail: 'Stopped. Send a message to continue.' };
    await publish();
    await waitOrCheckIn(() => cancelled || prRequested || mainUnreadSince(mark));
    waitingFor = undefined;
    status = 'active';
    return cancelled;
  }

  /** Wait for `ready` while staying responsive to agents called meanwhile:
   * each runs at once (the task is parked, so nothing else is working) and the
   * wait resumes unless it is now ready. Before 1.27 it is a plain condition. */
  async function waitServing(ready: () => boolean, timeoutMs?: number): Promise<boolean> {
    // A pull request landing while the agent waits refreshes "Changed files"
    // (only ever set where CHANGED_FILES_AFTER_LANDING was taken).
    const landed = () => changedFilesStale && stage === 'do' && !cancelled;
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    if (!multiAgent) {
      for (;;) {
        const wake = () => ready() || landed();
        const woke = deadline === undefined ? (await condition(wake), true)
          : await condition(wake, Math.max(0, deadline - Date.now()));
        if (ready()) return true;
        if (!woke) return false;
        if (!landed()) return true;
        await refreshChangedFiles();
      }
    }
    for (;;) {
      // Concurrent agents' finished work lands while the main line waits.
      const wake = () => ready() || (agentsQueued() && !cancelled) || landed() || landable() !== undefined;
      const woke = deadline === undefined ? (await condition(wake), true)
        : await condition(wake, Math.max(0, deadline - Date.now()));
      if (ready()) return true;
      if (!woke) return false;
      if (landed()) { await refreshChangedFiles(); continue; }
      if (landable() !== undefined) { await landReady(); continue; }
      await runCalledAgents();
    }
  }

  /** Validate the exact integration candidate without replaying human Review.
   * Human authorization is about task intent. v1.18 resumes the same Do agent
   * and conversation to inspect the CI-green proposal head; older pins retain
   * the historical Confirm-agent commands exactly for replay compatibility. */
  async function integrationReview(): Promise<'confirm' | 'revise' | 'human'> {
    const reviewed = Object.entries(landing.authorizedHeads ?? {})
      .map(([key, head]) => `- ${key}: ${head}`).join('\n') || '- no prior head was recorded';
    const repaired = Object.entries(prHeadMap(prs))
      .map(([key, head]) => `- ${key}: ${head}`).join('\n') || '- no changed PR head';

    if (doOwnsIntegrationReview) {
      const prompt = `This is the FINAL AUTOMATED INTEGRATION verification of the exact candidate at the front of the landing queue. A person already authorized the task's intent; do not ask them to re-review a mechanical base update merely because the commit SHA changed.

Original task intent:
-----
${input.prompt}
-----

Heads that received the last full Review:
${reviewed}

Current exact candidate heads:
${repaired}

Inspect the complete current diff and specifically compare its delta from the reviewed heads. Confirm the candidate includes the current target, and run relevant tests. This is a verification turn: do not edit or commit files, and do not call open_pr. Call confirm_decision exactly once:
- action:"confirm" only when this exact candidate remains within the authorized intent and is safe to land now;
- action:"revise" with actionable text when you can repair it in your next Do turn;
- action:"reject" when the delta is ambiguous, materially changes scope/behavior, or needs a human decision. A reject here escalates to human Review; it does not cancel the task.`;
      msgs.push({ id: `integration-${msgs.length}`, role: 'user', text: prompt, ts: Date.now() });
      let turn = await doTurn();
      // A verification that pauses for its tests (a durable job, or a timer) is
      // resumed for its decision when they finish, as a Do turn is: ending it
      // without one sent an intact candidate back to human Review (#610).
      for (let resumes = 0; !turn.confirmDecision && resumes < INTEGRATION_REVIEW_RESUMES
        && !cancelled && patched('software-dev-integration-review-pause-v1'); resumes++) {
        const reminder = unattendedJobsReminder(turn);
        let note: string | undefined;
        if (turn.wait && !turn.wait.needsInput) {
          const held = { status, waitingFor };
          note = await waitForAgent(turn.wait, {
            world,
            ...(input.waitMinuteMs ? { minuteMs: input.waitMinuteMs } : {}),
            park: async (next) => { status = 'waiting'; waitingFor = next; await publish(); },
            interrupted: () => cancelled || mainUnread(),
          });
          ({ status, waitingFor } = held);
          await publish();
          if (cancelled) break;
          note = `${note ?? '(Resumed: your wait was interrupted by the message above.)'}\n\nFinish this verification: call confirm_decision exactly once.`;
        } else if (reminder) {
          note = reminder;
        } else break;
        msgs.push({ id: `integration-wait-${msgs.length}`, role: 'user', text: note, ts: Date.now() });
        turn = await doTurn();
      }
      const decision = turn.confirmDecision;
      if (decision?.action === 'confirm') return 'confirm';
      if (decision?.action === 'revise') {
        msgs.push({
          id: `ir-${msgs.length}`,
          role: 'user',
          text: decision.text || 'Your exact-candidate verification found that the proposal still needs changes. Repair it, verify it, and call open_pr again.',
          ts: Date.now(),
        });
        return 'revise';
      }
      return 'human';
    }

    const configured = softwareDevConfirmLayers.filter((layer) => layer.kind === 'agent');
    const layers: ConfirmLayer[] = configured.length ? configured : [{ kind: 'agent' }];
    for (const layer of layers) {
      const guidance = layer.prompt?.trim()
        ? `\n\nAdditional configured review guidance:\n${layer.prompt.trim()}`
        : '';
      const decision = await confirmTurn({
        ...layer,
        kind: 'agent',
        prompt: `${frontHeldLanding
          ? 'This is the FINAL AUTOMATED INTEGRATION review of the exact candidate at the front of the landing queue.'
          : 'This is an AUTOMATED INTEGRATION-REPAIR review.'} A person already authorized the task's intent; do not ask them to re-review a mechanical base update merely because the commit SHA changed.

Original task intent:
-----
{{prompt}}
-----

Heads that received the last full Review:
${reviewed}

Current exact candidate heads:
${repaired}

Inspect the complete current diff and specifically compare its delta from the reviewed heads. Confirm the candidate includes the current target, and run relevant tests. Call confirm_decision exactly once:
- action:"confirm" only when this exact candidate remains within the authorized intent and is safe to land now;
- action:"revise" with actionable text when the Do agent can repair it;
- action:"reject" when the delta is ambiguous, materially changes scope/behavior, or needs a human decision. A reject here escalates to human Review; it does not cancel the task.${guidance}`,
      });
      if (decision?.action === 'confirm') continue;
      if (decision?.action === 'revise') {
        msgs.push({
          id: `ir-${msgs.length}`,
          role: 'user',
          text: decision.text || 'Automated integration review found that the repair still needs changes.',
          ts: Date.now(),
        });
        return 'revise';
      }
      return 'human';
    }
    return 'confirm';
  }

  /** Record a child's eventual settlement so the management loop can react. */
  function trackChild(childTaskId: string, child: ChildWorkflowHandle<typeof softwareDev>) {
    child.result().then(
      (res) => {
        if (durableChildSettlement && (res as { lifecycleReplacement?: boolean }).lifecycleReplacement) {
          // The child goes on in a successor run this handle cannot follow, so
          // it is reread at the barrier like a restored child.
          if (patched('software-dev-forget-replaced-child-handle-v1')) {
            childHandles.delete(childTaskId);
            droppedChildHandles++;
          }
          return;
        }
        settled.push({ childTaskId, stage: (res as { stage: Stage }).stage });
        noteShipmentSettled(childTaskId, (res as { stage: Stage }).stage);
      },
      (err) => {
        settled.push({ childTaskId, stage: 'failed', detail: describeError(err) });
        noteShipmentSettled(childTaskId, 'failed');
      },
    );
  }

  /** Post-landing cancellation (v1.30): stop the agent, close unapproved pull
   * requests, let approved ones settle, and end done with what landed. */
  async function finish(): Promise<{ stage: Stage }> {
    // Sub-tasks of the agent's stop; pull requests not yet approved close, and
    // the rest land as reviewed. The world stays until every one has settled:
    // a landing uses it.
    const others: string[] = [];
    for (const cid of outstanding) {
      const lane = shipments.some((shipment) => shipment.childTaskId === cid && shipment.state === 'open');
      if (!lane) others.push(cid);
      await getExternalWorkflowHandle(cid).signal(lane ? closePullRequestSignal : cancelSignal).catch(() => undefined);
    }
    if (others.length) await condition(() => others.every((cid) => settled.some((s) => s.childTaskId === cid)), '10 seconds');
    const quietWait = settlementWait(input.pullRequestRecheckMs ?? 60_000);
    for (;;) {
      const open = openShipments();
      if (!open.length) break;
      status = 'waiting';
      waitingFor = { kind: 'subtask', detail: `Finishing: waiting for ${open.length === 1
        ? `the pull request for "${open[0]!.checkout}"` : `${open.length} pull requests`} to land or close` };
      if (!(await quietWait(open, () => openShipments().length !== open.length, '1 minute'))) {
        const children = await coreChild.settledChildTasks(taskId, open.map((shipment) => shipment.childTaskId)).catch(() => []);
        for (const child of children) noteShipmentSettled(child.taskId, child.stage);
      }
    }
    await refreshChangedFiles();
    stage = 'done';
    status = 'done';
    waitingFor = undefined;
    const landed = shipments.filter((shipment) => shipment.state === 'landed').map((shipment) => `"${shipment.checkout}"`);
    const closed = shipments.filter((shipment) => shipment.state !== 'landed').map((shipment) => `"${shipment.checkout}"`);
    const note = `Finished. Landed: ${landed.join(', ') || 'nothing'}.${closed.length ? ` Closed without landing: ${closed.join(', ')}.` : ''}`;
    reviewInfo = { ...reviewInfo, summary: reviewInfo?.summary ? `${reviewInfo.summary}\n\n${note}` : note };
    await publish();
    const remoteWorld = world ? releaseWorldOnCompletion(world) : false;
    await core.destroyWorld(world as WorldHandle);
    if (remoteWorld) {
      releasedWorld = world;
      world = undefined;
      await publish();
    }
    return { stage };
  }

  /** One round of a wait for pull requests to settle: it publishes the wait,
   * then waits for `settled` or until the next reread of the children. From
   * QUIET_PULL_REQUEST_WAITS it publishes only when the pull requests waited
   * for changed (else nothing it shows did), and the reread backs off from
   * `firstMs` to a day; histories without it publish every round and reread
   * every `legacy`. Decided each round, so a wait under way when it shipped
   * turns quiet at its next round. True when `settled` woke it. */
  function settlementWait(firstMs: number) {
    let shown: string | undefined;
    let next = firstMs;
    return async (open: TaskShipment[], settled: () => boolean, legacy: string): Promise<boolean> => {
      const quiet = patched(QUIET_PULL_REQUEST_WAITS);
      const showing = open.map((shipment) => shipment.childTaskId).join(' ');
      if (!quiet || showing !== shown) {
        await publish();
        shown = showing;
        next = firstMs;
      }
      if (!quiet) return condition(settled, legacy);
      const woke = await condition(settled, next);
      if (!woke) next = Math.min(next * 2, CHILD_SETTLEMENT_RECHECK_MAX_MS);
      return woke;
    };
  }

  /** Hold this task's end until every pull request it opened has settled
   * (v1.30). Anything its agent must act on — a pull request needing a change,
   * a person's message — wakes it instead; a landing is quiet news. */
  async function awaitPullRequests(): Promise<'settled' | 'agent' | 'cancelled'> {
    const quietWait = settlementWait(input.pullRequestRecheckMs ?? PULL_REQUEST_RECHECK_MS);
    try {
      for (;;) {
        if (cancelled) return 'cancelled';
        await refreshChangedFiles();
        if (cancelled) return 'cancelled';
        if (mainUnread()) return 'agent';
        const open = openShipments();
        if (!open.length) return 'settled';
        status = 'waiting';
        waitingFor = { kind: 'subtask', detail: open.length === 1
          ? `Waiting for the pull request for "${open[0]!.checkout}" to land`
          : `Waiting for ${open.length} pull requests to land` };
        // A settlement arrives by the child's result or its durable signal; one
        // restored without a handle is also read again now and then.
        const waited = await quietWait(open, () => cancelled || mainUnread() || openShipments().length !== open.length, '5 minutes');
        if (!waited) {
          const children = await coreChild.settledChildTasks(taskId, open.map((shipment) => shipment.childTaskId)).catch(() => []);
          for (const child of children) noteShipmentSettled(child.taskId, child.stage);
        }
      }
    } finally {
      waitingFor = undefined;
      if (!cancelled) status = 'active';
    }
  }

  /** A pull request of this task settled. Its landing is quiet news for the
   * agent's next turn, unless a branch still waits on it (stacked); anything
   * else is the agent's to act on. */
  function noteShipmentSettled(childTaskId: string, childStage: string): void {
    const shipment = shipments.find((candidate) => candidate.childTaskId === childTaskId && candidate.state === 'open');
    if (!shipment) return;
    outstanding.delete(childTaskId);
    shipment.state = childStage === 'done' ? 'landed' : childStage === 'cancelled' ? 'cancelled' : 'failed';
    const stacked = world ? worldRepos(world as WorldHandle).filter((repo) => repo.base === shipment.fromBranch).map((repo) => `"${repo.name}"`) : [];
    const name = `The pull request for "${shipment.checkout}"`;
    const text = shipment.state === 'landed'
      ? `${name} landed on ${shipment.target}.${stacked.length ? ` ${stacked.join(', ')} can open now: bring it up to date with ${shipment.target}, then open_pr with its branch.` : ''}`
      : `${name} closed without landing (${childStage}).${stacked.length ? ` ${stacked.join(', ')} builds on it.` : ''}`;
    const quiet = shipment.state === 'landed' && !stacked.length;
    whenLoaded(() => msgs.push({ id: `${quiet ? QUIET_NOTICE : 'pr-'}${msgs.length}`, role: 'user', text, ts: Date.now() }));
    if (shipment.state === 'landed' && reviewInfo?.changedFiles?.length && patched(CHANGED_FILES_AFTER_LANDING)) changedFilesStale = true;
  }

  /** Per checkout, the head its latest landed pull request landed at. */
  function landedHeads(): Record<string, string> {
    const heads: Record<string, string> = {};
    for (const shipment of shipments) if (shipment.state === 'landed')
      heads[shipment.checkout] = shippedHeads.get(shipment.childTaskId)?.at(-1) ?? shipment.head;
    return heads;
  }

  /** Rebuild "Changed files" without what landed. It runs as a pull request
   * settles, while the landing has just used the world (so it wakes nothing),
   * and only while the agent works: a Review's list is that Review's. */
  async function refreshChangedFiles(): Promise<void> {
    if (!changedFilesStale) return;
    changedFilesStale = false;
    const whole = fullWorld ?? world;
    if (!whole || cancelled) return;
    const fresh = await core.buildReview(whole as WorldHandle, base, landedHeads()).catch(() => undefined);
    if (!fresh) return;
    reviewInfo = withChangedFiles(reviewInfo, fresh);
    await publish();
  }

  const openShipments = () => shipments.filter((shipment) => shipment.state === 'open');

  /**
   * Open (or update) one checkout's pull request (SPEC §11.1): a record of its own that
   * reviews and lands a snapshot of it from a worktree in this world, with this
   * task's Review route; changes it needs come back to this task's agent. Runs
   * as an update beside the agent's turn, or when the agent finishes. `empty`:
   * nothing new to propose there.
   */
  async function openPullRequestOf(request: { name: string; title?: string; handle: WorldHandleLike; requestId: string; data?: boolean; participant?: string; description?: string }):
    Promise<ShipBranchOutcome | { ok: false; empty: true; reason: string }> {
    const made = shipments.find((shipment) => shipment.requestId === request.requestId);
    if (made) return { ok: true, childTaskId: made.childTaskId, branch: made.branch, checkout: made.checkout, target: made.target };
    const repos = worldRepos(request.handle as WorldHandle);
    const named = repos.find((repo) => repo.name === request.name) ?? repos.find((repo) => repo.branch === request.name);
    if (!named) return { ok: false, reason: `this task has no branch named "${request.name}"; its branches are ${repos.map((repo) => `"${repo.name}"`).join(', ')}` };
    const mine = shipments.filter((shipment) => shipment.checkout === named.name);
    const open = mine.find((shipment) => shipment.state === 'open');
    const last = mine.at(-1);
    const base = [...shipments].reverse().find((shipment) => shipment.fromBranch === named.base);
    if (base?.state === 'open') return { ok: false, reason: `"${named.name}" builds on "${base.checkout}", whose pull request has not landed yet; you will be told when it has` };
    const check = await core.checkShipment(request.handle as WorldHandle, { checkout: named.name, target,
      current: !open && mine.length > 0, ...(base ? { stackedOn: base.checkout } : {}) });
    if (!check.ok) return check.empty ? { ok: false, empty: true, reason: check.reason } : check;
    // `data: true`: the task's data as it is now, published when the pull
    // request is approved; `false`: none; omitted: whatever it carries already.
    const dataKey = `${taskId}:${named.name}`;
    const takeData = async (): Promise<{ ok: true; data?: PullRequestData[] } | { ok: false; reason: string }> => {
      if (request.data === true) return resourceActivities.snapshotPullRequestData(taskId, dataKey);
      if (request.data === false && open?.data?.length) { await core.releasePullRequestData(dataKey); return { ok: true, data: [] }; }
      return { ok: true, ...(open?.data ? { data: open.data } : {}) };
    };
    if (open) {
      const dataChanges = request.data === true || (request.data === false && !!open.data?.length);
      if (open.head === check.head && !dataChanges && !request.description)
        return { ok: true, childTaskId: open.childTaskId, branch: open.branch, checkout: open.checkout, target: open.target, updated: true };
      const taken = await takeData();
      if (!taken.ok) return taken;
      shippedHeads.set(open.childTaskId, [...shippedHeads.get(open.childTaskId) ?? [open.head], check.head]);
      open.head = check.head;
      open.requestId = request.requestId;
      open.data = taken.data?.length ? taken.data : undefined;
      await getExternalWorkflowHandle(open.childTaskId).signal(pullRequestUpdatedSignal,
        { head: check.head, ...(dataChanges ? { data: taken.data ?? [] } : {}), ...(request.description ? { description: request.description } : {}) });
      await publish();
      return { ok: true, childTaskId: open.childTaskId, branch: open.branch, checkout: open.checkout, target: open.target, updated: true };
    }
    // Settled exactly as it is (landed, or closed without landing): nothing new to propose.
    if (last && last.state !== 'open' && last.head === check.head)
      return { ok: false, empty: true, reason: `"${named.name}" has nothing new since its pull request ${last.state === 'landed' ? 'landed' : 'was closed'}` };
    const taken = await takeData();
    if (!taken.ok) return taken;
    const checkout = check.checkout;
    const title = request.title?.trim() || `${checkout.name}: ${input.title}`;
    const prompt = `The pull request for the branch "${checkout.name}" of task ${taskId} ("${input.title}"), landing on ${check.target}. `
      + `That task's agent wrote it and makes any change it needs. `
      // Its Reviewer judged a branch against the whole task once, and asked it
      // for another branch's change (Deploy run 48490688215, 2026-12-10).
      + `Each of that task's branches lands as its own pull request: judge this branch's change on its own, `
      + `and do not ask it for what the task's other branches change.`;
    const params = {
      multiPr: false,
      confirm: { layers: softwareDevConfirmLayers },
      ...(liveResponder ? { responder: liveResponder } : {}),
      _shippedFrom: { taskId, checkout: checkout.name },
    };
    const childInput = await childPreparation.prepareChildTask({
      parentTaskId: taskId, projectId: input.projectId, title, prompt,
      base: check.target, target: check.target,
      project: input.project, profiles: input.profiles, resolveAgentEnabled: input.resolveAgentEnabled,
      // Its merge capability is the target's, which this task may merge into.
      parentBranch: check.target, parentGrant: input.grant,
      params: params as unknown as SubTaskRequest['params'],
      pullRequest: true,
    });
    const view = await core.openPullRequest(request.handle as WorldHandle,
      { checkout, head: check.head, childTaskId: childInput.taskId, target: check.target });
    const shipment: TaskShipment = {
      checkout: checkout.name, childTaskId: childInput.taskId, branch: taskBranch(childInput.taskId), fromBranch: checkout.branch,
      head: check.head, target: check.target, state: 'open', requestId: request.requestId,
      ...(taken.data?.length ? { data: taken.data } : {}),
      ...(request.participant && request.participant !== MAIN_AGENT ? { by: request.participant } : {}),
    };
    const child = await startChild<typeof softwareDev>(childWorkflowType(behaviorVersion), {
      workflowId: childInput.taskId, workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
      args: [{
        ...childInput,
        project: { ...childInput.project, multiPr: false },
        confirm: { layers: softwareDevConfirmLayers },
        ...(liveResponder ? { responder: liveResponder } : {}),
        // A test's history bound holds for its pull requests too.
        ...(input.continueAfterEvents ? { continueAfterEvents: input.continueAfterEvents } : {}),
        shippedFrom: { taskId, checkout: checkout.name, world: view, ...(request.data === true ? { data: taken.data ?? [] } : {}),
          ...(request.description ? { description: request.description } : {}) },
      } as SoftwareDevInput],
      parentClosePolicy: ParentClosePolicy.ABANDON,
    });
    shipments.push(shipment);
    subTaskIds.push(childInput.taskId);
    outstanding.add(childInput.taskId);
    childHandles.set(childInput.taskId, child);
    trackChild(childInput.taskId, child);
    await publish();
    return { ok: true, childTaskId: childInput.taskId, branch: shipment.branch, checkout: checkout.name, target: check.target };
  }

  /** The agent finished: open every branch with something new to propose as
   * its pull request (or update the one it has). What cannot open is said. */
  async function openRemainingPullRequests(): Promise<string[]> {
    const refusals: string[] = [];
    const round = ++finishRounds;
    for (const repo of world ? worldRepos(world as WorldHandle) : []) {
      // The description the agent finished with describes what is left: each of these.
      const outcome = await openPullRequestOf({ name: repo.name, handle: world!, requestId: `finish-${round}:${repo.name}`,
        ...(reviewInfo?.pullRequestDescription ? { description: reviewInfo.pullRequestDescription } : {}) });
      if (!outcome.ok && !('empty' in outcome && outcome.empty)) refusals.push(`- "${repo.name}": ${outcome.reason}`);
    }
    return refusals;
  }

  /** This task is a pull request (v1.30): it has no agent of its own. Before
   * its PR, it moves its worktree to the commit the agent last opened; a change
   * Review or landing needs goes to its task's agent, and it waits for that
   * agent to open it again. */
  async function pullRequestTurn(): Promise<Awaited<ReturnType<typeof doTurn>>> {
    for (;;) {
      if (cancelled) return { completed: false, providerCompleted: true, output: '' };
      // A pending update is a request too: the flag alone may be spent by an
      // opening that was already under way when the update came.
      if (prRequested || pendingHead) {
        prRequested = true;
        if (pendingHead && world) {
          const head = pendingHead;
          pendingHead = undefined;
          const move = () => core.movePullRequest(world as WorldHandle, head);
          if (patched(PR_MOVE_FAILURE_TO_AGENT)) {
            // A head this pull request cannot take is its task's agent's to fix,
            // not the end of it (pramana#137's): it stays at its last commit.
            // A machine the provider cannot start yet is waited for first.
            const moved = await waitingForWorld(move).then(() => true, async (err) => {
              if (isCancellation(err)) throw err;
              if (input.parentTaskId) await getExternalWorkflowHandle(input.parentTaskId).signal(pullRequestNoticeSignal,
                { childTaskId: taskId, kind: 'needs-work', text: `It could not be updated to ${head.slice(0, 8)}: ${innermostMessage(err).replace(/\.?$/, '.')} It is still at its previous commit.` })
                .catch(() => undefined);
              return false;
            });
            if (!moved) { prRequested = false; continue; }
          } else await (patched(WORLD_REOPENS_WAIT) ? waitingForWorld(move) : move());
        }
        seen = msgs.length;
        return { completed: true, providerCompleted: true, output: '', openPrRequested: true };
      }
      // What calls this pull request's (absent) agent is its task's agent's:
      // a person's request, or an agent's message to it (a Reviewer's revise).
      const pending = msgs.slice(seen).filter((m) => !m.id.startsWith('pru-') && m.text.trim());
      const asks = pending.some((m) => m.role === 'agent' && addressedTo(m, MAIN_AGENT)) && patched(PR_AGENT_REVISE_TO_AGENT)
        ? pending.filter((m) => m.role !== 'agent' || addressedTo(m, MAIN_AGENT))
        : pending.filter((m) => m.role !== 'agent');
      seen = msgs.length;
      if (asks.length && input.parentTaskId) {
        await getExternalWorkflowHandle(input.parentTaskId).signal(pullRequestNoticeSignal,
          { childTaskId: taskId, kind: 'needs-work', text: asks.map((m) => m.text.trim()).join('\n\n') }).catch(() => undefined);
      }
      status = 'waiting';
      waitingFor = { kind: 'parent', detail: 'Waiting for the task\'s agent to update this pull request' };
      await publish();
      await waitServing(() => cancelled || prRequested || !!pendingHead || mainUnread());
      waitingFor = undefined;
      status = 'active';
    }
  }

  /** Spawn sub-tasks as branch-stacked, detached children (SPEC §5.3). Each branches
   *  off — and merges back into — THIS task's world branch, so `main` sees one merge at
   *  the top. Commit-on-spawn snapshots our work first (worktrees share commits, not the
   *  dirty tree) so children fork the current state. */
  async function spawnSubTasks(list: SpawnRequest[], requester = MAIN_AGENT) {
    const message = `tavya: snapshot before sub-tasks for ${taskId}`;
    const snapshot = () => core.commitWork(world as any, message);
    if (list.length && patched(SUBTASK_SNAPSHOT_TO_AGENT)) {
      // Committing every checkout takes as long as git walks them, minutes with
      // a large data tree: it heartbeats instead of a 5-minute limit. A machine
      // the provider cannot start yet is waited for (Hetzner's CPUs were full);
      // a snapshot still impossible is the asking agent's, or a person's Retry
      // for a world that stays unreachable, never the end of this task
      // (pramana#137: 3 × 5 minutes, then "workflow failed").
      preparingSubTask = true;
      await publish();
      try { await waitingForWorld(() => childPreparation.commitWork(world as any, message)); }
      catch (err) {
        if (isCancellation(err)) throw err;
        preparingSubTask = false;
        await unpreparedSubTasks(list[0]!, list.slice(1), err, requester);
        return;
      } finally { preparingSubTask = false; }
    } else if (!patched(WORLD_REOPENS_WAIT)) await snapshot();
    else {
      try { await waitingForWorld(snapshot); }
      catch (err) {
        // Still no machine after the waits: a person's Retry saves and creates them again.
        if (!list.length || !isInfraFailure(err)) throw err;
        await unpreparedSubTasks(list[0]!, list.slice(1), err, requester);
        return;
      }
    }
    for (const [index, s] of list.entries()) {
      // Preserve recorded spawn/drop decisions during replay. New decisions have
      // no per-parent child cap; execution is governed by shared admission control.
      if (!patched('software-dev-unlimited-subtasks-v1')
        && (outstanding.size >= 8 || subTaskIds.length >= 50)) {
        const reason =
          subTaskIds.length >= 50
            ? "this task's sub-task limit (50 total) is reached"
            : 'too many sub-tasks are running at once (8 max) — wait for some to finish';
        msgs.push({ id: `st-${msgs.length}`, role: 'user', text: `Sub-task "${s.title}" was NOT spawned: ${reason}.`, ts: Date.now() });
        continue;
      }
      const prepare = {
        parentTaskId: taskId,
        projectId: input.projectId,
        title: s.title,
        prompt: s.prompt,
        base: world!.branch,
        target: world!.branch,
        project: input.project,
        profiles: input.profiles,
        resolveAgentEnabled: input.resolveAgentEnabled,
        // Branch-scoped, least-privilege grant for the child (SPEC §8.2).
        parentBranch: world!.branch,
        parentGrant: input.grant,
        // The child's own agent choice (PL-11). Only the activity's argument
        // changes, never a command, so recorded histories replay unchanged.
        ...(s.params ? { params: s.params } : {}),
        // A queued draft: its saved record is prepared, not a new one.
        ...(s.draftTaskId ? { draftTaskId: s.draftTaskId } : {}),
        // What its agent attached (create_sub_task's `files`): an argument too, never a command.
        ...(s.images?.length ? { images: s.images } : {}),
        ...(s.files?.length ? { files: s.files } : {}),
      };
      let childInput: Awaited<ReturnType<coreActivities['prepareChildTask']>>;
      // A sub-task that cannot be prepared (its parent's data cannot be saved,
      // say) is the asking agent's to handle, not the end of this task (pramana#22).
      if (patched('subtask-prepare-failure-to-agent-v1')) {
        preparingSubTask = true;
        await publish();
        try { childInput = await prepareSubTask(s, () => childPreparation.prepareChildTask(prepare)); }
        catch (err) {
          if (isCancellation(err)) throw err;
          preparingSubTask = false;
          await unpreparedSubTasks(s, list.slice(index + 1), err, requester);
          break;
        } finally { preparingSubTask = false; }
      } else childInput = await core.prepareChildTask(prepare);
      subTaskIds.push(childInput.taskId);
      outstanding.add(childInput.taskId);
      const detached = patched('software-dev-detached-subtask-cancellation-v1');
      const child = await startChild<typeof softwareDev>(
        childWorkflowType(behaviorVersion),
        {
          workflowId: childInput.taskId, workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
          args: [childInput as SoftwareDevInput],
          // A sub-task is a durable task in its own right. On parent cancellation
          // we signal it explicitly below and briefly wait for its cleanup, but a
          // busy worker can take longer than that bounded wait to acknowledge the
          // cancelled provider activity. Temporal's default TERMINATE policy then
          // raced the already-durable signal and killed the child without running
          // its workflow cleanup. Detach new children so the signal remains the
          // authority after the parent closes; `patched` preserves the original
          // StartChild command when replaying histories recorded before this fix.
          ...(detached ? { parentClosePolicy: ParentClosePolicy.ABANDON } : {}),
        },
      );
      if (!detached) attachedChildren.add(childInput.taskId);
      childHandles.set(childInput.taskId, child);
      trackChild(childInput.taskId, child);
    }
    await publish();
  }

  /** Prepare a sub-task. Its parent's world can be unreachable for longer
   * than the activity's retries (a VM whose connection stays lost): that is
   * waited out as any stage's infrastructure is, visibly, a Retry or a cancel
   * ending a wait early. */
  async function prepareSubTask<T>(request: SubTaskRequest, prepare: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits++) {
      try { return await prepare(); }
      catch (err) {
        if (!isInfraFailure(err) || waits >= INFRA_BACKOFF_MS.length || !patched(SUBTASK_PREPARE_WAITS_FOR_WORLD)) throw err;
        const wait = INFRA_BACKOFF_MS[waits]!;
        const resumeStatus = status;
        status = 'waiting';
        waitingFor = { kind: 'retry', detail: `Retry ${waits + 1} of ${INFRA_BACKOFF_MS.length}`, until: Date.now() + wait };
        error = `infrastructure: ${describeError(err)} — preparing sub-task "${request.title}" again in ${Math.round(wait / 1000)}s`;
        await publish();
        await condition(() => cancelled || retryRequested || halted(), wait);
        waitingFor = undefined;
        status = resumeStatus;
        error = undefined;
        if (cancelled || halted()) throw new Cancelled();
        retryRequested = false;
        await publish();
      }
    }
  }

  /** Tell the agent that asked for `failed` (and the requests after it in the
   * same turn, not attempted) why it was not created: at its next turn, as a
   * failed create_sub_task. Outside Do no turn of it follows (a Reviewer at
   * Review), so the task escalates instead, as a failed publication does, and
   * Retry prepares them again. */
  async function unpreparedSubTasks(failed: SpawnRequest, rest: SpawnRequest[], err: unknown, requester: string) {
    const reason = failureHasType(err, 'resource-kept-changing')
      ? `This task's project data could not be saved for it to start from: ${innermostMessage(err)}` : innermostMessage(err);
    const others = rest.length
      ? ` ${rest.map((r) => `"${r.title}"`).join(', ')} ${rest.length === 1 ? 'was' : 'were'} not ${failed.draftTaskId ? 'started' : 'created'} either.` : '';
    const ended = `${reason}${/[.!?]$/.test(reason) ? '' : '.'}${others}`;
    const what = failed.draftTaskId
      ? `Starting the draft sub-task "${failed.title}" (${failed.draftTaskId}) failed: it is still a draft. ${ended}`
      : `create_sub_task "${failed.title}" failed: no sub-task was created. ${ended}`;
    const text = `${what} Nothing was lost; ${failed.draftTaskId ? 'queue it again (queue_task)' : 'call create_sub_task again'} once that is resolved.`;
    await core.recordEvent(taskId, 'subtask.failed', { title: failed.title, error: reason, requester,
      ...(rest.length ? { notAttempted: rest.map((r) => r.title) } : {}) });
    const addressed = multiAgent && requester !== MAIN_AGENT;
    const tell = () => msgs.push({ id: `st-${msgs.length}`, role: 'user', text, ts: Date.now(), ...(addressed ? { to: [agentSelector(requester)] } : {}) });
    // An unreachable world, still so after the waits, is no agent's to fix: a
    // person's Retry creates it. The agent hears only if the person answers
    // otherwise (a follow-up), so it can ask again itself.
    const infrastructure = isInfraFailure(err) && patched(SUBTASK_PREPARE_WAITS_FOR_WORLD);
    if (!infrastructure) tell();
    if (stage === 'do' && !infrastructure) {
      if (addressed) queueAgents([requester]);
      await publish();
      return;
    }
    const priorStage = stage;
    stage = 'escalated';
    status = 'blocked';
    retryRequested = false;
    error = `${what} Nothing was lost; Retry creates it again.`;
    if (managedByParent) {
      waitingFor = { kind: 'parent' };
      await notifyParent('blocked', error);
    }
    const seenAtEscalation = msgs.length;
    await publish();
    await waitServing(() => retryRequested || cancelled || (followUpWakesEscalation && mainUnreadSince(seenAtEscalation)));
    waitingFor = undefined;
    error = undefined;
    stage = priorStage;
    status = 'active';
    if (cancelled) return;
    if (!retryRequested) { if (infrastructure) tell(); return; }
    retryRequested = false;
    await spawnSubTasks([failed, ...rest], requester);
  }

  /** Prepare and start the draft sub-tasks queued since the last call. */
  async function startQueuedSubTasks() {
    const drafts = queuedSubTasks.splice(0).filter((queued) => !subTaskIds.includes(queued.taskId));
    if (drafts.length) await spawnSubTasks(drafts.map((queued) => ({ title: queued.title, prompt: '', draftTaskId: queued.taskId })));
  }

  /** Send the Do agent's answers down to the children they target (SPEC §5.3). */
  async function applySubTaskResponses(responses: SubTaskResponse[] | undefined) {
    for (const r of responses ?? []) {
      const targets = r.childTaskId ? [r.childTaskId] : [...awaitingResponse];
      const resp: ParentResponse = { action: r.action, text: r.text };
      for (const cid of targets) {
        try {
          await getExternalWorkflowHandle(cid).signal(parentResponseSignal, resp);
        } catch {
          /* child already gone */
        }
        if (awaitingResponse.delete(cid)) subtaskNags = 0;
      }
    }
  }

  /** Cancel any still-running children (on our own abort). Best effort. v1.1 can
   * wait briefly for their graceful cancellation so Temporal's parent-close
   * policy does not race the signal and turn a cancelled child into Terminated. */
  async function cancelChildren(waitForSettlement = false) {
    for (const cid of outstanding) {
      try {
        await getExternalWorkflowHandle(cid).signal(cancelSignal);
      } catch {
        /* best effort */
      }
    }
    if (waitForSettlement && outstanding.size) {
      const targets = [...outstanding];
      await condition(() => targets.every((cid) => settled.some((s) => s.childTaskId === cid)), '10 seconds');
    }
  }

  /**
   * Fold any pending child events (raises + settlements) into the Do conversation so
   * the agent sees them at the top of its next turn (SPEC §5.3). This is what lets the
   * parent run its own work turn-after-turn WHILE children run in the background —
   * their raises/results interleave as messages rather than blocking the loop.
   *
   * These are injected as `role: 'user'`, NOT `role: 'system'`: the real provider
   * adapters (claude, codex) strip conversation system messages from what the model
   * sees, so a system-role raise would silently never reach the parent agent — the
   * "parent not notified" bug. They are genuine new instructions for the agent, so
   * user-role is also the correct framing.
   */
  function drainChildEvents(): void {
    while (raises.length) {
      const r = raises.shift()!;
      msgs.push({ id: `st-${msgs.length}`, role: 'user', text: subtaskRaiseText(r), ts: Date.now() });
    }
    while (settled.length) {
      const s = settled.shift()!;
      // Both a run's result and the durable signal report one settlement.
      if (((recovery && patched('software-dev-preserve-replacement-children-v1')) || durableChildSettlement)
        && !outstanding.has(s.childTaskId)) continue;
      subtaskNags = 0;
      outstanding.delete(s.childTaskId);
      awaitingResponse.delete(s.childTaskId);
      // A pull request's settlement was told when it happened (noteShipmentSettled).
      if (shipments.some((candidate) => candidate.childTaskId === s.childTaskId)) continue;
      if (s.stage === 'done') childLandedSinceRefresh = true;
      msgs.push({
        id: `st-${msgs.length}`,
        role: 'user',
        text: `Sub-task ${s.childTaskId} finished: ${s.stage}${s.detail ? ` (${s.detail})` : ''}.`,
        ts: Date.now(),
      });
    }
  }

  // ── Continue-as-new (WF-3, WF-4) ──
  // A long task continues as new at the top of Do, between turns, so its
  // history stays bounded. The next run enters Do through the recovery
  // checkpoint with `continued` carrying the rest of the in-flight state; the
  // transcripts travel by reference to the acknowledged view publication.
  let runStart = { events: 0, bytes: 0 };
  // A continuation refused for a passing reason (the pin briefly foreign, a
  // republish racing new messages) is retried after this many more events.
  let continueRetryAt = 0;
  const historyGrown = () => {
    if (workflowInfo().historyLength < continueRetryAt) return false;
    const sooner = patched(CONTINUE_SOONER);
    return workflowInfo().historyLength - runStart.events
        >= (input.continueAfterEvents ?? (sooner ? CONTINUE_AFTER_EVENTS : CONTINUE_AFTER_EVENTS_BEFORE))
      || workflowInfo().historySize - runStart.bytes >= (input.continueAfterBytes ?? (sooner ? CONTINUE_AFTER_BYTES : CONTINUE_AFTER_BYTES_BEFORE));
  };
  const retryContinuationLater = () => {
    continueRetryAt = workflowInfo().historyLength + CONTINUE_RETRY_EVENTS;
  };
  /** The Do turn's wait for room or credit, carried from the run before and
   * taken up by its first wait; set while this run continues from one. */
  let capacityWaitCarry: TaskContinuation['capacityWait'] = continued?.capacityWait;

  /** Continue as new from the Do turn's wait for room or credit, between its
   * rounds, once the run has grown as far as the top of Do would continue it:
   * the next run enters Do and runs the turn again, as the next round would,
   * with the wait's day carried. Returns when it cannot continue now (children
   * it holds, a landing, agents at work, a refused pin), as at the top of Do. */
  async function continueFromCapacityWait(wait: { since: number; rounds: number }): Promise<void> {
    if (!continuesAsNew || !historyGrown() || (concurrentAgents && (lines.size > 0 || landingNow !== undefined))) return;
    if (!patched(CAPACITY_WAIT_CONTINUES) || !patched('software-dev-continue-as-new-v1')) return;
    capacityWaitCarry = wait;
    try { await continueRun(); } finally { capacityWaitCarry = undefined; }
  }
  /** The repositories this run's world adopted: the next run is a task with them. */
  let adoption: AdoptedRepositories | undefined;
  let adoptionNoted = false;

  function continuationInput(conversation: string, runPinned: boolean): SoftwareDevInput {
    const { recovery: _previous, ...next } = liveInput;
    // A repository-less choice of base and target meant nothing; the adopted
    // repositories' do. An Open PR asked for before cannot open their PR unseen.
    const adopted = adoption ? {
      project: adoptedProjectConfig(next.project, adoption),
      base: adoption.project.defaultBase ?? base,
      target: adoption.project.defaultTarget ?? adoption.project.defaultBase ?? target,
    } : undefined;
    return { ...next, ...(adopted ? { project: adopted.project } : {}), base: adopted?.base ?? base, goalMode, responder: liveResponder,
      // A pull request's data is what its latest update said, not its first opening's.
      ...(next.shippedFrom && pullRequestData !== undefined ? { shippedFrom: { ...next.shippedFrom, data: pullRequestData } } : {}),
      ...(permanentCoordinator ? { coordinator: { ...permanentCoordinator, failures: coordinatorFailures } } : {}), recovery: {
      resumeStage: 'do', messages: [], world: world as TaskRecoveryCheckpoint['world'], session, sessionHome, seen, target: adopted?.target ?? target,
      prs, reviewInfo, checkoutApprovals, landing, repairValidationPending,
      continued: {
        conversation,
        ...(explicitPrCycle && mergeMsgs.length ? { mergeMessages: mergeMsgs } : {}),
        runPinned,
        updatedAtBase: (continued?.updatedAtBase ?? 0) + workflowInfo().historyLength,
        goalMode,
        confirmLayers: softwareDevConfirmLayers,
        subTasks: { ids: subTaskIds, outstanding: [...outstanding], awaitingResponse: [...awaitingResponse], raises, settled,
          ...(shipments.length ? { shipments } : {}), ...(queuedSubTasks.length ? { queued: queuedSubTasks } : {}),
          ...(shippedHeads.size ? { shippedHeads: Object.fromEntries(shippedHeads) } : {}) },
        ...(pendingHead ? { pullRequest: { pendingHead } } : {}),
        ...(capacityWaitCarry ? { capacityWait: capacityWaitCarry } : {}),
        collaborations: { pending: [...pendingCollaborations], settled: [...settledCollaborations] },
        consumed: [...consumed],
        checkoutHeads,
        ...(reviewedHeads ? { reviewedHeads } : {}),
        accountPool,
        flags: { targetLocked, pointOfNoReturnPassed, branchPreparedForPr, forceHumanRepairReview, providerQueueAccepted,
          prRequested: adoption ? false : prRequested, confirmed, retryRequested, manualEscalationRequested, resourcesApplied,
          ...(taskCommand ? { commandRan, commandUnchanged } : {}),
          ...(pullRequestsOpened ? { pullRequestsOpened } : {}) },
        ...(manualPrConfirmer ? { manualPrConfirmer } : {}),
        ...(escalationAction ? { escalationAction } : {}),
        ...(openPrAskedAt !== undefined && !adoption ? { openPrAskedAt } : {}),
        ...(heardThrough ? { heardThrough } : {}),
        ...(error ? { error } : {}),
        counters: { responderRounds, subtaskNags, subagentNudges, shellNudges, landingWatchSequence, resourceReviewSequence },
        ...(multiAgent ? { participants: { sessions: participantSessions, queue: agentQueue, calledBy, revisions: automatedRevisions,
          ...(carriedWaits() ? { waits: carriedWaits() } : {}), ...(parentAsker ? { parentAsker } : {}),
          ...(concurrentAgents ? { landings, pairs: pairCounts, serialAgents: [...serialAgents],
            ...(Object.keys(stoppedAgents).length ? { stopped: stoppedAgents } : {}) } : {}) } } : {}),
      },
    } };
  }

  /** Continue as new if nothing in flight would be lost; otherwise keep going. */
  async function continueRun(): Promise<void> {
    // Checked again at every Do turn: children and landing slots finish, and
    // the carried input is measured in encoded bytes, as Temporal limits it.
    if (retainedMergeDomains.length || [...outstanding].some((id) => attachedChildren.has(id))
      || new TextEncoder().encode(JSON.stringify(continuationInput('', false))).length > MAX_CONTINUATION_BYTES) return;
    const pin = await core.releaseTaskRun(taskId);
    if (pin === 'foreign') return retryContinuationLater();
    // The next run reads the conversation from the last acknowledged
    // publication, so republish until nothing changed while one was in flight.
    for (let attempt = 0; attempt < 3; attempt++) {
      await condition(allHandlersFinished);
      // A cancel or replacement ends this run instead.
      if (cancelled) break;
      const conversation = publishConversation.acknowledges(buildView());
      // The timeout is given again so a run started before it was set gains it.
      if (conversation) return continueAsNewWithTaskTimeout<typeof softwareDev>(
        continuationInput(conversation, pin === 'released'));
      await publish();
    }
    if (!cancelled) retryContinuationLater();
    if (pin === 'released') await core.adoptTaskRun(taskId);
  }

  /** The first step of a continued run: load what `continueRun` carried by
   * reference. Everything carried by value is restored where it is declared. */
  async function resumeContinuedRun(c: TaskContinuation): Promise<void> {
    if (c.runPinned) await core.adoptTaskRun(taskId);
    await loadConversation(c.conversation);
    // The predecessor learned of a child that failed or was terminated from
    // its handle, which this run lacks; the child's durable view still says.
    if (outstanding.size) for (const child of await coreChild.settledChildTasks(taskId, [...outstanding]))
      if (outstanding.has(child.taskId)) settled.push({ childTaskId: child.taskId, stage: child.stage });
    runStart = { events: workflowInfo().historyLength, bytes: workflowInfo().historySize };
  }

  /** Load a conversation carried by reference (a continued run's, or a
   * replacement's: `recovery.conversation`), page by page: it may be larger
   * than any one payload Temporal carries. */
  async function loadConversation(reference: string): Promise<void> {
    const loaded = new Map<string, Message[]>();
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: { roles: { role: string; messages: Message[] }[]; next?: number } =
        await core.readConversationPage(taskId, reference, offset);
      for (const { role, messages } of page.roles) loaded.set(role, [...(loaded.get(role) ?? []), ...messages]);
      offset = page.next;
    }
    for (const role of ['do', 'merge', 'resolve', 'confirm', 'responder'])
      conversationFor(role).push(...(loaded.get(role) ?? []));
    // The publisher adopts exactly the snapshot, so later writes stay deltas.
    publishConversation.seed(reference, { messages: msgs, transcripts: buildTranscripts() });
    loadingConversation = false;
    for (const append of afterLoad.splice(0)) append();
  }

  /** A question ending the agent's turn asks the task's usual people and,
   * since software-dev 1.27, whoever spoke to the agent in what it answered. */
  function askOf(route: string[]): string[] {
    return speakers.length && patched(REPLY_TO_SPEAKERS) ? [...new Set([...route, ...speakers])] : route;
  }

  /** `askOf` for a `needs_input` pause's default audience. */
  function asked(route: string[]): string[] {
    return speakers.length && !managedByParent && patched(UNASKED_REPLY_TO_SPEAKERS) ? askOf(route) : route;
  }

  /** A top-level reply to people when the task then goes on without asking
   * them (a pause, its sub-tasks, a co-ordinator's rest). From pramana#22 it
   * went to them as a mention, an ask until #613, then news. krmax#752 made it
   * mention nobody ("waiting on the tests, then I'll open the PR" sat in For me
   * as "Mentioned"), leaving it to the agent to notify; agents didn't, so the
   * answer to a person's question reached nobody (pramana#231). Since
   * UNASKED_REPLY_NEWS it is news to them again: listed until read, ringing
   * nothing, and replaced by any later ask of theirs on the task. A question
   * asks them instead (`asked`); Review asks its own people, so the reply
   * before it is news to the rest (the inbox keeps an ask over news). */
  async function replyUnasked(): Promise<void> {
    const reply = speakersReply;
    speakersReply = undefined;
    if (reply && !managedByParent && patched(UNASKED_REPLY_TO_SPEAKERS)
      && (patched(UNASKED_REPLY_NEWS) || !patched(AGENT_DECIDES_MENTIONS)))
      await deliverReply(reply, speakers, false);
  }

  /** The task goes on with its own work after this turn — a pause that is not
   * an ask (its own, or an interrupted one going on), its sub-tasks, its
   * proposal — rather than waiting for an answer. A sub-task's reply then tells
   * the people it answers; it does not ask them (pramana#91). */
  function goesOnAfter(turn: AgentTurnResult): boolean {
    if (turn.raise || turn.wait?.needsInput) return false;
    // A permanent co-ordinator rests until its next check-in: it asks nobody.
    return !!(permanentCoordinator || turn.wait || interruptedPause || turn.openPrRequested || prRequested || turn.waitForSubtasks
      || turn.subTasks?.length || outstanding.size);
  }

  /** ` (already sent to Bea, who spoke to it)` when the agent's last reply also
   * went to people, so a parent does not relay it to them again. */
  function alsoSentTo(): string {
    const reply = msgs[seen - 1];
    const people = reply?.role === 'agent' && messageAuthor(reply) === MAIN_AGENT ? reply.to ?? [] : [];
    if (!people.length) return '';
    const label = (selector: string) => msgs.find((m) => m.author === selector && m.authorLabel)?.authorLabel ?? selector;
    return ` (already sent to ${people.map(label).join(', ')}, who spoke to it)`;
  }

  /** Tell our parent (if any) we need a decision (SPEC §5.3). Best effort — if the
   *  parent is gone the child stays human-resolvable via its own retry/confirm. */
  /** Raise to the parent; false when there is none (or it is gone). */
  async function notifyParent(type: ChildRaise['type'], detail?: string, choices?: ChildRaise['choices']): Promise<boolean> {
    if (!managedByParent) return false;
    // The main agent asks now: the parent's next comment is its (askFor sets
    // another agent as the asker after this).
    parentAsker = undefined;
    try {
      await getExternalWorkflowHandle(input.parentTaskId!).signal(raiseFromChildSignal, {
        childTaskId: taskId,
        childTitle: input.title,
        type,
        detail: detail ?? '',
        ...(choices?.length ? { choices } : {}),
      });
      return true;
    } catch {
      /* parent gone → fall back to the human gate */
      return false;
    }
  }

  try {
  // ── Setup ──
  if (!continued && recovery?.conversation) await loadConversation(recovery.conversation);
  if (continued) {
    await resumeContinuedRun(continued);
    // Agents that were waiting on their own pause go on waiting, to the same deadline.
    for (const [key, entry] of Object.entries(participantWaits)) watchParticipantWait(key, entry);
  } else if (recovery && patched('software-dev-preserve-replacement-children-v1')) {
    const children = await coreChild.restoreChildTasks(taskId);
    for (const child of children) {
      // One of this task's pull requests is its own, not a sub-task (pramana#102).
      const pr = child.pullRequest;
      if (pr && shipsBranches) {
        const known = shipments.find((shipment) => shipment.childTaskId === child.taskId);
        if (!known && pr.head) shipments.push({ checkout: pr.checkout, childTaskId: child.taskId, branch: pr.branch,
          fromBranch: (world ? worldRepos(world as WorldHandle).find((repo) => repo.name === pr.checkout)?.branch : undefined) ?? pr.checkout,
          head: pr.head, target: pr.target ?? target, requestId: '',
          state: pr.status === 'open' ? 'open' : pr.status === 'done' ? 'landed' : pr.status === 'cancelled' ? 'cancelled' : 'failed' });
        subTaskIds.push(child.taskId);
        if (pr.status === 'open') outstanding.add(child.taskId);
        // It settled between the runs: told as it would have been.
        else if (known?.state === 'open') noteShipmentSettled(child.taskId, pr.status);
        continue;
      }
      if (pr && pr.status !== 'open') continue;
      subTaskIds.push(child.taskId);
      outstanding.add(child.taskId);
      if (child.waiting) {
        awaitingResponse.add(child.taskId);
        raises.push({ childTaskId: child.taskId, childTitle: child.title, type: 'needs_info', detail: child.detail });
      }

    }
  }
  await publish();
  if (cancellableSetup && cancelled) return await abort();
  // A pull request lands through its task's world; without it there is nothing to land.
  if (!world && shippedBranch)
    throw ApplicationFailure.nonRetryable(`the world of task ${input.shippedFrom!.taskId}, which this pull request lands from, is gone`, 'PullRequestWorldMissing');
  if (!world) {
    const create = () => {
      const args = { taskId, ...(remoteWorldProvider(kind) ? { projectId: input.projectId } : {}), repos: input.project.repos, base, target, copyGlobs: input.project.copyGlobs, gitProfile: input.project.gitProfile, kind, resetBranch: input.discardProgress, ...(input.project.multiPr ? { multiPr: true } : {}) };
      if (!cancellableSetup) return core.createWorld(args);
      const scope = new CancellationScope({ cancellable: true });
      activeSetup = scope;
      return scope.run(() => createTaskWorld(cancellationAwareCore, args)).finally(() => {
        activeSetup = undefined;
      });
    };
    world = (await withResolve('setup', create)) as WorldHandleLike;
    if (patched('software-dev-resolved-base-branches-v1')) {
      const development = world.repos?.filter(repo => repo.role !== 'project-wiki') ?? [];
      const adjustment = development[0]?.branchAdjustment;
      if (adjustment) {
        if (base === adjustment.requestedBase) base = adjustment.base;
        if (target === (adjustment.requestedTarget ?? adjustment.requestedBase)) target = adjustment.target;
      }
      // tavya's notice, not the agent's words: one recorded as the agent's
      // ended a stateless rail's request on an assistant message (#1220).
      const role = patched('software-dev-setup-notices-v1') ? 'user' : 'agent';
      for (const repo of development) {
        if (repo.branchAdjustment) msgs.push({ id: `branch-warning-${msgs.length}`, role,
          text: `Setup warning: ${repo.branchAdjustment.warning}`, ts: Date.now() });
      }
    }

  }
  // One-shot probe: does the account pool exist? (self-configuring; 0 = off)
  if (!patched('software-dev-compact-turn-start-v1'))
    accountPool = patched('agent-turn-account-pool-refresh-v1')
      ? await withResolve('setup', () => coordinator.accountPoolSize())
      : await coordinator.accountPoolSize().catch(() => 0);

  // A platform-requested human hold is deliberately outside the pipeline. Keep
  // the originating stage visible. An explicit Resume always wakes it; v1.7 also
  // treats a follow-up / Review confirmation / autonomous Goal switch as the
  // input the hold was waiting for. The replacement history owns no agent/queue
  // activity while held.
  let pauseWake: typeof humanPauseWake;
  if (recovery?.pausedForHuman) {
    stage = recoveryStage;
    status = 'waiting';
    waitingFor = preservesHumanHoldContext && recovery.humanWait
      ? { kind: 'human', audience: [...recovery.humanWait.audience], detail: recovery.humanWait.detail, ...(recovery.humanWait.reason ? { reason: recovery.humanWait.reason } : {}) }
      : { kind: 'human', audience: ['@creator'], detail: `Paused during ${recoveryStage}` };
    retryRequested = false;
    await publish();
    if (responsiveHumanHold) {
      // A permanent co-ordinator's hold still ends at its next check-in.
      await waitOrCheckIn(() => !!humanPauseWake || cancelled);
    } else
      await condition(() => retryRequested || cancelled);
    pauseWake = humanPauseWake;
    waitingFor = undefined;
    if (cancelled) return await abort();
    retryRequested = false;
    humanPauseWake = undefined;
    status = 'active';
    humanPauseActive = false;
  }

  // A stage is a promise about its prerequisites, not a label. A replacement
  // that resumes at PR/Review/Landing first validates the preserved checkout,
  // reopens (or recreates) every PR, and binds any carried approval to the exact
  // reopened identities and heads. If that cannot be proven, Review is replayed;
  // if the checkout itself is not publishable, the preserved work returns to Do.
  let restoredReviewApproved = false;
  const restoredReviewBackToDo =
    recoveryStage === 'review'
    && (pauseWake?.kind === 'followUp' || pauseWake?.kind === 'workflowChange');
  if (restoresStagePrerequisites && recovery && ['pr', 'review', 'merge'].includes(recoveryStage)) {
    const requestedStage = recoveryStage;
    const reviewedPrs = recovery.prs?.map((candidate) => ({ ...candidate })) ?? [];
    stage = 'pr';
    status = 'active';
    waitingFor = undefined;
    await publish();
    const readiness = await checkProposal(false);
    if (!readiness.ready) {
      const detail = readiness.conflict ?? readiness.dirty ?? readiness.note ?? 'the proposal is not ready';
      msgs.push({
        id: `restore-refused-${msgs.length}`, role: 'user', ts: Date.now(),
        text: `The preserved ${requestedStage} stage could not be restored because ${readiness.note ?? 'proposal validation failed'}.\n${detail}\nRepair the preserved task branch, verify it, then call open_pr again.`,
      });
      recoveryStage = 'do';
      prRequested = false;
      branchPreparedForPr = false;
      checkoutApprovals = {};
      landing = { ...landing, authorization: 'reapproval-required', validation: 'failed', provider: 'ejected' };
    } else {
      targetLocked = true;
      if (githubAuthoritativeMerge) {
        const reopened = await withResolve('pr', () => core.openPr(world as any, target, {
          title: input.title,
          ...pullRequestDetails(reviewInfo, msgs, !patched('github-public-pr-summary-v1')),
        }));
        prs = reopened ?? [];
        pr = prs[0];
      }
      branchPreparedForPr = true;
      prRequested = false;
      const proposalMatches = sameProposalIdentity(reviewedPrs, prs);
      const preparedReview = await core.buildReview(world as any, base).catch(() => undefined);
      if (preparedReview) reviewInfo = { ...reviewInfo, ...preparedReview };
      if (multiPrEnabled) checkoutHeads = await core.checkoutHeads(world as any).catch(() => checkoutHeads);

      if (requestedStage === 'pr') {
        recoveryStage = 'review';
      } else if (requestedStage === 'review') {
        recoveryStage = 'review';
        const carriesApproval = recovery.reviewConfirmed || pauseWake?.kind === 'confirm';
        restoredReviewApproved = carriesApproval && proposalMatches;
        if (carriesApproval && !proposalMatches) {
          msgs.push({
            id: `restore-review-changed-${msgs.length}`, role: 'system', ts: Date.now(),
            text: 'The pull request identity or head changed while Review was interrupted. The prior Finish was not applied; the current proposal must pass Review.',
          });
        }
      } else if (proposalMatches) {
        // Landing may resume only for the exact proposal that passed Review.
        restoredReviewApproved = true;
        landing = {
          ...landing,
          authorization: 'authorized', validation: 'pending', provider: 'admitting',
          authorizedHeads: prHeadMap(prs),
        };
      } else {
        recoveryStage = 'review';
        checkoutApprovals = {};
        landing = {
          ...landing,
          authorization: 'reapproval-required', validation: 'failed', provider: 'ejected',
          authorizedHeads: {},
          detail: 'The preserved pull request changed before Landing was restored; the current proposal needs Review.',
        };
        consumed.delete('confirm');
        msgs.push({
          id: `restore-landing-changed-${msgs.length}`, role: 'system', ts: Date.now(),
          text: 'The pull request identity or head changed while Landing was interrupted. Landing authorization was revoked and the current proposal was returned to Review.',
        });
      }
    }
  } else {
    restoredReviewApproved = recoveryStage === 'review' && pauseWake?.kind === 'confirm';
  }

  // Restored Review uses the same parent/agent/human/zero-layer route as a
  // normal Review. An explicit approval carried across the replacement skips
  // the route only after the proposal reconciliation above proved exact heads.
  if (recoveryStage === 'review' && !restoredReviewApproved && !restoredReviewBackToDo) {
    stage = 'review';
    status = 'waiting';
    const outcome = restoresStagePrerequisites
      ? await playReviewGate({ turnFinished: true, messagesSeen: msgs.length })
      : undefined;
    if (outcome === 'cancelled') return await abort();
    if (outcome === 'do') recoveryStage = 'do';
    if (outcome === 'approved') restoredReviewApproved = true;
    if (!restoresStagePrerequisites) {
      waitingFor = { kind: 'human', audience: ['@creator'], detail: 'Restored review' };
      confirmed = false;
      const reviewSeen = msgs.length;
      await publish();
      await condition(() => confirmed || cancelled || msgs.length > reviewSeen);
      waitingFor = undefined;
      if (cancelled) return await abort();
      restoredReviewApproved = confirmed;
      confirmed = restoredReviewApproved;
    }
    status = 'active';
  }

  let sha: string | undefined;
  // A recovery checkpoint may enter directly at PR/Landing, skipping completed
  // Do work exactly once. If that recovered candidate later needs a repair, the
  // loop must stop honoring the original entry point and actually run Do.
  // Otherwise every `continue proposalCycle` silently resubmits the unchanged
  // stale head and exact-candidate verification repeats forever.
  let recoveredLandingNeedsDo = false;
  /** The approval a recovered landing restored stood for good, so a return to
   * Do (recoveredLandingNeedsDo) still skipped Do and landed the unchanged head
   * again (#1230). It now ends with that return, as an approval does. */
  const reopenRecoveredDo = () => {
    if (recoveredLandingNeedsDo && restoredReviewApproved && patched(RECOVERED_LANDING_DO)) restoredReviewApproved = false;
  };
  /** v1.30: the agent finished and every pull request it opened has settled. */
  let pullRequestsSettled = false;
  // Concurrent agents start on their own lines from here on, as they are called.
  if (concurrentAgents) void dispatchLines();
  if (concurrentAgents && patched(SHARE_GUARD)) void guardSharedData();
  proposalCycle: for (;;) {
  // ── Do ⇄ Needs input ⇒ PR ⇄ Review ──
  if (!restoredReviewApproved
    && (recoveredLandingNeedsDo || (recoveryStage !== 'pr' && recoveryStage !== 'merge'))) {
  recoveredLandingNeedsDo = false;
  for (;;) {
    // Each iteration starts fresh in Do — clears any park state left by a prior
    // sub-task wait (status 'waiting'/waitingFor 'subtask').
    stage = 'do';
    // A proposal narrowed to the task's own checkouts went back to its agent.
    if (fullWorld) { world = fullWorld; fullWorld = undefined; }
    status = 'active';
    waitingFor = undefined;
    // Fold in anything the children did since our last turn (SPEC §5.3) so the agent
    // sees their raises/results at the top of this turn — this is what lets us keep
    // working while they run, rather than blocking on them.
    drainChildEvents();
    // Drafts queued while the task waited start before the agent's turn.
    await startQueuedSubTasks();
    if (childLandedSinceRefresh) {
      childLandedSinceRefresh = false;
      if (resourceCandidateReview && patched('subtask-resource-refresh-v1')) await refreshResourcesFromChildren();
    }
    await publish();
    if (cancelled) return await abort();
    // An agent called while the task was elsewhere (an interrupted pause, a
    // review that returned here) speaks before the main agent's next turn.
    await runCalledAgents();
    if (cancelled) return await abort();
    // Concurrent agents' finished work lands before the main agent works again.
    await landReady();
    if (cancelled) return await abort();
    // Learned from the world (the store's handle), never the creation-time snapshot.
    if (adoptsAttachedRepositories && world && patched(ADOPT_ATTACHED_REPOSITORIES)) {
      const adopted: AdoptedRepositories | undefined = await enrollment.adoptAttachedRepositories(world as WorldHandle, taskId);
      if (adopted) {
        world = adopted.world;
        adoption = adopted;
        if (!adoptionNoted) {
          adoptionNoted = true;
          msgs.push({ id: `repos-${msgs.length}`, role: 'user', text: adoptedRepositoriesNote(adopted), ts: Date.now() });
        }
        // Children or a passing refusal postpone it to a later turn.
        await continueRun();
        if (cancelled) return await abort();
      }
    }
    if (continuesAsNew && historyGrown() && patched('software-dev-continue-as-new-v1') && await linesDrained()) {
      await continueRun();
      drainingLines = false;
      if (cancelled) return await abort();
    }

    // A human/parent may request Open PR while the task is already parked. That
    // transition uses the proposal the Do agent just produced; it must not spend
    // another model turn before publishing it.
    // It takes the proposal as it stood when they asked: what the agent had
    // not read by then (a stopped turn's messages) reaches it on its next
    // turn instead of running it now (#659). Anything said since still does.
    if (explicitPrCycle && prRequested && openPrAskedAt !== undefined && openPrAskedAt > unreadFrom()
      && !mainUnreadSince(openPrAskedAt) && patched(OPEN_PR_AS_IT_STANDS)) heardThrough = openPrAskedAt;
    openPrAskedAt = undefined;
    const preventsUnreadOpenPrSpin = patched('software-dev-open-pr-unread-message-spin-v1');
    const turn: Awaited<ReturnType<typeof doTurn>> = shippedBranch ? await pullRequestTurn() : mayReuseCompletedProposalForOpenPr(
      explicitPrCycle,
      prRequested,
      // Messages only for other agents are not unread by the main agent.
      multiAgent && !mainUnread() ? unreadFrom() : msgs.length,
      unreadFrom(),
      preventsUnreadOpenPrSpin,
    )
      ? { completed: true, providerCompleted: true, output: '', openPrRequested: true }
      : taskCommand && !commandRan ? await commandTurn() : await doTurn();
    // A branch the turn shipped is acted on below only once its sub-task exists.
    if (shipping) await condition(() => shipping === 0);
    if (shippedBranch && cancelled) return await abort();
    if (taskCommand) {
      if (cancelled) return await abort();
      const failed = (turn as { commandFailed?: string }).commandFailed;
      if (failed) return await commandFailed(failed);
    }
    if ('stopped' in turn && turn.stopped) {
      if (await waitAfterStop()) return await abort();
      continue;
    }
    // Sub-tasks run in the BACKGROUND: spawn is non-blocking, and answers go straight
    // down to the children they target (SPEC §5.3).
    if (turn.subTasks?.length) await spawnSubTasks(turn.subTasks);
    await startQueuedSubTasks();
    if (turn.subTaskResponses?.length) await applySubTaskResponses(turn.subTaskResponses);
    // Agents called while the main agent worked run now, in call order, before
    // its turn is acted on: what they say may call it back (mainUnread below).
    await runCalledAgents();
    if (cancelled) return await abort();

    // A pause a message (or a sub-task) interrupted goes on after the turn
    // that answered it, to its own deadline, unless that turn chose otherwise:
    // its own pause, open_pr (without a branch), a raise, sub-tasks, waiting
    // for them. Every interruption used to need another pause call, and left a
    // note behind. One branch's pull request is not a choice to stop waiting:
    // it lands on its own while the agent keeps working (SHIPPING_KEEPS_PAUSE).
    let pauseWait = turn.wait;
    if (interruptedPause && patched(PAUSE_GOES_ON)) {
      const left = interruptedPause.until - Date.now();
      // Before the explicit Open PR cycle, ending a turn was finishing it.
      const decided = !explicitPrCycle || (modeSwitching && goalMode && !!turn.completed)
        || !!(turn.wait || turn.openPrRequested || turn.raise || turn.waitForSubtasks || turn.subTasks?.length
        || (turn.shipped?.length && !patched(SHIPPING_KEEPS_PAUSE)) || prRequested);
      if (!decided && left > 0 && !halted() && !cancelled)
        pauseWait = { ...interruptedPause.wait, minutes: left / (input.waitMinuteMs ?? 60_000) };
      interruptedPause = undefined;
    }
    // An ask without a deadline waits until answered, but a permanent
    // co-ordinator is woken within its interval whatever it waits for.
    if (pauseWait && pauseWait.minutes === undefined && permanentCoordinator)
      pauseWait = { ...pauseWait, minutes: permanentCoordinator.wakeHours * 60 };
    // The agent asked to be resumed later (`pause`): park here and resume it with
    // the outcome. A message, a child's event, or a cancellation ends it early.
    if (pauseWait && patched('agent-wait-v1')) {
      // `needs_input`: ask the task's ordinary input route unless the agent
      // named people — a sub-task's parent, else a configured response agent,
      // which answers at once as it does for a question ending an ordinary
      // turn; people get a Needs input hold.
      const needsInput = pauseWait.needsInput;
      if (!needsInput) await replyUnasked();
      const question = needsInput?.message ?? (turn.output?.trim() || 'The agent paused for your input.');
      // A question asked only through pause's `message` is said in the
      // conversation as the main agent's own words, once: there it stays after
      // the wait, and a form in it shows as answered (ASK_IN_CONVERSATION).
      let questionSaid = false;
      const sayQuestion = () => {
        if (questionSaid || !needsInput?.message || needsInput.message.trim() === turn.output?.trim()) return;
        questionSaid = true;
        const caughtUp = !mainUnread();
        msgs.push({ id: `ask-${msgs.length}`, role: 'agent', text: needsInput.message, ts: Date.now(), asks: true,
          ...(needsInput.attachments?.length ? { attachments: needsInput.attachments } : {}),
          ...(needsInput.expiresInMinutes ? { expiresInMinutes: needsInput.expiresInMinutes } : {}) });
        if (caughtUp) seen = msgs.length;
      };
      const routed = !!needsInput && !needsInput.audience?.length;
      const askedParent = routed && await notifyParent('needs_info', question);
      // An ask is the agent's question (EXPLICIT_ASKS): a Responder edited
      // while it waits takes it over, as for a question ending a turn.
      const reroutable = routed && !askedParent && mutableInputResponder && asksExplicitly();
      let note: string | undefined;
      let responded = false;
      // The agent Responder was asked this round and gave no answer (its turn failed, or it was stopped).
      let responderGaveNothing = false;
      for (;;) {
        const routeEpoch = responderEpoch;
        const route = routed && !askedParent && routedInputResponder ? liveResponder : undefined;
        if (needsInput && route?.kind === 'agent' && responderRounds < 3) {
          responderRounds++;
          status = 'waiting';
          waitingFor = { kind: 'responder', detail: question };
          // The Responder reads the conversation, so a question asked only through
          // pause's `message` is said there as the main agent's own words.
          if (multiAgent) sayQuestion();
          await publish();
          const answer = await responderTurn(route, question);
          waitingFor = undefined;
          if (cancelled) return await abort();
          if (answer) {
            if (!multiAgent) msgs.push({ id: `responder-${msgs.length}`, role: 'user', text: `Responder: ${answer}`, ts: Date.now() });
            responded = true;
            break;
          }
          responderGaveNothing = true;
        }
        const rerouted = pendingReroute;
        pendingReroute = undefined;
        if (needsInput && patched(ASK_IN_CONVERSATION)) sayQuestion();
        // The question stays open after the wait: marked as one, its items named if nobody answers in time.
        const askItems = needsInput ? markAsked(msgs, needsInput.message ?? question, needsInput.attachments, needsInput.expiresInMinutes) : [];
        // A Responder that answered the question by a message, or anyone who
        // answered while it worked: the asking agent reads it now (ASKER_WAKES).
        if (needsInput && route?.kind === 'agent' && mainUnread() && patched(ASKER_WAKES)) { responded = true; break; }
        // Asked of "the creator" by default: the agent that created the task, if one did (ASK_CREATOR_AGENT).
        // Also when an agent Responder was asked and gave no answer (its turn failed), as people were before.
        const creatorAsk = needsInput && !askedParent && !needsInput.audience?.length && !rerouted
          && (route?.kind !== 'agent' || responderGaveNothing)
          && creatorOnly(asked(route?.kind === 'human' && route.audience?.length ? route.audience : ['@creator']))
          ? await askCreatorAgent(MAIN_AGENT, question, askItems, needsInput) : undefined;
        if (needsInput && (askedParent || creatorAsk)) routeQuestion(MAIN_AGENT, askedParent ? input.parentTaskId : creatorAsk!.reviewerTask, needsInput.message ?? question);
        // A paused agent can be stopped too: its pause ends without resuming it.
        if (multiAgent) turnOwners.push(MAIN_AGENT);
        const rerouting = () => reroutable && responderEpoch !== routeEpoch;
        note = await waitForAgent(pauseWait, {
          world,
          // A pause that is not an ask goes on after an interruption (PAUSE_GOES_ON).
          ...(!needsInput && patched(PAUSE_GOES_ON) ? { goesOn: (until: number) => { interruptedPause = { wait: pauseWait!, until }; } } : {}),
          ...(input.waitMinuteMs ? { minuteMs: input.waitMinuteMs } : {}),
          // Asked of an agent, the ask keeps how loudly it was asked: an escalate passes it on as loud (#1519).
          ...(askedParent ? { ask: { kind: 'parent' as const, detail: question, items: askItems, ...askLoudness(needsInput) } }
            : creatorAsk ? { ask: { ...creatorAsk, ...askLoudness(needsInput) } }
            : needsInput ? { ask: {
              kind: 'human' as const,
              items: askItems,
              audience: needsInput.audience?.length ? needsInput.audience
                : rerouted ? rerouted.audience
                : asked(route?.kind === 'human' && route.audience?.length ? route.audience : ['@creator']),
              detail: question,
              ...(needsInput.urgency ? { urgency: needsInput.urgency } : {}),
              ...(needsInput.headline ? { headline: needsInput.headline } : {}),
              // By the Responder route, not to people the agent or the Responder named (wiki features/automation-tips).
              ...(routed && !rerouted ? { route: 'responder' as const } : {}),
            } } : {}),
          park: async (next) => { status = 'waiting'; waitingFor = next; await publish(); },
          // A Needs input hold offers Open PR, like any input hold in Do (and a parent may send it).
          interrupted: () => cancelled || mainUnread() || raises.length > 0 || settled.length > 0
            || (!!needsInput && prRequested) || halted() || rerouting(),
          // Agents called while the main agent is paused run now; its pause goes
          // on unless what they say is for it.
          // A pull request landing meanwhile refreshes "Changed files".
          // A paused main agent is not working: concurrent agents' work lands.
          serveable: () => (multiAgent && agentsQueued() && !cancelled) || (changedFilesStale && !cancelled) || landable() !== undefined,
          serve: async () => {
            if (changedFilesStale && !cancelled) await refreshChangedFiles();
            else if (landable() !== undefined) await landReady();
            else await runCalledAgents();
          },
        }).finally(() => { if (multiAgent) turnOwners.pop(); });
        // Only the edit ended it: ask again, by the new route.
        if (rerouting() && !cancelled && !mainUnread() && !raises.length && !settled.length && !prRequested && !halted()
          && !(multiAgent && stopping?.key === MAIN_AGENT)) continue;
        break;
      }
      if (responded) continue;
      if (cancelled) return await abort();
      if (multiAgent && stopping?.key === MAIN_AGENT) {
        noteStopped(MAIN_AGENT, stopping);
        stopping = undefined;
        if (await waitAfterStop()) return await abort();
        continue;
      }
      // Open PR ended it: the proposal goes as it stands, with no note to
      // read first (one would run the agent before publishing).
      const endedByOpenPr = !!needsInput && prRequested && !mainUnread() && raises.length === 0 && settled.length === 0;
      if (note && !(endedByOpenPr && patched(OPEN_PR_AS_IT_STANDS)))
        msgs.push({ id: `wait-${msgs.length}`, role: 'user', text: note, ts: Date.now() });
      continue;
    }
    // A job left running without pause: the agent decides what happens to it.
    const jobsReminder = unattendedJobsReminder(turn);
    if (jobsReminder && patched('agent-wait-v1')) {
      msgs.push({ id: `jobs-${msgs.length}`, role: 'user', text: jobsReminder, ts: Date.now() });
      continue;
    }

    // v1.2 advances only after an adapter observed the provider's successful terminal
    // event. v1.0/v1.1 retain their immutable signal/idle semantics for replay.
    // Software Dev treats a clean provider return as the turn boundary and asks
    // its confirmer to judge the result. Goal has no reviewer, so v1.3 requires
    // the agent's explicit completion marker; a merely clean-but-partial return
    // is re-prompted instead of silently auto-merging.
    const turnFinished = providerTerminalCompletion
      ? modeSwitching && goalMode
        ? !!turn.completed
        : !!turn.providerCompleted
      : turn.completed;
    const finishing = turnFinished || (!providerTerminalCompletion && turn.needsInput) || turn.raise;

    // A permanent co-ordinator never finishes (wiki features/coordinator):
    // open_pr — or a person's Open PR — opens a pull request for every branch
    // with new work, each reviewed and landed on its own, whatever its
    // sub-tasks are doing, and the task goes on.
    if (permanentCoordinator && prRequested) {
      prRequested = false;
      const refusals = shipsBranches ? await openRemainingPullRequests() : [];
      if (refusals.length || !shipsBranches) {
        msgs.push({ id: `pr-refused-${msgs.length}`, role: 'user', ts: Date.now(),
          text: refusals.length ? `These branches could not open their pull requests:\n${refusals.join('\n')}\nResolve this, then call open_pr again.`
            : 'This task has no repositories to open pull requests for: a permanent co-ordinator never finishes.' });
        continue;
      }
    }
    // While children are still running, the parent doesn't leave the Do loop:
    // except for its pull requests (v1.30), which hold only this task's end,
    // unless the agent waits for them.
    const holding = !shipsBranches ? outstanding.size : [...outstanding].filter((id) => turn.waitForSubtasks
      || !shipments.some((shipment) => shipment.childTaskId === id)).length;
    if (holding > 0) {
      await replyUnasked();
      if (turn.waitForSubtasks || finishing) {
        // Explicit wait, or a finish deferred by the end-stage barrier — a completion
        // here is held until the children settle (the agent re-signals once they do),
        // so the parent's own Review/Merge never races ahead of its delegated work.
        // Stay responsive: wake on a child raise/settlement or a human follow-up.
        status = 'waiting';
        const boundedNags = patched('software-dev-bounded-input-loops-v1');
        const needsHuman = boundedNags && awaitingResponse.size > 0 && subtaskNags >= 3;
        waitingFor = needsHuman
          ? { kind: 'human', audience: ['@creator'], detail: 'The managing agent has not answered its children after three reminders. Send guidance to continue.' }
          : { kind: 'subtask' };
        openPrInert = needsHuman;
        await publish();
        const wake = () => raises.length > 0 || settled.length > 0 || cancelled || mainUnread() || queuedSubTasks.length > 0;
        // If a child is still awaiting OUR reply (it raised a needs_confirmation /
        // needs_info / blocked that we drained but haven't answered), we must not
        // park forever: a child at Review neither re-raises nor settles, so `wake`
        // could never fire — the observed deadlock. Bound the wait so we re-enter Do
        // and re-prompt the agent (the unresolved raise is still in the conversation)
        // until it acts — SPEC §5.3 "keep prompting". With nothing awaiting us, wait
        // indefinitely for the next child event or human follow-up.
        for (let chosen = false; !chosen;) {
          const drops = droppedChildHandles;
          chosen = true;
          if (awaitingResponse.size > 0 && !needsHuman) {
            if (boundedNags) subtaskNags++;
            await waitServing(wake, input.subtaskNagMs ?? DEFAULT_SUBTASK_NAG_MS);
          } else if (!needsHuman && [...outstanding].some((id) => !childHandles.has(id))
            && patched('software-dev-child-settlement-recheck-v1')) {
            // A child restored without its handle (after continue-as-new or a
            // replacement) is reported only by a best-effort signal, so its
            // durable view is read again while the task waits. A wake does not
            // wait for a read in flight.
            const woken = condition(wake).then(() => undefined, () => undefined);
            // A permanent co-ordinator waiting on its sub-tasks still checks in.
            if (permanentCoordinator) coordinatorFailures = 0;
            const restingSince = Date.now();
            for (let delay = CHILD_SETTLEMENT_RECHECK_MS;; delay = Math.min(delay * 2, CHILD_SETTLEMENT_RECHECK_MAX_MS)) {
              // Read afresh each round: its interval can be edited while it waits.
              const restMs = coordinatorRestMs();
              const restUntil = restMs === undefined ? undefined : restingSince + restMs;
              const epoch = coordinatorEpoch;
              const fired = await condition(() => wake() || coordinatorEpoch !== epoch,
                restUntil === undefined ? delay : Math.max(0, Math.min(delay, restUntil - Date.now())));
              if (fired && coordinatorEpoch === epoch) break;
              if (fired) continue; // its interval changed: time the rest again
              if (restUntil !== undefined && Date.now() >= restUntil) {
                msgs.push({ id: `check-in-${msgs.length}`, role: 'user', text: coordinatorCheckIn(permanentCoordinator!), ts: Date.now() });
                break;
              }
              const scope = new CancellationScope({ cancellable: true });
              const read = scope.run(() => coreChild.settledChildTasks(taskId, [...outstanding])).catch(() => []);
              const children = await Promise.race([read, woken]);
              if (!children) { scope.cancel(); break; }
              for (const child of children)
                if (outstanding.has(child.taskId)) settled.push({ childTaskId: child.taskId, stage: child.stage });
            }
          } else {
            // A permanent co-ordinator waiting on its sub-tasks still checks in.
            if (!(await waitOrCheckIn(() => wake() || droppedChildHandles > drops))) break;
            chosen = wake();
          }
        }
        openPrInert = false;
        if (cancelled) return await abort();
      }
      // Otherwise the agent kept working (spawned/answered this turn) — loop and run
      // another turn; the children's events drain in at the top.
      continue;
    }

    // No children outstanding.
    if (turn.waitForSubtasks) continue; // nothing to wait for → just take another turn

    if (pendingCollaborations.size > 0 && finishing) {
      status = 'waiting';
      waitingFor = {
        kind: 'collaboration',
        detail: `Waiting for ${pendingCollaborations.size} background collaboration request(s)`,
      };
      await publish();
      await waitServing(() => cancelled || pendingCollaborations.size === 0 || mainUnread());
      if (cancelled) return await abort();
      stage = 'do';
      status = 'active';
      continue;
    }

    if (patched('service-connections-wait-v1')) {
      // Taken before each check, so a change during it wakes the wait at once.
      let checkedEpoch = connectionEpoch;
      while (await core.pendingServiceConnections(taskId) && !cancelled && !mainUnread()) {
        status = 'waiting';
        waitingFor = { kind: 'human', detail: 'Connect the requested app in Approval requests to continue.' };
        openPrInert = true;
        await publish();
        const epoch = checkedEpoch;
        if (patched('service-connections-signal-wait-v1')) await waitServing(() => cancelled || mainUnread() || connectionEpoch !== epoch);
        else await condition(() => cancelled || msgs.length > seen, '30 seconds');
        openPrInert = false;
        checkedEpoch = connectionEpoch;
      }
      if (cancelled) return await abort();
      if (mainUnread()) { status = 'active'; waitingFor = undefined; continue; }
    }

    // A step only a person can take on their own computer (turning their
    // browsing relay on): the task waits on it, never on a Responder, and
    // resumes by itself when the relay comes online (the hub's message) or
    // the step is put aside or withdrawn (connectionsChanged).
    if (patched(RELAY_ONLINE_WAIT)) {
      let checkedEpoch = connectionEpoch;
      // A turn that opened its pull request (or a person's Open PR) finished without the device: the task
      // leaves the steps it waits on (OPEN_PR_ENDS_DEVICE_WAIT), and nothing is asked for it by itself.
      const leaving = () => prRequested && patched(OPEN_PR_ENDS_DEVICE_WAIT);
      for (let ask = await core.pendingRelayAsk(taskId, leaving() ? { leave: true } : { autoAsk: !prRequested }); ask && !cancelled && !mainUnread();
        ask = await core.pendingRelayAsk(taskId, ...(leaving() ? [{ leave: true }] : []))) {
        status = 'waiting';
        waitingFor = { kind: 'human', reason: 'request', detail: ask.detail };
        const openPrEnds = patched(OPEN_PR_ENDS_DEVICE_WAIT);
        openPrInert = !openPrEnds;
        await publish();
        const epoch = checkedEpoch;
        await waitServing(() => cancelled || mainUnread() || connectionEpoch !== epoch || (openPrEnds && prRequested));
        openPrInert = false;
        checkedEpoch = connectionEpoch;
      }
      if (cancelled) return await abort();
      if (mainUnread()) { status = 'active'; waitingFor = undefined; continue; }
    }

    // A collaboration may settle after the provider's final live-message poll
    // but before its activity returns. Always deliver that queued result in a
    // fresh turn instead of advancing to Review with an unread notification.
    if (mainUnread()) continue;

    // The agent's OWN in-harness sub-agents (Claude Agent SDK Task tool) may still be
    // running when its turn returned — Claude Code auto-backgrounds long sub-agents, so
    // the turn can come back "done" while a sub-agent is still working. Completion is
    // "done AND not waiting on any sub-agents", so don't advance to Review yet: hold in
    // Do and re-prompt so the agent waits for them and folds in their results before
    // finishing. Bounded (MAX_SUBAGENT_NUDGES) so a wedged sub-agent can't park forever.
    if (turn.pendingSubagents && subagentNudges < MAX_SUBAGENT_NUDGES) {
      subagentNudges++;
      status = 'waiting';
      waitingFor = { kind: 'subagent', detail: `${turn.pendingSubagents} sub-agent(s) still running` };
      await publish();
      // Back off before re-prompting (avoids a hot loop of subprocess spawns), but stay
      // redirectable: a human follow-up or a cancel wakes us early.
      await waitServing(() => cancelled || mainUnread(), input.subagentWaitMs ?? DEFAULT_SUBAGENT_WAIT_MS);
      if (cancelled) return await abort();
      // Unless a human already redirected us this wait, nudge the agent to wait for its
      // sub-agents and fold in their results before signalling completion.
      if (!mainUnread()) {
        msgs.push({
          id: `sa-${msgs.length}`,
          role: 'user',
          text: providerTerminalCompletion
            ? 'Your sub-agents are still running. Wait for all of them to finish, incorporate their results, then finish this turn with the complete result.'
            : 'Your sub-agents are still running. Wait for all of them to finish, incorporate their results, then call signal_completion.',
          ts: Date.now(),
        });
      }
      stage = 'do';
      status = 'active';
      continue;
    }
    // Fell through with sub-agents still reported running ⇒ the nudge budget is spent.
    // We proceed to Review (liveness over parking), but surface it so the reviewer knows
    // the work may be missing a wedged sub-agent's output rather than being truly done.
    const gaveUpOnSubagents = !!turn.pendingSubagents && subagentNudges >= MAX_SUBAGENT_NUDGES;
    subagentNudges = 0; // sub-agents settled (or nudge budget spent) → reset for next Do phase

    // A `run_in_background` shell (e.g. a backgrounded `npm test`) may still be running
    // when the turn returned — the agent ends its turn meaning to fold in the result
    // later, and a returned Do turn otherwise falls straight through to Review (task 130).
    // Hold in Do and re-prompt instead. Bounded SMALL and softer than the sub-agent case:
    // the shell might be a dev server the task deliberately left running, so after the
    // budget we proceed anyway (with the note below).
    if (turn.pendingBackgroundShells && shellNudges < MAX_SHELL_NUDGES) {
      shellNudges++;
      status = 'waiting';
      waitingFor = { kind: 'shell', detail: `${turn.pendingBackgroundShells} background job(s) still running` };
      await publish();
      // Back off before re-prompting, but stay redirectable: a human follow-up or a
      // cancel wakes us early.
      await waitServing(() => cancelled || mainUnread(), input.subagentWaitMs ?? DEFAULT_SUBAGENT_WAIT_MS);
      if (cancelled) return await abort();
      if (!mainUnread() && turn.stoppedBackgroundShells?.length) {
        // The turn ended under them, and ending a turn stops them: say so.
        msgs.push({
          id: `sh-${msgs.length}`,
          role: 'user',
          text: `Your turn ended while background shells you started were still running, and ending a turn stops them, so their results are lost:\n${turn.stoppedBackgroundShells.map((d) => `- ${d}`).join('\n')}\nIf you need a result, run the command with start_job and then call pause. If it was deliberately temporary (e.g. a dev server), finish now and say so.`,
          ts: Date.now(),
        });
      } else if (!mainUnread()) {
        msgs.push({
          id: `sh-${msgs.length}`,
          role: 'user',
          text: providerTerminalCompletion
            ? 'A background job you started (a run_in_background shell) is still running. If you need its result — e.g. a test run — wait for it, fold in the result, then finish the turn. If it is deliberately long-lived (e.g. a dev server), finish now and explain that.'
            : 'A background job you started (a run_in_background shell) is still running. If you are waiting on its result — e.g. a test run — wait for it to finish, fold in the result, then call signal_completion. If you are deliberately leaving it running (e.g. a dev server), call signal_completion now to proceed to review.',
          ts: Date.now(),
        });
      }
      stage = 'do';
      status = 'active';
      continue;
    }
    // Fell through with a background shell still running ⇒ the nudge budget is spent
    // (likely a long-lived process the agent means to leave running). Proceed, but note it.
    const gaveUpOnShells = !!turn.pendingBackgroundShells && shellNudges >= MAX_SHELL_NUDGES;
    shellNudges = 0; // shells settled (or nudge budget spent) → reset for next Do phase

    {
      // Legacy goal versions required signal_completion. v1.2 treats the provider's
      // verified successful terminal event as the authoritative turn boundary.
      if (goalMode && !turnFinished && !turn.raise) {
        msgs.push({
          id: `kg-${msgs.length}`,
          role: 'user',
          text: modeSwitching
            ? 'Keep going until the goal is fully complete and verified, then call signal_completion. Do not call it for partial progress.'
            : providerTerminalCompletion
            ? 'Keep going until the goal is fully complete, then finish with the result.'
            : 'Keep going until the goal is fully complete, then call signal_completion.',
          ts: Date.now(),
        });
        stage = 'do';
        continue;
      }
      // Attach a git-derived changed-files summary; the agent's own review info
      // (summary/links/html) takes precedence where present (§5.5). Diffs are
      // intentionally omitted from the review packet — reviewers use the
      // changed-files list plus the in-world terminal / conversation transcripts.
      // A pull request of its own landed: that work is no longer the task's to list.
      const landedSoFar = shipsBranches && shipments.some((shipment) => shipment.state === 'landed') ? landedHeads() : undefined;
      if (landedSoFar) changedFilesStale = false;
      const auto = await (landedSoFar ? core.buildReview(world as any, base, landedSoFar) : core.buildReview(world as any, base)).catch(() => undefined);
      if (auto) {
        // The list, its count and a summary that only counts files come from
        // this one build, so the conversation and the rail never disagree.
        const rebuilt = withChangedFiles(reviewInfo, auto);
        reviewInfo = {
          // Prefer the agent's terse caption; fall back to the git-derived summary.
          caption: reviewInfo?.caption,
          summary: rebuilt.summary,
          changedFiles: rebuilt.changedFiles,
          changedFileCount: rebuilt.changedFileCount,
          ...(reviewInfo?.actions ? { actions: reviewInfo.actions } : {}),
          ...(reviewInfo?.links ? { links: reviewInfo.links } : {}),
          ...(reviewInfo?.html ? { html: reviewInfo.html } : {}),
          ...(reviewInfo?.pullRequestDescription ? { pullRequestDescription: reviewInfo.pullRequestDescription } : {}),
        };
      }
      // An explicit raise carries its own message; show it as the review summary.
      if (turn.raise?.detail) reviewInfo = { ...reviewInfo, summary: turn.raise.detail };
      // Record HOW this turn reached Review so the confirmer can tell an asserted finish
      // from a silent stall. `completed`/`needsInput` only change control flow in auto/goal
      // modes (the zero-layers auto-confirm guard below and the goal keep-going loop above);
      // under a human/agent confirmer every path lands at the same gate, so this marker is
      // the one thing that surfaces the distinction the runtime already computes. A stall
      // means the agent went quiet WITHOUT calling signal_completion — the work may be
      // partial — so the reviewer should scrutinise rather than rubber-stamp.
      reviewInfo = {
        ...reviewInfo,
        completion: providerTerminalCompletion
          ? turn.raise ? 'raised' : turn.completed ? 'signalled' : turnFinished ? 'finished' : 'stalled'
          : turn.completed ? 'signalled' : turn.raise ? 'raised' : 'stalled',
      };
      // We stopped waiting on still-running sub-agents (budget spent) — prepend a note so
      // the reviewer knows this reached Review with delegated work possibly incomplete.
      if (gaveUpOnSubagents) {
        const note = `⚠️ Proceeded to Review with ${turn.pendingSubagents} sub-agent(s) still reported running after ${MAX_SUBAGENT_NUDGES} waits — a sub-agent may be wedged and its output missing.`;
        reviewInfo = { ...reviewInfo, summary: reviewInfo?.summary ? `${note}\n\n${reviewInfo.summary}` : note };
      }
      // Same for a background shell we stopped waiting on (budget spent) — it may be a
      // dev server left running on purpose, or a job whose result never got folded in.
      if (gaveUpOnShells) {
        const note = `⚠️ Proceeded to Review with ${turn.pendingBackgroundShells} background job(s) still running after ${MAX_SHELL_NUDGES} waits — if this was a test/build run, its result may not have been folded in.`;
        reviewInfo = { ...reviewInfo, summary: reviewInfo?.summary ? `${note}\n\n${reviewInfo.summary}` : note };
      }
      // At the front of the landing queue, returning to Do is an automated
      // repair cycle, not a new proposal decision. The human already authorized
      // the intent, and the repaired head still has to pass proposal validation,
      // CI, and exact-candidate Do verification below. A successful Do turn must
      // therefore resubmit the existing PR even if the model forgot the open_pr
      // tool after saying it had finished; parking on the ordinary human Open PR
      // gate here leaks the front queue lease and blocks every later merge.
      const autoSubmitFrontHeldRepair = frontHeldLanding
        && repairValidationPending
        && turnFinished
        && !turn.raise
        && patched('software-dev-front-held-repair-auto-pr-v1');
      // Fair landing holds no slot, but the same approval covers the repair
      // (LANDING_REPAIR_RESUBMITS). A question — a form, a request someone
      // must approve — or a message the agent has not read yet still waits.
      const autoSubmitLandingRepair = fairLanding
        && !prRequested
        && repairValidationPending
        && landing.authorization === 'authorized'
        && turnFinished
        && !turn.raise
        && !permanentCoordinator
        && !mainUnread()
        && patched(LANDING_REPAIR_RESUBMITS)
        && !asksWithForm(turn.output)
        && !(await core.openRequests(taskId));
      if (autoSubmitFrontHeldRepair || autoSubmitLandingRepair) prRequested = true;
      // A permanent co-ordinator never finishes: a turn that asks nothing
      // rests until its next check-in (its Open PR was taken above).
      if (permanentCoordinator) {
        // An ask goes the ordinary way, still woken within the interval.
        if (!turn.raise || !explicitPrCycle) {
          if (turn.raise) {
            status = 'waiting';
            waitingFor = { kind: 'human', audience: ['@creator'], detail: turn.raise.detail?.trim() || turn.output?.trim() || 'The agent needs your input.' };
            await publish();
            await waitOrCheckIn(() => cancelled || prRequested || mainUnread());
            waitingFor = undefined;
          } else await coordinatorRest();
          if (cancelled) return await abort();
          stage = 'do';
          status = 'active';
          continue;
        }
      }
      if (explicitPrCycle) {
        // Ending a Do turn is not a shipping decision. Unless the agent called
        // open_pr, park in Do for ordinary input; a follow-up resumes the same
        // agent, while Open PR advances this exact proposal without another turn.
        // Once an agent with several branches has finished (v1.30), a later turn
        // — a change a pull request needed — ends the same way: its pull
        // requests are what remain.
        if (shipsBranches && pullRequestsOpened && !turn.raise) prRequested = true;
        // A message in Review the agent answered leaving the proposal as Review
        // showed it: nothing new to propose, so straight back to Review.
        // A turn that said nothing is resumed once and told so; the next
        // silence goes to the person as such (SILENT_TURN_RETRY).
        const silent = !prRequested && turnFinished && !permanentCoordinator && silentTurn(turn) && patched(SILENT_TURN_RETRY);
        if (!silent) silentTurnRetried = false;
        else if (!silentTurnRetried && !mainUnread()) {
          silentTurnRetried = true;
          msgs.push({ id: `silent-${msgs.length}`, role: 'user', text: SILENT_TURN_NOTE, ts: Date.now() });
          stage = 'do';
          status = 'active';
          continue;
        }
        if (!prRequested && reviewedHeads && turnFinished && !turn.raise && !permanentCoordinator && world
          && !silent && patched(UNCHANGED_PROPOSAL_RETURNS)) {
          const shown = reviewedHeads;
          const heads = await core.cleanCheckoutHeads(world as WorldHandle).catch(() => undefined);
          if (heads && sameHeads(heads, shown)) prRequested = true;
        }
        // Another agent of the task is still at work on its own pause (a job
        // it runs, a question it asked): a turn that asked nothing is not the
        // task's finished report while it waits. The task waits for it, as
        // for sub-tasks, and the main agent hears what it says to it
        // (PARTICIPANT_WAITS; #1260's report rule must not fire under it).
        if (!prRequested && turnFinished && !turn.raise && !permanentCoordinator && !mainUnread() && (agentsWaiting() || agentsQueued() || linesBusy())
          && patched(PARTICIPANT_WAITS)) {
          await waitForAgents();
          if (cancelled) return await abort();
          if (mainUnread() || raises.length > 0 || settled.length > 0) { stage = 'do'; status = 'active'; continue; }
          status = 'active';
        }
        // A turn that asked nothing explicitly is its report: Review, with
        // whatever changes it has (EXPLICIT_ASKS). A message it has not read
        // yet goes to it first, as before.
        reportedTurn = undefined;
        if (!prRequested && turnFinished && !turn.raise && !permanentCoordinator && !mainUnread() && refusedReports < 2
          && asksExplicitly()
          && !asksWithForm(turn.output) && !(await core.openRequests(taskId))) {
          // Its own work still open: not a finished report (UNFINISHED_WORK_NOT_REPORT).
          const unfinished = patched(UNFINISHED_WORK_NOT_REPORT) ? (await core.unfinishedWork(taskId)) ?? [] : [];
          if (!unfinished.length) {
            unfinishedWorkNudged = false;
            prRequested = true;
            reportedTurn = { output: turn.output?.trim() ?? '' };
          } else if (!unfinishedWorkNudged) {
            unfinishedWorkNudged = true;
            msgs.push({ id: `unfinished-${msgs.length}`, role: 'user', text: unfinishedWorkNote(unfinished, shipsBranches), ts: Date.now() });
            stage = 'do';
            status = 'active';
            continue;
          }
        }
        if (!prRequested) {
          refusedReports = 0;
          // What follows waits for someone; the next unfinished report earns a fresh note.
          unfinishedWorkNudged = false;
          status = 'waiting';
          const question = turn.raise?.detail?.trim() || turn.output?.trim() || (silent ? SILENT_TURN_DETAIL
            : 'The agent finished its turn. Send a follow-up, or open the PR if the work is truly complete.');
          if (managedByParent) {
            waitingFor = { kind: 'parent', detail: 'Waiting for the managing agent to open the PR' };
            // The parent answers from this text alone, so it carries the child's
            // own last words (its question, or what it says it finished).
            await notifyParent(turn.raise?.type ?? 'needs_confirmation', turn.raise?.detail
              ?? `Its Do turn ended without opening a PR. Open its PR if the work is truly complete; otherwise comment.${turn.output?.trim()
                ? `\n\nIts last message${alsoSentTo()}:\n${clip(turn.output.trim(), PARENT_RAISE_OUTPUT_CHARS)}` : silent ? `\n\n${SILENT_TURN_DETAIL}` : ''}`);
            await publish();
            await waitServing(() => prRequested || cancelled || mainUnread());
          } else {
            let answered = false;
            // The question as put to the agent that created the task, once (ASK_CREATOR_AGENT).
            let creatorWait: Awaited<ReturnType<typeof askCreatorAgent>>;
            // Retry, offered beside the plain "did not reply", resumes the agent.
            silentHold = silent;
            if (silentHold) retryRequested = false;
            // An accepted Responder edit invalidates the route currently parked
            // on this question. Replay only this routing decision—not the Do turn—
            // so switching human ↔ agent (or changing audience) takes effect now.
            while (!prRequested && !cancelled && !mainUnread()) {
              const routeEpoch = responderEpoch;
              const route = liveResponder;
              const boundedResponses = patched('software-dev-bounded-input-loops-v1');
              if (routedInputResponder && route?.kind === 'agent' && (!boundedResponses || responderRounds < 3)) {
                if (boundedResponses) responderRounds++;
                waitingFor = { kind: 'responder', detail: question };
                await publish();
                const answer = await responderTurn(route, question);
                waitingFor = undefined;
                if (cancelled) return await abort();
                // An edit may land while the responder's model turn is running.
                // Its stale answer must not win over the newly selected route.
                if (mutableInputResponder && responderEpoch !== routeEpoch) continue;
                // Answered by a message instead (the Responder's, or anyone's meanwhile): the agent reads it now (ASKER_WAKES).
                if (!answer && mainUnread() && patched(ASKER_WAKES)) break;
                if (answer) {
                  if (!multiAgent) msgs.push({
                    id: `responder-${msgs.length}`,
                    role: 'user',
                    text: `Responder: ${answer}`,
                    ts: Date.now(),
                  });
                  answered = true;
                  break;
                }
                // A responder outage must not strand the task in an invisible loop.
                // Fall back to its creator, like a failed Confirm-agent turn; a
                // Responder that escalated the question hands it to whom it chose.
                const rerouted = pendingReroute;
                pendingReroute = undefined;
                waitingFor = rerouted
                  ? { kind: 'human', audience: rerouted.audience, detail: rerouted.detail ?? question }
                  // The agent that created the task, if one did (ASK_CREATOR_AGENT), else the person.
                  : (creatorOnly(askOf(['@creator'])) ? (creatorWait ??= await askCreatorAgent(MAIN_AGENT, question)) : undefined)
                    ?? { kind: 'human', audience: ['@creator'], detail: question };
              } else {
                const audience = askOf(routedInputResponder && route?.kind === 'human' && route.audience?.length
                  ? route.audience
                  : ['@creator']);
                // "The creator" by default: the agent that created the task, if one did, asked once (ASK_CREATOR_AGENT).
                const creatorAsk = route?.kind !== 'agent' && creatorOnly(audience)
                  ? (creatorWait ??= await askCreatorAgent(MAIN_AGENT, question)) : undefined;
                if (creatorAsk) routeQuestion(MAIN_AGENT, creatorAsk.reviewerTask, question);
                waitingFor = creatorAsk ?? {
                  kind: 'human',
                  audience,
                  ...(routedInputResponder ? { route: 'responder' as const } : {}),
                  detail: boundedResponses && route?.kind === 'agent' && responderRounds >= 3
                    ? `Three automated responses have not resolved this pause. ${question}` : question,
                };
              }
              await publish();
              await waitOrCheckIn(() => prRequested || cancelled || mainUnread()
                || (silentHold && retryRequested) || (mutableInputResponder && responderEpoch !== routeEpoch));
              waitingFor = undefined;
              if (mutableInputResponder && responderEpoch !== routeEpoch && !(silentHold && retryRequested)) continue;
              break;
            }
            const retried = silentHold && retryRequested && !prRequested && !cancelled && !mainUnread();
            if (silentHold) {
              silentHold = false;
              retryRequested = false;
            }
            // Retry is the second ask; anything said in the conversation earns a fresh one.
            if (retried) msgs.push({ id: `silent-${msgs.length}`, role: 'user', text: SILENT_TURN_NOTE, ts: Date.now() });
            else silentTurnRetried = false;
            if (answered) {
              stage = 'do';
              status = 'active';
              continue;
            }
          }
          waitingFor = undefined;
          if (cancelled) return await abort();
          // A permanent co-ordinator's Open PR is taken at its next turn's end.
          if (!prRequested || permanentCoordinator) {
            stage = 'do';
            status = 'active';
            continue;
          }
        }

        // Agents still at work (concurrent agents): Review starts once their
        // turns have ended and their work has landed; paused ones do not hold it.
        if (linesBusy()) {
          await reviewAfterLines();
          if (cancelled) return await abort();
          status = 'active';
          if (mainUnread()) { stage = 'do'; continue; }
        }
        // An agent that stopped after Review was asked holds it (LINE_STOP_HOLDS).
        const held = await holdForStoppedAgents();
        if (held === 'cancelled') return await abort();
        if (held === 'do') { stage = 'do'; status = 'active'; continue; }

        // Several branches: the agent finished. The task's own repositories —
        // and any branch it never opened a pull request for — land together,
        // through this task's own Review, as a single-branch task's do. Its
        // open pull requests take its latest commits and settle first, its
        // agent still answering what they need.
        if (shipsBranches && patched(FINISH_TOGETHER)) {
          const refusals: string[] = [];
          const round = ++finishRounds;
          for (const shipment of openShipments()) {
            const outcome = await openPullRequestOf({ name: shipment.checkout, handle: world!, requestId: `finish-${round}:${shipment.checkout}` });
            if (!outcome.ok && !('empty' in outcome && outcome.empty)) refusals.push(`- "${shipment.checkout}": ${outcome.reason}`);
          }
          if (refusals.length) {
            prRequested = false;
            msgs.push({ id: `pr-refused-${msgs.length}`, role: 'user', ts: Date.now(),
              text: `These pull requests could not take your latest commits:\n${refusals.join('\n')}\nResolve this, then call open_pr again.` });
            stage = 'do';
            status = 'active';
            continue;
          }
          if (openShipments().length) {
            pullRequestsOpened = true;
            const next = await awaitPullRequests();
            if (next === 'cancelled') return await abort();
            stage = 'do';
            status = 'active';
            if (next === 'agent') continue;
          }
          // With pull requests of its own behind it, the task proposes only
          // what has new work — not what a pull request landed (or closed)
          // unchanged — and with nothing left, it is done without a Review.
          if (shipments.length) {
            const settledAt = (name: string) => [...shipments].reverse().find((shipment) => shipment.checkout === name)?.head;
            // The world may have parked while they settled: wake it as Open PR does.
            const withWork = () => core.checkoutsWithWork(world as WorldHandle, target);
            const own: string[] = (await (patched(OPEN_PR_WAITS_FOR_WORLD) ? withResolve('pr', withWork) : withWork()))
              .filter((checkout) => !checkout.head || checkout.head !== settledAt(checkout.name)).map((checkout) => checkout.name);
            if (!own.length) {
              // Pull requests carry code only; the task's data is still its own to publish.
              if (resourceCandidateReview && patched(SEVERAL_BRANCHES_DATA_REVIEW)
                && await withResolve('pr', () => resourceActivities.resourcesToReview(taskId))) {
                if (speakersReply && patched(UNASKED_REPLY_NEWS)) await replyUnasked();
                stage = 'review';
                status = 'waiting';
                const reviewOutcome = await playReviewGate({ turnFinished, messagesSeen: unreadFrom() });
                if (reviewOutcome === 'cancelled') return await abort();
                if (reviewOutcome === 'do') { prRequested = false; stage = 'do'; status = 'active'; continue; }
              }
              prRequested = false;
              pullRequestsSettled = true;
              break;
            }
            // The narrowed view `openWorld` serves (src/world/pr-view.ts
            // `proposalCheckouts`), for this proposal only: the agent's next
            // turn has its whole world back.
            fullWorld = world;
            world = { ...world!, repos: worldRepos(world as WorldHandle).filter((repo) => own.includes(repo.name)),
              meta: { ...world!.meta, proposalCheckouts: own } } as WorldHandleLike;
          }
        } else if (shipsBranches) {
          prRequested = false;
          const refusals = await openRemainingPullRequests();
          if (refusals.length) {
            msgs.push({ id: `pr-refused-${msgs.length}`, role: 'user', ts: Date.now(),
              text: `These branches could not open their pull requests:\n${refusals.join('\n')}\nResolve this, then call open_pr again.` });
            stage = 'do';
            status = 'active';
            continue;
          }
          pullRequestsOpened = true;
          const next = await awaitPullRequests();
          if (next === 'cancelled') return await abort();
          if (next === 'agent') {
            stage = 'do';
            status = 'active';
            continue;
          }
          pullRequestsSettled = true;
          break;
        }
        // The Do agent owns commit-vs-ignore judgment. The workflow validates
        // the result, and a refused proposal goes back to the same conversation
        // instead of invoking a second "Merge" personality.
        const readiness = await checkProposal();
        if (readiness.ready) refusedReports = 0;
        else if (reportedTurn) refusedReports++;
        if (!readiness.ready) {
          const detail = readiness.conflict ?? readiness.dirty ?? readiness.note ?? 'the proposal is not ready';
          msgs.push({
            id: `pr-refused-${msgs.length}`,
            role: 'user',
            text: reportedTurn
              ? `Your turn ended without a question, so it went to Review, but the proposal is not ready: ${readiness.note ?? 'proposal validation failed'}.\n${detail}\nCommit what should land and remove or ignore what should not, then end your turn again (or call open_pr).`
              : `Open PR was refused: ${readiness.note ?? 'proposal validation failed'}.\n${detail}\nResolve this in the task branch, verify it, then call open_pr again.`,
            ts: Date.now(),
          });
          prRequested = false;
          stage = 'do';
          status = 'active';
          continue;
        }

        stage = 'pr';
        status = 'active';
        await publish();
        if (cancelled) return await abort();
        targetLocked = true;
        if (githubAuthoritativeMerge) {
          const opened = await openingPr(async () => {
            try {
              return { prs: await core.openPr(world as any, target, {
                title: input.title,
                ...pullRequestDetails(reviewInfo, msgs, !patched('github-public-pr-summary-v1')),
              }) };
            } catch (err) {
              if (failureHasType(err, 'task-branch-conflict')
                && patched('software-dev-publication-conflict-do-repair-v1')) {
                return { repair: describeError(err) };
              }
              throw err;
            }
          });
          if (opened === BACK_TO_DO) {
            prRequested = false;
            branchPreparedForPr = false;
            continue;
          }
          if (opened.repair) {
            msgs.push({ id: `pr-conflict-${msgs.length}`, role: 'user', ts: Date.now(),
              text: `Open PR needs a branch repair.\n${opened.repair}` });
            prRequested = false;
            branchPreparedForPr = false;
            stage = 'do';
            status = 'active';
            continue;
          }
          prs = opened.prs ?? [];
          pr = prs[0];
        }
        branchPreparedForPr = true;
        prRequested = false;
        // The proposal is commit-bound now; rebuild the review packet after the
        // readiness check/open so Review describes the exact published head.
        const preparedReview = await core.buildReview(world as any, base).catch(() => undefined);
        if (preparedReview) reviewInfo = { ...reviewInfo, ...preparedReview };
      } else if (proposalBeforeReview) {
        // Publish the proposal stage before Review. Under GitHub policy this is
        // the actual PR—not a worktree snapshot that will be committed/rebased
        // later. This is still before the point of no return: the Merge agent
        // only prepares the task branch and openPr updates its idempotent PR.
        stage = 'pr';
        status = 'active';
        await publish();
        if (cancelled) return await abort();
        if (githubAuthoritativeMerge) {
          targetLocked = true;
          consumed.add('agent:merge');
          await mergeTurn(
            `Prepare this branch as the exact proposal reviewers will inspect for merge into ${target}. `
            + `The worktree may contain uncommitted changes: commit what should land; gitignore (or delete) what should not. `
            + `Merge ${target} into the current branch, `
            + `resolve every conflict, run the relevant build and tests, and leave the worktree clean. Do not merge the target branch itself.`,
          );
          branchPreparedForPr = true;
          const opened = await openingPr(() => core.openPr(world as any, target, {
            title: input.title,
            ...pullRequestDetails(reviewInfo, msgs, !patched('github-public-pr-summary-v1')),
          }));
          if (opened === BACK_TO_DO) {
            prRequested = false;
            branchPreparedForPr = false;
            continue;
          }
          prs = opened ?? [];
          pr = prs[0];
          // Preparation may have committed conflict resolutions or cleanup after
          // the Do packet was built. Refresh the human-facing diff now so Review
          // and the PR head describe the same proposal.
          const preparedReview = await core.buildReview(world as any, base).catch(() => undefined);
          if (preparedReview) reviewInfo = { ...reviewInfo, ...preparedReview };
        }
      }
      // Read where every branch stands BEFORE entering Review. Approval is bound to
      // a head sha, so this is also what makes a stale approval lapse: a branch the
      // Do agent touched since it was approved now reports a different head and
      // drops back to unapproved, while the untouched ones keep theirs.
      //
      // Deliberately ahead of `stage = 'review'`: the view is served by a live query,
      // so fetching after the flip leaves a window where Review is observable with
      // its branches missing their heads — and a branch with no head cannot be
      // approved, so that window is a Review whose Approve buttons quietly do nothing.
      if (multiPrEnabled) checkoutHeads = await core.checkoutHeads(world as any).catch(() => checkoutHeads);
      if (frontHeldLanding && repairValidationPending) {
        // The intent authorization survives mechanical repair. Skip the human
        // Review route here; the exact CI-green head will receive the mandatory
        // integration-agent review only after this task regains (or retains) the
        // front landing slot.
        if (multiPrEnabled && world)
          checkoutApprovals = approveAll(worldRepos(world as any), checkoutHeads, checkoutApprovals);
        break;
      }
      if (fairLanding && repairValidationPending
        && patched('software-dev-fair-landing-no-repair-self-review-v1')) {
        // Under fair landing nothing holds a slot for this repair, and CI has
        // not run on its head yet. The check that turn did was the Do agent
        // re-reading its own repair, told it was the final verification at the
        // front of a queue; it sent a merely-behind branch back to Do although
        // landing updates one itself, and a turn that ended without a decision
        // dropped the task back to human Review. The repaired head lands as any
        // head does: CI on it, branch protection, and the head-bound merge.
        repairValidationPending = false;
        landing = { ...landing, validation: 'pending', provider: 'admitting', detail: 'The repaired proposal is requesting landing again.' };
        if (multiPrEnabled && world)
          checkoutApprovals = approveAll(worldRepos(world), checkoutHeads, checkoutApprovals);
        break;
      }
      if (intentAuthorizedLanding && repairValidationPending) {
        stage = 'merge';
        status = 'waiting';
        landing = {
          ...landing,
          authorization: 'authorized',
          validation: 'pending',
          provider: 'validating',
          detail: 'Automatically reviewing the integration repair before provider re-admission.',
        };
        waitingFor = { kind: 'confirm', detail: 'Automated integration-repair review' };
        await publish();
        const repairReview = await integrationReview();
        waitingFor = undefined;
        if (cancelled) return await abort();
        if (repairReview === 'revise') {
          landing = { ...landing, validation: 'failed', provider: 'ejected', detail: 'Automated integration review requested another repair.' };
          stage = 'do';
          status = 'active';
          continue;
        }
        repairValidationPending = false;
        if (repairReview === 'confirm') {
          // This approves the candidate technically, not as a new human intent
          // decision. The original reviewed heads remain recorded for the next
          // repair-delta comparison.
          landing = { ...landing, validation: 'pending', provider: 'admitting', detail: 'Integration repair passed automated review.' };
          if (multiPrEnabled && world)
            checkoutApprovals = approveAll(worldRepos(world as any), checkoutHeads, checkoutApprovals);
          break;
        }
        // The automated reviewer found ambiguity/material scope change (or could
        // not run). Revoke the durable authorization and fall through to a
        // targeted human Review rather than cancelling or occupying a queue slot.
        landing = { ...landing, authorization: 'reapproval-required', validation: 'failed', provider: 'ejected', detail: 'Integration repair needs human review.' };
        forceHumanRepairReview = true;
      }
      reviewedHeads = world && patched(UNCHANGED_PROPOSAL_RETURNS)
        ? await core.cleanCheckoutHeads(world as WorldHandle).catch(() => undefined) : undefined;
      // Review asks its own people; whoever else the last reply answered hears it as news.
      if (speakersReply && patched(UNASKED_REPLY_NEWS)) await replyUnasked();
      stage = 'review';
      status = 'waiting';
      // `confirmed` is a GATE token, not a latch. Clear it the instant we enter the
      // Review gate — before any await, so nothing that arrives from here on is lost.
      //
      // Why: `confirmSignal` / `parentResponseSignal('confirm')` set the flag at ANY
      // stage. Without this, a confirm that arrived during Do — e.g. a parent
      // answering `confirm` to a mid-Do `needs_info` raise, which means "yes, go on
      // with what you asked", not "your final work is approved" — pre-approved the
      // NEXT Review gate: it returned instantly and the change went to PR/merge
      // completely unseen.
      //
      // Semantics chosen: a confirm only counts for a Review gate that was already
      // open when it arrived. The legitimate race (a human/parent clicking Confirm
      // between our `publish()` and the `condition()` park) is preserved, because
      // the clear happens strictly BEFORE the publish that advertises the gate — a
      // confirmer cannot even see the gate until after we have cleared. Confirms
      // that predate the gate are deliberately dropped; the confirmer is re-shown
      // the gate and can click again.
      const reviewOutcome = await playReviewGate({
        turnFinished,
        ...(turn.raise ? { raise: { type: turn.raise.type } } : {}),
        messagesSeen: unreadFrom(),
      });
      if (reviewOutcome === 'cancelled') return await abort();
      if (reviewOutcome === 'approved') break;
      stage = 'do'; status = 'active'; continue;
    }
  }
  }
  if (pullRequestsSettled) {
    await refreshChangedFiles();
    stage = 'done';
    status = 'done';
    const landed = shipments.filter((shipment) => shipment.state === 'landed');
    const note = (landed.length
      ? `Landed ${landed.length} pull request${landed.length === 1 ? '' : 's'}: ${landed.map((shipment) => `"${shipment.checkout}"`).join(', ')}.`
      : 'Nothing to land.') + (resourcesApplied ? ' Published its data.' : '');
    reviewInfo = { ...reviewInfo, summary: reviewInfo?.summary ? `${reviewInfo.summary}\n\n${note}` : note };
    await publish();
    const remoteWorld = world ? releaseWorldOnCompletion(world) : false;
    await core.destroyWorld(world as WorldHandle);
    if (remoteWorld) {
      releasedWorld = world;
      world = undefined;
      await publish();
    }
    return { stage };
  }

  // Recovery may carry an already-approved proposal across a replacement run
  // and bypass the review gate. Finish any interrupted resource publication too.
  if (restoredReviewApproved && resourceCandidateReview && !resourcesApplied
    && patched('automatic-resource-review-restored-v1') && (await applyReviewedResources()) !== 'applied') return await abort();

  if (repositoryless) {
    // Its world is its work: Confirm keeps it (a final checkpoint) before the
    // world goes, never discarding what the agent made without saying so.
    let kept: KeptWorkspace | undefined;
    if (world && patched(KEEP_FINAL_WORKSPACE)) {
      status = 'active';
      await publish();
      kept = await withResolve('review', () => long.keepFinalWorkspace(world as WorldHandle));
    }
    stage = 'done';
    status = 'done';
    const completed = `Completed; no repository merge required.${keptWorkspaceNote(kept)}`;
    reviewInfo = {
      ...reviewInfo,
      summary: reviewInfo?.summary
        ? `${reviewInfo.summary}\n\n${completed}`
        : completed,
    };
    await publish();
    if (kept && !kept.destroy) return { stage };
    const remoteWorld = world ? releaseWorldOnCompletion(world) : false;
    await core.destroyWorld(world as any);
    if (remoteWorld) {
      releasedWorld = world;
      world = undefined;
      await publish();
    }
    return { stage };
  }

  // ── PR (optional) ──
  if (!proposalBeforeReview && recoveryStage !== 'merge') {
  stage = 'pr';
  status = 'active';
  await publish();
  if (cancelled) return await abort();
  if (remotePolicyOf(input.project) === 'pr') {
    // Opening a PR binds it to `target`; close the edit window before we do (SPEC §2).
    targetLocked = true;
    await publish();
    if (prepareBranchBeforePr) {
      // GitHub cannot open a PR for an uncommitted worktree: the branch still
      // equals its base. Run the judgment-bearing Merge work first, while the
      // protected target is untouched. This is preparation, not the point of no
      // return; cancellation remains valid until finalizeMergeActivity lands it.
      consumed.add('agent:merge');
      await mergeTurn(
        `Prepare this branch for merge into ${target} before opening the pull request. `
        + `The worktree may contain uncommitted changes: commit what should land; gitignore (or delete) what should not. `
        + `Merge ${target} into the current branch, resolve any conflicts, ensure the build and tests pass, and leave the worktree clean.`,
      );
      branchPreparedForPr = true;
    }
    const opened = await openingPr(() => core.openPr(world as any, target, {
      title: input.title,
      ...pullRequestDetails(reviewInfo, msgs, !patched('github-public-pr-summary-v1')),
    }));
    if (opened === BACK_TO_DO) {
      // What the agent does with the message is new work: Review again.
      if (recoveryStage === 'pr') recoveredLandingNeedsDo = true;
      confirmed = false;
      prRequested = false;
      branchPreparedForPr = false;
      checkoutApprovals = {};
      continue proposalCycle;
    }
    prs = opened ?? [];
    pr = prs[0];
    // No publish here: the merge stage below opens with one, and adding an
    // activity call inside a stage older pinned versions also run would break
    // their replay.
  }
  }

  // ── Merge (point of no return) ──
  if (intentAuthorizedLanding && landing.authorization === 'none') {
    // Replacement executions can enter Landing directly after a Review-origin
    // hold is confirmed. The platform journals the human vote; reconstruct the
    // workflow-side checkpoint from the preserved PRs.
    landing = {
      authorization: 'authorized', validation: 'pending', provider: 'admitting',
      authorizedHeads: prHeadMap(prs), repairAttempts: 0,
      detail: 'The proposal intent is authorized; exact integration validation is pending.',
    };
  }
  // Lock the target before committing it to a merge-queue domain: the queue is
  // keyed by target, so from here it's load-bearing and no longer editable (SPEC §5.5).
  // Set before any await so no queued edit can slip in and desync the domain.
  targetLocked = true;
  // Conflict loop-back state: how many rejected merges this round, and the last
  // rejection's detail (fed into the merge agent's next prompt so it actually
  // knows what to fix — a human retry resets the attempt budget, not the context).
  let mergeAttempts = 0;
  let mergeConflict: string | undefined;
  let mergeDirty: string | undefined;
  let githubErrorPolls = 0;
  let observedPreflight: GitHubMergeAuthorization | undefined;
  let priorPreflight: GitHubMergeAuthorization | undefined;
  // A parent-side poll repeats the whole landing pass. While what it observes
  // is unchanged, each wait doubles up to ten minutes, so polls the watcher
  // cannot serve grow history more slowly, though still without bound (LT-12):
  // current pins in states the watcher does not cover, and every pin before
  // v1.21. A v1.20 webhook still wakes it at once.
  let githubPollStreak = 0;
  let githubPollObservation: string | undefined;
  function githubPollDelay(pollMs: number | string, observation: GitHubMergeAuthorization): number | string {
    if (!patched('software-dev-github-poll-backoff-v1')) return pollMs;
    const key = JSON.stringify(observation);
    githubPollStreak = key === githubPollObservation ? githubPollStreak + 1 : 0;
    githubPollObservation = key;
    return githubPollStreak ? Math.min(msToNumber(pollMs as Duration) * 2 ** githubPollStreak, 600_000) : pollMs;
  }
  async function waitForGithubChange(pollMs: number, observation: GitHubMergeAuthorization, repeatedFailure = false) {
    // Keep leases and landing mutations in the parent. The watcher returns on
    // any readiness change, including checks or target movement under fallback.
    // A repeated terminal failure the preflight itself reported is watched the
    // same way: a new run, head or target changes that preflight.
    if (participantLanding && githubAuthoritativeMerge && priorPreflight
      && (repeatedFailure
        ? priorPreflight.status === 'needs-revision'
          && priorPreflight.repair?.fingerprint === observation.repair?.fingerprint
          && patched('software-dev-watch-repeated-landing-failure-v1')
        : (priorPreflight.status === 'waiting' || priorPreflight.status === 'queued'
          || (priorPreflight.status === 'planned' && priorPreflight.observationKey !== undefined))
          && patched('software-dev-cheap-github-wait-v1'))) {
      const previous = priorPreflight;
      const providerSeen = providerChangeEpoch;
      await runCancellable(async () => {
        landingWatcher = await startChild(githubLandingWatch, {
          workflowId: `${workflowInfo().workflowId}/landing-watch/${landingWatchSequence++}`,
          workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
          args: [{ world: world!, previous, authority: configuredLandingAuthority, pollMs }],
          parentClosePolicy: ParentClosePolicy.TERMINATE,
        });
        try {
          if (providerChangeEpoch > providerSeen) await landingWatcher.signal('providerChanged');
          observedPreflight = await landingWatcher.result();
        }
        finally { landingWatcher = undefined; }
      });
    } else {
      const providerSeen = providerChangeEpoch;
      await condition(() => cancelled || (fairLanding && providerChangeEpoch > providerSeen), githubPollDelay(pollMs, observation));
    }
  }
  // Even an unchanged position poll recorded about 11 events every 30 s, so a
  // long merge-queue wait reached the history limit in about 1.5 days. A child
  // watches the position instead and returns only when it changes; the grant
  // still wakes the task at once (WF-3).
  let mergeQueueWatches = 0;
  async function watchMergeQueue(domain: string, previous: TaskView['mergeQueue']): Promise<void> {
    // A watcher that fails ends the wait too: the task's own poll surfaces it.
    let changed = false;
    const scope = new CancellationScope({ cancellable: true });
    void scope.run(async () => {
      const watcher = await startChild(mergeQueueWatch, {
        workflowId: `${workflowInfo().workflowId}/merge-queue-watch/${workflowInfo().runId}/${mergeQueueWatches++}`,
        workflowTaskTimeout: TASK_WORKFLOW_TASK_TIMEOUT,
        args: [{ domain, taskId, previous, pollMs: MERGE_POLL }],
        parentClosePolicy: ParentClosePolicy.TERMINATE,
      });
      await watcher.result();
    }).catch(() => undefined).finally(() => { changed = true; });
    await condition(() => mergeGranted || cancelled || changed);
    if (!changed) scope.cancel();
  }
  // ── Proposal to upstream ──
  // The fork branch was pushed before Review; the pull request on someone
  // else's repository opens now. Without a GitHub token of the person's own,
  // only they can open it there: ask them, and check GitHub until it exists.
  if (upstreamProposals && githubAuthoritativeMerge) {
    for (let checks = 0; ; checks++) {
      if (cancelled) return await abort();
      const proposal = await withResolve('pr', () => core.proposeUpstream(world!, target, {
        title: input.title,
        ...pullRequestDetails(reviewInfo, msgs, false),
      }));
      const known = new Set(prs.map(prKey));
      const added = proposal.prs.filter((candidate) => !known.has(prKey(candidate)));
      prs = [...mergePrSnapshots(prs, proposal.prs), ...added];
      pr = prs[0];
      if (intentAuthorizedLanding && added.length)
        landing = { ...landing, authorizedHeads: { ...landing.authorizedHeads, ...prHeadMap(added) } };
      if (!proposal.pending.length) break;
      stage = 'merge';
      status = 'waiting';
      const waitSeen = msgs.length;
      waitingFor = {
        kind: 'human', audience: ['@creator'], reason: 'merge',
        summary: 'Open the pull request on GitHub',
        detail: `${proposal.pending.map((candidate) => `[Open the pull request on ${candidate.slug}](${candidate.url})`).join('\n')}`
          + '\n\nTo skip this step next time, [save a GitHub token](/profile#github-token).',
      };
      // Cleared before the wait is shown, so a Confirm sent the moment it
      // appears ("I opened it") wakes the check instead of being dropped.
      confirmed = false;
      await publish();
      await condition(() => confirmed || cancelled || msgs.length > waitSeen, Math.min(60_000 * 2 ** checks, 600_000));
      waitingFor = undefined;
      confirmed = false;
      if (cancelled) return await abort();
      if (msgs.length > waitSeen) {
        if (recoveryStage === 'pr' || recoveryStage === 'merge') recoveredLandingNeedsDo = true;
        prRequested = false;
        branchPreparedForPr = false;
        stage = 'do';
        status = 'active';
        continue proposalCycle;
      }
    }
  }
  for (;;) {
    stage = 'merge';
    status = 'active';
    mergeGranted = false;
    const observesProviderQueue = !frontHeldLanding
      && intentAuthorizedLanding && githubAuthoritativeMerge && providerQueueAccepted;
    internalMergeAdmissionActive = participantLanding
      ? retainedMergeDomains.length > 0
      : frontHeldLanding
      ? true
      : intentAuthorizedLanding && githubAuthoritativeMerge && !observesProviderQueue;
    if (intentAuthorizedLanding) {
      landing = {
        ...landing,
        validation: 'pending',
        provider: (frontHeldLanding || fairLanding) && retainedMergeDomains.length ? 'validating'
          : providerQueueAccepted ? 'validating' : 'admitting',
        authority: providerQueueAccepted
          ? (landing.authority === 'external' ? 'external' : 'provider')
          : fairLanding ? 'karmax' : landing.authority,
        detail: frontHeldLanding && retainedMergeDomains.length
          ? 'This historical task holds the front landing slot while its exact candidate is repaired or validated.'
          : fairLanding && retainedMergeDomains.length
            ? 'This task holds fallback admission only while its mechanical update, checks, and merge request are active.'
          : providerQueueAccepted
          ? 'The configured provider owns landing order and is validating the integration candidate.'
          : frontHeldLanding
            ? 'Waiting for the authoritative tavya landing slot for exact-candidate validation.'
            : fairLanding
              ? 'Waiting for fair fallback admission unless the provider accepts landing ownership.'
              : 'Waiting for a short tavya admission turn before handing landing to GitHub.',
      };
      if (providerQueueAccepted) mergeQueuePos = undefined;
    }
    await publish();
    if (cancelled) return await abort();

    let githubResult: GitHubMergeAuthorization | undefined;
    let plannedParticipants: GithubLandingParticipant[] = [];
    let fallbackPrs: TaskPullRequest[] = [];
    if (participantLanding && githubAuthoritativeMerge) {
      const preflight = observedPreflight ?? await core.mergeGithubPrs(world as any, prs, {
        mode: 'preflight', authority: configuredLandingAuthority,
      });
      observedPreflight = undefined;
      priorPreflight = preflight;
      prs = mergePrSnapshots(prs, preflight.prs);
      pr = prs[0];
      if (preflight.status !== 'planned') {
        githubResult = { ...preflight, prs };
      } else {
        const byParticipant = new Map((preflight.participants ?? []).map((candidate) => [candidate.key, candidate]));
        // Provider claiming happens only after every participant passed the
        // read-only barrier.  A later PR cannot therefore reveal an already
        // known CI failure after an earlier PR has been enqueued in this pass.
        for (const candidate of [...byParticipant.values()].filter((item) => item.owner === 'unowned')) {
          const ref = prs.find((item) => prKey(item) === candidate.key);
          if (!ref) continue;
          const claim = await runLandingActivity(() => core.mergeGithubPrs(world as any, [ref], {
            mode: 'claim-provider', authority: configuredLandingAuthority,
          }));
          prs = mergePrSnapshots(prs, claim.prs);
          pr = prs[0];
          if (!['queued', 'waiting'].includes(claim.status)) {
            githubResult = {
              ...claim,
              prs,
              participants: [...byParticipant.values()],
            };
            break;
          }
          for (const claimed of claim.participants ?? []) byParticipant.set(claimed.key, claimed);
        }
        plannedParticipants = [...byParticipant.values()];
        const activeAuthorities = [...new Set(plannedParticipants
          .map((candidate) => candidate.owner)
          .filter((owner): owner is 'provider' | 'external' | 'karmax' =>
            owner === 'provider' || owner === 'external' || owner === 'karmax'))];
        landing = {
          ...landing,
          participants: participantRecord(plannedParticipants),
          authority: activeAuthorities.length === 1 ? activeAuthorities[0] : undefined,
        };
        if (!githubResult) {
          fallbackPrs = prs.filter((candidate) => byParticipant.get(prKey(candidate))?.owner === 'karmax');
          if (plannedParticipants.length > 0 && plannedParticipants.every((candidate) => candidate.owner === 'merged')) {
            githubResult = {
              status: 'merged', prs, participants: plannedParticipants,
              detail: 'Every multi-repository landing participant has merged.',
            };
          } else if (!fallbackPrs.length) {
            const upstream = prs.filter((candidate) => !candidate.merged && candidate.headRepository);
            githubResult = {
              status: 'queued', prs, participants: plannedParticipants,
              detail: upstreamProposals && upstream.length === prs.filter((candidate) => !candidate.merged).length
                ? `Proposed to ${[...new Set(upstream.map((candidate) => candidate.slug))].join(', ')}: waiting for its maintainers to review and merge it.`
                : 'Repository landing authorities own every outstanding pull request.',
              providerQueue: { state: 'queued' },
            };
          }
        }
      }
    }

    // Historical/local workflows acquire every world domain. Current GitHub
    // workflows acquire only the canonical remote domains whose participants
    // actually need fallback; provider/external participants own no shadow
    // Karmax slot.
    // Acquire the selected slots one at a time in a
    // fixed global order (sorted). Ordered acquisition is what makes concurrent
    // multi-repo merges deadlock-free (SPEC §6.1): all tasks request shared repos
    // in the same sequence, so the wait-for graph can't form a cycle. Acquiring
    // sequentially (not all at once) also keeps the payload-less grant signal
    // unambiguous — we only ever wait on a single coordinator at a time.
    const domains = participantLanding && githubAuthoritativeMerge
      ? [...new Set(plannedParticipants.filter((candidate) => candidate.owner === 'karmax')
        .map((candidate) => candidate.domain))].sort()
      : observesProviderQueue ? [] : mergeQueueDomains(world, target, input.projectId);
    if (participantLanding) internalMergeAdmissionActive = domains.length > 0;
    const held: string[] = (frontHeldLanding || fairLanding) ? [...retainedMergeDomains] : [];
    let retainFront = false;
    let acquireCancelled = false;
    let result;
    // Every acquired domain MUST be released — including when enqueueMerge / the
    // position publish / the merge agent throws while acquiring or holding a LATER
    // domain. Without this, domains 0..n-1 stayed leased until the coordinator's
    // 5-minute lease timeout and every other task on those repos stalled behind a
    // task that had already failed. Paths that release explicitly empty `held`
    // first, so this never double-releases.
    try {
      for (const domain of domains) {
        if (held.includes(domain)) continue;
        mergeGranted = false;
        await coordinator.enqueueMerge(domain, taskId);
        // Wait for this domain's grant; allow cancel only before it.
        while (!mergeGranted && !cancelled) {
          const pos = await coordinator.mergeQueuePosition(domain, taskId);
          // Republish only on an actual change: the view carries every message and
          // transcript, so an unconditional publish per tick is what pushed a long
          // wait into Temporal's history-size limit (see `boundedMergeWait`).
          if (!boundedMergeWait || !samePosition(pos, mergeQueuePos)) {
            mergeQueuePos = pos;
            await publish();
          }
          if (boundedMergeWait && patched('software-dev-merge-queue-watch-v1')) await watchMergeQueue(domain, pos);
          else await condition(() => mergeGranted || cancelled, boundedMergeWait ? MERGE_POLL : '5s');
        }
        if (cancelled && !mergeGranted) {
          await coordinator.cancelMerge(domain, taskId); // drop the slot we're still waiting on
          acquireCancelled = true;
          break;
        }
        held.push(domain);
        if (frontHeldLanding || fairLanding) retainedMergeDomains = [...held];
      }
      if (acquireCancelled) {
        for (const d of held) await coordinator.releaseMerge(d, taskId); // release every slot already held
        held.length = 0; // released here → the finally below is a no-op (command order preserved)
        if (frontHeldLanding || fairLanding) retainedMergeDomains = [];
        return await abort();
      }
      mergeQueuePos = observesProviderQueue || (participantLanding && domains.length === 0)
        ? undefined
        : { position: 0, total: mergeQueuePos?.total ?? 1 };
      await publish();

      try {
        // Under PR policy v1.11 already prepared the branch before opening the
        // PR. Do not spend a duplicate agent turn; go straight to the protected
        // landing. If the target raced or the branch is still dirty, finalize's
        // rejection loops back here and the Merge agent gets the exact details.
        const runsMergeAgent = !explicitPrCycle
          && (!branchPreparedForPr || mergeAttempts > 0 || !!mergeDirty || !!mergeConflict);
        if (runsMergeAgent) {
          consumed.add('agent:merge');
          await mergeTurn(mergeDirty
            ? `The merge into ${target} was rejected — the worktree has uncommitted changes:\n${mergeDirty}\nStage and commit what belongs in this change; gitignore (or delete) what doesn't. Leave the worktree clean.`
            : mergeConflict
              ? `The merge into ${target} was rejected — unresolved conflicts or leftover conflict markers in:\n${mergeConflict}\nIn the worktree: merge ${target} into the current branch, resolve every conflict (no <<<<<<< / ======= / >>>>>>> markers may remain anywhere), preserve both sides' intent, and commit the resolution.`
              : `Prepare branch for merge into ${target}. Commit any work that should land; gitignore (or delete) anything that shouldn't — the merge is rejected if the worktree isn't clean.`);
        }
        if (!explicitPrCycle && branchPreparedForPr && runsMergeAgent && remotePolicyOf(input.project) === 'pr') {
          // A conflict/dirty rejection after PR creation sends the branch back to
          // the Merge agent. Its fix changes the proposed head, so refresh the
          // remote branch and existing PR BEFORE landing it. This runs while all
          // merge domains are leased: the target cannot race between the refreshed
          // proposal and finalizeMergeActivity. openPr is idempotent by branch and
          // updates the existing PR rather than creating another one.
          const refreshed = await core.openPr(world as any, target, {
            title: input.title,
            ...pullRequestDetails(reviewInfo, msgs, !patched('github-public-pr-summary-v1')),
          });
          prs = refreshed;
          pr = prs[0];
        }
        if (githubAuthoritativeMerge) {
          // The proposal was already prepared and reviewed. Do not create a
          // second local merge and push it with the installation credential;
          // request the exact reviewed PR merge under a consenting human token.
          if (participantLanding) {
            if (!githubResult && fallbackPrs.length) {
              const fallbackResult = await runLandingActivity(() => core.mergeGithubPrs(world as any, fallbackPrs, {
                mode: 'submit-fallback', authority: 'karmax',
              }));
              prs = mergePrSnapshots(prs, fallbackResult.prs);
              pr = prs[0];
              const byParticipant = new Map(plannedParticipants.map((candidate) => [candidate.key, candidate]));
              for (const updated of fallbackResult.prs) {
                const key = prKey(updated);
                const prior = byParticipant.get(key);
                if (!prior) continue;
                byParticipant.set(key, {
                  ...prior,
                  ...(updated.headSha ? { headSha: updated.headSha } : {}),
                  owner: updated.merged ? 'merged' : 'karmax',
                  state: updated.merged ? 'merged'
                    : fallbackResult.status === 'waiting' ? 'waiting' : prior.state,
                });
              }
              plannedParticipants = [...byParticipant.values()];
              landing = { ...landing, participants: participantRecord(plannedParticipants) };
              if (fallbackResult.status === 'merged') {
                githubResult = prs.every((candidate) => candidate.merged)
                  ? { ...fallbackResult, prs, participants: plannedParticipants }
                  : {
                      status: 'queued', prs, participants: plannedParticipants,
                      detail: 'Fallback participants landed; repository authorities still own the remaining pull requests.',
                      providerQueue: { state: 'queued' },
                    };
              } else {
                githubResult = { ...fallbackResult, prs, participants: plannedParticipants };
              }
            }
          } else if (frontHeldLanding) {
            githubResult = await core.mergeGithubPrs(world as any, prs, { mode: 'inspect-exact' });
            prs = githubResult.prs;
            pr = prs[0];
            if (githubResult.status === 'candidate-ready') {
              landing = {
                ...landing,
                validation: 'pending', provider: 'validating',
                detail: doOwnsIntegrationReview
                  ? 'CI passed on the exact candidate; the Do agent is verifying it at the front of the landing queue.'
                  : 'CI passed on the exact candidate; the integration agent is reviewing it at the front of the landing queue.',
              };
              waitingFor = {
                kind: doOwnsIntegrationReview ? 'agentSlot' : 'confirm',
                detail: doOwnsIntegrationReview
                  ? 'Do-agent exact-candidate verification'
                  : 'Final exact-candidate integration review',
              };
              await publish();
              const candidateReview = await integrationReview();
              waitingFor = undefined;
              if (cancelled) return await abort();
              repairValidationPending = false;
              if (candidateReview === 'confirm') {
                landing = {
                  ...landing, validation: 'passed', provider: 'validating',
                  detail: doOwnsIntegrationReview
                    ? 'The exact candidate passed CI and Do-agent verification; landing atomically.'
                    : 'The exact candidate passed CI and integration-agent review; landing atomically.',
                };
                githubResult = await runLandingActivity(() =>
                  core.mergeGithubPrs(world as any, prs, { mode: 'submit-exact' }));
              } else if (candidateReview === 'revise') {
                githubResult = {
                  status: 'needs-revision', prs,
                  detail: doOwnsIntegrationReview
                    ? 'The Do agent found a fixable problem while verifying the exact landing candidate.'
                    : 'The integration agent found a fixable problem in the exact landing candidate.',
                  repair: { kind: 'ci', preserveAuthorization: true },
                };
              } else {
                githubResult = {
                  status: 'needs-revision', prs,
                  detail: doOwnsIntegrationReview
                    ? 'The Do agent found an ambiguous or substantive candidate change that needs human Review.'
                    : 'The integration agent found an ambiguous or substantive candidate change that needs human Review.',
                  repair: { kind: 'head-changed', preserveAuthorization: false },
                };
              }
            }
          } else {
            githubResult = await runLandingActivity(() => core.mergeGithubPrs(world as any, prs,
              intentAuthorizedLanding ? {
                mode: observesProviderQueue ? 'observe' : 'submit',
                ...(fairLanding ? { authority: configuredLandingAuthority } : {}),
              } : undefined));
          }
        } else {
          // …then the authoritative, deterministic local merge that guarantees
          // work lands for non-PR and replay-pinned historical workflows.
          result = await runLandingActivity(() => long.finalizeMergeActivity(world as any, target));
        }
      } catch (err) {
        if (githubAuthoritativeMerge) {
          githubResult = {
            status: classifiedGithubStates ? 'retryable-error' : 'waiting',
            prs,
            detail: String(err),
          };
        } else {
          result = { merged: false, landedFiles: [], note: String(err) };
        }
      }
      if (frontHeldLanding && githubResult) {
        retainFront = githubResult.releaseAdmission !== true && (githubResult.status === 'waiting'
          || githubResult.status === 'retryable-error'
          || (githubResult.status === 'needs-revision'
            && githubResult.repair?.preserveAuthorization === true));
      }
      if (fairLanding && githubResult) {
        retainFront = githubResult.releaseAdmission !== true
          && githubResult.landingOwner === 'karmax'
          && (githubResult.status === 'waiting' || githubResult.status === 'queued');
      }
    } finally {
      // Swallow per-domain. From 1.9.0 `coordinator` retries a bounded 5 times
      // (~15 s), which a coordinator mid-continueAsNew or a worker restart can
      // outlast. An throwing release would abort this loop mid-iteration — leaking
      // every remaining slot, the exact leak the try/finally exists to prevent —
      // and replace the in-flight merge error with a release error. Scheduling the
      // activity is what history records, so catching changes no replay.
      if ((frontHeldLanding || fairLanding) && retainFront) {
        retainedMergeDomains = [...held];
        internalMergeAdmissionActive = true;
      } else {
        for (const d of held) await coordinator.releaseMerge(d, taskId).catch(() => undefined);
        held.length = 0;
        if (frontHeldLanding || fairLanding) {
          retainedMergeDomains = [];
          internalMergeAdmissionActive = false;
        }
      }
    }

    // v1.16 uses the karmax coordinator only as an admission mutex and hides it
    // after the API turn. v1.17 instead keeps publishing the authoritative lease
    // until the exact candidate lands or the task leaves for human attention.
    if (intentAuthorizedLanding && githubAuthoritativeMerge
      && (!(frontHeldLanding || fairLanding) || retainedMergeDomains.length === 0)) {
      mergeQueuePos = undefined;
      internalMergeAdmissionActive = false;
    }

    if (participantLanding && githubResult
      && !['planned', 'queued', 'waiting', 'candidate-ready', 'merged'].includes(githubResult.status)) {
      const providerKeys = new Set(Object.values(landing.participants ?? {})
        .filter((candidate) => candidate.owner === 'provider')
        .map((candidate) => candidate.key));
      const providerPrs = prs.filter((candidate) => providerKeys.has(prKey(candidate)) && !candidate.merged);
      if (providerPrs.length) {
        const withdrawal = await core.withdrawGithubPrs(world as any, providerPrs, githubResult.actorUserId);
        prs = mergePrSnapshots(prs, withdrawal.reconciled);
        pr = prs[0];
        const nextParticipants = { ...(landing.participants ?? {}) };
        for (const candidate of providerPrs) {
          const key = prKey(candidate);
          const prior = nextParticipants[key];
          const live = prs.find((item) => prKey(item) === key);
          if (!prior) continue;
          nextParticipants[key] = live?.merged
            ? { ...prior, owner: 'merged', state: 'merged' }
            : withdrawal.withdrawn.includes(key)
              ? { ...prior, owner: 'unowned', state: 'ready' }
              : prior;
        }
        landing = { ...landing, participants: nextParticipants };
      }
    }

    if (githubAuthoritativeMerge) {
      const decision = githubResult ?? { status: 'waiting' as const, prs, detail: 'GitHub merge did not return a result.' };
      prs = decision.prs;
      pr = prs[0];
      if (prs.some((candidate) => candidate.merged)) pointOfNoReturnPassed = true;
      if (decision.status === 'merged') {
        sha = decision.sha;
        pointOfNoReturnPassed = true;
        if (intentAuthorizedLanding)
          landing = { ...landing, validation: 'passed', provider: 'none', detail: 'GitHub merged the validated integration candidate.' };
        break;
      }
      // Activities are not replay-pinned. Handle a newly classified conflict
      // for every PR-policy execution so historical tasks cannot poll forever.
      // Already-recorded activity results from old workers used generic
      // `waiting`; the patch marker reaches that decision only at the live edge
      // without changing its recorded timer history.
      const repairsLegacyConflictWait = patched('software-dev-github-conflict-wait-recovery-v1');
      const repairProgress = decision.repair
        ? landingRepairProgress(landing, decision.repair)
        : undefined;
      // The same failure again after its repair: a landing hold, not a silent
      // wait (REPEATED_LANDING_FAILURE_HOLD).
      const repeatedFailureHold = intentAuthorizedLanding && decision.status === 'needs-revision'
        && decision.repair?.preserveAuthorization === true && !!repairProgress?.duplicate
        && patched(REPEATED_LANDING_FAILURE_HOLD);
      if (intentAuthorizedLanding && decision.status === 'needs-revision'
        && decision.repair?.preserveAuthorization === true && repairProgress?.duplicate && !repeatedFailureHold) {
        if (frontHeldLanding) await releaseRetainedLandingDomains();
        providerQueueAccepted = false;
        landing = {
          ...landing, provider: 'ejected', validation: 'failed',
          detail: `${decision.detail ?? 'GitHub repeated the same landing failure'} The candidate and terminal observation are unchanged, so no additional automated repair was charged and Do was not reopened.`,
        };
        status = 'waiting';
        waitingFor = { kind: 'github', detail: `${landing.detail} The task is outside every admission queue while waiting for a new run, candidate head, or target state.` };
        await publish();
        await waitForGithubChange((input.githubPollMs ?? MERGE_POLL) as number, decision, true);
        waitingFor = undefined;
        if (cancelled) return await abort();
        continue;
      }
      if (decision.status === 'needs-revision' || decision.status === 'stale-review'
        || (repairsLegacyConflictWait && githubWaitNeedsProposalRevision(decision))) {
        if (intentAuthorizedLanding) {
          const preservesIntent = decision.repair?.preserveAuthorization === true;
          const attempts = preservesIntent ? (repairProgress?.attempts ?? (landing.repairAttempts ?? 0) + 1) : 0;
          providerQueueAccepted = false;
          repairValidationPending = preservesIntent;
          if (frontHeldLanding && !preservesIntent) forceHumanRepairReview = true;
          landing = {
            ...landing,
            authorization: preservesIntent ? 'authorized' : 'reapproval-required',
            validation: 'failed',
            provider: 'ejected',
            repairAttempts: attempts,
            ...(repairProgress?.lastRepairFingerprint
              ? { lastRepairFingerprint: repairProgress.lastRepairFingerprint } : {}),
            detail: decision.detail,
          };
          if (preservesIntent && (attempts >= MAX_AUTOMATED_LANDING_REPAIRS || repeatedFailureHold)) {
            if (frontHeldLanding) await releaseRetainedLandingDomains();
            confirmed = false;
            status = 'waiting';
            let waitSeen = msgs.length;
            // CI failures that used up the repairs: a CI hold. Retry CI reruns
            // the failed jobs on this same head, uncharged; Send to the agent
            // is one more repair (#1140).
            const ciExhausted = decision.repair?.kind === 'ci' && fairLanding && patched('software-dev-ci-hold-v1');
            waitingFor = {
              kind: 'human',
              ...(ciExhausted ? { reason: 'ci' as const, summary: repeatedFailureHold ? REPEATED_FAILURE_SUMMARY : 'CI still fails after repairs' }
                : repeatedFailureHold ? { summary: REPEATED_FAILURE_SUMMARY } : {}),
              audience: [...new Set([
                ...(decision.eligibleUserIds ?? []).map((userId) => `user:${userId}`),
                ...(decision.actorUserId ? [`user:${decision.actorUserId}`] : []),
                '@creator',
              ])],
              detail: repeatedFailureHold
                ? repeatedLandingFailureDetail(decision.brief ?? decision.detail, ciExhausted, frontHeldLanding)
                : ciExhausted
                ? `${decision.brief ?? 'CI failed on this pull request.'}\n\nThe agent has repaired CI failures here ${attempts} times. Retry CI runs the failed jobs again; Send to the agent asks it for one more repair.`
                : landingRepairExhaustionDetail(attempts, decision.repair!, decision.brief ?? decision.detail, frontHeldLanding),
            };
            landing = { ...landing, detail: waitingFor.detail };
            ciRepairRequested = false;
            // Ends on a recheck asked for (recheckLandingSignal), not on a
            // watcher: a look at an exhausted failure would rerun it as a
            // resubmitted head, which is the person's call here.
            holdRecheck = undefined;
            holdRechecks = true;
            waitSeen = await landingHold(waitingFor, patched(LANDING_HOLD_TO_AGENT), ciExhausted, waitSeen);
            const rechecked = holdRecheck;
            holdRecheck = undefined;
            holdRechecks = false;
            waitingFor = undefined;
            if (cancelled) return await abort();
            if (rechecked && !confirmed && !ciRepairRequested && msgs.length === waitSeen) {
              // Landing looks again at the same head: GitHub may have moved on
              // (a rerun passed, the pull request merged).
              repairValidationPending = false;
              landing = { ...landing, validation: 'pending', provider: 'admitting', detail: 'Checking GitHub again.' };
              githubErrorPolls = 0;
              continue;
            }
            if (ciExhausted && confirmed && !ciRepairRequested && msgs.length === waitSeen) {
              // Retry CI: back to landing with the same head.
              confirmed = false;
              repairValidationPending = false;
              landing = { ...landing, validation: 'pending', provider: 'admitting', detail: 'Retrying CI on the same head.' };
              githubErrorPolls = 0;
              continue;
            }
            ciRepairRequested = false;
            if (confirmed && !ciExhausted) {
              msgs.push({
                id: `landing-retry-${msgs.length}`,
                role: 'user',
                text: 'A human authorized another automated integration-repair attempt. Resolve against the newest target, verify the result, and call open_pr.',
                ts: Date.now(),
              });
            }
            confirmed = false;
            landing = { ...landing, repairAttempts: 0, lastRepairFingerprint: undefined };
          }
        }
        msgs.push({
          id: `merge-revise-${msgs.length}`,
          role: 'user',
          text: intentAuthorizedLanding
            ? `${repeatedFailureHold ? `${REPEATED_REPAIR_NOTE}\n` : ''}${decision.detail ?? 'The pull request must be repaired before it can land'}\nInspect the live branch, repair it against the newest target, run the relevant tests, then call open_pr again. ${decision.repair?.preserveAuthorization === true
              ? frontHeldLanding
                ? doOwnsIntegrationReview
                  ? 'The existing human intent authorization is preserved, and this task retains the front landing slot. The repaired exact candidate will run CI and return to this same Do conversation for verification before landing.'
                  : 'The existing human intent authorization is preserved, and this task retains the front landing slot. The repaired exact candidate will run CI and integration-agent review before landing.'
                : fairLanding
                  ? 'The existing task intent is preserved, but this failure released every tavya admission slot. After repair, repository policy decides whether fresh review is required, and the proposal requests landing again at the back.'
                  : 'The existing human intent authorization is preserved; an automated integration reviewer will validate the repair before it is requeued.'
              : 'This change invalidated the prior authorization, so the updated proposal must pass human Review.'}`
            : explicitPrCycle
              ? `${decision.detail ?? 'The pull request must be revised before it can merge'}\nInspect the live branch, repair the proposal, run the relevant tests, then call open_pr again. The updated head will go through Review again.`
              : `${decision.detail ?? 'The pull request must be revised before it can merge'}\nInspect the live branch, repair the proposal, and run the relevant tests. Finish the Do turn only when the repaired proposal is ready to go through Review again.`,
          ts: Date.now(),
        });
        confirmed = false;
        prRequested = false;
        branchPreparedForPr = false;
        if (!intentAuthorizedLanding || decision.repair?.preserveAuthorization !== true) checkoutApprovals = {};
        stage = 'do';
        status = 'active';
        githubErrorPolls = 0;
        // Patch at the repair decision's live edge. Historical recovered runs
        // preserve their recorded first loop-back; the next live rejection can
        // adopt the fix and enter Do without replacing the execution again.
        if ((recoveryStage === 'pr' || recoveryStage === 'merge')
          && patched('software-dev-recovered-landing-repair-do-v1'))
          recoveredLandingNeedsDo = true;
        reopenRecoveredDo();
        continue proposalCycle;
      }
      if (intentAuthorizedLanding && decision.status === 'queued') {
        providerQueueAccepted = !fairLanding || decision.landingOwner !== 'karmax';
        githubErrorPolls = 0;
        landing = {
          ...landing,
          validation: 'pending',
          provider: decision.providerQueue?.state ?? 'queued',
          authority: fairLanding ? (decision.landingOwner ?? 'provider') : landing.authority,
          detail: decision.detail ?? 'The landing authority is validating the integration candidate.',
        };
        status = 'waiting';
        waitingFor = { kind: 'github', detail: landing.detail };
        await publish();
        await waitForGithubChange(input.githubPollMs ?? 30_000, decision);
        waitingFor = undefined;
        if (cancelled) return await abort();
        continue;
      }
      /** A message to a held landing returns the preserved proposal to Do. */
      const returnLandingToDo = () => {
        confirmed = false;
        prRequested = false;
        branchPreparedForPr = false;
        if (intentAuthorizedLanding && landing.authorization !== 'none') repairValidationPending = true;
        else checkoutApprovals = {};
        githubErrorPolls = 0;
        stage = 'do';
        status = 'active';
        // A run recovered into landing skipped Do on its way back, and
        // landed again without the agent reading the message (#1230).
        if ((recoveryStage === 'pr' || recoveryStage === 'merge') && patched(RECOVERED_LANDING_DO)) {
          recoveredLandingNeedsDo = true;
          reopenRecoveredDo();
        }
      };
      const backsOff = decision.status === 'retryable-error' && patched(GITHUB_ERROR_BACKOFF);
      if (decision.status === 'retryable-error'
        && ++githubErrorPolls < (backsOff ? MAX_GITHUB_ERROR_BACKOFF_POLLS : MAX_GITHUB_ERROR_POLLS)) {
        status = 'waiting';
        const pollMs = input.githubPollMs ?? MERGE_POLL;
        const delay = backsOff
          ? Math.min(msToNumber(pollMs as Duration) * 2 ** (githubErrorPolls - 1), GITHUB_ERROR_BACKOFF_MAX_MS) : pollMs;
        waitingFor = {
          kind: 'github',
          detail: backsOff
            ? `${decision.detail ?? 'GitHub is temporarily unavailable'} Trying again in ${waitPhrase(delay as number)} (attempt ${githubErrorPolls + 1}).`
            : `${decision.detail ?? 'GitHub is temporarily unavailable'} Retrying automatically (${githubErrorPolls}/${MAX_GITHUB_ERROR_POLLS}).`,
        };
        // A backoff lasts hours, so it takes a message: one returns the task
        // to Do, as a follow-up to a landing hold does.
        const backoffSeen = msgs.length;
        githubBackoffWait = backsOff;
        await publish();
        const providerSeen = providerChangeEpoch;
        await condition(() => cancelled || (fairLanding && providerChangeEpoch > providerSeen)
          || (backsOff && mainUnreadSince(backoffSeen)), delay);
        githubBackoffWait = false;
        waitingFor = undefined;
        if (cancelled) return await abort();
        if (backsOff && mainUnreadSince(backoffSeen)) {
          if (frontHeldLanding) await releaseRetainedLandingDomains();
          returnLandingToDo();
          continue proposalCycle;
        }
        continue;
      }
      if (decision.status === 'needs-authorizer'
        || decision.status === 'needs-human' || decision.status === 'retryable-error') {
        if (frontHeldLanding && decision.status === 'retryable-error')
          await releaseRetainedLandingDomains();
        // A controlled human layer. Authorization failures retry under the
        // confirming person's live token; PR-policy decisions (draft/closed/
        // required review) retry after the human changes GitHub. A follow-up has
        // a different meaning: return the preserved proposal to Do.
        confirmed = false;
        status = 'waiting';
        const audience = [...new Set([
          ...(decision.eligibleUserIds ?? []).map((userId) => `user:${userId}`),
          ...(decision.actorUserId ? [`user:${decision.actorUserId}`] : []),
          '@creator',
        ])];
        let waitSeen = msgs.length;
        const exhausted = decision.status === 'retryable-error'
          ? ` GitHub failed ${githubErrorPolls} consecutive times; retry after fixing the connection, or send a follow-up to return this task to Do.`
          : '';
        waitingFor = {
          kind: 'human', audience,
          // A CI failure landing could not settle: Retry CI, Send to the agent, Cancel.
          ...(decision.ci ? { reason: 'ci' as const } : {}),
          ...(decision.waitReason ? { summary: decision.waitReason } : {}),
          detail: `${decision.detail ?? (decision.status === 'needs-authorizer'
            ? 'A connected human with GitHub merge access must authorize this merge.'
            : 'The pull request needs human attention on GitHub.')}${exhausted}`,
        };
        const strictReapproval = decision.status === 'needs-human' && /fresh human approval|requires a GitHub review/i.test(decision.detail ?? '');
        if (intentAuthorizedLanding) {
          providerQueueAccepted = false;
          landing = {
            ...landing,
            authorization: strictReapproval ? 'reapproval-required' : landing.authorization,
            provider: 'ejected',
            validation: 'pending',
            detail: waitingFor.detail,
          };
        }
        ciRepairRequested = false;
        // Merge access and a fresh human approval are only a person's to give.
        const toAgent = decision.status !== 'needs-authorizer' && !strictReapproval && patched(LANDING_HOLD_TO_AGENT);
        // Anything else GitHub can settle by itself: a hold is no answer to
        // evidence that has since moved on.
        holdRecheck = undefined;
        holdRechecks = true;
        const stopWatch = decision.status !== 'needs-authorizer' && !strictReapproval && participantLanding
          && githubAuthoritativeMerge && priorPreflight && patched(LANDING_HOLD_RECHECKS)
          ? watchLandingHold(priorPreflight) : undefined;
        waitSeen = await landingHold(waitingFor, toAgent, !!decision.ci, waitSeen);
        stopWatch?.();
        const rechecked = holdRecheck;
        holdRecheck = undefined;
        holdRechecks = false;
        waitingFor = undefined;
        if (cancelled) return await abort();
        if (ciRepairRequested && decision.ci) msgs.push({
          id: `ci-repair-${msgs.length}`,
          role: 'user',
          text: `${decision.ci.repair}\nA person sent you this CI failure from the landing hold. Inspect it: if this change causes it, repair it against the newest target, run the relevant tests, then call open_pr again. If it does not, say what does and call open_pr without changes.`,
          ts: Date.now(),
        });
        ciRepairRequested = false;
        if (msgs.length > waitSeen) {
          returnLandingToDo();
          continue proposalCycle;
        }
        const confirmedHold = confirmed;
        confirmed = false;
        // A recheck is GitHub's news, never a person's approval.
        if (intentAuthorizedLanding && landing.authorization === 'reapproval-required' && (confirmedHold || !rechecked))
          landing = { ...landing, authorization: 'authorized', provider: 'admitting', detail: 'A human approved the current repaired head for another landing attempt.' };
        // The look that ended the hold is the next landing pass's preflight:
        // looking again would record its outcome twice (a repair requested,
        // then taken for a resubmitted head). A Confirm given meanwhile is
        // newer than that look, so it gets a look of its own.
        if (rechecked && rechecked !== true && !confirmedHold) observedPreflight = rechecked;
        githubErrorPolls = 0;
        continue;
      }
      githubErrorPolls = 0;
      if (fairLanding && decision.landingOwner === 'karmax') providerQueueAccepted = false;
      if (intentAuthorizedLanding)
        landing = {
          ...landing, validation: 'pending',
          provider: decision.landingOwner === 'karmax' ? 'validating' : 'admitting',
          ...(fairLanding && decision.landingOwner ? { authority: decision.landingOwner } : {}),
          detail: decision.detail,
        };
      status = 'waiting';
      waitingFor = {
        kind: 'github', detail: decision.detail ?? 'Waiting for GitHub checks or merge queue.',
        // A failure the target shares: who is fixing it.
        ...(decision.waitReason ? { summary: decision.waitReason } : {}),
        ...(decision.repairTask ? { repairTask: decision.repairTask } : {}),
      };
      await publish();
      await waitForGithubChange(classifiedGithubStates ? (input.githubPollMs ?? 30_000) : 30_000, decision);
      waitingFor = undefined;
      if (cancelled) return await abort();
      continue;
    }

    if (!result) result = { merged: false, landedFiles: [], note: 'local merge did not return a result' };

    if (result.merged) {
      sha = result.sha;
      pointOfNoReturnPassed = true;
      // Remote policy 'push'/'pr' (wiki plans/PLAN-git-config §5): the landed target leaves
      // the machine — push it (and under 'pr', GitHub marks the PR merged).
      // Best-effort: the merge IS the deliverable; a failed push is recorded, not fatal.
      if (remotePolicyOf(input.project) !== 'none') {
        const pushed = await core.pushTarget(world as any, target).catch(() => undefined);
        // Under 'pr' the pull request is part of the deliverable: reconcile it
        // with what actually landed (merged / closed / still open, and why).
        if (githubPrLifecycle && prs.length) {
          prs = await core.finalizePrs(world as any, prs, { target, sha, pushed: pushed?.pushed ?? [] })
            .catch(() => prs);
          pr = prs[0];
        }
      }
      break;
    }
    if (explicitPrCycle && (result.conflict || result.dirty)) {
      const detail = result.conflict ?? result.dirty ?? result.note ?? 'merge rejected';
      if (intentAuthorizedLanding) {
        const attempts = (landing.repairAttempts ?? 0) + 1;
        repairValidationPending = true;
        landing = {
          ...landing,
          authorization: 'authorized',
          validation: 'failed',
          provider: 'ejected',
          repairAttempts: attempts,
          detail: result.note ?? detail,
        };
        if (attempts >= MAX_AUTOMATED_LANDING_REPAIRS) {
          confirmed = false;
          status = 'waiting';
          waitingFor = {
            kind: 'human',
            audience: ['@creator'],
            detail: `This proposal exhausted ${attempts} substantive merge-conflict or dirty-worktree repairs. Last refusal: ${result.note ?? detail}. It is outside every queue and blocks nothing. Authorize GitHub merge allows another automated repair attempt; or send guidance to the Do agent.`,
          };
          ciRepairRequested = false;
          await landingHold(waitingFor, patched(LANDING_HOLD_TO_AGENT), false, msgs.length);
          waitingFor = undefined;
          if (cancelled) return await abort();
          if (confirmed) {
            msgs.push({
              id: `landing-retry-${msgs.length}`,
              role: 'user',
              text: 'A human authorized another automated integration-repair attempt. Resolve against the newest target, verify the result, and call open_pr.',
              ts: Date.now(),
            });
          }
          confirmed = false;
          landing = { ...landing, repairAttempts: 0, lastRepairFingerprint: undefined };
        }
      }
      msgs.push({
        id: `merge-revise-${msgs.length}`,
        role: 'user',
        text: `Landing the reviewed PR was refused: ${result.note ?? 'the target changed or the branch is not ready'}.\n${detail}\nRepair this in the task branch against the newest target, verify it, then call open_pr again. ${intentAuthorizedLanding
          ? 'The existing intent authorization is preserved; an automated integration reviewer will validate the repair before another landing attempt.'
          : 'The updated proposal must pass Review again.'}`,
        ts: Date.now(),
      });
      confirmed = false;
      prRequested = false;
      branchPreparedForPr = false;
      if (!intentAuthorizedLanding) checkoutApprovals = {};
      stage = 'do';
      status = 'active';
      continue proposalCycle;
    }
    // Merge rejected. Conflicts (including leftover markers) and dirty worktrees
    // (commit-vs-gitignore is a judgment call — wiki plans/PLAN-git-config §6) are the
    // merge agent's job: loop straight back to it with the details, bounded,
    // before bothering a human/parent (SPEC §5.2).
    error = `merge failed: ${result.conflict ?? result.dirty ?? result.note ?? 'unknown'}`;
    if (result.conflict || result.dirty) {
      mergeDirty = result.dirty;
      mergeConflict = result.dirty ? undefined : `${result.note ? `${result.note}\n` : ''}${result.conflict}`;
      if (++mergeAttempts < MAX_MERGE_ATTEMPTS) {
        mergeMsgs.push({
          id: `m-sys-${mergeMsgs.length}`,
          role: 'system',
          text: `Merge rejected (attempt ${mergeAttempts}/${MAX_MERGE_ATTEMPTS}): ${error}`,
          ts: Date.now(),
        });
        error = undefined;
        continue;
      }
    }
    // Attempts exhausted (or a non-conflict failure) → escalate. A child raises
    // `blocked` to its parent (which can retry/answer/cancel); a top-level task
    // escalates to a human. Either can retry.
    // The Error section carries the refusal; the work summary keeps describing the work.
    stage = 'escalated';
    status = 'blocked';
    retryRequested = false;
    if (managedByParent) {
      waitingFor = { kind: 'parent' };
      await notifyParent('blocked', error);
    }
    // As at the Resolve-exhaustion escalation above: `escalated` advertises a
    // follow-up action, so a follow-up must wake this park. The Do transcript is the
    // one a merge escalation's advice belongs in either way (a `merge`-addressed
    // follow-up lands in `mergeMsgs`, which the retried merge turn reads anyway), so
    // wake on EITHER transcript growing rather than silently ignoring the user.
    const seenAtEscalation = msgs.length;
    const mergeSeenAtEscalation = mergeMsgs.length;
    await publish();
    await condition(() =>
      retryRequested || cancelled ||
      (followUpWakesEscalation &&
        (msgs.length > seenAtEscalation || mergeMsgs.length > mergeSeenAtEscalation)));
    waitingFor = undefined;
    if (cancelled) return await abort();
    if (explicitPrCycle && !retryRequested && mainUnreadSince(seenAtEscalation)
      && patched(ESCALATED_MERGE_MESSAGE_TO_DO)) {
      // What it does with the message is new work: it goes through Review again.
      error = undefined;
      confirmed = false;
      prRequested = false;
      branchPreparedForPr = false;
      checkoutApprovals = {};
      mergeAttempts = 0;
      stage = 'do';
      status = 'active';
      continue proposalCycle;
    }
    stage = 'merge';
    status = 'active';
    error = undefined;
    mergeAttempts = 0; // a human/parent retry grants a fresh loop-back budget
  }

  break proposalCycle;
  }

  if (intentAuthorizedLanding) {
    landing = {
      ...landing,
      validation: 'passed',
      provider: 'none',
      detail: `The exact integration candidate landed successfully${sha ? ` as ${sha.slice(0, 8)}` : ''}.`,
    };
  }
  if (fullWorld) { world = fullWorld; fullWorld = undefined; }
  await endLines('landed');
  stage = 'done';
  status = 'done';
  // What it proposed has landed: "Changed files" no longer lists it.
  changedFilesStale = false;
  if (reviewInfo?.changedFiles?.length && patched(CHANGED_FILES_AFTER_LANDING)) reviewInfo = { ...reviewInfo, changedFiles: [], ...(reviewInfo.changedFileCount !== undefined ? { changedFileCount: 0 } : {}) };
  // The landing adds to the work summary; it never replaces it.
  const landed = landedNote(world, target, sha);
  if (landed) reviewInfo = { ...reviewInfo, summary: reviewInfo?.summary ? `${reviewInfo.summary}\n\n${landed}` : landed };
  await publish();
  // A pull request lands through its task's world, which goes on: it only
  // removes its own worktree.
  if (shippedBranch) {
    await core.closePullRequest(world as WorldHandle).catch(() => undefined);
    if (pullRequestData !== undefined) await core.releasePullRequestData(pullRequestDataKey).catch(() => undefined);
    return { stage, sha };
  }
  const remoteWorld = world ? releaseWorldOnCompletion(world) : false;
  await core.destroyWorld(world as any);
  if (remoteWorld) {
    releasedWorld = world;
    world = undefined;
    await publish();
  }
  return { stage, sha };
  } catch (e) {
    // A cancel the run accepted is final: what fails after it (the Setup it
    // stopped, the clean-up of abort itself) does not turn it into a failure.
    // Finish and a lifecycle replacement set `cancelled` too, and keep their own ending.
    if (cancelled && !finishing && !lifecycleReplacement
      && (e instanceof Cancelled || e instanceof TemporalFailure) && patched(CANCEL_IS_FINAL))
      return await endCancelled(e);
    if (e instanceof Cancelled || (isCancellation(e) && cancelled)) return await abort();
    // Only a Temporal failure fails the run; anything else (a bug) fails the
    // workflow task, which Temporal retries, so the run is not over.
    if (e instanceof TemporalFailure && patched(FAILURE_NAMES_CAUSE)) await publishFailure(e);
    throw e;
  }

  // ── helpers ──
  /** Say why the run failed, and where Retry picks it up, before it closes. */
  async function publishFailure(e: unknown) {
    failedFrom = multiAgent && stage === 'escalated' && escalatedFrom ? escalatedFrom : stage;
    if (permanentCoordinator) coordinatorFailures++;
    stage = 'failed';
    status = 'failed';
    waitingFor = undefined;
    error = `workflow failed: ${innermostMessage(e)}`;
    await publish().catch(() => undefined);
  }

  /** End a cancelled run as cancelled, whatever failed after the cancel. A
   * failure of abort's own clean-up (closing pull requests, parking the world)
   * is logged and the run still ends cancelled: the lifecycle sweep reclaims a
   * world left behind, as it does for any task that ended. */
  async function endCancelled(cause: unknown): Promise<{ stage: Stage }> {
    if (stage !== 'cancelled') {
      try { return await abort(); } catch (cleanup) {
        if (!(cleanup instanceof TemporalFailure)) throw cleanup;
        cause = cleanup;
      }
    }
    log.warn('cancelled run: a step after the cancel failed', { taskId, error: innermostMessage(cause) });
    stage = 'cancelled';
    status = 'cancelled';
    waitingFor = undefined;
    await publish().catch(() => undefined);
    return { stage };
  }

  async function abort() {
    // Whatever happens to the world now happens to all of it.
    if (fullWorld) { world = fullWorld; fullWorld = undefined; }
    await endLines('cancelled');
    if (finishing) return await finish();
    terminalOrigin = stage;
    stage = 'cancelled';
    status = 'cancelled';
    if (retainedMergeDomains.length) await releaseRetainedLandingDomains();
    if (!lifecycleReplacement || !patched('software-dev-preserve-replacement-children-v1'))
      await cancelChildren(liveAgentStates);
    // A cancelled task must not leave an open pull request proposing work that
    // will never land.
    if (!lifecycleReplacement && githubPrLifecycle && world && prs.length
      && (githubAuthoritativeCancellation || prs.some((p) => p.state === 'open'))) {
      const reconciled = await core.closePrs(world as any, prs,
        'The tavya task for this branch was cancelled; closing the pull request.').catch(() => undefined);
      prs = githubAuthoritativeCancellation && reconciled
        ? reconciled
        : prs.map((p) => ({ ...p, state: 'closed' as const }));
      pr = prs[0];
    }
    await publish();
    if (world && shippedBranch) {
      if (!lifecycleReplacement) await core.closePullRequest(world as WorldHandle).catch(() => undefined);
      if (!lifecycleReplacement && pullRequestData !== undefined) await core.releasePullRequestData(pullRequestDataKey).catch(() => undefined);
    } else if (world) {
      if (restoresStagePrerequisites) {
        // Cancel is reversible. Keep the world/branch checkpoint addressable;
        // park billable providers where possible. Draft is the explicit
        // destructive transition and will recreate/reset this world.
        await core.suspendWorldForRecovery(world as any);
      } else {
        const remoteWorld = releaseWorldOnCompletion(world);
        await core.destroyWorld(world as any);
        if (remoteWorld) {
          releasedWorld = world;
          world = undefined;
          await publish();
        }
      }
    }
    return (lifecycleReplacement && durableChildSettlement ? { stage, lifecycleReplacement: true } : { stage }) as { stage: Stage };
  }
}

export function pullRequestSummary(summary: string | undefined, msgs: Message[], legacy = false): string | undefined {
  return summary ?? (legacy ? lastOutputs(msgs) : undefined);
}

/** A report longer than any description is cut in the activity anyway; the
 *  bound keeps the workflow's history from carrying more of it. */
const PULL_REQUEST_REPORT_MAX = 70_000;

/** What the PR stage may say on the task's pull requests (wiki
 * features/pr-descriptions): the activity picks by who can read each one. The
 * report is the main agent's newest reply, written for this conversation. */
export function pullRequestDetails(reviewInfo: ReviewInfo | undefined, msgs: Message[], legacy = false):
  { summary?: string; report?: string; description?: string; changedFileCount?: number } {
  const summary = pullRequestSummary(reviewInfo?.summary, msgs, legacy);
  const reply = [...msgs].reverse().find((message) => message.role === 'agent' && (!message.author || message.author === MAIN_AGENT));
  const report = reply?.text.trim().slice(0, PULL_REQUEST_REPORT_MAX);
  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(report ? { report } : {}),
    ...(reviewInfo?.pullRequestDescription ? { description: reviewInfo.pullRequestDescription } : {}),
    ...(reviewInfo?.changedFileCount !== undefined ? { changedFileCount: reviewInfo.changedFileCount } : {}),
  };
}

function lastOutputs(msgs: Message[]): string {
  return msgs.slice(-6).map((m) => `${m.role}: ${m.text}`).join('\n');
}

/** Approval follows immutable proposal identity, never a stage label or mutable
 * open/closed state. Ordering is irrelevant for multi-repository proposals. */
export function sameProposalIdentity(
  reviewed: Pick<TaskPullRequest, 'slug' | 'number' | 'headSha'>[],
  reopened: Pick<TaskPullRequest, 'slug' | 'number' | 'headSha'>[],
): boolean {
  if (reviewed.length !== reopened.length) return false;
  const byKey = new Map(reopened.map((candidate) => [
    `${candidate.slug.toLowerCase()}#${candidate.number}`,
    candidate.headSha,
  ]));
  return reviewed.every((candidate) => {
    if (!candidate.headSha) return false;
    return byKey.get(`${candidate.slug.toLowerCase()}#${candidate.number}`) === candidate.headSha;
  });
}

/** Extract a meaningful message, following Temporal's wrapped `.cause` chain. */
/** The original failure's own words, without the activity wrapping. */
const RAISE_CHOICES: Partial<Record<SubTaskAction, string>> = {
  keep_own: 'publish again keeping its version of the conflicting files',
};

/** What a parent's Do agent reads when a sub-task raises to it. */
export function subtaskRaiseText(r: ChildRaise): string {
  const extra = (r.choices ?? []).filter((choice) => RAISE_CHOICES[choice]).map((choice) => ` | ${choice}: ${RAISE_CHOICES[choice]}`).join('');
  return `Sub-task "${r.childTitle}" (${r.childTaskId}) needs you — ${r.type}${r.detail ? `: ${r.detail}` : ''}. Answer with respond_to_sub_task (confirm | comment | retry | cancel${extra}).`
    // #533/#454: a parent "relayed" a question in its own reply, which no
    // person reads while it waits for sub-tasks, and told the child to wait.
    + ` If only a person can answer, pass it to them with escalate(to, note, task_id: "${r.childTaskId}"): it waits for them and their reply goes to the sub-task. While you wait for sub-tasks, your own reply reaches nobody.`;
}

/** The type of the innermost ApplicationFailure that names one. */
function failureType(err: any): string | undefined {
  let type: string | undefined;
  for (let e: any = err, depth = 0; e && depth < 6; depth++, e = e.cause) if (typeof e.type === 'string') type = e.type;
  return type;
}

/** What a refused resource publication tells the agent to combine its files (the activity failure's details). */
function conflictGuide(err: any): string | undefined {
  for (let e: any = err, depth = 0; e && depth < 6; depth++, e = e.cause) {
    const guide = Array.isArray(e.details) ? e.details[0]?.guide : undefined;
    if (typeof guide === 'string' && guide) return guide;
  }
  return undefined;
}

// A timed-out activity is named ("Activity runAgentTurn timed out → …"),
// tavya-error 33f6295a8ac41d4a; failed ones read as before.
function describeError(err: any): string {
  return describeFailure(err);
}

/** Every typed classification along a failure's cause chain. */
function failureTypes(err: unknown): string[] {
  const types: string[] = [];
  let value: any = err;
  for (let depth = 0; value && depth < 8; depth++) {
    if (typeof value.type === 'string') types.push(value.type);
    value = value.cause;
  }
  return types;
}

function failureHasType(err: unknown, type: string): boolean {
  let value: any = err;
  for (let depth = 0; value && depth < 8; depth++) {
    if (value.type === type) return true;
    value = value.cause;
  }
  return false;
}
