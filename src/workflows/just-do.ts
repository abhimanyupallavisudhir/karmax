import { createTaskWorld } from './world-setup.js';
import { routeAgentSpec } from './route-agent.js';
import { publishTaskView } from './view-publication.js';
import { conversationPublisher, OUT_OF_CREDITS } from '../domain/view-publication.js';
import {
  CancellationScope,
  proxyActivities,
  defineSignal,
  defineQuery,
  setHandler,
  condition,
  isCancellation,
  workflowInfo,
  patched,
} from '@temporalio/workflow';
import { ActivityCancellationType, ApplicationFailure } from '@temporalio/common';
import type { coreActivities } from '../activities/core.js';
import type { WorldHandle } from '../world/types.js';
import type { coordinatorActivities } from '../activities/coordinator.js';
import { isCapacityFailure, isInfraFailure, providerOutage, providerOutageGiveUp, jitteredWait, CAPACITY_WAIT_LIMIT_MS, CAPACITY_WAIT_MS, CAPACITY_BACKOFF_MS, INFRA_BACKOFF_MS,
  PROVIDER_RECOVERED_MS, PROVIDER_UNAVAILABLE, PROVIDER_WAIT_MS, stoppedWithoutProgress } from './failures.js';
import { innermostMessage } from '../domain/failure-text.js';
import { NO_MACHINE_FOR_A_DAY } from '../domain/escalation.js';
import { confirmLayersOf } from '../domain/confirm.js';
import { TaskInput, TaskView, Stage, Message, ReviewInfo, DeclaredAction, WorldHandleLike, ConfirmDecision, ConfirmLayer, AdoptedRepositories,
  releaseWorldOnCompletion, remoteWorldProvider } from './contract.js';
import { AgentTurnCancelled, CredentialUnavailable, createAgentTurnLeaser } from './agent-turn-lease.js';
import { SIG } from './names.js';
import { markAsked, unattendedJobsReminder, waitForAgent } from './agent-wait.js';
import { ADOPT_ATTACHED_REPOSITORIES, adoptedRepositoriesNote } from '../domain/adopted-repositories.js';

const resourceActivities = proxyActivities<coreActivities>({
  startToCloseTimeout: '45 minutes', heartbeatTimeout: '2 minutes', retry: { maximumAttempts: 3 },
});
// See software-dev: multi-GB snapshots; a retry keeps what is already staged.
const resourceStaging = proxyActivities<coreActivities>({
  // Heartbeats carry a cancel to the activity; a short timeout delivers it soon.
  startToCloseTimeout: '12 hours', heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '30 seconds' },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
const core = proxyActivities<coreActivities>({ startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 3 } });
// Adopting a repository attached mid-task clones it into the world.
const enrollment = proxyActivities<coreActivities>({ startToCloseTimeout: '30 minutes', retry: { maximumAttempts: 2 } });
// An agent turn has no wall-clock limit: long investigations and builds are
// normal work. The 2-minute heartbeat timeout is what detects a dead worker or
// a slept host. Temporal requires some start-to-close bound, so this one is
// deliberately beyond any real turn.
const AGENT_TURN_START_TO_CLOSE = '30 days';
// Agent turns heartbeat every ~1s; a 2-minute gap = dead/slept worker → Temporal
// retries the turn and the next attempt resumes the interrupted session (see
// software-dev.ts / failures.ts for the full taxonomy).
const turns = proxyActivities<coreActivities>({
  startToCloseTimeout: AGENT_TURN_START_TO_CLOSE,
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10s', backoffCoefficient: 2 },
});
const cancellationAwareTurns = proxyActivities<coreActivities>({
  startToCloseTimeout: AGENT_TURN_START_TO_CLOSE,
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10s', backoffCoefficient: 2 },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
const coord = proxyActivities<coordinatorActivities>({ startToCloseTimeout: '30s' });
/** A full provider limit (`world-capacity`) at Setup or a turn waits for room,
 * as software-dev's stages do (failures.ts CAPACITY_WAIT_MS), and asks a person
 * once a day of it is spent, instead of failing the task at once: an Authorizer's
 * decide call failed so and left its request pending for good (#1208). */
const JUST_DO_WAITS_FOR_CAPACITY = 'just-do-waits-for-capacity-v1';
/** Its rounds grow to 30 min (failures.ts CAPACITY_BACKOFF_MS), as software-dev's do (#1902). */
const JUST_DO_CAPACITY_BACKS_OFF = 'just-do-capacity-backs-off-v1';
/** A turn whose model provider was unavailable waits and continues (failures.ts PROVIDER_WAIT_MS). */
const PROVIDER_OUTAGE_WAITS = 'provider-outage-waits-v1';
/** A turn stopped because its model made no progress asks its creator, and
 * Retry or a message continues it (agent/no-progress.ts); it failed the task before. */
const NO_PROGRESS_ASKS = 'just-do-no-progress-asks-v1';
/** A turn that leaves a step to turn on a person's browsing relay open waits for it to come online (software-dev's RELAY_ONLINE_WAIT). */
const RELAY_ONLINE_WAIT = 'relay-online-wait-v1';
// Bounded-retry coordinator proxy. Temporal's default is `maximumAttempts: 0` =
// UNLIMITED, so a deterministically failing requestAgentSlot / leaseAccount would
// retry every ~100 s forever and freeze the task with no path to a human. Retry
// options are recorded with the ScheduleActivityTask command, so this is pinned to
// its own behavior version (see justDoV1_4).
const boundedCoord = proxyActivities<coordinatorActivities>({
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: 5, initialInterval: '1s', backoffCoefficient: 2 },
});

export const followUpSignal = defineSignal<[Message]>('followUp');
export const collaborationRequestedSignal = defineSignal<[string]>('collaborationRequested');
export const collaborationSettledSignal = defineSignal<[string, Message]>('collaborationSettled');
export const resourceResolvedSignal = defineSignal(SIG.resourceResolved);
export const connectionsChangedSignal = defineSignal(SIG.connectionsChanged);
export const confirmSignal = defineSignal('confirm');
export const cancelSignal = defineSignal('cancel');
/** Try again now: a task waiting for a machine (the compute queue's waker, a person). */
export const retrySignal = defineSignal('retry');
export const viewQuery = defineQuery<TaskView>('view');
/** Live follow-up feed for in-flight injection (SPEC §5.6): a running turn polls
 *  this to inject messages queued at/after `fromIndex` without waiting a full turn. */
export const pendingMessagesQuery = defineQuery<Message[], [string, number]>('pendingMessages');

/**
 * just-do (SPEC §4.7): a single straightforward agent call, no merge machinery.
 * The work stays on the task's branch; it is not merged anywhere.
 */
export async function justDo(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true);
}

/** Durable non-blocking host admission. */
export async function justDoV1_2(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true, true);
}

/** Cancellation waits for the live provider turn to stop. */
export async function justDoV1_3(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true, true, true);
}

/** Bounded coordinator-activity retries, and `confirmed` cleared at the Review gate. */
export async function justDoV1_4(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true, true, true, true, true);
}

/** Review-gated adoption of task-created durable project resources. */
export async function justDoV1_5(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true, true, true, true, true, true);
}

/** Publish finalization progress before saving the approved work. */
export async function justDoV1_6(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true, true, true, true, true, true, true);
}

/** Resource-only output is checkpointed; configured Git failures remain fatal. */
export async function justDoV1_7(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, true, true, true, true, true, true, true, true);
}

/** Immutable replay entry for executions pinned to justDo@1.0.0. */
export async function justDoV1(input: TaskInput): Promise<{ stage: Stage }> {
  return justDoImpl(input, false);
}

async function justDoImpl(
  input: TaskInput & {
    /** How long it waits for room in a full provider limit before asking
     * (CAPACITY_WAIT_LIMIT_MS, a day). Overridable so tests don't wait a day. */
    capacityWaitLimitMs?: number;
  },
  managedTurns: boolean,
  durableAdmission = false,
  awaitTurnCancellation = false,
  boundedCoordinatorRetries = false,
  // See the note at the `confirmed` clear below: an execution confirmed before its
  // Review gate opened recorded that gate returning instantly, so clearing the token
  // on replay would park where history says it proceeded. Pinned to justDo@1.4.0.
  clearsConfirmOnGate = false,
  resourceCandidateReview = false,
  publishesFinalization = false,
  resourceOnlyFinalization = false,
): Promise<{ stage: Stage }> {
  const agentTurns = awaitTurnCancellation ? cancellationAwareTurns : turns;
  const coordinator = boundedCoordinatorRetries ? boundedCoord : coord;
  const taskId = input.taskId;
  let stage: Stage = 'setup';
  let status: TaskView['status'] = 'active';
  const msgs: Message[] = input.prompt || input.images?.length || input.files?.length
    ? [{ id: 'm0', role: 'user', text: input.prompt ?? '', ts: input.createdAt ?? Date.now(), ...(input.images?.length ? { images: input.images } : {}), ...(input.files?.length ? { files: input.files } : {}) }]
    : [];
  let finalizing = false;
  let confirmed = false;
  let cancelled = false;
  let retryRequested = false;
  /** When the provider first refused room (wall-clock: a Retry cuts rounds short), and the rounds waited. */
  let capacitySince: number | undefined;
  let capacityRounds = 0;
  let resourceResolutionEpoch = 0;
  let awaitingResourceDecision = false;
  let resourceReviewSequence = 0;
  let applyingResources = false;
  let stagingResources = false;
  let activeStaging: CancellationScope | undefined;
  let world: WorldHandleLike | undefined;
  // A released sandbox is gone, but its branch stays part of the task's record.
  let releasedWorld: WorldHandleLike | undefined;
  let session: string | undefined;
  let reviewInfo: ReviewInfo | undefined;
  let waitingFor: TaskView['waitingFor'];
  let agentTurn: TaskView['agentTurn'];
  let seen = 0;
  const pendingCollaborations = new Set<string>();
  /** Requests already settled — guards against a settle that beats its request. */
  const settledCollaborations = new Set<string>();
  const base = input.base ?? input.project.defaultBase ?? 'main';
  // Who confirms at the Review gate (SPEC §5.2): the ordered confirm layers, played
  // sequentially — every layer must approve; [] ⇒ auto-confirm. Legacy {mode} shapes
  // normalize to their layer equivalents. A child routes to its parent (handled by
  // the confirm signal from the parent), so this drives top-level tasks.
  const confirmLayers = confirmLayersOf(input.confirm);

  function actions(): DeclaredAction[] {
    if (finalizing || applyingResources || stagingResources) return [];
    const followUp: DeclaredAction = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text', type: 'text', required: true }] };
    const cancel: DeclaredAction = { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true };
    const confirm: DeclaredAction = { name: 'confirm', kind: 'signal', label: 'Done', enabled: true };
    const retry: DeclaredAction = { name: 'retry', kind: 'signal', label: 'Retry', enabled: true };
    if (capacitySince !== undefined && status === 'waiting') return [retry, followUp, cancel];
    if (stage === 'review') return [...(awaitingResourceDecision ? [] : [confirm]), followUp, cancel];
    if (stage === 'do' || stage === 'setup') return [followUp, cancel];
    return [];
  }
  function view(): TaskView {
    return {
      taskId, title: input.title, workflow: 'just-do', stage, status, messages: msgs, reviewInfo,
      actions: actions(), state: { worldReady: !!world, ...(applyingResources ? { applyingResources: true } : {}), ...(stagingResources ? { stagingResources: true } : {}), ...(finalizing ? { finalizing: true } : {}) }, branch: (world ?? releasedWorld)?.branch, base,
      world, worldPath: world?.workdir ?? world?.root, parentTaskId: input.parentTaskId, waitingFor, agentTurn, updatedAt: workflowInfo().historyLength,
    };
  }
  /** Snapshot proposed outputs while their world is live (see software-dev). */
  async function stageResources(): Promise<boolean> {
    if (!resourceCandidateReview || !patched('resource-candidate-staging-v1')) return false;
    if (cancelled) return true;
    // Most tasks propose none. If even the count fails, staging reports for itself.
    const pending = await core.pendingResourceCandidates(taskId)
      .catch((err) => { if (isCancellation(err)) throw err; return 1; });
    if (!pending) return true;
    await savingResources(() => resourceStaging.stageResourceCandidates(taskId));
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
  const publishConversation = conversationPublisher(workflowInfo().runId,
    (snapshot, reference) => publishTaskView(core, taskId, snapshot, reference));
  const publish = async () => patched('just-do-conversation-reference-v1')
    ? publishConversation(view()) : publishTaskView(core, taskId, view());
  const leaser = managedTurns
    ? createAgentTurnLeaser(core, coordinator, {
        taskId,
        projectId: input.projectId,
        task: () => input,
        world: () => world,
        status: () => status,
        setStatus: (next) => { status = next; },
        setWaitingFor: (next) => { waitingFor = next; },
        setAgentTurn: (next) => { agentTurn = next; },
        cancelled: () => cancelled,
        publish,
      }, durableAdmission)
    : undefined;

  /** Run one Confirm-agent turn (SPEC §5.2): review the work, return a verdict, or
   *  undefined on failure so the caller falls back to the human gate. */
  async function runConfirm(layer: ConfirmLayer): Promise<ConfirmDecision | undefined> {
    try {
      // The layer's own agent spec drives this turn (each agent layer can run a
      // different reviewer); a spec-less layer falls back to the confirm profile.
      const { kind: _kind, prompt: _prompt, ...layerSpec } = layer;
      const confirmSpec = routeAgentSpec(layerSpec);
      const task = confirmSpec ? { ...input, agents: { ...(input.agents ?? {}), confirm: confirmSpec } } : input;
      // A fresh turn each Review so the reviewer judges the current work (up-to-date
      // system prompt); a mid-turn retry still resumes via runAgentTurn heartbeat details.
      const invoke = (lease?: {
        accountConfigHome?: string;
        accountApiKeyHandle?: string;
        accountCredentialKind?: 'login' | 'ambient' | 'key';
        accountCredentialProvider?: string;
        agentTurnId: string;
        agentAdmissionManaged?: true;
        agentSlotGranted?: true;
      }) =>
        agentTurns.runAgentTurn({
          taskId,
          role: 'confirm',
          worldHandle: world as any,
          messages: [],
          task,
          bindings: {
            reviewInfo: reviewInfo?.summary ?? '',
            changedFiles: (reviewInfo?.changedFiles ?? []).join('\n'),
            transcript: msgs.slice(-6).map((m) => `${m.role}: ${m.text}`).join('\n'),
          },
          ...(lease ? lease : {}),
        });
      const ct = leaser ? await leaser.run('confirm', invoke) : await invoke();
      return ct.confirmDecision;
    } catch (err) {
      if (isCancellation(err)) throw err;
      return undefined;
    }
  }

  setHandler(viewQuery, view);
  setHandler(pendingMessagesQuery, (_role, fromIndex) => msgs.slice(Math.max(0, fromIndex)));
  setHandler(followUpSignal, (m) => {
    if (!msgs.some((candidate) => candidate.id === m.id))
      msgs.push({ ...m, ts: m.ts || Date.now() });
  });
  // Order-tolerant join set — see the matching handler in software-dev.ts: the
  // settle can beat the request, and a bare delete-then-add would park the task
  // on an id that nothing ever removes.
  setHandler(collaborationRequestedSignal, (requestId) => {
    if (!settledCollaborations.has(requestId)) pendingCollaborations.add(requestId);
  });
  setHandler(collaborationSettledSignal, (requestId, message) => {
    settledCollaborations.add(requestId);
    pendingCollaborations.delete(requestId);
    if (!msgs.some((candidate) => candidate.id === message.id))
      msgs.push({ ...message, ts: message.ts || Date.now() });
  });
  setHandler(resourceResolvedSignal, () => {
    resourceResolutionEpoch++;
  });
  // Read unpatched by the connection wait: no older history carries it.
  let connectionEpoch = 0;
  setHandler(connectionsChangedSignal, () => { connectionEpoch++; });
  setHandler(confirmSignal, () => {
    if (awaitingResourceDecision) return;
    confirmed = true;
  });
  setHandler(retrySignal, () => { retryRequested = true; });
  setHandler(cancelSignal, () => {
    cancelled = true;
    leaser?.cancelActive();
    activeStaging?.cancel();
  });

  /**
   * Wait for room after `err`, if it is a full provider limit: every 30 s to
   * 30 min (each round ended early by Retry: the compute queue's waker, or a
   * person), and once a day has passed since the first refusal, ask the
   * task's people, saying so, until one of them answers (Retry or a message);
   * then a new day begins. False when `err` is not one: the caller fails as before.
   */
  async function waitedForRoom(err: unknown): Promise<boolean> {
    if (cancelled || !isCapacityFailure(err) || !patched(JUST_DO_WAITS_FOR_CAPACITY)) return false;
    capacitySince ??= Date.now();
    const spent = Date.now() - capacitySince >= (input.capacityWaitLimitMs ?? CAPACITY_WAIT_LIMIT_MS);
    const detail = innermostMessage(err);
    const rounds = patched(JUST_DO_CAPACITY_BACKS_OFF) ? CAPACITY_BACKOFF_MS : CAPACITY_WAIT_MS;
    const wait = rounds[Math.min(capacityRounds++, rounds.length - 1)]!;
    const asked = msgs.length;
    status = 'waiting';
    waitingFor = spent
      ? { kind: 'human', audience: ['@creator'], detail: `${NO_MACHINE_FOR_A_DAY}: ${detail}` }
      // Spent managed compute credit waits the same way (src/world/managed-compute.ts).
      : { kind: 'retry', summary: OUT_OF_CREDITS.test(detail) ? 'Out of credits' : 'Waiting for a machine', detail, until: Date.now() + wait };
    retryRequested = false;
    await publish();
    if (spent) await condition(() => cancelled || retryRequested || msgs.length > asked);
    else await condition(() => cancelled || retryRequested, wait);
    // Answered: a new day of waiting, should the limit still be full.
    if (spent) { capacitySince = undefined; capacityRounds = 0; }
    retryRequested = false;
    status = 'active';
    waitingFor = undefined;
    await publish();
    return true;
  }
  /** The provider had room: a later refusal starts its own day. */
  const roomFound = () => { capacitySince = undefined; capacityRounds = 0; };

  await publish();
  const worldKind = input.project.worldProvider ?? 'worktree';
  while (!cancelled) {
    try {
      world = (await createTaskWorld(core, { taskId, ...(remoteWorldProvider(worldKind) ? { projectId: input.projectId } : {}), repos: input.project.repos, base, copyGlobs: input.project.copyGlobs, gitProfile: input.project.gitProfile, kind: worldKind })) as WorldHandleLike;
      roomFound();
      break;
    } catch (err) {
      if (!(await waitedForRoom(err))) throw err;
    }
  }
  // A failed Do or Review releases the world as a finished run does: left
  // allocated, a cloud sandbox stays billed until the hibernation sweep. Once
  // the work is approved a failure retains the world instead, as a failed
  // finalization does: it holds the only copy of that work. Recorded failures
  // emitted no release.
  let approved = false;
  try {
  if (leaser) await leaser.init();

  let infraRetries = 0;
  let providerRetries = 0;
  let providerSince: number | undefined;
  // A repository attached to the project while this task runs without one
  // joins its world before the agent's next turn: what it commits there is
  // saved on the task's branch, and the files it made before are checkpointed.
  let adoptsRepositories = resourceOnlyFinalization && !input.project.repos?.length;
  for (stage = 'do'; ; ) {
    await publish();
    if (cancelled) break;
    if (adoptsRepositories && world && patched(ADOPT_ATTACHED_REPOSITORIES)) {
      const adopted: AdoptedRepositories | undefined = await enrollment.adoptAttachedRepositories(world as WorldHandle, taskId);
      if (adopted) {
        world = adopted.world;
        adoptsRepositories = false;
        msgs.push({ id: `repos-${msgs.length}`, role: 'user', text: adoptedRepositoriesNote(adopted, false), ts: Date.now() });
        await publish();
      }
    }
    let turn;
    // How many leading `msgs` are actually delivered this turn — captured at
    // schedule time, NOT after. A follow-up that arrives WHILE the turn runs lands
    // in `msgs` at a higher index; advancing `seen` to `msgs.length` afterwards would
    // mark it consumed and it would silently never reach the agent (SPEC §5.6).
    const deliveredNow = msgs.length;
    const tried = Date.now();
    try {
      // On resume the session already holds the first `seen` messages, so send only
      // the delta after them (a follow-up), not the whole conversation again.
      const invoke = (lease?: {
        accountConfigHome?: string;
        accountApiKeyHandle?: string;
        accountCredentialKind?: 'login' | 'ambient' | 'key';
        accountCredentialProvider?: string;
        agentTurnId: string;
        agentAdmissionManaged?: true;
        agentSlotGranted?: true;
      }) =>
        agentTurns.runAgentTurn({ taskId, role: 'do', worldHandle: world as any, messages: msgs, session, deliveredMessages: session ? seen : 0, task: input, ...(lease ? lease : {}) });
      turn = leaser ? await leaser.run('do', invoke) : await invoke();
    } catch (err) {
      if (managedTurns && cancelled && (err instanceof AgentTurnCancelled || isCancellation(err))) break;
      if (err instanceof CredentialUnavailable && patched('just-do-credential-denial-v1')) {
        status = 'waiting';
        waitingFor = { kind: 'human', audience: ['@creator'], detail: err.message };
        await publish();
        await condition(() => cancelled || msgs.length > deliveredNow);
        if (cancelled) break;
        status = 'active';
        waitingFor = undefined;
        continue;
      }
      // A full provider limit (a login's small cloud computer): wait for room.
      if (!isCancellation(err) && await waitedForRoom(err)) {
        if (cancelled) break;
        continue;
      }
      // The model provider was unavailable: wait 1, 5, 15, 30 minutes, each
      // time continuing the session, then ask the creator (failures.ts
      // PROVIDER_WAIT_MS). A Retry, a message or a cancel ends a wait at once.
      const outage = providerOutage(err);
      if (outage && !cancelled && patched(PROVIDER_OUTAGE_WAITS)) {
        if (providerRetries && Date.now() - tried >= PROVIDER_RECOVERED_MS) { providerRetries = 0; providerSince = undefined; }
        providerSince ??= tried;
        const spent = providerRetries >= PROVIDER_WAIT_MS.length;
        const wait = spent ? 0 : jitteredWait(PROVIDER_WAIT_MS[providerRetries++]!, Math.random);
        const heard = msgs.length;
        status = 'waiting';
        waitingFor = spent
          ? { kind: 'human', audience: ['@creator'], detail: providerOutageGiveUp(outage.reason, Date.now() - providerSince) }
          : { kind: 'retry', summary: PROVIDER_UNAVAILABLE, until: Date.now() + wait,
            detail: `${outage.reason || innermostMessage(err)} (retry ${providerRetries} of ${PROVIDER_WAIT_MS.length})` };
        retryRequested = false;
        await publish();
        if (spent) await condition(() => cancelled || retryRequested || msgs.length > heard);
        else await condition(() => cancelled || retryRequested || msgs.length > heard, wait);
        // A person answered: should the provider still be down, a new schedule begins.
        if (spent) { providerRetries = 0; providerSince = undefined; }
        retryRequested = false;
        status = 'active';
        waitingFor = undefined;
        continue;
      }
      // The model kept answering without doing anything: a person decides.
      // Retry or a message continues the session (no-progress.ts).
      const noProgress = cancelled ? undefined : stoppedWithoutProgress(err);
      if (noProgress && patched(NO_PROGRESS_ASKS)) {
        const heard = msgs.length;
        status = 'waiting';
        waitingFor = { kind: 'human', audience: ['@creator'], detail: noProgress };
        retryRequested = false;
        await publish();
        await condition(() => cancelled || retryRequested || msgs.length > heard);
        retryRequested = false;
        status = 'active';
        waitingFor = undefined;
        continue;
      }
      // Infrastructure outage that outlived the activity retries: park with
      // backoff and re-run the turn (which resumes its session) rather than
      // failing the task. Anything else propagates as before.
      if (cancelled || isCancellation(err) || !isInfraFailure(err) || infraRetries >= INFRA_BACKOFF_MS.length) throw err;
      await condition(() => cancelled, INFRA_BACKOFF_MS[infraRetries++]!);
      continue;
    }
    infraRetries = 0;
    providerRetries = 0;
    providerSince = undefined;
    roomFound();
    session = turn.session ?? session;
    // Advance past exactly what the turn delivered — the schedule snapshot plus any
    // follow-ups it injected in-flight (SPEC §5.6). Follow-ups that landed after the
    // turn's last poll stay after `seen` → delivered on the next turn.
    seen = Math.min(Math.max(turn.delivered ?? deliveredNow, deliveredNow), msgs.length);
    // A turn's review info carries the fields it set (its actions include those
    // Review showed before it): what it does not set, such as an earlier caption, stays.
    if (turn.reviewInfo) reviewInfo = { ...reviewInfo, ...turn.reviewInfo };
    // `pause`: resume the agent when it is over.
    if (turn.wait && patched('agent-wait-v1')) {
      const needsInput = turn.wait.needsInput;
      // A question asked only through pause's `message` is said in the
      // conversation as the agent's own words: there it outlives the wait, and
      // a form in it shows as answered (#1060). The agent has read what it wrote.
      if (needsInput?.message && needsInput.message.trim() !== turn.output?.trim() && patched('needs-input-asked-in-conversation-v1')) {
        const caughtUp = msgs.length <= seen;
        msgs.push({ id: `ask-${msgs.length}`, role: 'agent', text: needsInput.message, ts: Date.now(), asks: true,
          ...(needsInput.attachments?.length ? { attachments: needsInput.attachments } : {}),
          ...(needsInput.expiresInMinutes ? { expiresInMinutes: needsInput.expiresInMinutes } : {}) });
        if (caughtUp) seen = msgs.length;
      }
      // The question stays open after the wait: marked as one, its items named if nobody answers in time.
      const askItems = needsInput ? markAsked(msgs, needsInput.message ?? turn.output ?? '', needsInput.attachments, needsInput.expiresInMinutes) : [];
      const note = await waitForAgent(turn.wait, {
        world,
        ...(needsInput ? { ask: {
          kind: 'human' as const,
          items: askItems,
          audience: needsInput.audience?.length ? needsInput.audience : ['@creator'],
          detail: needsInput.message ?? (turn.output?.trim() || 'The agent paused for your input.'),
          ...(needsInput.urgency ? { urgency: needsInput.urgency } : {}),
          ...(needsInput.headline ? { headline: needsInput.headline } : {}),
        } } : {}),
        park: async (next) => { status = 'waiting'; waitingFor = next; await publish(); },
        interrupted: () => cancelled || msgs.length > seen,
      });
      if (cancelled) break;
      if (note) msgs.push({ id: `wait-${msgs.length}`, role: 'user', text: note, ts: Date.now() });
      status = 'active';
      waitingFor = undefined;
      continue;
    }
    // A job left running without pause: the agent decides what happens to it.
    const jobsReminder = unattendedJobsReminder(turn);
    if (jobsReminder && patched('agent-wait-v1')) {
      msgs.push({ id: `jobs-${msgs.length}`, role: 'user', text: jobsReminder, ts: Date.now() });
      continue;
    }
    if (pendingCollaborations.size > 0) {
      status = 'waiting';
      waitingFor = {
        kind: 'collaboration',
        detail: `Waiting for ${pendingCollaborations.size} background collaboration request(s)`,
      };
      await publish();
      await condition(() => cancelled || pendingCollaborations.size === 0 || msgs.length > seen);
      if (cancelled) break;
      status = 'active';
      waitingFor = undefined;
      continue;
    }
    if (msgs.length > seen) continue;
    if (patched('service-connections-wait-v1')) {
      // Taken before each check, so a change during it wakes the wait at once.
      let checkedEpoch = connectionEpoch;
      while (await core.pendingServiceConnections(taskId) && !cancelled && msgs.length === seen) {
        status = 'waiting';
        waitingFor = { kind: 'human', detail: 'Connect the requested app in Approval requests to continue.' };
        await publish();
        const epoch = checkedEpoch;
        if (patched('service-connections-signal-wait-v1')) await condition(() => cancelled || msgs.length > seen || connectionEpoch !== epoch);
        else await condition(() => cancelled || msgs.length > seen, '30 seconds');
        checkedEpoch = connectionEpoch;
      }
      if (cancelled) break;
      if (msgs.length > seen) { status = 'active'; waitingFor = undefined; continue; }
    }
    // Turning on a person's browsing relay: only they can (wiki features/browsing-relay).
    if (patched(RELAY_ONLINE_WAIT)) {
      let checkedEpoch = connectionEpoch;
      for (let ask = await core.pendingRelayAsk(taskId, { autoAsk: true }); ask && !cancelled && msgs.length === seen; ask = await core.pendingRelayAsk(taskId)) {
        status = 'waiting';
        waitingFor = { kind: 'human', reason: 'request', detail: ask.detail };
        await publish();
        const epoch = checkedEpoch;
        await condition(() => cancelled || msgs.length > seen || connectionEpoch !== epoch);
        checkedEpoch = connectionEpoch;
      }
      if (cancelled) break;
      if (msgs.length > seen) { status = 'active'; waitingFor = undefined; continue; }
    }
    stage = 'review';
    status = 'waiting';
    // `confirmed` is a GATE token, not a latch — clear it on entry to Review, before
    // any await. `confirmSignal` sets the flag at ANY stage, so without this a
    // confirm that arrived during Do (or Setup) pre-approved the next Review gate
    // and the work was accepted unseen. Clearing here, strictly before the
    // `publish()` that advertises the gate, still preserves the legitimate race: a
    // confirmer cannot see the gate until after we have cleared, so anything they
    // click from that point on counts. See the matching note in software-dev.ts.
    if (clearsConfirmOnGate) confirmed = false;
    // Play the confirm layers in order (SPEC §5.2): every layer must approve; a
    // revise/follow-up returns to Do and the next Review replays from the first.
    let backToDo = false;
    const automaticResources = resourceCandidateReview && patched('automatic-resource-review-v1');
    let reviewedForks = 0;
    if (automaticResources) {
      reviewedForks = await core.beginResourceReview(taskId, `${workflowInfo().runId}:${++resourceReviewSequence}`);
      await inspectResources(reviewedForks);
    }
    await stageResources();
    if (resourceCandidateReview && !automaticResources) {
      let resolutionAtWait = resourceResolutionEpoch;
      let pending = await core.pendingResourceCandidates(taskId);
      while (pending && !cancelled && msgs.length === seen) {
        if (resourceResolutionEpoch !== resolutionAtWait) {
          resolutionAtWait = resourceResolutionEpoch;
          pending = await core.pendingResourceCandidates(taskId);
          continue;
        }
        awaitingResourceDecision = true;
        waitingFor = { kind: 'human', audience: ['@creator'],
          detail: `${pending} staged project resource candidate${pending === 1 ? '' : 's'} must be Adopted or Discarded before this proposal can continue.` };
        await publish();
        await condition(() => cancelled || msgs.length > seen
          || resourceResolutionEpoch !== resolutionAtWait);
        if (cancelled || msgs.length > seen) break;
        resolutionAtWait = resourceResolutionEpoch;
        pending = await core.pendingResourceCandidates(taskId);
      }
      awaitingResourceDecision = false;
      waitingFor = undefined;
      if (msgs.length > seen) backToDo = true;
    }
    for (let li = 0; li < confirmLayers.length && !backToDo && !cancelled; li++) {
      const layer = confirmLayers[li]!;
      if (layer.kind === 'agent') {
        await publish();
        const decision = await runConfirm(layer);
        if (cancelled) break;
        if (decision?.action !== 'reject' && decision?.action !== 'revise') await inspectResources(reviewedForks);
        if (decision?.action === 'confirm') continue; // this layer approves → the next
        if (decision?.action === 'reject') {
          if (decision.text) msgs.push({ id: `cr${msgs.length}`, role: 'system', text: `The Reviewer rejected it: ${decision.text}`, ts: Date.now() });
          cancelled = true;
          break;
        }
        if (decision?.action === 'revise') {
          msgs.push({ id: `cv${msgs.length}`, role: 'user', text: decision.text || 'Please revise per the reviewer feedback.', ts: Date.now() });
          backToDo = true;
          continue;
        }
        // no verdict → degrade this layer to the human gate below
      }
      // A human layer: one Confirm click passes ONE layer; a follow-up → back to Do.
      if (patched('human-confirm-waiting-status-v1')) status = 'waiting';
      waitingFor = { kind: 'human', audience: layer.kind === 'human' && layer.audience?.length ? layer.audience : ['@creator'] };
      await publish();
      await condition(() => confirmed || cancelled || msgs.length > seen);
      waitingFor = undefined;
      if (cancelled) break;
      if (!confirmed) backToDo = true;
      confirmed = false; // consumed by this layer
    }
    if (cancelled) break;
    if (!backToDo) {
      approved = true;
      // A cancel during staging stops here: nothing is adopted for a cancelled task.
      if (automaticResources && !(await stageResources() && cancelled)) {
        applyingResources = true;
        status = 'active';
        await publish();
        try { await resourceActivities.settleResourceReview(taskId); }
        finally { applyingResources = false; }
      }
      break; // every layer approved (or none configured) → done
    }
    stage = 'do';
    status = 'active';
  }
  } catch (err) {
    if (!isCancellation(err) && !approved && world && releaseWorldOnCompletion(world)
      && patched('just-do-failure-releases-world-v1')) {
      const remote = remoteWorldProvider(world.provider ?? world.kind);
      await core.destroyWorld(world as any);
      if (remote) {
        releasedWorld = world;
        world = undefined;
        await publish();
      }
    }
    throw err;
  }

  // No merge machinery: the world IS the deliverable. Persist approved output
  // before releasing compute; retained local worktrees remain inspectable.
  if (!cancelled && world) {
    if (publishesFinalization) {
      finalizing = true;
      status = 'active';
      waitingFor = undefined;
      await publish();
    }
    // Old version pins retain their exact activity sequence and result handling.
    const resourceOnly = resourceOnlyFinalization
      && await core.checkpointResourceOnlyWork(world as any, input.project.repos ?? []);
    if (!resourceOnly) {
      const result = await core.commitWork(world as any, `tavya: ${input.title}`);
      if (resourceOnlyFinalization && !result.committed)
        throw ApplicationFailure.nonRetryable('task work was not committed; retaining the world for recovery');
      if (remoteWorldProvider(world.provider ?? world.kind)) await core.publishTaskBranch(world as any);
    }
  }
  finalizing = false;
  stage = cancelled ? 'cancelled' : 'done';
  status = cancelled ? 'cancelled' : 'done';
  await publish();
  if (world && (cancelled || releaseWorldOnCompletion(world))) {
    const remote = remoteWorldProvider(world.provider ?? world.kind);
    await core.destroyWorld(world as any);
    if (remote) {
      releasedWorld = world;
      world = undefined;
      await publish();
    }
  }
  return { stage };
}
