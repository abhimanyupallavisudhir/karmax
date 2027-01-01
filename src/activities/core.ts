import { parseProjectFileRefs } from '../domain/project-file-ref.js';
import { prepareRelaySession, relayBrowser, relayPromptNote } from '../agent/relay-session.js';
import { askReachNoticeKey } from '../domain/alert-reach.js';
import { proseAskedPause, proseAskNotice } from '../platform/prose-ask-pause.js';
import { installGithubGateway } from '../world/github-gateway-config.js';
import { DatabaseCapacityError, DatabaseQueueTimeoutError, DatabaseUnavailableError } from '../store/async-sql.js';
import { SignInHandovers } from '../platform/sign-in-handover.js';
import { reviewedBy } from '../domain/sub-task-responses.js';
import { shipRequestId } from '../domain/pull-requests.js';
import { ANY_PROVIDER, applyComputer, describeMachine, isAnyProvider, isCloudProvider, isComputerless, machineShape, normalizeComputer, withoutCheckoutsIfComputerless, worldMachine, type MachineShape,
  MAX_PRICE_BY_PARAM } from '../domain/computer.js';
import { computerlessApiKey, computerlessModelNeed, runsLoginCli } from '../agent/computerless.js';
import { LoginSandboxes, type LoginSandbox } from '../agent/login-sandbox.js';
import { taskEnded } from '../world/task-ended.js';
import { CheckpointRefusedError } from '../world/checkpoint-chunks.js';
import { MAIN_AGENT, conversationAgentKeys, conversationFor, participantLabel, participantLabels, withPlatformNotices, workDigest } from '../domain/participants.js';
import { forkCut, forkSourceRole, forkedRoleNotice, inheritForkAgent } from '../domain/forks.js';
import { currentSessionPoint, forkSourceRan, materializeForkAt, readTurnEnd, saveTurnEnd, turnCommits } from '../agent/fork-at.js';
import { isMessagesSession, messagesSessionExists } from '../agent/messages-session.js';
import { formFences, refusedFormsNotice, withRefusedForms } from '../domain/message-forms.js';
import { noteTabLinks, resolveTaskTabLinks, tabNoticeKey } from '../platform/browser-pages.js';
import { recordAskImage, withSavedFormMedia, type MediaFetch } from '../store/form-media.js';
import { publicMediaFetch } from '../mcp/connections/http.js';
import { refreshedPrBody } from '../integrations/pr-description.js';
import { gitDerivedReviewSummary, isGitDerivedReviewSummary, placedByTavya, withoutPlatformPaths, workspaceReviewSummary, type ChangedFilesReview } from '../domain/changed-files.js';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildVersionedBundle } from '../packages/bundle.js';
import type { WorkflowBundle } from '@temporalio/worker';
import { concurrentMap } from '../util/concurrent-map.js';
import { notifyChildSettlement } from '../platform/child-settlement.js';
import { coordinatorTurnPrompt } from '../domain/coordinator.js';
import { AdmissionBackpressureError } from '../domain/admission-error.js';
import { snapshotReplayHistories } from './replay-histories.js';
import { turnPlatformAccess, turnPlatformRequest } from '../agent/platform-request.js';
import { acquireConfirmLock } from './confirm-lock.js';
import { scriptOutput, reviewFiles } from './result-bounds.js';
import { mapBatches } from '../util/async-batch.js';
import { ResourceConflictError, SyncNoRoomError, syncCannotRetry, type ResourceRefresh, type ResourceSaveProgress, type StagingProgress, type SyncProgress,
  type SyncWork } from '../world/resources.js';
import { ResourceKeptChangingError } from '../world/resource-conflict.js';
import { timingEnabled, installationTiming, withTiming, timed } from '../timing/index.js';
import { selectWorkdir } from '../world/workdir.js';
import { McpConnections, type McpConnection } from '../mcp/connections/store.js';
import { McpElicitations } from '../platform/mcp-elicitations.js';
import { PROJECT_OWNER_CAPABILITY } from '../platform/owner-authority.js';
import { preserveReviewArtifacts, recordArtifactChanges, unsavedReviewArtifacts } from '../store/review-artifacts.js';
import { prepareConnections } from '../mcp/connections/runtime.js';
import { checkoutBranches, expectedTaskRemoteHeads } from '../world/publication.js';
import { applyConversationPatch, conversationPage, leavesWorldIdle, lifecycleEventPayload, transcriptOf, type PublishedView, type TurnConversationBase, type ViewConversation, type LifecyclePublication } from '../domain/view-publication.js';
import { recordHumanConfirmation } from '../platform/review-confirmation.js';
import { ServiceError, WorkflowNotFoundError, WorkflowUpdateFailedError, isGrpcServiceError, type Client } from '@temporalio/client';
import { Context as activityContext } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { COMPUTE_HOLD, computeCredit, creditsUrl, holdManagedCompute, outOfCompute, type ComputeHoldRequest } from '../world/managed-compute.js';
import { MANAGED_COMPUTE, worldAccountLimits, type ComputerFitSpec } from '../world/connections.js';
import { autoBumpNotice, bumpAutoSize, fillAutoSize, fitAutoFill, sizedTaskConfig } from '../world/auto-size.js';
import type { AutoSizeMeta } from '../domain/auto-size.js';
import { recordWorldUsage } from '../store/world-usage.js';
import { capacityCause, ComputeRouter, type RouterConnections } from '../world/compute-router.js';
import { accountKey, dequeue, enqueue, wakeFullKey } from '../world/compute-queue.js';
import { forgetCeiling, noteCeiling } from '../world/account-room.js';
import { MachineQueued, leaseWaitDeadline } from '../world/machine-wait.js';
import { SetupClock } from '../world/setup-clock.js';
import { SAME_SETUP_FAILURE_LIMIT, SETUP_REPEATED, clearSetupFailures, countsAsRepeatable, noteSetupFailure, repeatedSetupLine } from '../world/setup-repeats.js';
import { SETUP_ENDED_EVENT } from '../domain/metrics.js';
import { candidatePick, errorFailure, failureLine, finishSetupLog, openSetupLog, withSetupLog } from '../world/setup-log.js';
import { AgentChannelLost, AgentToolsUnavailable, modelProviderUnavailable, toolsUnavailableActivity, toolsUnavailableNotice, ProviderCapacityFull, ProviderOutage, ProviderPolicyFailure, SandboxProviderFailure, confirmSandboxFailure, isProviderPolicyRejection, classifyProviderTurnError, isTransportError, isResourceKill, agentStopSignal, isUnsendableSession, isImageRefusal, freshSessionNotice, type LimitClassification, type LoginAccess } from '../agent/limits.js';
import { cacheUsageReading, cappedModelLogins, probeClaudeAccess, probeClaudeUsage, probeCodexUsage, type UsageResult } from '../agent/usage.js';
import { clearBranchUnpublished, markBranchUnpublished, markCheckpointStale } from '../world/checkpoint-staleness.js';
import { usageAdmissionId as admissionIdFor, type RestartCause, type RestartFailure } from '../domain/turn-admission.js';
import { attemptRestart, recordAttemptFailure } from './attempt-process.js';
import { activityDrain } from '../temporal/drain-signals.js';
import { hostStats, hostMemoryTight } from './agent-slots.js';
import { Store, type ViewPublicationOrder } from '../store/db.js';
import { WorldRegistry } from '../world/registry.js';
import { WorldBusy } from '../world/shared-coordination.js';
import { ProcessAnchorUnavailable, thisProcessOwner } from '../util/process-liveness.js';
import { World, WorldHandle, WorldKind, WorldSpec, type WorldRepo, worldWorkingDirectory, type WorldDiagnosis } from '../world/types.js';
import { finalizeMerge, MergeResult } from '../world/merge.js';
import { applyAgentSpec, defaultModel, ProfileResolver } from '../agent/profiles.js';
import { ZERO_DATA_RETENTION_WHERE, zeroDataRetention } from '../agent/openrouter-routing.js';
import { INCLUDED_MODEL_MIN_MICROS, includedModelKey, includedModelOptions, includedModelOutOfCredit, offeredIncludedModelName, syncIncludedModelUsage } from '../agent/included-model.js';
import { creditRail, issueGatewayToken, openRouterTurnAuth, proxyRoot, proxyTurnAuth, revokeGatewayToken, type CreditRail } from '../agent/model-gateways.js';
import {
  apiKeyEnv,
  assertRunnableProvider,
  canonicalModelProvider,
  credentialAliases,
  credentialServesProfile,
  credentialProvider,
  MODEL_PROVIDERS,
  openCodeSubscription,
  modelProviderFromModel,
  planAllowed,
  profilePlanFlag,
  vendorModelHarness,
} from '../agent/provider-registry.js';
import { enabledFeatures, featureEnabled } from '../platform/early-access.js';
import { PERSON_SCREEN_FLAG } from '../domain/person-screen.js';
import { AgentAdapter, type TurnResult, type AdapterTurn, type TurnInput } from '../agent/types.js';
import { KARMAX_RUNTIME_PROTOCOL, runRuntimeTurn, type RunTurnDeps } from '../agent/runtime.js';
import { AgentMadeNoProgress, ProviderKeepsFailing, providerTraceOf, sameContext, type ProviderTrace } from '../agent/no-progress.js';
import { TaskSecrets, cardRef, handleRef, paymentCardDetails, recordSecretRefs, secretScope, taskRef } from '../autonomy/task-secrets.js';
import { gateFollowUps } from './follow-up-gate.js';
import { FOLLOW_UP_JOURNAL_TYPES, followUpMark } from './follow-up-wakes.js';
import { acquireAgentSlot, awaitAgentResources, AgentResourcesUnavailableError } from './agent-slots.js';
import { assemblePrompt } from '../agent/prompt.js';
import { TaskTodos } from '../platform/task-todos.js';
import { todoClosed } from '../domain/todos.js';
import { consoleOrigin, organizationPath, projectPath, taskPath } from '../domain/console-links.js';
import { GLOBAL_INSTRUCTIONS } from '../agent/instructions.js';
import { jobStatuses, listJobs, startJob, startJobWaiter, stopJobs, describeJobs } from '../world/jobs.js';
import { autoResolve as runAutoResolve } from '../resolve/cases.js';
import { reachesTavya } from '../world/tavya-reach.js';
import { nestsCheckouts, setupDataNeed } from '../world/data-disk.js';
import { KarmaxBus } from '../contrib/bus.js';
import { TokenAuthority } from '../platform/tokens.js';
import type { AuthorizationService } from '../platform/authorization.js';
import { CredentialBroker } from '../autonomy/broker.js';
import { VaultItems, removeTurnKeys, turnKeyDirectory } from '../autonomy/vault-items.js';
import { PermissionRequests } from '../platform/permission-requests.js';
import { engineFor } from '../platform/authz/index.js';
import { confirmedAsMaintainer, judgeConfirmation } from '../platform/authz/rules/requests.js';
import { authorizingAvatar, avatarAllows, avatarAuthorizationCapabilities, avatarForRole, avatarPrincipal, avatarRoleFor, avatarRoleOf } from '../platform/avatars.js';
import { DELEGATED_PROFILE, delegatedFromParent } from '../platform/delegation.js';
import { baseTaskAuthority, beyondPerson as beyondPersonOf, delegationReaching, personGrantNow, taskAuthorityNow, tokenScopeOf, turnApprovals } from '../platform/task-authority.js';
import { reportNarrowedAuthority, type NarrowedAuthority } from '../platform/narrowed-authority.js';
import { restoreLapsedDelegations } from '../platform/delegation-restore.js';
import { followActiveGithubAccount, recordGithubAccountKept } from '../platform/coordinator-github-account.js';
import { GitProfiles, userGitScope } from '../autonomy/git-profiles.js';
import { recordedBase, worldRepos, worldRepoSource, worldRepoTarget } from '../world/types.js';
import { recordGitLandings, type GitLanding } from '../world/git-file-activity.js';
import { projectRepositoryCredential } from '../world/project-files.js';
import { agentCheckoutEnv, agentCheckoutWorld, agentEnvWorld } from '../world/agent-checkout.js';
import { turnIsolation } from '../world/turn-isolation.js';
import { makeAgentCheckoutActivities } from './agent-checkouts.js';
import { pullRequestHandle, pullRequestView, proposalView, isPullRequestView, proposalCheckouts, viewHandle, handleTaskId } from '../world/pr-view.js';
import { git as hostGit, isolatedGitEnvironment } from '../world/git.js';
import { brokerFinalizeMerge, brokerPublishBranch, brokerPushBranches, describeGitPushError, describePublishFailures,
  isBranchContentRejection, isGithubWriteRefusal, isNonFastForwardPush, type GitBrokerAuth } from '../world/git-broker.js';
import { enrollWorldRepositories } from '../world/repository-enrollment.js';
import { materializeGitCredential } from '../world/git-credential.js';
import { hostedCloneCredential, isHostedRepository, repositoryBrokerCredentials } from '../world/hosted-git.js';
import {
  GithubApiError,
  GithubPrApi,
  githubSlug,
  upstreamPullRequestUrl,
  refusedAsEmpty,
  type GithubPrActor,
  type GithubPrApiOptions,
  type GithubPullRequest,
  type GithubPullRequestReadiness,
} from '../integrations/github-pr.js';
import {
  GithubActionsApiError,
  classifyRerunRefusal,
  classifyGithubCheckStates,
  classifyGithubActionsFailure,
  githubActionsRunIdFromUrl,
  githubRequiredCheckKey,
  reconcileGithubActionsRuns,
  renderGithubActionsFailure,
  summarizeGithubActionsFailure,
  type GithubActionsApi,
  type GithubActionsFailureDecision,
  type GithubActionsRun,
} from '../integrations/github-actions.js';
import {
  decideCiFault,
  describeFailedJob,
  failedSteps,
  unsharded,
  describeFailure,
  describeFault,
  elsewhereCandidates,
  nextInfrastructureRerunAt,
  triageFailedJobs,
  type CiFault,
  type ElsewhereFailure,
  type FailedJob,
  type TargetEvidence,
} from '../integrations/ci-triage.js';
import { claimSharedFailureNotice, ensureSharedRepair, repairsWorkflow, type SharedFailure } from '../integrations/shared-ci-failures.js';
import { isGithubWorkflowPermissionRejection, type GitHubRepositoryPermission } from '../integrations/github-app.js';
import { GitHubUnreachableError, githubRefused, mergeCapableUsers, mergePermission } from '../integrations/github-merge-rights.js';
import { observeGithubRateLimits } from '../integrations/github-http.js';
import { connectionHoldsTask } from '../integrations/connection-requests.js';
import { openTaskRequests } from '../platform/settled-requests.js';
import { cloudGitSource, type CloudGitSource } from '../world/cloud-source.js';
import { PaymentProvider, PaymentRegistry, BudgetService, paymentPromptContext } from '../autonomy/payments.js';
import { defaultParticipant, participantAuthorization } from '../platform/agent-authority.js';
import { fillCardInWorld, fillCardViaCdp } from '../autonomy/card-fill.js';
import { localTaskBrowserUrl, WORLD_CDP_URL } from '../autonomy/task-browser.js';
import { BROWSER_PORT_NOTE } from '../autonomy/cdp-endpoint.js';
import { ConfigHomeManager, tokenToInject } from '../autonomy/config-homes.js';
import { findProviderSession, materializeFork } from '../agent/fork.js';
import { CodexHistoryError } from '../agent/codex-history.js';
import { importWithPanagent, reuseNativeImport, stableImportSessionId, looksLikeConversationUrl, publicConversationShare, type PanagentSource } from '../agent/panagent.js';
import { SHARE_APPS } from '../agent/conversation-shares.js';
import { publicShare, publicConversationHtml } from '../gateway/conversation-sharing.js';
import { carryClaudeSession, claudeHomeHoldsSession, hostHoldsSession, remoteAgentHomeRelative, isRemoteAgentWorld, materializeRemoteSession, prewarmRemoteAgentHome, readRemoteImport, RemoteAgentCliUnavailable } from '../agent/remote-process.js';
import { checkWorldDisk, diskNotice, diskRatio, diskWasFull, DISK_REARM_RATIO, DISK_WARN_RATIO, isDiskFullMessage, largestWorldPaths,
  outOfDiskMessage, worldUsage, type DiskCheck } from '../world/disk.js';
import { ComputerUnfit, DISK_CANNOT_HOLD_DATA, computerLimits, diskGrowsAtStart, diskHolding, providerLabel, type ComputerLimits } from '../domain/computer-limits.js';
import { diskGrowthLine, outgrownDiskGb, planDiskGrowth, type DiskGrowth } from '../domain/disk-growth.js';
import { SYNC_HEADROOM_BYTES } from '../world/sync-room.js';
import { clearRestoreScratch } from '../world/restic-engine.js';
import { clearSaveFailure, growForSave, stopAfterFailedSave, type SaveFailureDeps } from '../world/save-failure.js';
import { taskProvider } from '../world/task-provider.js';
import { materializeFileAttachments } from '../agent/files.js';
import os from 'node:os';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { paths } from '../config/paths.js';
import { hostLocal as deploymentHostLocal } from '../config/deployment.js';
import type { ObjectStore } from '../store/objects.js';
import { conversationImportObjectKey } from '../store/conversation-imports.js';
import { ensureProjectWikiRepositoryAsync, PROJECT_WIKI_BRANCH, setProjectWikiRemote } from '../wiki/repository.js';
import { ensureProjectWikiRemote, projectWikiRemoteReady } from '../wiki/project-wiki-remote.js';
import { ProjectGithubAccess } from '../integrations/project-github-access.js';
import { RepositoryAccessRequests, withdrawRepositoryAccessRequests, type RepositoryAccessRequest } from '../integrations/repository-access.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifest, roleCeiling } from '../contrib/manifests.js';
import { assembleTaskInput } from '../platform/params.js';
import { inputParamValues } from '../platform/effective-params.js';
import { startedLandingAuthority } from '../platform/task-start.js';
import { childComputer, childPriceBy, inheritedAgent, subTaskParams } from '../platform/agent-params.js';
import { subTaskAttachments } from '../platform/prompt-files.js';
import { allows, attenuate, CHILD_TASK_CEILING, IRREVERSIBLE_CAPABILITIES, withoutCapabilities } from '../platform/capabilities.js';
import { Provider, Message, TaskInput, TaskView, AgentRole, remotePolicyOf, type Repository, type TaskPullRequest,
  type GitHubMergeAuthorization, type GithubLandingParticipant, type LandingAuthority, type UpstreamProposal, type SubTaskRequest, type SubTaskResponse, type TaskRecord, type WorldHandleRef, type AdoptedRepositories, type KeptWorkspace, type FileRef, type ImageRef } from '../domain/types.js';
import { newId } from '../util/id.js';
import { SIG_AGENT_TURN_STATE } from '../workflows/names.js';
import { destroyWorldServices } from '../world/services.js';
import { sameRepository } from '../world/repository-identity.js';
import { STORAGE_POLICY } from '../world/managed-storage.js';
import { forkFilesFor, sourceConversation } from '../world/fork-files.js';
import { resetForkCommits, forkDevelopmentSources, forkRecordedAuthority, type ForkWorldSource } from '../world/fork.js';
import { REPOSITORY_BRANCHES_RESOLVED_PARAM, TARGET_CHOSEN_PARAM, normalizeRepoBranches, planRepositoryBranches, repoBranchesFor } from '../platform/branch-defaults.js';

/** A sub-task's task param: the versions of its parent's writable resources it starts from. */
const PARENT_RESOURCES_PARAM = '_parentResources';
import { syncLocalTarget, type LocalTargetSyncResult } from '../world/target-sync.js';
import { ensureTaskBranchAncestry } from '../world/task-branch.js';
import { activateProjectRuntime, selectProjectEnvironment } from '../world/project-runtime.js';
import {
  AGENT_QUEUE_WORKFLOW,
  SIG_CANCEL_AGENT,
  SIG_LEASE_AGENT,
  SIG_RELEASE_AGENT,
  SIG_SET_AGENT_CAPACITY,
  UPD_WAIT_AGENT,
  agentQueueId,
} from '../coordinators/names.js';
import { lifecycleReplacementKey, lifecycleReplacementMatches } from '../platform/lifecycle-replacement.js';
import { BRAND } from '../domain/brand.js';
import { ERROR_EVENT_TYPE, errorFingerprint, reportError, taskFailure } from '../platform/error-reports.js';
import { isCapacityEscalation, isComputerChoiceEscalation, isDelegationWithdrawal, isOutOfDiskEscalation, isProviderOutageEscalation } from '../domain/escalation.js';
import { onceEnvNotice, screenEnvironment, skippedEnvNotice, type SkippedEnv } from '../util/work-env.js';
import { FORK_BRIEFED_TITLES, HANDED_BOUND_TITLES, SESSION_RENEWED_TITLES, boundHanded, clampBriefing, forkBriefingText, handedBriefingText, type HandedBoundReason, keepsNotes, longRunningOn, notesAgent, rolloverReason, type ForkBriefReason } from '../domain/long-running.js';
import { contextBudget, type ContextBudget } from '../domain/context-budget.js';
import { HANDED_BRIEFING_CHARS } from '../domain/long-running.js';
import { modelWindowTokens } from '../agent/model-prices.js';
import { imagesAsFiles, spillLongMessages } from '../agent/files.js';
import { NOTES_MARKER, addCost, addUsage, briefingFor, longRunningToldKey, notesNoticeKey, sessionModeNote, notesPinFor, pinNotes, pinnedNotes, planLongRunningTurn, readMeter, recordMeter, statusText } from './long-running.js';
import { deviceWaitDetail } from '../domain/person-devices.js';
import { askDismissalsKey, readAskDismissals, waitSignature } from '../domain/task-asks.js';

/** How often staging records its progress as a task event. */
const STAGING_PROGRESS_EVERY_MS = 5_000;

/** A retried turn's processes did not survive it; agents otherwise assume they did. */
const INTERRUPTED_COMMANDS = 'Commands that were running in it, including run_in_background shells, were stopped: '
  + 'check whether they finished before relying on their results. Jobs from start_job kept running.';
// The interrupted attempt's session holds the agent's answer, but no one has
// read it: told only to "restate the final result", an agent cut off by a deploy
// replied "Nothing to recover" to a person still waiting for it (exten-epi#5).
const INTERRUPTED_REPLY = 'Your final response from it was never posted: a reply is posted only when the turn ends. '
  + 'Continue from where you left off, then give your full final response, even if you had already written it; '
  + 'do not mention the interruption unless it changes the result.';

// Old executions without a recorded grant retain the normal developer workflow
// surface (but no administration). New tasks always carry a creator-attenuated
// stored grant, so this compatibility path disappears as legacy runs finish.
const DEFAULT_GRANT = [
  'project:read', 'task:*', 'queue:read', 'workflow:read', 'profile:read',
  'credential:read', 'skill:write', 'resolve-decision', 'confirm-decision', 'merge-into:*',
  'github:actions:read',
];


/** GitHub's 404 to a person who cannot see a repository, as what they can do
 * about it. Retrying cannot help until someone changes access on GitHub. */
function repositoryAccessFailure(actor: GithubPrActor, slug: string, askedAdmins: string[] = []): ApplicationFailure {
  const asked = askedAdmins.length > 1 ? `${askedAdmins.slice(0, -1).join(', ')} or ${askedAdmins.at(-1)}` : askedAdmins[0];
  return ApplicationFailure.create({
    message: actor.invitationUrl
      ? `${actor.login} was invited to ${slug} but hasn't accepted yet. Accept at ${actor.invitationUrl}, then Retry.`
      : asked
      ? `GitHub account ${actor.login} can't see ${slug}. Asked ${asked} to give ${actor.login} access; the task continues once they approve.`
      : `GitHub account ${actor.login} can't see ${slug}. Ask an admin of ${slug} to add ${actor.login} as a collaborator, then Retry.`,
    type: 'github-repository-access',
    nonRetryable: true,
  });
}

/** A provider that cannot start or reach a world right now (an outage, a
 * full account limit) is infrastructure wherever resource work meets it:
 * the workflow waits for a machine instead of asking a person at once
 * (pramana#79: a full Hetzner IP limit escalated a publication). */
function providerUnavailable(error: unknown): unknown {
  // Another operation on the same machine (a wake, a park, a large scan) outlasted the wait: it clears by itself.
  if (error instanceof WorldBusy) return ApplicationFailure.create({ message: error.message, type: 'world-infra', nonRetryable: false, cause: error });
  if (!(error instanceof ProviderOutage)) return error;
  return capacityFailure(error) ?? ApplicationFailure.create({ message: error.message, type: 'world-infra', nonRetryable: false, cause: error });
}

/** A provider account's limit that is full (ProviderCapacityFull, anywhere in
 * the cause chain) as `world-capacity`: only other tasks' machines stopping
 * frees it, so the workflow waits for room on its own schedule, for hours,
 * instead of the activity retrying at once and then a person being asked
 * after twenty minutes (failures.ts CAPACITY_WAIT_LIMIT_MS). */
/** A refusal a task waits out (a full provider, every machine in use), not one a person must fix (credit spent). */
function waitsForRoom(error: unknown): boolean {
  const room = capacityCause(error);
  return Boolean(room) && room!.name !== 'ComputeCreditExhausted';
}

/** A refused wake that will move: its refusal, saying where to (the wait's
 * one line, web/app.js machineWhy: "Hetzner at its CPU limit · moving to Google Cloud"). */
function movingTo(error: unknown, provider: string): unknown {
  const full = capacityCause(error) as ProviderCapacityFull | undefined;
  if (!full) return error;
  return new ProviderCapacityFull(`${full.message.trim()} Moving to ${providerLabel(provider)}.`, { cause: error, ...(full.limit ? { limit: full.limit } : {}) });
}

function capacityFailure(error: unknown): ApplicationFailure | undefined {
  for (let cause = error, depth = 0; cause && depth < 8; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof ProviderCapacityFull || (cause as { name?: string }).name === 'ProviderCapacityFull') {
      const message = (cause as Error).message;
      // A runner lease still queued at its activity's deadline (machine-wait.ts):
      // the activity tries again at once, keeping its place, before its
      // workflow waits for a machine on its own schedule.
      const queued = cause instanceof MachineQueued;
      return ApplicationFailure.create({ message, type: 'world-capacity', nonRetryable: !queued, cause: cause instanceof Error ? cause : undefined });
    }
  }
  return undefined;
}

/** A computer that can never serve its world (ComputerUnfit, anywhere in the
 * cause chain: too small a disk for the project's data) as `computer-unfit`:
 * retrying on it only repeats the failure, so it stops at once for a person to
 * choose another computer, and is not reported as tavya's error
 * (domain/escalation.ts isComputerChoiceEscalation). */
function unfitFailure(error: unknown): ApplicationFailure | undefined {
  for (let cause = error, depth = 0; cause && depth < 8; cause = (cause as { cause?: unknown }).cause, depth++)
    if (cause instanceof ComputerUnfit || (cause as { name?: string }).name === 'ComputerUnfit')
      return ApplicationFailure.create({ message: (cause as Error).message, type: 'computer-unfit', nonRetryable: true,
        cause: cause instanceof Error ? cause : undefined });
  return undefined;
}

/** tavya's own database out of reach or overloaded while the turn recorded
 * what it did: infrastructure the retry rides out (it resumes the session),
 * never the model provider's outage, which its 503 looked like (2026-12-09:
 * turns "provider unavailable" after a PostgreSQL restart). */
function tavyaDatabaseOutage(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 8; cause = (cause as { cause?: unknown }).cause, depth++)
    if (cause instanceof DatabaseUnavailableError || cause instanceof DatabaseCapacityError || cause instanceof DatabaseQueueTimeoutError)
      return true;
  return false;
}

/**
 * Tag a thrown turn error for Temporal's retry policy (the `turns` proxy in the
 * workflows) — see src/workflows/failures.ts for the taxonomy. Original
 * messages are preserved verbatim for display, while provider failure metadata
 * rides in ApplicationFailure.details for account rotation and auto-resolve.
 */
function classifyTurnError(err: unknown, provider?: Provider, sandbox?: { diagnosis?: WorldDiagnosis }): Error {
  const full = capacityFailure(err);
  if (full) return full;
  const msg = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? err : undefined;
  // Admission happens before a provider process exists. Temporal coordinator
  // backpressure/outages therefore cannot be an agent error and must retain
  // their retryable infrastructure classification through this outer boundary.
  if (err instanceof AdmissionBackpressureError || err instanceof AgentAdmissionInfrastructureError
    || err instanceof AgentResourcesUnavailableError || err instanceof AgentChannelLost || err instanceof RemoteAgentCliUnavailable
    || err instanceof AgentToolsUnavailable || err instanceof ProcessAnchorUnavailable || tavyaDatabaseOutage(err)) {
    return ApplicationFailure.create({ message: msg, type: 'agent-infra', nonRetryable: false, cause });
  }
  // The model kept answering without doing anything (no-progress.ts): a person
  // decides, with Retry continuing the session; no Resolve turn, no blind retry.
  if (err instanceof AgentMadeNoProgress) return ApplicationFailure.create({ message: msg, type: 'agent-stalled', nonRetryable: true, cause,
    ...(err instanceof ProviderKeepsFailing ? { details: [{ stuck: err.trace }] } : {}) });
  if (err instanceof ProviderPolicyFailure || isProviderPolicyRejection(err)) {
    const failure = err instanceof ProviderPolicyFailure ? err : new ProviderPolicyFailure(err, provider);
    return ApplicationFailure.create({
      message: failure.message, type: 'agent-policy', nonRetryable: true, cause: failure,
      details: [failure.diagnostic],
    });
  }
  const { classification: cls, metadata } = classifyProviderTurnError(err, provider);
  if (cls.limited) {
    return ApplicationFailure.create({
      message: msg,
      type: 'agent-limit',
      nonRetryable: true,
      cause,
      ...(metadata ? { details: [metadata] } : {}),
    });
  }
  // Not the agent's mistake and not transient: the provider refuses the session
  // itself. The workflow restarts the stage on a fresh session (agent-context).
  if (isUnsendableSession(msg)) return ApplicationFailure.create({ message: msg, type: 'agent-context', nonRetryable: true, cause });
  // A remote sandbox's own metrics outrank any reading of the error text: a
  // frozen sandbox fails with whatever the next provider call happens to say
  // (tasks 348/349: an exit "-1", "Sandbox is probably not running anymore").
  const stop = agentStopSignal(msg);
  if (sandbox?.diagnosis) {
    const { summary, memoryExhausted } = sandbox.diagnosis;
    return ApplicationFailure.create({ type: 'agent-infra', nonRetryable: false, cause,
      message: `${stop ? stopSignalMessage(stop, msg) : msg} — ${summary}${memoryExhausted ? '; a command in the sandbox likely used more memory than it has.' : '.'}` });
  }
  // Stopped by a signal nobody chose for this turn (#1079: another agent's
  // launcher in the same world): infrastructure, never a person's to fix.
  if (stop) return ApplicationFailure.create({ message: stopSignalMessage(stop, msg), type: 'agent-infra', nonRetryable: false, cause });
  // The control plane's memory says nothing about a kill inside a sandbox.
  if (sandbox && isResourceKill(msg)) return ApplicationFailure.create({ message: msg, type: 'agent-infra', nonRetryable: false, cause });
  // A signal-9/SIGKILL agent death is environmental, not a code bug (karmax#4):
  // classify it as retryable 'agent-infra' with an ACTIONABLE message — the raw
  // "terminated by signal SIGKILL" tells an operator nothing. Temporal re-runs the
  // turn and the retry re-enters the host-admission gate (acquireAgentSlot) and
  // resumes the interrupted session. isResourceKill is the shared predicate
  // (src/agent/limits.ts) the software-dev auto-resolve task reuses.
  if (isResourceKill(msg)) return ApplicationFailure.create({ message: signalKillMessage(msg), type: 'agent-infra', nonRetryable: false, cause });
  // The model provider was unavailable (a 5xx, overloaded, a dropped provider
  // stream, a request left silent through its retry: task #1243): the harness
  // has already retried the request, so the activity does not retry it at
  // once; the workflow waits it out and continues the session
  // (failures.ts PROVIDER_WAIT_MS), and asks a person only after that.
  const outage = modelProviderUnavailable(err);
  if (outage !== undefined) return providerOutageFailure(msg, outage, cause, providerTraceOf(err));
  if (isTransportError(err)) return ApplicationFailure.create({ message: msg, type: 'agent-infra', nonRetryable: false, cause });
  return ApplicationFailure.create({ message: msg, type: 'agent-error', nonRetryable: true, cause });
}

/** A turn stopped mid-run whose session the workflow's next turn of the same
 * agent continues (out of compute credit, or its model provider unavailable).
 * kv `turn-stopped:<task>:<agent>`; `compute-stopped:` before task #1250. */
interface StoppedTurn {
  role: string;
  session: string;
  /** The session the stopped turn started from: a turn from another one is not its continuation. */
  baseSession: string | null;
  journalKey?: string;
  /** How many of the conversation's messages the stopped turn had read. */
  seen: number;
  at: number;
  /** `no-progress`: the no-progress guard stopped it (agent/no-progress.ts) and a person's Retry continues it. */
  reason?: 'compute' | 'provider' | 'no-progress';
  detail?: string;
  /** The config home of the login the stopped turn ran on, which holds its
   * session ('(profile)' for none): the continuation may be leased another. */
  home?: string;
  /** The conversation's size (tokens) when its model provider failed it, the
   * steps that finished in the stopped turn, and its model (so-arena#6): a
   * continuation with none finished, on the same model, is at the size the
   * provider fails (TurnInput.stuckContext). */
  context?: number;
  finished?: number;
  model?: string;
}
const stoppedTurnKey = (taskId: string, speaker: string) => `turn-stopped:${taskId}:${speaker}`;

/** A turn its model provider failed temporarily: infrastructure, waited out by
 * the workflow rather than retried at once (`providerOutage` in failures.ts). */
function providerOutageFailure(message: string, reason: string, cause?: Error, trace?: ProviderTrace): ApplicationFailure {
  return ApplicationFailure.create({ message, type: 'agent-infra', nonRetryable: true, cause,
    details: [{ outage: 'provider', reason, ...(trace ? { trace } : {}) }] });
}

/** A classified turn failure's provider outage (providerOutageFailure): its reason, else undefined. */
function providerOutageReason(failure: unknown): string | undefined {
  if (!(failure instanceof ApplicationFailure) || failure.type !== 'agent-infra') return undefined;
  const detail = failure.details?.[0] as { outage?: string; reason?: string } | undefined;
  return detail?.outage === 'provider' ? detail.reason ?? '' : undefined;
}

/** The machine a world runs on, as holds price it: what the provider made
 * (VM worlds), else what its Computer asked for. */
function worldShape(handle: WorldHandle): { cpu?: number; memoryMb?: number; diskGb?: number } | undefined {
  return worldMachine(handle.meta);
}

function parseInterruption(value: string | undefined): WorldDiagnosis | undefined {
  try { const parsed = value ? JSON.parse(value) : undefined; return typeof parsed?.summary === 'string' ? parsed : undefined; }
  catch { return undefined; }
}

class AgentAdmissionInfrastructureError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`agent-slot admission failed: ${detail}`, { cause: cause instanceof Error ? cause : undefined });
    this.name = 'AgentAdmissionInfrastructureError';
  }
}

/**
 * Turn an opaque SIGKILL into an operator-actionable line — WITHOUT asserting a
 * cause the evidence doesn't support. A signal-9 agent death has very different
 * senders on this single-host deployment, and the message must not name one when
 * another is true (karmax#4 diagnosis, 2026-07: the observed kills were karmax's
 * OWN reapOrphans() sweep after a tsx-watch reload — journalctl -k and
 * systemd-oomd logged zero kills — NOT the kernel OOM killer; 2026-07-12: a
 * dogfooding karmax booted from a task world swept prod's LIVE agents — since
 * fixed, reapOrphans now skips records whose owner process is alive). So branch
 * on LIVE host memory:
 *   - memory genuinely tight → likely the OS OOM killer; the operator should
 *     reduce concurrency / free RAM (and the gated retry waits for RAM to recover).
 *   - memory healthy → NOT OOM; most likely a karmax restart/reload/redeploy
 *     tearing down in-flight turns (orphan-sweep or shutdown escalation,
 *     src/agent/custody.ts) or an external kill. The retry admits immediately
 *     and resumes the session.
 * Either way the raw signal string is appended (truncated) for diagnostics.
 */
const pexec = promisify(execFile);
const MAX_SUPERSEDED_CI_POLLS = 20;
const CANCELLED_RUN_RECONCILIATIONS = 2;
/** How far back other branches' failures count as the same failure seen elsewhere. */
const ELSEWHERE_WINDOW_MS = 24 * 60 * 60_000;
/** Triage of completed run attempts (immutable), shared by every landing look in this worker. */
const triagedRuns = new Map<string, FailedJob[]>();

/** What a person reads about an agent stopped by a signal from outside its
 * turn (agentStopSignal): what happened, that it resumes by itself, and what
 * to do if it does not, rather than the bare "exited with code 143". */
function stopSignalMessage(signal: NodeJS.Signals, raw: string): string {
  return `The agent's process was stopped by ${signal} from outside its turn (neither tavya nor a person stopped it); `
    + `its session resumes by itself. If this keeps happening, report it. [${raw.slice(0, 200)}]`;
}

/** What the resumed attempt is told about such a stop: it may have been its own command. */
function stopSignalInterruption(signal: NodeJS.Signals): string {
  return `your process was stopped by ${signal} from outside (not by tavya or a person); `
    + 'if a command of yours signals processes by name or group (pkill, killall, kill 0), it may have stopped you';
}

function signalKillMessage(raw: string): string {
  const h = hostStats();
  const mem = `${h.freeMemMb}MB free of ${h.totalMemMb}MB (${h.usedMemPct}% used, load ${h.loadPerCore}/core)`;
  const diagnosis = hostMemoryTight()
    ? `host out of memory — the agent was likely killed by the OS OOM killer (${mem}). ` +
      `Reduce Concurrent agent turns under Installation → Host capacity (or raise KARMAX_AGENT_MIN_FREE_MB), or free RAM.`
    : `host memory is healthy (${mem}), so this is NOT an OOM kill — most likely a ${BRAND} ` +
      `restart/reload/redeploy tearing down in-flight turns (orphan-sweep or shutdown escalation) or an external kill.`;
  return `agent turn interrupted by SIGKILL: ${diagnosis} Retrying with session resume. [signal: ${raw.slice(0, 200)}]`;
}

export interface CoreActivityDeps {
  workflowBundle?: () => WorkflowBundle;
  store: Store;
  worlds: WorldRegistry;
  adapters: Map<Provider, AgentAdapter>;
  profiles: ProfileResolver;
  client?: Client;
  taskQueue?: string;
  bus?: KarmaxBus;
  globalInstructions?: string;
  tokens?: TokenAuthority;
  authorization?: AuthorizationService;
  broker?: CredentialBroker;
  githubApp?: import('../integrations/github-app.js').GitHubAppService;
  /** GitHub REST endpoint/transport override for pull-request operations (tests). */
  githubPr?: GithubPrApiOptions;
  checkpoints?: import('../world/checkpoint.js').WorldCheckpointService;
  runners?: import('../world/runners.js').RunnerPoolService;
  payments?: PaymentProvider;
  paymentRegistry?: PaymentRegistry;
  configHomes?: import('../autonomy/config-homes.js').ConfigHomeManager;
  resources?: import('../world/resources.js').ProjectResourceService;
  /** Where the subscription-login turns of tasks without a computer run their
   * CLI (src/agent/login-sandbox.ts); by default on `providerConnections`. */
  loginSandboxes?: LoginSandboxes;
  /** Each project's ready image, which a new world may start from (wiki features/ready-images). */
  readyImages?: import('../world/ready-images.js').ReadyImages;
  /** The organization's provider accounts, which judge a sub-task's Computer. */
  providerConnections?: import('../platform/agent-params.js').ComputerChecks & Partial<RouterConnections>
    & { funding?(organizationId: string | undefined, provider: string): Promise<'managed' | 'own' | undefined> };
  objects?: ObjectStore;
  /** Agent conversation records moved to the object store, fetched back before use. */
  histories?: import('../agent/history-archive.js').HistoryArchive;
  contentDir?: string;
  /** Snapshot of whether this console is running on the user's own machine. */
  hostLocal?: boolean;
  /** Host-side usage reading of a leased login, which decides whether a limit a
   * sandbox reported may park it (defaults to the native usage probes; tests). */
  probeUsage?: (login: { provider: Provider; configHome: string }) => Promise<UsageResult | undefined>;
  /** The host's own request with a leased login, asked when a sandbox says the
   * provider refused it (defaults to `probeClaudeAccess`; none for Codex; tests). */
  probeAccess?: (login: { provider: Provider; configHome: string }) => Promise<LoginAccess | undefined>;
}

/** What the PR stage puts on the pull request it opens for the task. */
export interface OpenPrDetails {
  title?: string;
  /** The task's review summary: an agent's `signal_completion` summary, or
   *  the count of changed files buildReview writes when there is none. */
  summary?: string;
  /** The main agent's newest reply, written for the task's own conversation:
   *  published only where the conversation's readers are (a private repository). */
  report?: string;
  /** What the agent wrote for the pull request itself (open_pr's `description`):
   *  published wherever the pull request is. */
  description?: string;
  /** How many files the task changed, for the line a pull request says without any of these. */
  changedFileCount?: number;
}

/** Who can read a pull request: the people of a private repository, or anyone. */
export type PullRequestReaders = 'private' | 'public';

/**
 * What a pull request says (wiki features/pr-descriptions). Text reaches a
 * pull request only where its author wrote it for: the agent's `description`
 * anywhere; its report, written for the task's private conversation, only in
 * a private repository. Otherwise the count of changed files.
 */
export function pullRequestText(details: OpenPrDetails, readers: PullRequestReaders): string {
  const description = details.description?.trim();
  if (description) return description;
  const summary = details.summary?.trim();
  if (readers === 'private') {
    const report = details.report?.trim();
    if (report) return report;
    if (summary && !isGitDerivedReviewSummary(summary)) return summary;
  }
  if (summary && isGitDerivedReviewSummary(summary)) return summary;
  return details.changedFileCount !== undefined ? gitDerivedReviewSummary(details.changedFileCount)
    : '_No description was written for this pull request._';
}

/** The provenance beneath the description that correlates the pull request
 *  back to the karmax task (also what the webhook dispatcher's branch matching
 *  relies on being true). */
function prFooter(handle: WorldHandle, num?: number, repoName?: string, requestedBy?: string): string {
  const task = num != null ? `${BRAND} task #${num} (\`${handleTaskId(handle)}\`)` : `${BRAND} task \`${handleTaskId(handle)}\``;
  // Opened as the App for someone with no GitHub account: never silently.
  const requester = requestedBy
    ? `Requested in ${BRAND} by ${requestedBy.replace(/\s+/g, ' ').slice(0, 200)}, who has no GitHub account linked; `
      + `the ${BRAND} GitHub App opened this pull request for them.\n\n`
    : '';
  return `${requester}---\n${task} · branch \`${handle.branch}\`${repoName ? ` · repo \`${repoName}\`` : ''}`;
}

/** Why a fork of a private repository cannot be worked on yet, and the two ways
 * to fix it. */
export function privateUpstreamGuidance(fork: Repository): string {
  const upstream = `${fork.upstream!.owner}/${fork.upstream!.name}`;
  return `${upstream} is private. GitHub shows a private repository to the ${BRAND} GitHub App only where the App is installed, `
    + `so ${BRAND} cannot open or follow a pull request there from your fork ${fork.owner}/${fork.name}. Either ask an owner of `
    + `${fork.upstream!.owner} to install the ${BRAND} GitHub App on ${upstream} and attach ${upstream} itself, or save a GitHub `
    + `token with the repo scope on your profile (GitHub → Token), then retry.`;
}

/** A proposal to someone else's repository carries only what its maintainers
 * need: the change's description, without this deployment's task references.
 * Its maintainers are not the task's conversation, so only what the agent wrote
 * for the pull request reaches them; else the commits describe the change, as
 * GitHub's own fork PRs do. */
function upstreamPrText(details: OpenPrDetails, title: string, commits: string[] = []): string {
  const fromCommits = commits.length === 1 ? commits[0]
    : commits.length > 1 ? commits.map((message) => `- ${message.split('\n')[0]}`).join('\n') : '';
  return details.description?.trim() || fromCommits || title;
}


function upstreamRef(repo: string, slug: string, headRepository: string, pr: GithubPullRequest): TaskPullRequest {
  return {
    repo, slug, number: pr.number, url: pr.url, state: pr.state, merged: pr.merged, headRepository,
    ...(pr.headSha ? { headSha: pr.headSha } : {}),
    ...(pr.nodeId ? { nodeId: pr.nodeId } : {}),
  };
}

export interface CreateWorldArgs {
  taskId: string;
  projectId?: string;
  repo?: string;
  /** Source repos for a multi-repo world; takes precedence over `repo`. */
  repos?: string[];
  base: string;
  target?: string;
  branch?: string;
  resetBranch?: boolean;
  copyGlobs?: string[];
  /** Multi-PR task: nest the checkouts so branches added later have somewhere
   *  to live inside the world boundary (SPEC §11.1). */
  multiPr?: boolean;
  kind: WorldKind;
  /** The project's git profile selection (wiki plans/PLAN-git-config §3); the activity
   *  resolves it (project → global default) and materializes identity/signing. */
  gitProfile?: string;
}

/** Consecutive interrupted waits before admission gives up as an outage. */
const QUEUE_RUN_INTERRUPTIONS = 5;

/** The timeline item a turn's reply links to: its last, with every item it joins (src/agent/turn-answer.ts). */
function answerActivity(last: NonNullable<Message['sourceActivity']>, ids: string[] | undefined): NonNullable<Message['sourceActivity']> {
  if (!ids?.length) return last;
  return { ...last, id: ids.at(-1)!, ...(ids.length > 1 ? { parts: ids } : {}) };
}

/** The queue's workflow task or run ended under this Update rather than
 * answering it: a rotation's task failed because a signal arrived meanwhile
 * (the server then aborts the Updates it carried with FAILED_PRECONDITION), or
 * the run closed. Its state rolled back or rode along, so asking again keeps
 * this turn's place. */
function queueRunInterrupted(error: unknown): boolean {
  if (error instanceof WorkflowUpdateFailedError) return true;
  const FAILED_PRECONDITION = 9;
  return error instanceof ServiceError && isGrpcServiceError(error.cause) && error.cause.code === FAILED_PRECONDITION;
}

export async function acquireWorkflowAgentSlot(args: {
  client: Client;
  taskQueue: string;
  store: Store;
  taskId: string;
  turnId: string;
  role: string;
  provider?: string;
  title?: string;
  projectId?: string;
  heartbeat?: () => void;
  signal?: AbortSignal;
}): Promise<() => Promise<void>> {
  const saved = Number((await args.store.getSettings('global', 'agent-queue'))?.capacity);
  const capacity = Number.isFinite(saved) && saved > 0
    ? Math.floor(saved)
    : 3;
  const id = agentQueueId();
  await args.client.workflow.signalWithStart(AGENT_QUEUE_WORKFLOW, {
    workflowId: id,
    taskQueue: args.taskQueue,
    args: [{ capacity }],
    signal: SIG_LEASE_AGENT,
    signalArgs: [{ taskId: args.taskId, turnId: args.turnId, role: args.role, provider: args.provider, title: args.title, projectId: args.projectId }],
  });
  await args.client.workflow.getHandle(id).signal(SIG_SET_AGENT_CAPACITY, { capacity });
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  try {
    if (args.signal?.aborted)
      throw args.signal.reason instanceof Error ? args.signal.reason : new Error('agent queue wait cancelled');
    // Keep the long-running activity lease alive while a durable Workflow Update
    // (one per run of the queue) waits for promotion. This creates O(waiters), not O(waiters × time),
    // Temporal requests and cannot fill the consistent-query buffer.
    heartbeatTimer = setInterval(() => {
      try { args.heartbeat?.(); } catch { /* activity cancellation is handled below */ }
    }, 10_000);
    heartbeatTimer.unref?.();
    const item = {
      taskId: args.taskId,
      turnId: args.turnId,
      role: args.role,
      provider: args.provider,
      title: args.title,
      projectId: args.projectId,
    };
    // `null`: the queue answered before continuing as new. The item rode along
    // in its state, so asking the next run again keeps this turn's place.
    const admission = (async () => {
      for (let interrupted = 0; ;) {
        let granted: boolean | null;
        try {
          granted = await args.client.workflow.getHandle(id).executeUpdate(UPD_WAIT_AGENT, { args: [item] }) as boolean | null;
        } catch (error) {
          if (!queueRunInterrupted(error) || ++interrupted > QUEUE_RUN_INTERRUPTIONS) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
          granted = null;
        }
        if (granted !== null) return granted;
        if (args.signal?.aborted) return false;
      }
    })();
    let removeAbortListener = () => {};
    const granted = await (args.signal
      ? Promise.race([
          Promise.resolve(admission),
          new Promise<never>((_, reject) => {
            const abort = () => reject(args.signal!.reason instanceof Error
              ? args.signal!.reason
              : new Error('agent queue wait cancelled'));
            args.signal!.addEventListener('abort', abort, { once: true });
            removeAbortListener = () => args.signal!.removeEventListener('abort', abort);
          }),
        ]).finally(() => removeAbortListener())
      : Promise.resolve(admission));
    if (!granted) throw new Error('agent queue lease was cancelled before admission');
  } catch (e) {
    await args.client.workflow.getHandle(id).signal(SIG_CANCEL_AGENT, { taskId: args.taskId, turnId: args.turnId }).catch(() => undefined);
    if (args.signal?.aborted) throw e;
    throw new AgentAdmissionInfrastructureError(e);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await args.client.workflow.getHandle(id).signal(SIG_RELEASE_AGENT, { taskId: args.taskId, turnId: args.turnId }).catch(() => undefined);
  };
}

/** A page of a continued run's transcripts: far below the 2 MB payload limit
 * (one message may exceed it only if it already entered history by value). */
const CONVERSATION_PAGE_BYTES = 512 * 1024;

export interface RunAgentTurnArgs {
  taskId: string;
  role: AgentRole;
  /** The agent taking this turn in a shared multi-agent conversation
   * (software-dev ≥1.27: `do`, `responder`, `confirm`, `agent-3`…). When set,
   * `messages` is the whole conversation and is delivered as this agent reads
   * it (participants.ts `conversationFor`). Its own authority
   * (`params._agentAuthorization[participant]`), cards and budget apply; absent,
   * the role's own agent. Historical executions keep per-role transcripts. */
  participant?: string;
  worldHandle: WorldHandle;
  messages: Message[];
  /** `messages` continue this acknowledged conversation snapshot, so a turn's
   * input costs its new messages rather than the whole transcript (WF-4). */
  messagesBase?: TurnConversationBase;
  session?: string;
  /** How many leading `messages` the resumed `session` already holds — forwarded to
   *  the adapter so a resumed turn sends only the delta, not the whole transcript. */
  deliveredMessages?: number;
  task: TaskInput;
  bindings?: Record<string, string>;
  explicitProfileId?: string;
  /** Config home leased by the account coordinator for this turn (SPEC §6.2). */
  accountConfigHome?: string;
  /** Kind of credential leased; distinguishes an environment key/ambient login. */
  accountCredentialKind?: 'login' | 'ambient' | 'key';
  /** Model/API provider of the exact credential leased by the coordinator. */
  accountCredentialProvider?: string;
  /** Broker API-key handle leased by the coordinator for this turn (a `key:handle:*`
   * credential); resolved JIT and overrides the auth. Env keys carry no handle —
   * they fall through to the adapter's env credential. */
  accountApiKeyHandle?: string;
  /** Workflow-generated id used to correlate live admission/running signals. */
  agentTurnId?: string;
  /** Current workflow versions acquire/release the durable queue lease themselves. */
  agentSlotGranted?: boolean;
  /** Current workflow versions own admission, including the remote-rail exemption. */
  agentAdmissionManaged?: boolean;
  /** The failure that made the workflow replace this role's session with a
   *  fresh one (agent-context): the new session is told why. */
  freshSessionCause?: string;
  /** `session` was made under this other login (its config home): the turn
   *  carries it to the leased one, or starts afresh where it cannot. */
  sessionHome?: string;
  /** Concurrent agents: the called-in agent's own checkout. Its turn runs
   * there (directory, World section of the prompt, `PORT`, `TAVYA_AGENT`);
   * `worldHandle` stays the world's. */
  agentCheckout?: import('../domain/types.js').AgentCheckout;
  /** Concurrent agents: the other agents working in this world as the turn
   * starts, and their trees (read-only to this agent): the task checkout
   * (`do`) and each live Agent N's worktrees. Its prompt lists them. */
  peers?: Array<{ agent: string; label: string; roots: Array<{ name: string; root: string }> }>;
  /** Concurrent agents (part C): its processes carry `TAVYA_AGENT` (the share
   * guard tells agents apart by it) and, where the world gives root, it runs
   * in its own mount namespace with the other agents' trees read only. */
  concurrent?: boolean;
}

export interface PrepareChildArgs {
  parentTaskId: string;
  projectId: string;
  title: string;
  prompt: string;
  base?: string;
  target?: string;
  project: TaskInput['project'];
  profiles?: Record<string, string>;
  resolveAgentEnabled?: boolean;
  /** The parent's world branch — the child's merge cap is scoped to exactly this
   *  (SPEC §8.2). The parent owns this branch, so it may grant merge into it. */
  parentBranch?: string;
  /** The parent's own capability grant; the child's delegation caps are attenuated
   *  by it (a restricted parent can't over-grant). Merge is scoped separately. */
  parentGrant?: string[];
  /** The child's own agent fields from create_sub_task `params` (PL-11),
   *  validated by `subTaskParams` when the tool ran. */
  params?: SubTaskRequest['params'];
  /** software-dev ≥1.30: the child is one pull request of its parent (SPEC
   *  §11.1): it lands a branch from the parent's own world, so nothing of the
   *  parent's (its branch, its data) is seeded for it. */
  pullRequest?: boolean;
  /** A queued draft sub-task: its saved record is prepared (its title, prompt
   *  and agent fields as they are now), instead of a new one created. */
  draftTaskId?: string;
  /** Pictures and files attached to its prompt (create_sub_task's `files`): checked, then its first message carries them. */
  images?: SubTaskRequest['images'];
  files?: SubTaskRequest['files'];
}

/** Side-effecting activities the workflows drive (SPEC §3.1). */
/** Keep an agent's sub-task replies to this task's own children. A reply
 *  becomes a workflow signal (confirm / cancel / comment) to the id the agent
 *  names, and every workflow — any tenant's task, any coordinator — shares one
 *  namespace. No id means "every child awaiting a reply", which the workflow
 *  resolves from its own children. Replay-safe: it only narrows the result. */
export async function ownSubTaskResponses(store: Pick<Store, 'getTask'>, taskId: string,
  responses: SubTaskResponse[] | undefined): Promise<{ kept?: SubTaskResponse[]; refused: string[] }> {
  const kept: SubTaskResponse[] = [];
  const refused: string[] = [];
  for (const response of responses ?? []) {
    const target = response.childTaskId ? await store.getTask(response.childTaskId) : undefined;
    // Its sub-task, or a task waiting for it to review it (ConfirmLayer.live),
    // also while a fork of it reviews.
    if (!response.childTaskId || target?.parentTaskId === taskId || reviewedBy(target?.lastView, taskId)) kept.push(response);
    else refused.push(response.childTaskId);
  }
  return { ...(kept.length ? { kept } : {}), refused };
}

/** Make `head`, a commit of the checkout at `source`, present in the pull
 * request worktree at `root`. They share one repository until the world is
 * restored from a checkpoint, which makes each checkout its own clone: a
 * commit made since is then only the checkout's (pramana#137's pull request
 * failed with "Could not parse object"). A failed fetch leaves the reset that
 * follows to say what is missing. */
/**
 * Put a pull request's worktree on its own branch at `head` (SPEC §11.1). Its
 * branch is what is pushed and what lands, so the branch itself moves, and the
 * worktree is checked out on it: whatever an agent left checked out there (its
 * Reviewer testing a commit detached, another branch) is neither what moves nor
 * what stays. `reset --hard` moved only that HEAD: the pull request was reviewed
 * at the new commit while its branch, and GitHub, stayed at the old one
 * (tavya-error 36c8650d5f6ee058). `-f`: what an agent changed there is discarded,
 * as the reset did.
 */
function placePullRequest(world: World, repo: { root: string; branch: string }, head: string) {
  return world.exec('git', ['checkout', '-q', '-f', '-B', repo.branch, head], { cwd: repo.root });
}

async function commitInto(world: World, root: string, head: string, source: string | undefined): Promise<void> {
  if (!source || source === root) return;
  if ((await world.exec('git', ['cat-file', '-e', `${head}^{commit}`], { cwd: root })).code === 0) return;
  await world.exec('git', ['fetch', '-q', '--no-tags', source, head], { cwd: root });
}

/**
 * Report a task stopped by a failure (wiki features/error-reports), unless it
 * was already stopped on the same error, the failure is the organization's to
 * fix (a credential, a hard limit: its audience is only the admins), a
 * provider account's limit stayed full for its whole wait for a machine
 * (people's to free or raise), its permission to act for a person was
 * withdrawn (a person's doing), its computer cannot reach tavya for the project's data
 * (another computer is theirs to choose), its computer's disk filled (a bigger one is
 * theirs to choose), or the task is itself fixing a reported error
 * (it would report itself in a loop), or its model provider stayed unavailable
 * through every wait (the provider's outage, not tavya's bug).
 */
function reportEscalation(task: { id: string; projectId: string; params: Record<string, unknown>; lastView?: TaskView }, view: TaskView): void {
  const before = task.lastView;
  if (before?.status === 'blocked' && before.error === view.error) return;
  const audience = (view.waitingFor as { audience?: string[] } | undefined)?.audience;
  if (audience?.length === 1 && audience[0] === '@admins') return;
  if (isCapacityEscalation(view.error) || isDelegationWithdrawal(view.error) || isComputerChoiceEscalation(view.error)
    || isProviderOutageEscalation(view.error) || view.outOfDisk || isOutOfDiskEscalation(view.error)) return;
  if ((task.params?.trigger as { type?: string } | undefined)?.type === ERROR_EVENT_TYPE) return;
  // The task says what failed; the activity that failed says where (its stack),
  // which is what tells one bug from another.
  const cause = taskFailure(task.id, String(view.error));
  const error = Object.assign(new Error(String(view.error)), { name: cause?.name && cause.name !== 'Error' ? cause.name : 'Escalation' });
  if (cause) error.stack = cause.stack;
  // Counted by the failure itself, not by how the task worded it afterwards:
  // a provider's refusal is told apart by what the provider said.
  reportError({ kind: 'escalation', error, ...(cause ? { fingerprint: errorFingerprint('escalation', error.name, cause.message, cause.stack) } : {}),
    where: `stage ${view.stage}`, taskId: task.id, projectId: task.projectId,
    detail: { ...(audience ? { audience } : {}), ...(view.waitingFor?.kind ? { waitingFor: view.waitingFor.kind } : {}) } });
}

/** Which of a world's checkouts a pull request is from, so an agent with
 * several knows which branch to repair: ` (checkout "x", branch y)`; empty
 * when the world does not have it (pramana #137: two pull requests on one
 * repository, and the agent repaired the other one's branch). */
export function prCheckoutPhrase(handle: WorldHandle, pr: Pick<TaskPullRequest, 'repo'>): string {
  const checkout = worldRepos(handle).find((candidate) => candidate.name === pr.repo);
  return checkout?.branch ? ` (checkout "${checkout.name}", branch ${checkout.branch})` : '';
}

/** How long a waiting world's park waits for an access that holds the world
 * (a request reading it, an activity still in it) before it gives up and says
 * so (`world.park-deferred`, reason `in-use`, naming the holder), and how
 * often it looks again. Short, and never past the wait's own end (its
 * `until`): the task's workflow awaits this park before its timers run on
 * (publishTaskView), so a long wait here held up a timed pause, a sub-task's
 * news and every other publication of the task. A world still held is the
 * lifecycle sweep's (`MISSED_PARK.idleMs`, src/world/runners.ts), which runs
 * this same park outside the task's workflow once nothing holds it. Before
 * tavya#1599 such a park gave up at once and silently, and nothing parked the
 * world later. */
export const PARK_IN_USE_WAIT = { ms: 60_000, roundMs: 1_000 };
/** A waiting world's park (parkWaitingWorld) heartbeats while it makes
 * progress: each check of its save (every file or chunk read, every step) is
 * progress. With none for this long it stops heartbeating, and Temporal ends
 * the attempt as hung. Its wall-clock bound is only a backstop
 * (src/workflows/view-publication.ts): a save takes as long as the world's
 * files take to read, and a fixed 30 minutes killed every save of a world
 * holding 9.2 GB, so it never parked and kept running for hours, its Free
 * computer refused as busy (tavya-error 9b2585d1a9b1b931). */
export const PARK_STALL_MS = 15 * 60_000;

/** A park the lifecycle sweep started for a wait whose own park missed it
 * (tavya#1599): run by the `parkWaitingTaskWorld` workflow, not the task's. */
export interface SweptPark { idleMs: number }

export function makeCoreActivities(deps: CoreActivityDeps) {
  const { store, worlds, profiles } = deps;
  /** What a running agent turn holds until it ends, however it ends. */
  /** What a turn holds until it ends, each told the turn's failure if it failed. */
  const turnHolds = new AsyncLocalStorage<Array<(failure?: unknown) => void>>();
  const loginSandboxes = deps.loginSandboxes ?? new LoginSandboxes({ store, worlds,
    ...(deps.providerConnections?.list && deps.providerConnections.managedConnections
      ? { connections: deps.providerConnections as RouterConnections } : {}) });
  const isRemote = (kind: WorldKind) => worlds.get(kind).capabilities?.remote === true;
  // Whether an agent turn spends THIS host's memory and load. A cloud world
  // (E2B, Daytona, a VM) runs the turn on its own machine on every rail: Claude,
  // Codex and OpenCode start their harness there, on a login or an API key, and
  // Claude's API-key rail is an HTTP loop in this worker whose tools run in the
  // world. Only a world on this host (a worktree, a container) does. Host
  // admission (slots, free memory, load) applies to exactly those turns
  // (tavya-error 4b4c72ad37e1d771: hosted API-key turns waited on the control
  // plane's memory, then escalated).
  const turnRunsOnHost = (kind: WorldKind) => !isRemote(kind);
  /** What a task landed in its project's repositories, into the file activity log (wiki planned/files-drive D2):
   * each commit's own diff, by the task. Never fails the landing: a log write
   * that fails is reported and the landing stands (stated trade-off). */
  const recordLandings = async (handle: WorldHandle, landings: GitLanding[], local: boolean): Promise<void> => {
    if (!landings.length) return;
    try {
      const task = await store.getTask(handleTaskId(handle));
      if (!task) return;
      const repositories = new Map<string, string>();
      if (local) for (const repo of worldRepos(handle)) if (path.isAbsolute(repo.repo)) repositories.set(repo.name, repo.repo);
      await recordGitLandings({ store, gitCredential: projectRepositoryCredential(store, { hosted: store.hosted, githubApp: deps.githubApp }) },
        { projectId: task.projectId, actor: `task:${task.id}`, via: 'task', landings, localRepositories: repositories });
    } catch (error) {
      console.warn(`[file activity] task ${handleTaskId(handle)}: could not record what landed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** A pull request GitHub merged for the task: the merge commit (`sha`), or the fast-forward from `from`. */
  const landedOnGithub = (handle: WorldHandle, ref: TaskPullRequest, branch: string | undefined, sha: string | undefined, from?: string) =>
    branch && sha ? recordLandings(handle, [{ repository: ref.repo, branch, commit: sha, ...(from ? { from } : {}) }], false) : Promise.resolve();
  /** For a Reviewer choosing between attempts: the other attempts, and how to
   * compare them without leaving its own conversation. */
  const siblingAttemptsContext = async (taskId: string): Promise<string> => {
    const group = await store.attemptGroup(taskId);
    const others = (group?.attempts ?? []).filter((attempt) => attempt.id !== taskId);
    if (!others.length) return '';
    const lines = others.map((attempt) => {
      const view = attempt.lastView;
      return `- ${attempt.num ? `#${attempt.num} ` : ''}${attempt.id}: ${view ? `${view.stage}/${view.status}` : 'not started'}${view?.branch ? `, branch ${view.branch}` : ''}`;
    });
    return `\nThe other attempts:\n${lines.join('\n')}\nCompare them before choosing: get_conversation(task_id) shows an attempt's conversation, and import_task_branch(task_id) fetches its branch so you can diff it against this one.`;
  };
  /** The agent spec a Responder's or Reviewer's turn runs with. A task keeps
   * the routes it was made with; one forking the project's Authorizer (made while
   * it still answered and reviewed, before 2026-12-02), or any task that is
   * gone, runs as the role's default agent — the plain agent its project's
   * routes now are (wiki features/avatars § The judge) — rather than a fork
   * that may no longer act for, or read, what it forks. The main agent's fork
   * is someone's own choice: kept. */
  const routedSpec = async (taskId: string, role: AgentRole, participant: string | undefined, spec: NonNullable<TaskInput['agents']>[string] | undefined) => {
    const from = spec?.resumeFrom?.taskId;
    if (!spec || !from || avatarRoleOf(participant ?? role) === 'do') return spec;
    const source = await store.getTask(from);
    const avatar = source ? await store.getAvatar(source.id) : undefined;
    const lapsed = !source || (!!avatar?.duties && !avatarAllows(avatar, await avatarRoleFor(store, taskId, participant ?? role)));
    if (!lapsed) return spec;
    await record(taskId, 'session.fork-skipped', { from: spec.resumeFrom, role: participant ?? role, reason: source ? 'avatar-duty-off' : 'source-gone' });
    const { resumeFrom: _resumeFrom, ...own } = spec;
    return own as typeof spec;
  };
  const turnProfile = async (task: TaskInput, role: AgentRole, explicitProfileId?: string) => {
    const base = (await profiles.resolve(role, task.profiles, explicitProfileId, task.projectId));
    // An agent that forks an Avatar its task's creator may call acts for it
    // (src/platform/avatars.ts); its instructions are the forked conversation.
    const avatar = (await avatarForRole(store, task, role));
    // A fork that names no model runs on its source's (stored ones made before
    // #1423 named only the harness, and ran on the role's Task default).
    const spec = task.agents?.[role];
    const own = spec?.resumeFrom?.taskId && !spec.model ? inheritForkAgent(spec, await forkSourceRan(store, spec.resumeFrom, role)) : spec;
    return { avatar, profile: applyAgentSpec(base, own) };
  };

  const organizationGitProfilesFor = async (projectId?: string) => new GitProfiles(
    store,
    deps.broker,
    paths().state,
    (projectId ? (await store.getProject(projectId))?.organizationId : undefined) ?? 'org_personal',
  );

  const gitProfilesForScope = (scope: string) => new GitProfiles(store, deps.broker, paths().state, scope);
  /** Refresh the saved browser sessions a task's browser holds into the vault,
   *  and with `release` let go of them (session-holds.ts). Only remote and
   *  container worlds keep their browser between turns, so only they are read. */
  const browserOutlivesTurns = (kind: WorldKind) => kind === 'container' || isRemote(kind);
  const settleSessions = async (taskId: string, world: World | (() => Promise<World | undefined>) | undefined, release: boolean) => {
    try {
      const [{ settleTaskSessions }, { openWorldPage }, { WORLD_CDP_URL }] = await Promise.all([
        import('../autonomy/session-holds.js'), import('../autonomy/world-fill.js'), import('../autonomy/task-browser.js')]);
      await settleTaskSessions({ store, broker: deps.broker, taskId, world, release,
        openPage: (w, domains) => openWorldPage(w, { expectDomains: domains, cdpUrl: WORLD_CDP_URL, anyPage: true }) });
    } catch (error) {
      console.warn(`[vault] saved sessions of ${taskId} not settled: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** Sign-ins people gave this installation's tasks (wiki features/browser-extension § Sign-in handover): what activities do with them. */
  let handoverService: import('../platform/sign-in-handover.js').SignInHandovers | undefined;
  const taskHandovers = () => handoverService ??= new SignInHandovers({ store, broker: deps.broker,
    taskComputer: async () => undefined, computerRunning: async () => false, tell: async () => undefined,
    relayOnline: () => false, organizationEnabled: async () => true });
  /** The task ended: sign-ins given to it alone are deleted with it. */
  const endHandovers = async (taskId: string) => {
    try { await taskHandovers().taskEnded(taskId); }
    catch (error) { console.warn(`[handover] ${taskId}: sign-ins not deleted at task end:`, error instanceof Error ? error.message : error); }
  };
  const activeGithubAccountId = async (userId: string) => typeof deps.githubApp?.activeUserAccountId === 'function'
    ? (await deps.githubApp.activeUserAccountId(userId)) : undefined;

  const taskGithubAccountId = async (taskId: string): Promise<string | undefined> => {
    const seen = new Set<string>();
    let task = (await store.getTask(taskId));
    while (task && !seen.has(task.id)) {
      seen.add(task.id);
      const accountId = task.params?._githubAccountId;
      if (typeof accountId === 'string' && /^\d+$/.test(accountId)) return accountId;
      task = task.parentTaskId ? (await store.getTask(task.parentTaskId)) : undefined;
    }
    return undefined;
  };

  /** Development follows the human creator, never the tenant. Organization Git
   * remains the fallback for system/automation tasks that have no human owner and
   * for historical task-less activity calls used by older workflow histories. */
  const developmentGitBinding = async (taskId: string, projectId?: string, requestedProfile?: string) => {
    const userId = (await store.taskCreatorUserId(taskId));
    if (userId) {
      const scope = userGitScope(userId);
      const profiles = gitProfilesForScope(scope);
      const accountId = (await taskGithubAccountId(taskId)) ?? (await activeGithubAccountId(userId));
      return { scope, profiles, profile: accountId ? (await profiles.githubProfile(accountId)) : (await profiles.resolve(undefined)), userId, accountId };
    }
    const profiles = (await organizationGitProfilesFor(projectId));
    const organizationId = (projectId ? (await store.getProject(projectId))?.organizationId : undefined) ?? 'org_personal';
    const configured = (await profiles.resolve({ gitProfile: requestedProfile }));
    return { scope: organizationId, profiles,
      profile: configured ?? (await profiles.automationIdentity()) ?? (await profiles.saveAutomationIdentity({})) };
  };

  const gitBindingFromHandle = async (handle: WorldHandle, taskId?: string) => {
    const profileName = handle.meta?.gitProfile;
    const scope = handle.meta?.gitProfileScope;
    if (typeof profileName === 'string' && profileName && typeof scope === 'string' && scope) {
      const profiles = gitProfilesForScope(scope);
      return { scope, profiles, profile: (await profiles.get(profileName)) };
    }
    const projectId = typeof handle.meta?.projectId === 'string'
      ? handle.meta.projectId
      : taskId ? (await store.taskProjectIdAsync(taskId)) : undefined;
    return (await developmentGitBinding(taskId ?? handleTaskId(handle), projectId,
      typeof profileName === 'string' ? profileName : undefined));
  };

  /** What a setup's steps are scrubbed with: every secret the task has received, read again before each write. */
  async function setupScrubber(taskId: string) {
    const secrets = new TaskSecrets({ store, broker: deps.broker, cardDetails: paymentCardDetails(store, deps.paymentRegistry) },
      (await secretScope(store, taskId)));
    return () => secrets.refresh();
  }
  async function record(taskId: string, type: string, payload: Record<string, unknown>) {
    const ev = { type, taskId, ts: Date.now(), payload };
    const seq = (await store.appendEvent(ev));
    deps.bus?.emit({ ...ev, seq });
    return seq;
  }
  /** What a failed save needs to stop its machine and grow a full disk (world/save-failure.ts). */
  const saveDeps: SaveFailureDeps = { store, worlds, record,
    release: async (leaseId, provider) => deps.runners?.release(leaseId, provider) };

  /** What a computer on this organization's provider account may be. */
  /** The organization's own account's limits, else (managed compute) the installation's. */
  async function accountLimits(organizationId: string, kind: string) {
    const connection = await store.getWorldProviderConnection(organizationId, kind).catch(() => undefined)
      ?? await store.getWorldProviderConnection(MANAGED_COMPUTE, kind).catch(() => undefined);
    return computerLimits(kind, connection?.measuredLimits, connection?.config.limits);
  }

  /** What Auto may give a computer on `kind`: the caps its account is judged
   * by (WorldProviderConnectionService.limits, which assertFits and "Any"'s
   * router use), or for "Any" each size's most on some reachable account
   * (auto-size.ts). Called as a method: a detached `list` lost its `this`,
   * threw, and left every "Any" task unbounded (#1202's rehearsal). */
  async function autoSizeLimits(organizationId: string, kind: string): Promise<ComputerLimits | undefined> {
    const connections = deps.providerConnections;
    if (connections?.limits) return connections.limits(organizationId, kind);
    return isAnyProvider(kind) ? undefined : accountLimits(organizationId, kind);
  }
  const organizationId0 = (project: { organizationId?: string }) => project.organizationId ?? 'org_personal';

  /** The largest disk the account is known to allow; a documented default is
   * not known, and an agent told it has "the largest" would stop asking. */
  async function knownMaxDiskGb(organizationId: string, kind: string): Promise<number | undefined> {
    const limits = await accountLimits(organizationId, kind);
    return limits.source.diskGb && limits.source.diskGb !== 'default' ? limits.diskGb : undefined;
  }

  /** Measure a cloud world's disk and memory (src/agent/disk-guard.sh), keep
   * its ballast, and remember the reading for the task's usage meter. */
  async function measureWorldDisk(world: World, taskId: string, timeoutMs?: number): Promise<DiskCheck | undefined> {
    const check = await checkWorldDisk(world, timeoutMs).catch(() => undefined);
    if (check) (await store.kvSet(`world-usage:${taskId}`, JSON.stringify(worldUsage(check))).catch(() => undefined));
    if (check) await noteWorldUsage(world.handle, taskId, { check }).catch(() => undefined);
    return check;
  }

  /** Remember what a cloud world used at most (store/world-usage.ts): Auto
   * sizes the project's next tasks from it (wiki features/auto-computers). */
  async function noteWorldUsage(handle: WorldHandle, taskId: string, reading: { check?: DiskCheck; outOfMemory?: boolean; outOfDisk?: boolean }) {
    if (!isRemote(handle.kind)) return;
    const projectId = typeof handle.meta?.projectId === 'string' ? handle.meta.projectId : await store.taskProjectIdAsync(taskId);
    if (!projectId) return;
    const check = reading.check;
    const kb = (value: number | undefined) => value == null ? undefined : value / 1024;
    const usedMemoryKb = check?.memory ? check.memory.totalKb - check.memory.availKb : undefined;
    await recordWorldUsage(store.db, { taskId, generation: handle.generation ?? 1, projectId, provider: handle.kind,
      machine: (handle.meta?.computer as MachineShape | undefined) ?? {}, auto: Boolean(handle.meta?.autoSize),
      memoryMb: kb(Math.max(check?.peak?.memoryKb ?? 0, usedMemoryKb ?? 0) || undefined), diskMb: kb(check?.disk.usedKb),
      ...(check?.peak ? { load: check.peak.load, memoryKills: check.peak.guardKills } : {}),
      ...(reading.outOfMemory ? { outOfMemory: true } : {}), ...(reading.outOfDisk ? { outOfDisk: true } : {}) });
  }

  /** A cloud world whose Auto-sized memory ran out asks for the next size up
   * (auto-size.ts bumpAutoSize); a running Do agent is told to pause so it
   * moves, through the conversation, so people see it too. */
  async function outgrewMemory(handle: WorldHandle, taskId: string, tell: boolean, kills?: number): Promise<void> {
    const project = await store.getProject(String(handle.meta?.projectId ?? (await store.taskProjectIdAsync(taskId)) ?? ''));
    if (!project) return;
    const provider = (await store.effectiveTaskConfig(project, taskId)).worldProvider ?? handle.kind;
    const limits = await autoSizeLimits(organizationId0(project), isAnyProvider(provider) ? provider : handle.kind);
    const change = await bumpAutoSize(store, taskId, handle, limits, kills != null ? { kills } : {});
    if (!change) return;
    (await record(taskId, 'world.auto-sized', { bump: true, from: change.from, to: change.to, reason: change.reason }));
    if (!tell || !deps.client) return;
    const message: Message = { id: `auto-size-${Date.now()}`, role: 'user', ts: Date.now(), text: autoBumpNotice(change, BRAND) };
    await deps.client.workflow.getHandle(taskId).signal('followUp', message, 'do');
    (await record(taskId, 'conversation.message', { role: 'do', message }));
  }

  /**
   * A cloud world whose disk filled gets the disk it needs, without a person
   * (domain/disk-growth.ts; wiki features/computers § Out of disk): measured
   * from what filled it, in one step, on a computer the task may use. A VM's
   * volume grows now, under the stopped turn, which then retries in place
   * ('in-place'); otherwise the task's Computer asks for the size and its
   * world moves at its next park ('move'). 'ask' when nothing it may use is
   * bigger. Said in the conversation, so people see what happened.
   * `requiredGb`: the disk a step that refused to start measured it needs
   * (what is used, plus `incomingBytes` of data it would write:
   * {@link dataNeedsRoom}), in place of the full disk; data counts once, as the
   * project's does. `tell: false` leaves the agent's conversation alone (the
   * step is not its).
   */
  async function outgrewDisk(world: World, taskId: string, organizationId: string, check: DiskCheck | undefined,
    options: { requiredGb?: number; incomingBytes?: number; tell?: boolean; reason?: string } = {}):
    Promise<{ growth: DiskGrowth; fromGb: number; line?: string }> {
    const handle = world.handle;
    const machine = (handle.meta?.machine as MachineShape | undefined) ?? (handle.meta?.computer as MachineShape | undefined);
    const measuredGb = check ? Math.round(check.disk.totalKb / 2 ** 20) : undefined;
    const fromGb = Math.max(machine?.diskGb ?? 0, measuredGb ?? 0);
    const projectId = String(handle.meta?.projectId ?? (await store.taskProjectIdAsync(taskId)) ?? '');
    const project = projectId ? await store.getProject(projectId) : undefined;
    if (!fromGb || !project) return { growth: { kind: 'ask', neededGb: fromGb, maxGb: fromGb }, fromGb };
    const data = await setupDataNeed(store, projectId, {}, { taskId }).catch(() => undefined);
    const neededGb = outgrownDiskGb(Math.max(options.requiredGb ?? 0, measuredGb ?? fromGb), (data?.bytes ?? 0) + (options.incomingBytes ?? 0));
    const config = await store.effectiveTaskConfig(project, taskId).catch(() => undefined);
    const any = isAnyProvider(config?.worldProvider);
    const provider = (() => { try { return worlds.get(handle.kind); } catch { return undefined; } })();
    const inPlace = Boolean(provider?.resize) && !diskGrowsAtStart(handle.kind);
    const accountMaxGb = (await worldAccountLimits(store, handle, organizationId).catch(() => undefined))?.diskGb;
    const anyMaxGb = any ? (await autoSizeLimits(organizationId, ANY_PROVIDER).catch(() => undefined))?.diskGb : undefined;
    let growth = planDiskGrowth({ currentGb: fromGb, neededGb, inPlace, ...(accountMaxGb != null ? { accountMaxGb } : {}),
      any, ...(anyMaxGb != null ? { anyMaxGb } : {}) });
    if (growth.kind === 'ask') return { growth, fromGb };
    const recorded = (handle.meta?.computer as MachineShape | undefined) ?? {};
    if (growth.kind === 'in-place') {
      const target = growth;
      try {
        const result = await provider!.resize!(handle, { ...recorded, diskGb: target.diskGb });
        if (result.disk !== 'grown' && result.machine.diskGb < target.diskGb) throw new Error(`the disk stayed at ${result.machine.diskGb} GB`);
        await store.updateWorldMeta(handle, { computer: { ...recorded, diskGb: target.diskGb }, machine: result.machine });
      } catch (error) {
        // Its account had no room (a Hetzner project's volume space): "Any"
        // moves it to one that does; a named provider is a person's choice.
        const reason = error instanceof Error ? error.message : String(error);
        if (!any) return { growth: { kind: 'ask', neededGb: target.neededGb, maxGb: fromGb }, fromGb, line: reason };
        growth = { kind: 'move', diskGb: target.diskGb, neededGb: target.neededGb };
      }
    }
    // The task's own Computer asks for it, as Bigger disk does: restores, moves
    // and wakes keep it, and the sweep moves a world that does not have it yet.
    const task = await store.getTask(taskId).catch(() => undefined);
    if (task) {
      let own: Record<string, unknown> = {};
      try { own = { ...normalizeComputer(task.params?.computer) }; } catch { own = {}; }
      await store.patchTaskParams(taskId, { computer: { ...own, diskGb: growth.diskGb } });
    }
    const line = diskGrowthLine(growth, fromGb);
    (await record(taskId, growth.kind === 'in-place' ? 'world.resized' : 'world.disk-outgrown', {
      from: { diskGb: fromGb }, to: { diskGb: growth.diskGb }, neededGb: growth.neededGb, inPlace: growth.kind === 'in-place',
      reason: options.reason ?? 'out-of-disk', ...(options.requiredGb ? { requiredGb: options.requiredGb } : {}),
      ...(data ? { dataBytes: data.bytes } : {}) }));
    if (options.tell === false) return { growth, fromGb, line };
    const text = growth.kind === 'in-place'
      ? `[${BRAND} bigger disk] The disk was full. ${line}: every file is where it was, so the turn carries on.`
      : `[${BRAND} bigger disk] The disk was full. ${line}. The task continues by itself once it has moved: tracked files `
        + 'and uncommitted changes come along; Git-ignored files (dependencies, build output) and running processes do not.';
    const message: Message = { id: `disk-grown-${Date.now()}`, role: 'user', ts: Date.now(), text };
    await deps.client?.workflow.getHandle(taskId).signal('followUp', message, 'do').catch(() => undefined);
    (await record(taskId, 'conversation.message', { role: 'do', message }));
    return { growth, fromGb, line };
  }

  /**
   * Data tavya would write into a task's cloud world had no room there
   * (SyncNoRoomError, refused before a byte was written; or a write the disk
   * stopped): the world gets the disk it needs, as a turn's full disk does
   * (outgrewDisk), sized from what the step needs. 'in-place' when it grew
   * where it is: run the step again now. Otherwise a failure the workflow
   * handles without a blind retry, which could only fail again:
   * 'world-disk-outgrown' (it waits while the world moves to a bigger
   * computer, then runs the step again) or 'world-disk-full' (nothing the task
   * may use is bigger: a person, with Bigger disk). tavya-error
   * 17ae45333697ebd9: a publication that could not fit asked a person to Retry.
   */
  /** Remove the scratch folders earlier restores left in the task's world
   * (clearRestoreScratch); whether any went. */
  async function clearDataLeftovers(taskId: string): Promise<boolean> {
    const handle = (await store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!handle) return false;
    const world = await openWorld(handle, taskId).catch(() => undefined);
    const removed = world ? await clearRestoreScratch(world) : [];
    if (removed.length) await record(taskId, 'resource.scratch-cleared', { removed }).catch(() => undefined);
    return removed.length > 0;
  }

  // Their messages say it all, the step's own words first: no cause, whose message
  // the workflow would read instead (innermostMessage).
  async function dataNeedsRoom(taskId: string, error: unknown): Promise<'in-place'> {
    const detail = error instanceof Error ? error.message : String(error);
    const handle = (await store.currentWorld(taskId)) as WorldHandle | undefined;
    if (!handle || !isRemote(handle.kind)) throw ApplicationFailure.create({ type: 'resource-no-room', nonRetryable: true, message: detail });
    const world = await openWorld(handle, taskId);
    const check = await measureWorldDisk(world, taskId, 20_000);
    // What is used now, what the step would write, and the room it must leave.
    const requiredGb = error instanceof SyncNoRoomError && check
      ? Math.ceil((check.disk.usedKb * 1024 + error.neededBytes + SYNC_HEADROOM_BYTES) / 2 ** 30) : undefined;
    const projectId = String(handle.meta?.projectId ?? (await store.taskProjectIdAsync(taskId)) ?? '');
    const organizationId = (projectId ? (await store.getProject(projectId))?.organizationId : undefined) ?? 'org_personal';
    const grew = await outgrewDisk(world, taskId, organizationId, check, { ...(requiredGb ? { requiredGb, incomingBytes: (error as SyncNoRoomError).neededBytes } : {}),
      tell: false, reason: 'data-no-room' });
    if (grew.growth.kind === 'in-place') return 'in-place';
    if (grew.growth.kind === 'move') throw ApplicationFailure.create({ type: 'world-disk-outgrown', nonRetryable: true,
      message: `${detail} ${grew.line}.` });
    throw ApplicationFailure.create({ type: 'world-disk-full', nonRetryable: true,
      message: `${detail} It needs about ${grew.growth.neededGb} GB of disk; no computer this task may use has more than ${grew.growth.maxGb} GB`
        + `${grew.line ? ` (${grew.line})` : ''}. Bigger disk, or Parameters → Computer, gives it one.` });
  }

  /** Before an agent starts in a cloud world: make sure it can start (the
   * ballast goes when the disk is critically full), and say what the agent
   * should know about its disk — once per event, never every turn. */
  async function prepareTurnDisk(world: World, taskId: string, organizationId: string, tell: boolean) {
    const check = await measureWorldDisk(world, taskId, 20_000);
    if (!check) return { notices: [] as string[] };
    const limits = await accountLimits(organizationId, world.handle.kind);
    const maxDiskGb = await knownMaxDiskGb(organizationId, world.handle.kind);
    const notices: string[] = [];
    if (!tell) return { check, limits, notices };
    const ratio = diskRatio(check.disk);
    const wasFull = await store.kvGet(`disk-full:${taskId}`);
    const alerted = await store.kvGet(`disk-alert:${taskId}`);
    if (wasFull) (await store.kvDelete(`disk-full:${taskId}`));
    if (ratio < DISK_REARM_RATIO && alerted) (await store.kvDelete(`disk-alert:${taskId}`));
    const nearlyFull = ratio >= DISK_WARN_RATIO && !alerted;
    if (nearlyFull) (await store.kvSet(`disk-alert:${taskId}`, String(Date.now())));
    if (wasFull || nearlyFull) {
      const largest = ratio >= DISK_WARN_RATIO ? await largestWorldPaths(world).catch(() => undefined) : undefined;
      notices.push(diskNotice({ kind: wasFull ? 'was-full' : 'nearly-full', disk: check.disk, largest, maxDiskGb, taskId }));
    } else if (check.ballast === 'released') {
      notices.push(diskNotice({ kind: 'ballast-released', disk: check.disk, maxDiskGb, taskId }));
    }
    return { check, limits, notices };
  }

  /** While a Do turn runs in a cloud world, look at its disk every minute and
   * tell the agent, with the largest paths, when it passes 90% — through the
   * conversation, so people see it too. */
  function watchTurnDisk(world: World, taskId: string, organizationId: string, intervalMs = 60_000): () => void {
    let stopped = false;
    let running = false;
    const timer = setInterval(() => {
      if (stopped || running) return;
      running = true;
      void (async () => {
        const check = await measureWorldDisk(world, taskId);
        if (!check || stopped) return;
        if ((check.peak?.guardKills ?? 0) > 0) await outgrewMemory(world.handle, taskId, true, check.peak!.guardKills).catch(() => undefined);
        const ratio = diskRatio(check.disk);
        if (ratio < DISK_REARM_RATIO) { (await store.kvDelete(`disk-alert:${taskId}`)); return; }
        if (ratio < DISK_WARN_RATIO || (await store.kvGet(`disk-alert:${taskId}`))) return;
        (await store.kvSet(`disk-alert:${taskId}`, String(Date.now())));
        const largest = await largestWorldPaths(world).catch(() => undefined);
        const maxDiskGb = await knownMaxDiskGb(organizationId, world.handle.kind);
        const message: Message = { id: `disk-${Date.now()}`, role: 'user', ts: Date.now(),
          text: diskNotice({ kind: 'nearly-full', disk: check.disk, largest, maxDiskGb, taskId }) };
        await deps.client?.workflow.getHandle(taskId).signal('followUp', message, 'do');
        (await record(taskId, 'conversation.message', { role: 'do', message }));
      })().catch(() => undefined).finally(() => { running = false; });
    }, intervalMs);
    timer.unref?.();
    return () => { stopped = true; clearInterval(timer); };
  }

  /** While a turn runs on a managed computer, renew its compute hold before
   * it ends (wiki features/managed-compute § Holds). When the credit cannot
   * renew it, tell a Do agent when it will be stopped (through the
   * conversation, so people see it too), then stop the turn there: the
   * workflow waits as Out of compute and parks the world, and the next turn
   * continues the stopped session once there is credit. */
  function watchComputeHold(request: ComputeHoldRequest, endsAt: number, options: {
    taskId: string; tell: boolean; stop: (reason: Error) => void }): () => void {
    let stopped = false, warned = false;
    let timer: NodeJS.Timeout | undefined;
    const schedule = (ms: number) => {
      if (stopped) return;
      timer = setTimeout(() => void tick().catch(() => schedule(60_000)), Math.max(1_000, Math.min(60_000, ms)));
      timer.unref?.();
    };
    const tick = async () => {
      if (stopped) return;
      if (endsAt - Date.now() <= COMPUTE_HOLD.renewBeforeMs) endsAt = await holdManagedCompute(store, request).catch(() => endsAt);
      const left = endsAt - Date.now();
      if (left <= 0) {
        stopped = true;
        options.stop(await outOfCompute(store, request.organizationId, request.provider));
        return;
      }
      if (left > COMPUTE_HOLD.renewBeforeMs) warned = false;
      else if (!warned && options.tell) {
        warned = true;
        const at = new Date(endsAt).toISOString().slice(11, 16);
        const message: Message = { id: `compute-${Date.now()}`, role: 'user', ts: Date.now(),
          text: `(The organization's ${BRAND} credits for this computer run out at ${at} UTC, in about ${Math.max(1, Math.round(left / 60_000))} min. `
            + 'This turn is stopped then and the computer parked until there are more; it continues by itself once credits are added '
            + `in Plan & billing (${await creditsUrl(store, request.organizationId)}). Commit what you have now.)` };
        await deps.client?.workflow.getHandle(options.taskId).signal('followUp', message, 'do');
        (await record(options.taskId, 'conversation.message', { role: 'do', message }));
      }
      schedule(left > COMPUTE_HOLD.renewBeforeMs ? left - COMPUTE_HOLD.renewBeforeMs : left);
    };
    schedule(endsAt - Date.now() - COMPUTE_HOLD.renewBeforeMs);
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }

  /** The task's pin when it names a run of the task that is no longer running
   * (an older whole-params write restored it): the live run may replace it.
   * Only one run of a workflow id runs at a time, so that run is this one. */
  async function closedRunPin(taskId: string): Promise<string | undefined> {
    const pinned = (await store.taskMetadata(taskId))?.params?._workflowRunId;
    if (typeof pinned !== 'string' || !pinned || !deps.client) return undefined;
    try {
      return (await deps.client.workflow.getHandle(taskId, pinned).describe()).status.name === 'RUNNING' ? undefined : pinned;
    } catch (error) {
      return error instanceof WorkflowNotFoundError ? pinned : undefined;
    }
  }

  /** An acknowledged conversation publication; patches and turn transcripts
   * are expressed against one, so it must exist while the task is live. */
  async function conversationSnapshot(taskId: string, reference: string): Promise<ViewConversation> {
    const json = (await store.kvGet(`view-conversation:${taskId}:${reference}`));
    if (json === undefined)
      throw ApplicationFailure.nonRetryable('Conversation publication snapshot is missing', 'view-publication');
    return JSON.parse(json);
  }

  /** JIT env for remote git/gh operations in this world (wiki plans/PLAN-git-config §4B):
   *  the world's user-owned git profile (stamped on the handle at creation) →
   *  GIT_SSH_COMMAND / GH_TOKEN, per subprocess. Only legacy worlds without a
   *  human owner retain host fallback. */
  /** A cloud world's Git reaches GitHub through tavya's gateway, for the accounts of the organization's repositories. */
  async function configureGithubGateway(world: World, organizationId: string): Promise<void> {
    const base = process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL;
    if (!base) return;
    const owners = new Set<string>();
    for (const connection of await store.listGitConnections(organizationId)) if (connection.accountLogin) owners.add(connection.accountLogin);
    for (const repository of await store.listRepositories(organizationId)) if (repository.provider === 'github' && repository.gitConnectionId) owners.add(repository.owner);
    if (owners.size) await installGithubGateway(world, base, [...owners]);
  }

  async function gitEnvFor(handle: WorldHandle, taskId?: string): Promise<Record<string, string>> {
    const binding = (await gitBindingFromHandle(handle, taskId));
    const fallback = binding.scope === 'org_personal' ? {} : isolatedGitEnvironment();
    if (!binding.profile) return fallback;
    try {
      return { ...fallback, ...(await binding.profiles.env(binding.profile, { taskId })) };
    } catch {
      return fallback;
    }
  }

  /** The project-enrolled GitHub repository behind a PR slug. Enrollment is the
   * authority boundary: a user's OAuth grant must not turn an arbitrary origin
   * mentioned by a task into an authorized repository. */
  async function enrolledGithubRepository(projectId: string | undefined, slug: string): Promise<Repository | undefined> {
    if (!projectId) return undefined;
    const linked = (await store.listProjectRepositories(projectId)).map((entry) => entry.repository);
    const wiki = (await store.projectWiki(projectId))?.repository;
    return [...linked, ...(wiki ? [wiki] : [])]
      .find((candidate) => `${candidate.owner}/${candidate.name}`.toLowerCase() === slug.toLowerCase());
  }

  /** Resolve a local or remote checkout back to its enrolled repository. Local
   * worktrees retain a filesystem source, so their configured origin supplies
   * the network identity used for the lookup. */
  async function enrolledRepositoryForCheckout(handle: WorldHandle, repo: ReturnType<typeof worldRepos>[number]): Promise<Repository | undefined> {
    const projectId = typeof handle.meta?.projectId === 'string'
      ? handle.meta.projectId
      : (await store.getTask(handleTaskId(handle)))?.projectId;
    if (!projectId) return undefined;
    const linked = (await store.listProjectRepositories(projectId)).map((entry) => entry.repository);
    const wiki = (await store.projectWiki(projectId))?.repository;
    const candidates = [...linked, ...(wiki ? [wiki] : [])];
    for (const source of [worldRepoSource(repo), repo.repo, repo.source].filter((value): value is string => Boolean(value))) {
      const found = candidates.find((candidate) => sameRepository(candidate.sshUrl, source));
      if (found) return found;
    }
    if (repo.localPath) {
      const catalog = (await store.listRepositories((await store.getProject(projectId))?.organizationId ?? 'org_personal'));
      const found = [worldRepoSource(repo), repo.repo, repo.source]
        .filter((value): value is string => Boolean(value))
        .flatMap((source) => catalog.filter((candidate) => sameRepository(candidate.sshUrl, source)))[0];
      if (found) return found;
    }
    if (!isRemote(handle.kind)) {
      const origin = await hostGit(repo.root, ['config', '--get', 'remote.origin.url']);
      if (origin.code === 0) {
        const found = candidates.find((candidate) => sameRepository(candidate.sshUrl, origin.stdout.trim()));
        if (found) return found;
        // A configured local checkout is itself a project authority. It may
        // predate first-class project repository attachments, but if its origin
        // exactly matches a repository exposed by this organization's GitHub
        // App installation, use that installation instead of falling back to
        // the host's SSH agent/PAT.
        const catalog = (await store.listRepositories((await store.getProject(projectId))?.organizationId ?? 'org_personal'));
        return catalog.find((candidate) => sameRepository(candidate.sshUrl, origin.stdout.trim()));
      }
    }
    return undefined;
  }

  /** Run one trusted host-side Git operation with the enrolled repository's
   * short-lived installation credential. The caller's profile/host env remains
   * the compatibility path for sources outside the App catalog. */
  async function hostGitWithRepositoryCredential(
    repository: Repository | undefined,
    cwd: string,
    args: string[],
    fallbackEnv: Record<string, string>,
  ) {
    if (!isHostedRepository(repository) && (!repository?.gitConnectionId || !deps.githubApp)) return hostGit(cwd, args, { env: fallbackEnv });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-git-auth-'));
    try {
      const credential = await repositoryBrokerCredentials(repository!, deps.githubApp);
      const materialized = materializeGitCredential(directory, {
        ...credential,
        env: { ...isolatedGitEnvironment(), ...(credential.env ?? {}) },
      });
      return await hostGit(cwd, args, { env: materialized.env });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  /** Mirror a provider-owned PR target back into the configured host checkout.
   * GitHub may be the protected-history authority while the local checkout is
   * still the source this Karmax process loaded. Project-wiki histories are the
   * exception to the ordinary fast-forward-only rule: canonical UI edits and a
   * task PR may legitimately advance the two sides concurrently, so reconcile
   * and publish both histories through the wiki's serialized mutation lane.
   * Ordinary repositories still preserve divergent/dirty targets for explicit
   * operator reconciliation. */
  async function syncGithubTargetToLocal(
    handle: WorldHandle,
    ref: TaskPullRequest,
    target: string,
    expectedLandedSha?: string,
  ): Promise<LocalTargetSyncResult> {
    const checkout = worldRepos(handle).find((candidate) => candidate.name === ref.repo);
    const authority = checkout?.localPath
      ?? (checkout?.repo && path.isAbsolute(checkout.repo) ? checkout.repo : undefined);
    if (!checkout || !authority) return { coherent: true, target };

    const repository = await enrolledRepositoryForCheckout(handle, checkout);
    const trackingRef = `refs/remotes/origin/${target}`;
    const finish = async (initial: LocalTargetSyncResult, source: string): Promise<LocalTargetSyncResult> => {
      let result = initial;
      if (result.coherent && expectedLandedSha) {
        const containsLanding = await hostGit(authority, [
          'merge-base', '--is-ancestor', expectedLandedSha, trackingRef,
        ]);
        if (containsLanding.code !== 0) result = {
          coherent: false,
          retryable: true,
          target,
          sha: result.sha,
          checkout: result.checkout,
          detail: `GitHub reports ${expectedLandedSha} landed, but ${source} does not contain it yet.`,
        };
      }
      (await record(handleTaskId(handle), result.coherent ? 'checkout.synced' : 'checkout.sync-blocked', {
        repo: checkout.name,
        target,
        sha: result.sha,
        updated: result.updated,
        checkout: result.checkout ?? authority,
        detail: result.detail,
      }));
      if (result.coherent) {
        // The live-restart loop keys off the same event as deterministic local
        // landing. It can now restart npm-start Karmax after a GitHub PR advances
        // the checkout this process loaded, instead of continuing on stale code.
        (await record(handleTaskId(handle), 'merge.result', {
          merged: true,
          sha: result.sha,
          target,
          checkout: result.checkout ?? authority,
          provider: 'github',
        }));
      }
      return result;
    };

    if (checkout.role === 'project-wiki' && target === PROJECT_WIKI_BRANCH && repository && deps.githubApp) {
      let result: LocalTargetSyncResult;
      try {
        await setProjectWikiRemote(authority, repository.sshUrl,
          await deps.githubApp.brokerCredentials(repository));
        // Reconciliation fetches, merges, and pushes origin/main. Reuse the
        // ordinary mirror check to verify the checkout and tracking ref ended
        // at the same clean commit before announcing local coherence.
        result = await syncLocalTarget(authority, target, trackingRef);
      } catch (error) {
        result = {
          coherent: false,
          target,
          checkout: authority,
          detail: `GitHub merged the project Memory pull request, but ${BRAND} could not reconcile concurrent canonical and task edits: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      return finish(result, 'the reconciled project Memory');
    }

    const fetched = await hostGitWithRepositoryCredential(repository, authority, [
      'fetch', '--no-tags', 'origin', `+refs/heads/${target}:${trackingRef}`,
    ], { GIT_TERMINAL_PROMPT: '0', ...(await gitEnvFor(handle, handleTaskId(handle))) });
    if (fetched.code !== 0) {
      return {
        coherent: false,
        retryable: true,
        target,
        detail: `GitHub merged the pull request, but ${BRAND} could not fetch origin/${target} into the enrolled local checkout: ${fetched.stderr || fetched.stdout}`,
      };
    }

    return finish(await syncLocalTarget(authority, target, trackingRef), `the fetched origin/${target}`);
  }

  /** Static-token compatibility for PR operations. Human work first resolves
   * its refreshable App user authorization in prApiFor(); this fallback retains
   * manually managed profiles, organization automation, and legacy host login. */
  async function githubTokenFor(
    handle: WorldHandle,
    slug: string,
    authorizedRepository?: Repository,
  ): Promise<string | undefined> {
    const projectId = typeof handle.meta?.projectId === 'string'
      ? handle.meta.projectId
      : (await store.getTask(handleTaskId(handle)))?.projectId;
    const env = (await gitEnvFor(handle, handleTaskId(handle)));
    if (env.GH_TOKEN) return env.GH_TOKEN;
    // A human task must never *silently* open its PR as the organization App.
    // Transport may use the installation, but authorship is the person's App
    // authorization (prApiFor), a manual profile fallback, or — only for a
    // creator who never linked a GitHub account — the App, with the PR body
    // naming who asked and a `pr.opened-by-app` task event (prApiFor decides).
    if ((await gitBindingFromHandle(handle, handleTaskId(handle))).scope.startsWith('user:')) return undefined;
    if (projectId && deps.githubApp) {
      const repository = authorizedRepository ?? (await enrolledGithubRepository(projectId, slug));
      const connection = repository?.gitConnectionId ? (await store.getGitConnection(repository.gitConnectionId)) : undefined;
      if (connection && repository) return await deps.githubApp.installationToken(connection, [repository.providerId ?? '']);
    }
    // `isolatedGitEnvironment()` blanks GH_TOKEN: an organization without a
    // credentialed profile fails closed rather than borrowing the host's login.
    if ('GH_TOKEN' in env) return undefined;
    if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    try {
      const { stdout } = await pexec('gh', ['auth', 'token'], { timeout: 15_000 });
      return stdout.trim() || undefined;
    } catch { return undefined; }
  }

  async function acceptPendingInvitation(handle: WorldHandle, actor: GithubPrActor, slug: string): Promise<boolean> {
    if (typeof deps.githubApp?.acceptPendingRepositoryInvitation !== 'function') return false;
    const projectId = typeof handle.meta?.projectId === 'string' ? handle.meta.projectId : (await store.getTask(handleTaskId(handle)))?.projectId;
    const repository = await enrolledGithubRepository(projectId, slug);
    if (!repository?.gitConnectionId) return false;
    return deps.githubApp.acceptPendingRepositoryInvitation(actor.userId, actor.accountId, repository, actor.login).catch((error) => {
      console.warn(`[karmax] could not accept ${actor.login}'s invitation to ${slug}:`, error instanceof Error ? error.message : error);
      return false;
    });
  }

  /** `actor` reaches `slug` now (an invitation accepted, or access given on
   * GitHub): what this task still asks its admins for is moot. */
  async function withdrawRepositoryAccess(handle: WorldHandle, actor: GithubPrActor, slug: string): Promise<void> {
    const projectId = typeof handle.meta?.projectId === 'string' ? handle.meta.projectId : (await store.getTask(handleTaskId(handle)))?.projectId;
    const repository = await enrolledGithubRepository(projectId, slug);
    if (!repository) return;
    for (const request of await withdrawRepositoryAccessRequests(store, repository.organizationId, handleTaskId(handle), repository.id))
      (await record(handleTaskId(handle), 'repository-access.approval-resolved', {
        requestId: request.id, action: 'withdraw', reason: `${actor.login} can see ${slug} now` }));
  }

  /** Ask the repository's GitHub admins to let `actor` see it: the request (`granted` when its
   * Authorizer's "Approve all I hold" approved it at once), or undefined when nobody was asked. */
  async function requestRepositoryAccess(handle: WorldHandle, actor: GithubPrActor, slug: string): Promise<RepositoryAccessRequest | undefined> {
    const projectId = typeof handle.meta?.projectId === 'string' ? handle.meta.projectId : (await store.getTask(handleTaskId(handle)))?.projectId;
    const repository = await enrolledGithubRepository(projectId, slug);
    if (!repository?.gitConnectionId || typeof deps.githubApp?.repositoryCollaborators !== 'function') return undefined;
    return new RepositoryAccessRequests({ store, githubApp: deps.githubApp })
      .request({ taskId: handleTaskId(handle), repository, userId: actor.userId, ...(actor.accountId ? { accountId: actor.accountId } : {}), login: actor.login })
      .catch((error) => {
        console.warn(`[karmax] could not ask for ${actor.login}'s access to ${slug}:`, error instanceof Error ? error.message : error);
        return undefined;
      });
  }

  let repositoryAccess: ProjectGithubAccess | undefined;
  function projectGithubAccess(): ProjectGithubAccess {
    repositoryAccess ??= new ProjectGithubAccess({ store, githubApp: deps.githubApp!, authorization: deps.authorization,
      log: (line) => console.warn(`[karmax] ${line}`) });
    return repositoryAccess;
  }

  /** Pull-request clients that act as the GitHub App for a creator who has no
   * GitHub account (see prApiFor): who asked for the work, and why the App acts. */
  const openedByApp = new WeakMap<GithubPrApi, { userId: string; requestedBy: string; reason: string }>();

  /** How a pull request names the person who asked for it: their name, else their e-mail. */
  async function requesterName(userId: string, projectId: string | undefined): Promise<string> {
    const organizationId = projectId ? (await store.getProject(projectId))?.organizationId : undefined;
    const person = organizationId ? (await store.organizationPeople(organizationId)).find((candidate) => candidate.id === userId) : undefined;
    return person?.name?.trim() || person?.email?.trim() || (await store.userDisplayName(userId)) || userId;
  }

  async function prApiFor(
    handle: WorldHandle,
    slug: string,
    checkout?: ReturnType<typeof worldRepos>[number],
  ): Promise<GithubPrApi> {
    const projectId = typeof handle.meta?.projectId === 'string'
      ? handle.meta.projectId
      : (await store.getTask(handleTaskId(handle)))?.projectId;
    const userId = (await store.taskCreatorUserId(handleTaskId(handle)));
    const accountId = (await taskGithubAccountId(handleTaskId(handle))) ?? (userId ? (await activeGithubAccountId(userId)) : undefined);
    let repository = (await enrolledGithubRepository(projectId, slug));
    if (!repository && checkout) {
      const candidate = await enrolledRepositoryForCheckout(handle, checkout);
      if (`${candidate?.owner}/${candidate?.name}`.toLowerCase() === slug.toLowerCase()) repository = candidate;
    }
    if (!repository && (await enrolledForkOf(projectId, slug))) return (await upstreamPrApi(handle, slug)).api;
    // Connected development uses the SAME deployment App in two distinct
    // capacities: its installation owns repository transport, while this
    // per-user OAuth grant makes the PR attributable to the task creator.
    const githubStatus = userId ? (await deps.githubApp?.status(userId)) : undefined;
    const accounts = userId && repository?.gitConnectionId && typeof deps.githubApp?.listUserAccounts === 'function'
      ? await deps.githubApp.listUserAccounts(userId).catch(() => []) : [];
    if (userId && repository?.gitConnectionId && githubStatus?.userAuthorized) {
      const login = (accounts.find((account) => account.id === accountId) ?? accounts.find((account) => account.active))?.login;
      // Everyone with access to the project is a collaborator on its repositories
      // (ProjectGithubAccess), but the debounced sync may not have run yet for a
      // new member or a just-attached repository: grant the creator first, so the
      // pull request opened as them is not answered with 404.
      let invitationUrl: string | undefined;
      if (typeof deps.githubApp!.repositoryCollaborators === 'function') {
        const outcomes = await projectGithubAccess().syncRepository(repository.id, userId).catch((error) => {
          console.warn(`[karmax] could not give ${login ?? userId} access to ${slug}:`, error instanceof Error ? error.message : error);
          return [];
        });
        if (outcomes.some((outcome) => outcome.login.toLowerCase() === login?.toLowerCase() && outcome.state === 'invited'))
          invitationUrl = `https://github.com/${slug}/invitations`;
      }
      return new GithubPrApi(
        (options) => deps.githubApp!.userAccessToken(userId, { ...options, ...(accountId ? { accountId } : {}) }),
        { ...deps.githubPr, ...(login ? { actor: { userId, ...(accountId ? { accountId } : {}), login,
          ...(invitationUrl ? { invitationUrl } : {}) } } : {}) },
      );
    }
    const token = await githubTokenFor(handle, slug, repository);
    if (!token) {
      // A person who never linked GitHub (most people who are not developers)
      // still gets their pull request: the App opens it, and says who asked.
      // This is safe: the App's installation already pushed the task branch; a
      // tavya role (`task:create`) decided who may create the task at all; and
      // merging still needs a person with GitHub merge rights (mergeGithubPrs
      // never merges as the App). Someone who linked GitHub but whose
      // authorization broke is asked to reconnect instead, so their pull
      // requests keep a human author.
      if (userId && repository?.gitConnectionId && deps.githubApp && !githubStatus?.userAuthorized && !accounts.length
        && !githubStatus?.lastAuthorizationFailure
        && !(typeof deps.githubApp.hasLinkedUserAccount === 'function' && await deps.githubApp.hasLinkedUserAccount(userId))) {
        const connection = await store.getGitConnection(repository.gitConnectionId);
        if (connection && typeof deps.githubApp.installationToken === 'function') {
          const api = new GithubPrApi(await deps.githubApp.installationToken(connection, [repository.providerId ?? '']), deps.githubPr ?? {});
          openedByApp.set(api, { userId, requestedBy: await requesterName(userId, projectId),
            reason: `the task's creator has no GitHub account linked to ${BRAND}` });
          return api;
        }
      }
      if (userId && repository?.gitConnectionId && githubStatus?.oauthConfigured) {
        const failure = githubStatus.lastAuthorizationFailure;
        const diagnostic = failure
          ? ` Technical detail: GitHub's last answer was "${failure.summary}" [${failure.code}, ${new Date(failure.occurredAt).toISOString()}].`
          : '';
        throw new Error('Your GitHub connection needs to be renewed. Reconnect GitHub on your profile, then press Retry.'
          + `${diagnostic} The pull request for ${slug} is opened as you; this is not a branch-history conflict.`);
      }
      throw new Error(`GitHub identity/authorization is missing for ${slug}. Grant the acting account access to this repository, then connect or re-authorize GitHub on your profile. This is not a branch-history conflict.`);
    }
    return new GithubPrApi(token, deps.githubPr ?? {});
  }

  /** The App lands a task's pull requests for a consenting person who has no
   * GitHub account (see mergeGithubPrs): the first of `candidates` who linked
   * none and holds `merge-into:<target>` in the task's project. Only when every
   * open pull request is in the task's own repositories under one installation. */
  async function appLanding(task: TaskRecord, candidates: string[], prs: TaskPullRequest[]) {
    const app = deps.githubApp;
    if (!app || !deps.authorization || typeof app.installationToken !== 'function') return undefined;
    const open = prs.filter((ref) => !ref.merged && !ref.headRepository);
    if (!open.length) return undefined;
    const repositories = await Promise.all(open.map((ref) => enrolledGithubRepository(task.projectId, ref.slug)));
    const connectionIds = new Set(repositories.map((repository) => repository?.gitConnectionId));
    if (repositories.some((repository) => !repository?.gitConnectionId) || connectionIds.size !== 1) return undefined;
    const connection = await store.getGitConnection([...connectionIds][0]!);
    if (!connection) return undefined;
    const target = task.lastView?.targetBranch || (typeof task.params?.target === 'string' ? task.params.target : '')
      || repositories[0]!.defaultBranch || 'main';
    const organizationId = (await store.getProject(task.projectId))?.organizationId;
    for (const userId of candidates) {
      if ((await app.activeUserAccountId(userId))
        || (typeof app.hasLinkedUserAccount === 'function' && await app.hasLinkedUserAccount(userId))) continue;
      const caps = await deps.authorization.capabilitiesAsync(`user:${userId}`, task.projectId, organizationId);
      if (!allows(caps, `merge-into:${target}`)) continue;
      const providerIds = repositories.map((repository) => repository!.providerId ?? '');
      const api = new GithubPrApi(() => app.installationToken(connection, providerIds), deps.githubPr ?? {});
      const permissions = new Map<string, GitHubRepositoryPermission>();
      for (const ref of open)
        permissions.set(ref.slug, { slug: ref.slug, permission: 'app', canMerge: true, mergeMethod: await api.mergeMethod(ref.slug) });
      return { userId, api, permissions, requestedBy: await requesterName(userId, task.projectId) };
    }
    return undefined;
  }

  /** A merge is attributed to the consenting human selected below: as them on
   * GitHub, or — for someone without a GitHub account whom tavya lets land the
   * work (`appLanding`) — by the App on their behalf. Never an unrelated host credential. */
  function prApiForUser(userId: string, accountId?: string): GithubPrApi {
    if (!deps.githubApp) throw new Error('GitHub integration is unavailable');
    return new GithubPrApi(
      (options) => deps.githubApp!.userAccessToken(userId, { ...options, ...(accountId ? { accountId } : {}) }),
      deps.githubPr ?? {},
    );
  }

  /** The fork enrolled in this project whose upstream is `slug`. */
  async function enrolledForkOf(projectId: string | undefined, slug: string): Promise<Repository | undefined> {
    if (!projectId) return undefined;
    return (await store.listProjectRepositories(projectId)).map((entry) => entry.repository)
      .find((candidate) => candidate.upstream
        && `${candidate.upstream.owner}/${candidate.upstream.name}`.toLowerCase() === slug.toLowerCase());
  }

  /** Pull-request access to the upstream of an enrolled fork. The App is not
   * installed there, so no App token can write to it: opening or editing the
   * pull request needs the person's own GitHub token (a Git profile token, or
   * the host login for organization automation). Without one their App
   * authorization still reads it, which GitHub allows for public repositories. */
  async function upstreamPrApi(handle: WorldHandle, slug: string): Promise<{ api: GithubPrApi; canWrite: boolean }> {
    const personal = await githubTokenFor(handle, slug);
    if (personal) return { api: new GithubPrApi(personal, deps.githubPr ?? {}), canWrite: true };
    const userId = (await store.taskCreatorUserId(handleTaskId(handle)));
    const accountId = (await taskGithubAccountId(handleTaskId(handle))) ?? (userId ? (await activeGithubAccountId(userId)) : undefined);
    if (userId && (await deps.githubApp?.status(userId))?.userAuthorized) {
      return { api: new GithubPrApi(
        (options) => deps.githubApp!.userAccessToken(userId, { ...options, ...(accountId ? { accountId } : {}) }),
        deps.githubPr ?? {},
      ), canWrite: false };
    }
    throw new Error(`GitHub identity is not connected for ${slug}. Connect GitHub on your profile so ${BRAND} can follow the pull request, then retry.`);
  }

  /** Each world repo that a pull request can be opened against. A repo without
   *  a GitHub origin is recorded and skipped — a project may legitimately mix a
   *  GitHub repo with a local-only one. A fork's pull request belongs to its
   *  upstream, with the head in the fork (`headRepository`). Who acts on GitHub
   *  is resolved later, by githubPrAccess, and only for a checkout that has a
   *  proposal: a checkout with nothing to publish must never need an identity
   *  (legibench3#27: an unchanged companion checkout tavya could not reach
   *  blocked the landing of the task's real change). */
  async function githubPrCheckouts(world: World, handle: WorldHandle):
  Promise<{ repo: ReturnType<typeof worldRepos>[number]; slug: string; headRepository?: string }[]> {
    const targets = [];
    for (const repo of worldRepos(world.handle)) {
      // The *configured* origin URL, not `remote get-url`: that one applies the
      // host's `insteadOf` rewrites, which are a transport detail (mirrors,
      // ssh-for-https) and can hide the github.com identity the PR is keyed on.
      const origin = await world.exec('git', ['config', '--get', 'remote.origin.url'], { cwd: repo.root });
      const slug = githubSlug(worldRepoSource(repo)) ?? (origin.code === 0 ? githubSlug(origin.stdout.trim()) : undefined);
      if (!slug) {
        (await record(handleTaskId(handle), 'pr.skipped', { repo: repo.name, reason: 'no GitHub origin remote' }));
        continue;
      }
      const fork = await enrolledRepositoryForCheckout(handle, repo);
      if (fork?.upstream) {
        targets.push({ repo, slug: `${fork.upstream.owner}/${fork.upstream.name}`, headRepository: `${fork.owner}/${fork.name}` });
        continue;
      }
      targets.push({ repo, slug });
    }
    return targets;
  }

  /** The GitHub client that acts for one checkout's pull request (see githubPrCheckouts). */
  async function githubPrAccess(handle: WorldHandle, checkout: { repo: ReturnType<typeof worldRepos>[number]; slug: string; headRepository?: string }):
  Promise<{ api: GithubPrApi; canWrite?: boolean }> {
    if (checkout.headRepository) return upstreamPrApi(handle, checkout.slug);
    return { api: await prApiFor(handle, checkout.slug, checkout.repo) };
  }

  /** Record the transported commit before later PR metadata calls can fail. */
  function recordOriginPublication(taskId: string) {
    return async (repo: ReturnType<typeof worldRepos>[number], headSha: string) => {
      (await record(taskId, 'push.head', { repo: repo.name, branch: repo.branch, headSha }));
    };
  }

  /** Publish the task's branches. `integrate` is for a world the workflow
   * holds idle (parking, preparing a sub-task, suspending): a remote branch
   * that moved on meanwhile — a sub-task's pull request merged into it on
   * GitHub — is merged into the world first, and the agent hears so on its next
   * turn, instead of the publication failing as non-fast-forward. */
  async function publishTaskBranch(world: World, taskId: string, idleCheckpoint = false, integrate = false) {
    const result = await brokerPublishBranch(world, (await brokerAuthFor(world.handle, taskId)),
      (await expectedTaskRemoteHeads(store, taskId, checkoutBranches(worldRepos(world.handle)))), recordOriginPublication(taskId),
      { omitUnchangedBase: idleCheckpoint, integrateRemote: integrate });
    if (result.integrated?.length) {
      (await record(taskId, 'push.integrated', { repos: result.integrated }));
      const merged = result.integrated.map(({ repo, branch, commits }) =>
        `${commits} commit${commits === 1 ? '' : 's'} of origin/${branch} into ${repo}`).join('; ');
      await deps.checkpoints?.addNotice(taskId, `${BRAND} merged ${merged}: they were merged into your branch on GitHub `
        + `(usually your sub-tasks' pull requests) while you had committed too. Your branch now has both.`).catch(() => undefined);
    }
    return result;
  }

  async function pushTaskBranches(
    world: World,
    handle: WorldHandle,
    env: Record<string, string>,
    repos: ReturnType<typeof worldRepos>,
  ) {
    const expectedRemoteHeads = (await expectedTaskRemoteHeads(store, handleTaskId(handle), checkoutBranches(repos)));
    if (isRemote(handle.kind))
      return brokerPushBranches(world, (await brokerAuthFor(handle, handleTaskId(handle))), repos, expectedRemoteHeads,
        recordOriginPublication(handleTaskId(handle)));
    const pushed: string[] = [];
    const skipped: string[] = [];
    const errors: Record<string, string> = {};
    for (const repo of repos) {
      const tip = await world.exec('git', ['rev-parse', '--verify', `refs/heads/${repo.branch}`], { cwd: repo.root });
      if (tip.code !== 0) throw new Error(`could not resolve task branch ${repo.branch}: ${tip.stderr || tip.stdout}`);
      const headSha = tip.stdout.trim();
      const refspec = `${headSha}:refs/heads/${repo.branch}`;
      const repository = await enrolledRepositoryForCheckout(handle, repo);
      // GitHub App installation tokens are short-lived HTTPS credentials. Use
      // them from the trusted host even for a local/container worktree, so a
      // connected repository never needs the person's SSH private key or PAT.
      let push = repository?.gitConnectionId && deps.githubApp
        ? await hostGitWithRepositoryCredential(repository, repo.root, ['push', 'origin', refspec], env)
        : await world.exec('git', ['push', 'origin', refspec],
          { cwd: repo.root, env: { GIT_TERMINAL_PROMPT: '0', ...env } });
      const expected = expectedRemoteHeads[repo.name];
      if (push.code !== 0 && expected && isNonFastForwardPush(push.stderr || push.stdout)) {
        const lease = `--force-with-lease=refs/heads/${repo.branch}:${expected}`;
        push = repository?.gitConnectionId && deps.githubApp
          ? await hostGitWithRepositoryCredential(repository, repo.root, ['push', lease, 'origin', refspec], env)
          : await world.exec('git', ['push', lease, 'origin', refspec],
            { cwd: repo.root, env: { GIT_TERMINAL_PROMPT: '0', ...env } });
      }
      if (push.code === 0) {
        (await recordOriginPublication(handleTaskId(handle))(repo, headSha));
        pushed.push(repo.name);
      }
      else {
        skipped.push(repo.name);
        errors[repo.name] = describeGitPushError(repo, push.stderr || push.stdout || 'push failed');
      }
    }
    return { pushed, skipped, ...(skipped.length ? { errors } : {}) };
  }

  /** Count the commits a PR would propose. GitHub compares against its own
   * copy of the target, which a world knows only as of its last fetch: the
   * local target branch stays at its provisioning commit while refresh_upstream
   * advances just origin/<target>. Counting against the stale local branch made
   * a task that merged the refreshed target "propose" commits GitHub already
   * had, and its PR was refused with 422 "No commits between" (tasks 368, 369,
   * 372, 373) — so count only commits reachable from neither. Restored worlds
   * may hold the target only as origin/<target>; dynamically enrolled checkouts
   * intentionally receive no target ref at all, only the immutable starting
   * commit in `baseSha`. Keep the configured name for the GitHub PR; these refs
   * are only for local Git comparison. */
  async function commitsAheadOfPrBase(world: World, repo: ReturnType<typeof worldRepos>[number], base: string) {
    return world.exec('git', ['rev-list', '--count', ...(await prBaseRange(world, repo, base))], { cwd: repo.root });
  }

  /** The revisions selecting the branch's own commits (see commitsAheadOfPrBase). */
  async function prBaseRange(world: World, repo: ReturnType<typeof worldRepos>[number], base: string): Promise<string[]> {
    return [repo.branch, ...(await prBaseRefs(world, repo, base)).map((ref) => `^${ref}`)];
  }

  /** The refs that stand for `base` in this world: both the local branch and
   * origin's, whichever exist, since either may be the stale one (see
   * commitsAheadOfPrBase). */
  async function prBaseRefs(world: World, repo: ReturnType<typeof worldRepos>[number], base: string): Promise<string[]> {
    if (base.startsWith('refs/') || /^[0-9a-f]{40,64}$/i.test(base)) return [base];
    const candidates = [`refs/heads/${base}`, `refs/remotes/origin/${base}`];
    const listed = await world.exec('git', ['for-each-ref', '--format=%(refname)', ...candidates], { cwd: repo.root });
    const lines = listed.code === 0 ? listed.stdout.split('\n').map((line) => line.trim()) : [];
    const present = candidates.filter((ref) => lines.includes(ref));
    if (present.length) return present;
    const baseSha = recordedBase(repo);
    if (baseSha) {
      const ancestor = await world.exec('git', ['merge-base', '--is-ancestor', baseSha, repo.branch], { cwd: repo.root });
      if (ancestor.code === 0) return [baseSha];
    }
    return [base];
  }

  /** The commit messages of the branch's own commits, oldest first. */
  async function branchCommitMessages(world: World, repo: ReturnType<typeof worldRepos>[number], base: string): Promise<string[]> {
    const log = await world.exec('git', ['log', '--reverse', '--format=%B%x00', ...(await prBaseRange(world, repo, base))], { cwd: repo.root });
    return log.code === 0 ? log.stdout.split('\0').map((message) => message.trim()).filter(Boolean) : [];
  }

  async function brokerAuthFor(handle: WorldHandle, taskId?: string): Promise<GitBrokerAuth> {
    const projectId = typeof handle.meta?.projectId === 'string' ? handle.meta.projectId : undefined;
    const project = projectId ? (await store.getProject(projectId)) : undefined;
    const linked = projectId ? (await store.listProjectRepositories(projectId)) : [];
    const wiki = projectId ? (await store.projectWiki(projectId))?.repository : undefined;
    const catalog = project?.organizationId ? (await store.listRepositories(project.organizationId)) : [];
    if (project?.organizationId && (linked.length || wiki || catalog.length) && (deps.githubApp || isHostedRepository(wiki) || linked.some(({ repository }) => isHostedRepository(repository)))) {
      return async (worldRepo) => {
        const source = worldRepoSource(worldRepo);
        let repository = linked.find((candidate) => sameRepository(candidate.repository.sshUrl, source))?.repository
          ?? (wiki && sameRepository(wiki.sshUrl, source) ? wiki : undefined);
        if (!repository && worldRepo.localPath)
          repository = catalog.find((candidate) => sameRepository(candidate.sshUrl, source));
        // A cloud checkout provisioned from a project-configured host checkout
        // is authorized by that exact local authority. Prefer its matching App
        // catalog credential; if the installation does not expose that origin,
        // retain the selected Git profile compatibility path. The sealed world
        // handle preserves localPath from cloudGitSource; arbitrary network
        // repositories still fail the catalog guard below.
        if (!repository && worldRepo.localPath) return { env: (await gitEnvFor(handle, taskId)) };
        if (!repository) throw new Error(`Git broker rejected repository outside project enrollment: ${source}`);
        return repositoryBrokerCredentials(repository, deps.githubApp);
      };
    }
    return (await gitEnvFor(handle, taskId));
  }

  /** A workflow's project config is a deterministic creation-time snapshot,
   * while repository attachment is intentionally live platform state. Reconcile
   * those two views inside the trusted activity before any operation that must
   * cover every checkout. */
  /** A pull request's worktree is the task's world's, outside its recorded
   * checkouts: a world restored from a checkpoint may come back without it.
   * Put it back from its branch (`tavya/<sub-task>`, which a checkpoint and
   * every publication keep). */
  async function restorePullRequest(view: World, world: World): Promise<World> {
    const repo = worldRepos(view.handle)[0];
    if (!repo) return view;
    if ((await world.exec('git', ['rev-parse', '--git-dir'], { cwd: repo.root }).catch(() => undefined))?.code === 0) return view;
    // Its own checkout first: several checkouts can be branches of one
    // repository, each its own clone after a restore (pramana#137); then any
    // that has the pull request's branch.
    const others = worldRepos(world.handle).filter((candidate) => candidate.root !== repo.root);
    const candidates = [...others.filter((candidate) => candidate.name === repo.name),
      ...others.filter((candidate) => candidate.name !== repo.name && candidate.repo === repo.repo)];
    let sibling = candidates[0];
    for (const candidate of candidates) {
      const has = await world.exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${repo.branch}`], { cwd: candidate.root }).catch(() => undefined);
      if (has?.code === 0) { sibling = candidate; break; }
    }
    if (!sibling) throw new Error(`the pull request's repository "${repo.name}" is no longer in its task's world`);
    await world.exec('git', ['worktree', 'prune'], { cwd: sibling.root });
    const added = await world.exec('git', ['worktree', 'add', '-q', repo.root, repo.branch], { cwd: sibling.root });
    if (added.code !== 0) throw new Error(`could not restore the pull request's worktree: ${added.stderr || added.stdout}`);
    return view;
  }

  /** The checkouts of `handle` whose repository was removed from the task's
   * sources after the world took it: a repository of the organization's
   * catalog that is neither attached to the project, nor among its configured
   * sources, nor named by the task itself. Only the database is read, so a
   * caller can ask without waking a parked world. Never every development
   * checkout: a world needs one, and a task whose every repository was
   * detached is its people's to resolve (the landing says why it cannot). */
  async function detachedCheckouts(handle: WorldHandle, taskId: string): Promise<WorldRepo[]> {
    if (isPullRequestView(handle) || proposalCheckouts(handle)) return [];
    const task = (await store.getTask(taskId));
    const project = task ? (await store.getProject(task.projectId)) : undefined;
    if (!task || !project?.organizationId) return [];
    const catalog = (await store.listRepositories(project.organizationId));
    if (!catalog.length) return [];
    const explicit = (await store.taskMetadata(taskId))?.params?.repos;
    const wiki = (await store.projectWiki(task.projectId))?.repository;
    const sources = [
      ...(await store.listProjectRepositories(task.projectId)).map((attachment) => attachment.repository.sshUrl),
      ...((await store.effectiveProjectConfig(task.projectId)).repos ?? []),
      ...(Array.isArray(explicit) ? explicit : []),
      ...(wiki ? [wiki.sshUrl] : []),
    ].filter((source): source is string => typeof source === 'string' && source.length > 0);
    const development = worldRepos(handle).filter((repo) => repo.role !== 'project-wiki');
    const detached = development.filter((repo) => {
      const source = worldRepoSource(repo);
      return catalog.some((candidate) => sameRepository(candidate.sshUrl, source))
        && !sources.some((candidate) => sameRepository(candidate, source));
    });
    return detached.length < development.length ? detached : [];
  }

  /** A repository removed from a task's sources stops being one of its
   * repositories (legibench3#27: a companion repository attached for a moment
   * and detached again stayed in the world, and its landing asked GitHub for an
   * identity on a repository the project no longer had). Its folder stays in
   * the world as plain files; it is no longer published, reviewed or landed.
   * Commits on it that were never published are named to the agent, since only
   * attaching the repository again would publish them. */
  async function retireDetachedCheckouts(world: World, taskId: string): Promise<string[]> {
    // The stored list, not this opener's copy of it: another may have changed it since.
    const durable = (await store.currentWorld(taskId)) as WorldHandle | undefined;
    const retired = await detachedCheckouts(durable ?? world.handle, taskId);
    if (!retired.length) return [];
    const names = new Set(retired.map((repo) => repo.name));
    const commits = new Map<string, number>();
    for (const repo of retired) {
      const ahead = await commitsAheadOfPrBase(world, repo, worldRepoTarget(repo, world.handle.target ?? repo.base)).catch(() => undefined);
      commits.set(repo.name, ahead?.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0);
    }
    world.handle = durable ? (await store.updateWorldCheckouts(durable, (repos) => repos.filter((repo) => !names.has(repo.name)))) as WorldHandle
      : { ...world.handle, repos: worldRepos(world.handle).filter((repo) => !names.has(repo.name)) };
    for (const repo of retired) {
      (await record(taskId, 'world.repository-retired', {
        repo: repo.name, source: worldRepoSource(repo), commits: commits.get(repo.name) ?? 0 }));
      const unpublished = commits.get(repo.name) ?? 0;
      if (unpublished) await deps.checkpoints?.addNotice(taskId, `${repo.name} is no longer one of this task's repositories: `
        + `${worldRepoSource(repo)} was removed from the project's sources. Its folder stays in your world, but its `
        + `${unpublished} unpublished commit${unpublished === 1 ? '' : 's'} will not be proposed or landed unless the repository is attached again.`)
        .catch(() => undefined);
    }
    return [...names];
  }

  async function enrollLiveProjectRepositories(world: World, taskId: string): Promise<string[]> {
    // A view lands only its checkouts; the world's own list is its task's.
    if (isPullRequestView(world.handle) || proposalCheckouts(world.handle)) return [];
    await retireDetachedCheckouts(world, taskId);
    const task = (await store.getTask(taskId));
    if (!task) throw new Error(`no task ${taskId}`);
    const linked = (await store.listProjectRepositories(task.projectId));
    const added = await enrollWorldRepositories(world, linked, (await brokerAuthFor(world.handle, taskId)), { store,
      onEnrolled: async (enrolled) => {
        (await record(taskId, 'world.repository-enrolled', {
          repo: enrolled.name, source: worldRepoSource(enrolled), branch: enrolled.branch,
        }));
      } });
    return added.map((repo) => repo.name);
  }

  async function ensureRunnerLease(handleInput: WorldHandle, taskId: string): Promise<WorldHandle> {
    return (await leaseWorld(handleInput, taskId)).handle;
  }

  /** The world's handle with an active lease named in it; `taken` when this
   * call took and published that lease (rather than finding one). */
  async function leaseWorld(handleInput: WorldHandle, taskId: string): Promise<{ handle: WorldHandle; taken?: string }> {
    const handle = ((await store.currentWorld(handleInput.id)) ?? handleInput) as WorldHandle;
    if (!isRemote(handle.kind) || !deps.runners) return { handle };
    // A finished task's world was torn down on purpose. Leasing it would mark it
    // ready again and let recovery rebuild it (task #552: about 230 leases an
    // hour for eleven hours, for another task forking its agent).
    if ((await store.worldState(handle.id)) === 'released') throw new Error(await taskEnded(store, handle.id)
      ? `task ${handle.id}'s world was released when the task ended`
      : `task ${handle.id}'s computer was freed and none of its files were saved`);
    const existing = typeof handle.meta?.worldLeaseId === 'string' ? (await store.worldLease(handle.meta.worldLeaseId)) : undefined;
    if (existing?.state === 'active') return { handle };
    const projectId = String(handle.meta?.projectId ?? (await store.taskProjectIdAsync(taskId)) ?? '');
    const project = (await store.getProject(projectId));
    if (!project) throw new Error('cloud world has no owning project');
    const ctx = activityContext.current();
    let acquired: { leaseId: string; runnerPoolId: string };
    try {
      acquired = await timed('world.runner.wait', async () => deps.runners!.acquire({ project, taskId, worldId: handle.id, provider: handle.kind, world: handle,
        priority: (await store.taskPriority(taskId)), signal: ctx.cancellationSignal, waitUntil: leaseWaitDeadline(ctx.info),
        heartbeat: () => ctx.heartbeat({ waitingFor: 'world-capacity' }) }));
    } catch (error) {
      // Still queued when its activity must move on: a wait for a machine, not a timeout.
      if (error instanceof MachineQueued) throw capacityFailure(error);
      throw error;
    }
    // Admission waits outside the world's lock, so another opener may have
    // been admitted alongside this one (task #779: both in one millisecond).
    // The first to publish owns the world; this one gives its lease back, as
    // a reservation that never ran a machine (not the billed release path).
    const publication = await store.publishWorldLease(handle, acquired.leaseId, acquired.runnerPoolId)
      .catch(async (error) => { (await store.releaseWorldLease(acquired.leaseId)); throw error; });
    if (!publication.published) {
      (await store.releaseWorldLease(acquired.leaseId));
      return { handle: publication.handle as WorldHandle };
    }
    const next = publication.handle;
    (await store.setWorldState(next, 'ready'));
    (await record(taskId, 'world.lease-acquired', { leaseId: acquired.leaseId, runnerPoolId: acquired.runnerPoolId }));
    // It has its machine: it waits for room no longer, even while its world
    // opens (restoring project data can take an hour; pramana#149 kept the
    // queue's first place meanwhile and everyone behind it waited).
    await dequeue(store, taskId).catch(() => undefined);
    return { handle: next as WorldHandle, taken: acquired.leaseId };
  }

  /** The authority one task turn acts with: the stored task authorization (or
   *  the Avatar's), approved extensions, and the scope its platform token is
   *  minted for. Shared by the agent's turn and the task's own command
   *  (`runTaskCommand`), so a command never acts with more or less than its agent. */
  async function turnAuthority(args: { taskId: string; task: TaskInput; role: string; participant?: string; organizationId: string;
    avatar?: Awaited<ReturnType<typeof avatarForRole>> }) {
    const organizationId = args.organizationId;
    const participant = args.participant ?? defaultParticipant(args.role);
    const avatar = args.avatar;
    const orgVaultItems = new VaultItems(store, deps.broker, undefined, organizationId, participant);
    const approvedPermissions = (await new PermissionRequests(store, organizationId).extensionCaps(args.taskId, args.role));
    // Requesting human input is a non-removable safety valve for every task
    // agent. The API restricts task-scoped callers to their own task, so this
    // cannot be used to interrupt peer work or widen the agent's authority.
    // A delegation that lapsed only by the old 30-day clock is re-made from the
    // task's recorded grant while its person still acts here (#1078/#1080).
    let preparationTask = await store.getTask(args.taskId);
    if (preparationTask && deps.tokens) preparationTask = await restoreLapsedDelegations(store, deps.tokens, preparationTask);
    // An agent other than the main one acts with its own authority when it has
    // one (wiki features/collaboration-model); otherwise with the task's.
    const agentAuthorization = participantAuthorization(preparationTask?.params, participant);
    // A sub-task acts with its parent's authority as it is now (delegation.ts).
    const delegated = !agentAuthorization && !avatar && delegatedFromParent(preparationTask)
      ? await baseTaskAuthority(store, deps.authorization, preparationTask) : undefined;
    const storedAuthorization = (agentAuthorization
      ?? (delegated ? { ...preparationTask?.params?._authorization as object, ...delegated } : preparationTask?.params?._authorization)) as {
      capabilities?: string[];
      principal?: string;
      level?: string;
      scope?: 'projects' | 'organization' | 'global';
      projectIds?: string[];
      organizationId?: string;
      delegationId?: string;
      approvedProjectIds?: string[];
    } | undefined;
    // Projects approved for it by someone not acting for its person (an
    // Authorizer, another person) widen where it acts, as its person's (task #1307).
    const approvedProjects = !agentAuthorization && !avatar ? storedAuthorization?.approvedProjectIds ?? [] : [];
    const ownReach = storedAuthorization?.scope === 'projects' && storedAuthorization.projectIds?.length
      ? storedAuthorization.projectIds : [args.task.projectId];
    const reachedProjects = storedAuthorization?.scope === 'projects' || (!storedAuthorization?.scope && approvedProjects.length)
      ? [...new Set([...ownReach, ...approvedProjects])] : storedAuthorization?.projectIds;
    // A fork acting for an Avatar acts with what it chose of the Avatar's
    // authorization (stored backed by it), else all of it — and with nothing
    // when the Avatar no longer lets it play this role.
    const chosen = avatar && storedAuthorization?.principal === avatarPrincipal(avatar.id) ? storedAuthorization : undefined;
    const roleAllowed = !avatar || avatarAllows(avatar, (await avatarRoleFor(store, args.taskId, participant)));
    const delegatedAuthorization = chosen ?? avatar?.authorization;
    // A task may have been authorized by a routed Avatar without itself using
    // that Avatar as its role profile. Re-evaluate that delegation on every
    // turn so disabling the authorizer, narrowing its authority, or revoking
    // its backing principal immediately attenuates the task as well.
    const authorizingAvatarId = !avatar && storedAuthorization?.principal?.startsWith('avatar:')
      ? storedAuthorization.principal.slice(7) : undefined;
    const authorizer = authorizingAvatarId
      ? (await authorizingAvatar(store, { id: args.taskId, projectId: args.task.projectId }, storedAuthorization?.principal)) : undefined;
    const authorizingAvatarBackingCaps = authorizer
      ? (await avatarAuthorizationCapabilities(store, deps.authorization, authorizer, args.task.projectId))
      : [];
    const avatarGrant = avatar && roleAllowed
      ? (await avatarAuthorizationCapabilities(store, deps.authorization, avatar, args.task.projectId)) : [];
    const principalGrant = avatar
      ? chosen ? attenuate(chosen.capabilities ?? [], avatarGrant) : avatarGrant
      : authorizingAvatarId
        ? attenuate(storedAuthorization?.capabilities ?? [], authorizingAvatarBackingCaps)
        // (A sub-task's came from its parent's authority now, already so bounded.)
        : (await personGrantNow(deps.authorization, delegated ? undefined : storedAuthorization, args.task.projectId,
          storedAuthorization?.capabilities ?? args.task.grant ?? DEFAULT_GRANT, store));
    const grant = [...new Set([
      ...principalGrant,
      ...(avatar ? [] : (await orgVaultItems.extensionCaps(args.taskId))),
      ...approvedPermissions,
      'task:escalate',
    ])];
    // Approved permission extensions join the task grant. The role ceiling
    // admits that grant for declared agent roles; it does not raise the
    // selected level or bypass the task's scope and durable approval checks.
    const ceiling = avatar
      ? [...new Set(grant)]
      : [...new Set([...roleCeiling(args.role), ...approvedPermissions])];
    const effective = attenuate(ceiling, grant);
    const authorizationScope = storedAuthorization?.scope ?? (approvedProjects.length ? 'projects' as const : undefined);
    const delegatedScope = delegatedAuthorization?.scope;
    const mintScope = {
      principal: avatar ? avatarPrincipal(avatar.id)
        : args.task.parentTaskId ? `task:${args.task.parentTaskId}`
          : (agentAuthorization?.principal ?? args.task.grantPrincipal ?? 'system:legacy-task'),
      projectId: avatar ? (delegatedScope ? undefined : args.task.projectId)
        : authorizationScope ? undefined : args.task.projectId,
      projectIds: avatar
        ? delegatedScope === 'projects' ? delegatedAuthorization?.projectIds : undefined
        : authorizationScope === 'projects' ? reachedProjects : undefined,
      organizationId: avatar
        ? delegatedScope === 'global' ? undefined : (delegatedAuthorization?.organizationId ?? avatar.organizationId)
        : authorizationScope === 'global' ? undefined
          : (storedAuthorization?.organizationId ?? (await store.getProject(args.task.projectId))?.organizationId),
      // The stored authorization is the task's authority, its delegation (or
      // its having none) with it: every re-authorization re-makes or drops it
      // there, while the workflow input keeps the one the task started with.
      // That one only stands in for a task stored with no authorization at all
      // (tavya-error 4d13b46f42765a30, task #1307: an Authorizer widened #1269 to
      // more projects and dropped its delegation; the frozen one, for the
      // first project only, refused every turn).
      delegationId: avatar ? undefined : agentAuthorization ? agentAuthorization.delegationId
        : storedAuthorization ? storedAuthorization.delegationId : args.task.delegationId,
      externalIdentities: avatar?.githubAccountId ? { githubAccountId: avatar.githubAccountId } : undefined,
    };
    if (delegated && deps.tokens) {
      // A sub-task's delegation derives from its parent's: that one first.
      const parentTask = await store.getTask(preparationTask!.parentTaskId!);
      if (parentTask) await restoreLapsedDelegations(store, deps.tokens, parentTask);
      Object.assign(mintScope, await delegationReaching(store, deps.tokens, preparationTask!, mintScope));
    }
    // A grant that reaches further than the person's permission it carries is
    // never a failed turn: the turn acts where both hold, and its person is
    // asked, in one line, to let it work in the rest again (task #1307).
    let narrowed: NarrowedAuthority | undefined;
    if (mintScope.delegationId && deps.tokens && preparationTask
      && !(await deps.tokens.delegationCovers(mintScope.delegationId, mintScope))) {
      const cut = await deps.tokens.narrowToDelegation(mintScope.delegationId, mintScope, args.task.projectId);
      if (cut) {
        Object.assign(mintScope, { projectId: cut.scope.projectId, projectIds: cut.scope.projectIds, organizationId: cut.scope.organizationId });
        narrowed = await reportNarrowedAuthority({ store, authorization: deps.authorization, tokens: deps.tokens, record },
          { task: preparationTask, role: args.role, delegationId: mintScope.delegationId, kept: cut.scope, lost: cut.lost });
      }
    }
    // A turn acting for a person holds what came from them only while they still do: every check of
    // it asks again (TokenAuthority.check, `personBound`). What others gave it — approved permissions and
    // credentials, what it holds that its person did not hold even now — is kept
    // for the turn. An Authorizer's fork, or a task an Authorizer authorized, is bounded by the Authorizer instead.
    let beyondPerson: string[] | undefined;
    if (!avatar && !authorizingAvatarId && mintScope.delegationId && deps.authorization && deps.tokens) {
      const person = (await deps.tokens.delegationIdentity(mintScope.delegationId))?.humanUserId;
      if (person) {
        beyondPerson = await beyondPersonOf(deps.authorization, store, person, { projectId: args.task.projectId, organizationId },
          effective, [...approvedPermissions, ...(await orgVaultItems.extensionCaps(args.taskId))]);
      }
    }
    const beyondPersonProjects = beyondPerson && approvedProjects.length ? approvedProjects : undefined;
    // What only an approval gives the turn holds while its approver could still give it: every check of it asks
    // again (TokenAuthority.check, `approvedBy`; approvals.ts). What its own grant holds anyway needs no approver.
    const approvals = await turnApprovals(store, organizationId, args.taskId, args.role, effective, principalGrant, { credentials: !avatar });
    return { participant, preparationTask, orgVaultItems, grant, ceiling, effective, narrowed,
      mintScope: { ...mintScope, ...(beyondPerson ? { beyondPerson } : {}), ...(beyondPersonProjects ? { beyondPersonProjects } : {}),
        ...(approvals.length ? { approvals } : {}) } };
  }

  /** `recover: false` opens only a sandbox that is still there: a reader such
   * as a fork copying a session out never rebuilds another task's world. */
  async function openWorld(handle: WorldHandle, taskId = handle.id, options: { recover?: boolean } = {}): Promise<World> {
    const recover = options.recover !== false;
    // Pin access before admission, but never wait for capacity while holding a
    // transition lock: the previous owner needs that lock to release its lease.
    const releaseAccess = await worlds.holdAccess?.(handle.id);
    /** `woke`: the lease this call took to wake a parked world. */
    const open = async (woke?: string): Promise<World | undefined> => {
      const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
      if (isRemote(current.kind) && deps.runners) {
        const leaseId = current.meta?.worldLeaseId;
        if (typeof leaseId !== 'string' || (await store.worldLease(leaseId))?.state !== 'active') return undefined;
      }
      let world: World;
      try { world = await (recover ? worlds.open(current) : worlds.withoutRecovery(() => worlds.open(current))); }
      catch (e) {
        if (!recover) { await unwake(current, woke); throw e; }
        const recovered = await recoverVanishedWorld(current, taskId, e).catch(async (error) => { await unwake(current, woke); throw error; });
        if (!recovered) { await unwake(current, woke); throw e; }
        world = recovered;
      }
      return deps.resources ? await deps.resources.prepare(world) : world;
    };
    try {
      if (recover) await restoreHibernated(handle, taskId);
      for (;;) {
        const parked = (await store.worldState(handle.id)) === 'parked';
        // Only a lease this call took: an opener that lost the race to wake
        // it must not give back the winner's when its own open fails.
        const { taken } = await leaseWorld(handle, taskId);
        const woke = parked ? taken : undefined;
        const world = await (worlds.withOperation ? worlds.withOperation(handle.id, () => open(woke)) : open(woke));
        // One pull request of a task's world (SPEC §11.1): the task's world,
        // narrowed to that pull request's worktree.
        if (world) await wokeOrRan(handle, taskId, Boolean(woke));
        if (world && isPullRequestView(handle)) return await restorePullRequest(pullRequestView(world, handle), world);
        // The task's own proposal, without checkouts that are pull requests of their own.
        const only = proposalCheckouts(handle);
        if (world && only) return proposalView(world, only);
        if (world) return world;
        // A park already in flight may have released the lease while we waited
        // for its transition. Re-enter admission before opening the provider.
      }
    } catch (error) {
      const moving = await wakeRefused(handle, taskId, error).catch(() => undefined);
      throw worldUnreachable(handle, moving ? movingTo(error, moving) : error);
    } finally { releaseAccess?.(); }
  }

  /** Resource work of this workflow: any world it opens is opened as the
   * task's own turns open theirs (admitted, leased, parked when it waits). */
  function leasedResources<T>(work: (resources: import('../world/resources.js').ProjectResourceService) => Promise<T>): Promise<T | undefined> {
    const resources = deps.resources;
    if (!resources) return Promise.resolve(undefined);
    return resources.openingWith((handle) => openWorld(handle, handle.id), () => work(resources));
  }

  /** Bringing sub-tasks' or newer published data into a task's world
   * ("Bringing in … data" on its page): heartbeats, and progress as
   * `staging.progress` events the button shows. A disk with no room for it
   * fails once, not on every retry: only a bigger disk or freed space helps
   * (pramana #227 retried a full disk five times, 25 minutes). */
  async function bringingDataIn(taskId: string, operation: string,
    work: (work: SyncWork) => Promise<ResourceRefresh[] | undefined>): Promise<ResourceRefresh[]> {
    let context: ReturnType<typeof activityContext.current> | undefined;
    try { context = activityContext.current(); } catch { /* direct tests */ }
    let progress: SyncProgress | undefined;
    let reported = 0;
    const pulse = setInterval(() => {
      try { context?.heartbeat({ taskId, operation, ...(progress ? { progress } : {}) }); }
      catch { /* activity completion/cancellation */ }
    }, 5_000);
    try {
      return (await work({
        checkContinue: async () => { context?.cancellationSignal.throwIfAborted(); },
        onProgress: (next) => {
          progress = next;
          // The last figures of each step always go out, so the button never stops short of them.
          if (Date.now() - reported < STAGING_PROGRESS_EVERY_MS && next.bytes < next.totalBytes) return;
          reported = Date.now();
          void record(taskId, 'staging.progress', { ...next }).catch(() => undefined);
        },
      })) ?? [];
    } catch (error) {
      if (syncCannotRetry(error)) throw ApplicationFailure.create({ message: error instanceof Error ? error.message : String(error),
        type: 'resource-no-room', nonRetryable: true });
      throw providerUnavailable(error);
    } finally { clearInterval(pulse); }
  }

  /**
   * A hibernated world has no machine: it comes back from its checkpoint where
   * its task can run now (checkpoint.ts restoreWhereTaskRuns: Any routes it),
   * before any account is asked for room. Asking its old account first kept a
   * world hibernated because that account had no room (a stuck wake,
   * managed-compute § Queue) waiting there for good (pramana#137).
   */
  async function restoreHibernated(handle: WorldHandle, taskId: string): Promise<void> {
    const state = await store.worldState(handle.id);
    // `released` is for a world whose task ended. A live task's world marked so
    // was freed by an older release (tavya-error fdf6bf34930fa682: Free computer
    // after a failed save): it comes back from its latest save like a hibernated one.
    if (!isRemote(handle.kind) || !deps.checkpoints || (state !== 'hibernated' && state !== 'released')) return;
    if (await taskEnded(store, handle.id)) return;
    const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
    const checkpointId = state === 'hibernated' ? current.checkpointId : (await store.latestWorldCheckpoint(handle.id))?.id;
    if (!checkpointId) return;
    (await record(taskId, 'world.recovering', { checkpointId, reason: state }));
    const restored = await deps.checkpoints.restoreWhereTaskRuns(checkpointId, current);
    (await record(taskId, 'world.recovered', { checkpointId, generation: restored.generation, provider: restored.kind }));
  }

  /** A world opened: it no longer waits for room. */
  async function wokeOrRan(handle: WorldHandle, taskId: string, woke = false): Promise<void> {
    await dequeue(store, taskId).catch(() => undefined);
    // A machine started: an account ceiling it passes was too low.
    if (woke && isRemote(handle.kind)) {
      const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
      const organizationId = current.meta?.funding === 'managed' ? MANAGED_COMPUTE
        : (await store.getProject(String(current.meta?.projectId ?? (await store.getTask(taskId))?.projectId ?? '')))?.organizationId;
      if (organizationId) await forgetCeiling(store, organizationId, current.kind).catch(() => undefined);
    }
    if (await store.kvGet(wakeFullKey(handle.id))) await store.kvDelete(wakeFullKey(handle.id));
  }

  /** A parked world its account had no room to wake: the task waits its turn
   * for that account, and the lifecycle sweep moves it elsewhere once the
   * wait has lasted (WAKE_RELOCATE_AFTER_MS, runners.ts). */
  async function wakeRefused(handle: WorldHandle, taskId: string, error: unknown): Promise<string | undefined> {
    if (!isRemote(handle.kind) || !capacityCause(error)) return undefined;
    const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
    const project = await store.getProject(String(current.meta?.projectId ?? (await store.getTask(taskId))?.projectId ?? ''));
    const organizationId = project?.organizationId;
    if (!organizationId) return;
    const computer = current.meta?.machine as { cpu?: number; diskGb?: number } | undefined;
    const scope = current.meta?.funding === 'managed' ? MANAGED_COMPUTE : organizationId;
    await enqueue(store, { taskId, organizationId, account: accountKey(scope, current.kind),
      ...(computer?.cpu !== undefined ? { cpu: computer.cpu } : {}), ...(computer?.diskGb !== undefined ? { diskGb: computer.diskGb } : {}) });
    // The provider showed what its account really holds (a staging server shares it):
    // until a machine passes it, no wake there is tried for nothing (pramana#231).
    const limit = (capacityCause(error) as ProviderCapacityFull).limit;
    if (limit) await noteCeiling(store, scope, current.kind, limit, { taskId, worldId: handle.id,
      ...(computer?.cpu !== undefined ? { cpu: computer.cpu } : {}), ...(computer?.diskGb !== undefined ? { diskGb: computer.diskGb } : {}) }).catch(() => undefined);
    if ((await store.worldState(handle.id)) === 'parked' && !(await store.kvGet(wakeFullKey(handle.id))))
      await store.kvSet(wakeFullKey(handle.id), JSON.stringify({ since: Date.now(), generation: current.generation ?? 1 }));
    // Where the lifecycle sweep will move it, within the minute, so its wait can say so.
    return await deps.checkpoints?.whereElsewhere(current).catch(() => undefined);
  }

  /** A cloud world that cannot be woken or reached right now (a provider
   * outage, a provider limit that is full, a lost connection) is
   * infrastructure for every activity, not only an agent's turn: the
   * workflow waits it out, then asks a person (pramana#56: Hetzner's full CPU
   * limit reached the workflow as a plain error and failed the task). */
  function worldUnreachable(handle: WorldHandle, error: unknown): unknown {
    if (error instanceof WorldBusy) return providerUnavailable(error);
    if (error instanceof ApplicationFailure || !isRemote(handle.kind) || !isTransportError(error)) return error;
    const full = capacityFailure(error);
    if (full) return full;
    return ApplicationFailure.create({ message: error instanceof Error ? error.message : String(error), type: 'world-infra',
      nonRetryable: false, cause: error instanceof Error ? error : undefined });
  }

  /** A wake that failed leaves the world as it was: parked, the lease it took
   * released. Marked ready with a lease held, nothing parks or hibernates it
   * again (pramana#60: a cancelled task's world, waking to be suspended, met a
   * full Hetzner CPU limit and kept its 120 GB volume and its lease). Runs
   * under the world's operation lock: an opener that shared the lease finds it
   * gone and asks for capacity again. */
  async function unwake(current: WorldHandle, woke: string | undefined): Promise<void> {
    if (!woke || current.meta?.worldLeaseId !== woke) return;
    try {
      (await deps.runners?.release(woke, current.kind));
      const now = ((await store.currentWorld(current.id)) ?? current) as WorldHandle;
      if ((now.generation ?? 1) !== (current.generation ?? 1)) return;
      (await store.updateWorldMeta(now, { worldLeaseId: null }));
      (await store.setWorldState(((await store.currentWorld(current.id)) ?? now) as WorldHandle, 'parked'));
    } catch (error) {
      console.warn(`[world] ${current.id}: could not return a world that failed to wake to parked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A remote sandbox can vanish out-of-band while a task is parked (provider GC,
  // eviction, an incident). The parked world already carries a checkpoint (taken
  // at park time above), so re-provision a fresh sandbox from it and carry on with
  // the same branch/files and the same agent session — instead of surfacing a raw
  // provider "sandbox not found" the task can never get past. Gated on
  // probe === 'missing', so a transient open error never discards good in-sandbox
  // state by reverting to the checkpoint. The restored world registers under the
  // same world id, so every later openWorld() (which re-resolves currentWorld via
  // ensureRunnerLease) transparently uses it.
  /** The parent's resource versions a sub-task starts from: only versions of
   * this project's own attachments count. */
  async function parentResourceRevisions(projectId: string, taskId: string): Promise<Record<string, string>> {
    const recorded = (await store.getTask(taskId))?.params?.[PARENT_RESOURCES_PARAM];
    if (!recorded || typeof recorded !== 'object') return {};
    const revisions: Record<string, string> = {};
    for (const [attachmentId, revisionId] of Object.entries(recorded as Record<string, unknown>)) {
      const revision = typeof revisionId === 'string' ? await store.getResourceRevision(revisionId) : undefined;
      if (revision?.attachmentId === attachmentId && (await store.getResourceAttachment(attachmentId))?.projectId === projectId)
        revisions[attachmentId] = revision.id;
    }
    return revisions;
  }

  async function recoverVanishedWorld(handle: WorldHandle, taskId: string, cause: unknown): Promise<World | undefined> {
    if (!isRemote(handle.kind) || !deps.checkpoints) return undefined;
    // A finished task's world is deliberately gone. Without this guard a stray
    // open on a released handle (a retried activity, a late artifact fetch, an
    // MCP call holding the old handle) would probe 'missing' — correctly, it was
    // destroyed — and re-provision a fresh billable sandbox for a done task.
    if ((await store.worldState(handle.id)) === 'released' || await taskEnded(store, handle.id)) return undefined;
    const checkpointId = handle.checkpointId ?? ((await store.currentWorld(handle.id)) as WorldHandle | undefined)?.checkpointId;
    if (!checkpointId) return undefined;
    const state = await worlds.probe(handle).catch(() => undefined);
    if (state !== 'missing') return undefined; // transient/parked → keep the original error
    (await record(taskId, 'world.recovering', { checkpointId, reason: (cause instanceof Error ? cause.message : String(cause)).slice(0, 200) }));
    try {
      const restored = await deps.checkpoints.restoreWhereTaskRuns(checkpointId, handle);
      const opened = await worlds.open(await ensureRunnerLease(restored, taskId));
      (await store.setWorldState(((await store.currentWorld(restored.id)) ?? restored) as WorldHandle, 'ready'));
      (await record(taskId, 'world.recovered', { checkpointId, generation: restored.generation }));
      return opened;
    } catch (error) {
      (await record(taskId, 'world.recover-failed', { checkpointId, detail: (error instanceof Error ? error.message : String(error)).slice(0, 300) }));
      return undefined; // fall through to the original provider error
    }
  }

  /** Make the task's live project-wiki checkout host-readable for prompt
   * assembly. Local providers already expose it directly; remote providers are
   * copied into a short-lived snapshot through the provider-neutral file API. */
  async function projectWikiPromptSnapshot(world: World): Promise<{ root: string; release(): void } | undefined> {
    const repo = worldRepos(world.handle).find((candidate) => candidate.role === 'project-wiki');
    if (!repo) return undefined;
    if (fs.existsSync(repo.root)) return { root: repo.root, release: () => {} };

    const worldRoot = world.handle.root.replace(/\\/g, '/').replace(/\/+$/, '');
    const repoRoot = repo.root.replace(/\\/g, '/').replace(/\/+$/, '');
    const prefix = path.posix.relative(worldRoot, repoRoot);
    if (prefix.startsWith('..') || path.posix.isAbsolute(prefix))
      throw new Error('project Memory is outside the task world');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-wiki-prompt-'));
    try {
      const snapshotFiles = new Map<string, string>();
      const listed = await world.exec('bash', ['-lc',
        "set -o pipefail; find . -type d '(' -name .git -o -name node_modules ')' -prune -o -type f '(' -name SKILL.md -o -name MEMORY.md ')' -print0 | head -c 2097153"],
        { cwd: repo.root, timeoutMs: 30_000 });
      if (listed.code !== 0 || Buffer.byteLength(listed.stdout) > 2 * 1024 * 1024)
        throw new Error('listing project Memory failed or exceeded its limit');
      const files = listed.stdout.split('\0').filter(Boolean);
      if (files.length > 2000) throw new Error('project Memory has too many pages');
      for (const listedFile of files) {
        const file = path.posix.join(prefix, listedFile.replace(/^\.\//, ''));
        if (prefix && file !== prefix && !file.startsWith(`${prefix}/`)) continue;
        const rel = prefix ? file.slice(prefix.length).replace(/^\/+/, '') : file;
        if (!rel || rel === '.git' || rel.startsWith('.git/')) continue;
        const target = path.resolve(root, rel);
        if (target !== root && !target.startsWith(`${root}${path.sep}`))
          throw new Error('invalid file path in the project Memory checkout');
        snapshotFiles.set(file, target);
      }
      await mapBatches([...snapshotFiles], async ([file, target]) => {
        const content = await world.readFileBuffer(file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      });
      return { root, release: () => fs.rmSync(root, { recursive: true, force: true }) };
    } catch (error) {
      fs.rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }

  /** Whether this activity's workflow run is the task's: the run its pin names
   * or, with no pin (a task started straight from creation or by a trigger, or
   * between continue-as-new runs), the workflow id's only live run, this one. */
  async function runOwnsTask(taskId: string): Promise<boolean> {
    let runId: string | undefined;
    try { runId = activityContext.current().info.workflowExecution?.runId; } catch { /* direct tests */ }
    const pinned = (await store.taskMetadata(taskId))?.params._workflowRunId;
    return Boolean(runId) && (!pinned || pinned === runId);
  }

  /** The world a task acts on, from the handle its workflow holds. A workflow
   * keeps the handle it created, while a restore (a move to another provider, a
   * resize, a recovery) registers a newer generation within the same run. The
   * current generation is the caller's when this run owns `taskId`, the task
   * whose handle it is: the world's own task (as destroyWorld does), or a pull
   * request that waits in its task's world (SPEC §11.1), which gets its view
   * laid over the current generation. Or when `fenced`: the lifecycle sweep's
   * park runs in a workflow of its own, and the fence it checks before acting
   * (the task's last publication) is what says the wait is the task's latest.
   * Anything else gets the handle back unchanged, for the caller's own checks
   * to refuse. Before, only the world's own task's run was given the current
   * generation: a pull request's park and the sweep's took the handle as
   * recorded, failed their generation check and returned without a word, so a
   * world restored even once was never parked by them (DharmaArtha, 2026-12:
   * a managed Fly machine ran 168 hours through a 7-day timer). */
  async function ownWorld(handle: WorldHandle, taskId = handle.id, fenced = false): Promise<WorldHandle> {
    const current = (await store.currentWorld(handle.id)) as WorldHandle | undefined;
    if (!current || (current.generation ?? 1) <= (handle.generation ?? 1)) return handle;
    if (!fenced && !(await runOwnsTask(taskId))) return handle;
    return isPullRequestView(handle) ? viewHandle(current, handle) : current;
  }

  async function maintainWaitingWorld(taskId: string, view: LifecyclePublication, fence: string, retryFailure = true,
    swept?: SweptPark, progress?: () => void): Promise<void> {
    const recorded = (view.world ?? view.state.recoveryWorld) as WorldHandle | undefined;
    const waitingWorld = recorded && await ownWorld(recorded, taskId, !!swept);
    // A job wait needs the world running: parking would freeze the job.
    if (!leavesWorldIdle(view) || !waitingWorld || !worlds.get(waitingWorld.kind).parkable) return;
    // A branch's pull request (SPEC §11.1) waits in its task's world, where the
    // task's agent may be working: that world is idle only when the task
    // leaves it idle too. Parking it on the pull request's wait alone stopped
    // the machine under a running agent (pramana#137, 2026-11-09). What
    // happens to the world is recorded on the task whose world it is.
    const sharedWith = isPullRequestView(recorded) && waitingWorld.id !== taskId ? waitingWorld.id : undefined;
    const worldTask = sharedWith ?? taskId;
    const worldEvent = (type: string, payload: Record<string, unknown>) =>
      record(worldTask, type, sharedWith ? { ...payload, pullRequest: taskId } : payload);
    let ctx: ReturnType<typeof activityContext.current> | undefined;
    try { ctx = activityContext.current(); } catch { /* direct tests */ }
    // Carry the publication cursor in the opaque fence so retries and the
    // separate lifecycle activity use the same follow-up boundary. Historical
    // fences lack a cursor and retain their original behavior.
    const publicationSeq = Number(fence.split(':')[0]);
    const parkingTrace = await installationTiming(store, { taskId }, row => record(taskId, 'timing', { ...row }));
    // Whether the last `valid()` said no only because something holds the world
    // (an access): that is waited out, never taken for a superseded wait.
    let inUse = false;
    /** The access the park waited for, recorded with the park. */
    let accessWait: { waitedMs: number; holders: string[] } | undefined;
    const valid = async () => {
      inUse = false;
      progress?.();
      ctx?.cancellationSignal.throwIfAborted();
      const superseding = Number.isSafeInteger(publicationSeq)
        ? (await store.eventsSince(taskId, publicationSeq, undefined, true)).find(event =>
          event.type === 'conversation.message' || event.type === 'task.cancel-requested'
            || event.type === 'task.transition-requested') : undefined;
      if (superseding) {
        await record(taskId, 'world.park-deferred', { reason: superseding.type === 'task.cancel-requested'
          ? 'accepted-cancellation' : superseding.type === 'task.transition-requested' ? 'accepted-transition' : 'accepted-follow-up' });
        return false;
      }
      if (await worlds.hasActiveAccess?.(waitingWorld.id)) { inUse = true; return false; }
      if (sharedWith) {
        const owner = (await store.taskMetadata(sharedWith))?.lastView;
        if (!owner || !leavesWorldIdle(owner)) return false;
      }
      const current = (await store.currentWorld(waitingWorld.id)) as WorldHandle | undefined;
      if ((await store.worldState(waitingWorld.id)) === 'released') return false;
      if (current && (current.kind !== waitingWorld.kind
        || (current.generation ?? 1) !== (waitingWorld.generation ?? 1))) return false;
      const ownLease = typeof current?.meta?.worldLeaseId === 'string'
        && (await store.worldLease(current.meta.worldLeaseId))?.state === 'active' ? 1 : 0;
      if ((await store.activeWorldLeaseCount(waitingWorld.id)) > ownLease) return false;
      const task = (await store.taskMetadata(taskId));
      const saved = task?.lastView;
      return (await store.kvGet(`view-lifecycle:${taskId}`)) === fence
        && saved?.updatedAt === view.updatedAt && saved.status === view.status && saved.stage === view.stage
        && JSON.stringify(saved.waitingFor) === JSON.stringify(view.waitingFor)
        // The sweep's park runs in a workflow of its own: the fence (renewed by
        // every publication of any run) is what says the wait is still current.
        && (swept || !task?.params._workflowRunId || !ctx
          || task.params._workflowRunId === ctx.info.workflowExecution?.runId);
    };
    const deferred = new Error('waiting-world maintenance superseded');
    const checkContinue = async () => { if (!(await valid())) throw deferred; };
    const maintain = async () => {
      if (!(await valid())) return;
      const before = await parkingTrace.measure('lifecycle.status', () => worlds.status(waitingWorld));
      // The task's own park got there first (the sweep waited for its
      // operation lock): it already did the accounting and said so.
      if (swept && before !== 'ready') return;
      if (!(await valid())) return;
      // A wait for a model login comes between the end of the agent's pause
      // and its next turn: nobody chose it, and the jobs that pause watched
      // (pause refuses to leave any unwatched) are still the agent's work. A
      // park would stop them on a VM and freeze them in a sandbox (rw-data#3,
      // 2026-11-19: every resume during a quota hold rebooted the machine and
      // killed the collection jobs). The world parks at a later wait instead.
      if (before === 'ready' && view.waitingFor?.kind === 'account') {
        const running = await parkingTrace.measure('lifecycle.running-jobs', async () => {
          try {
            const world = await openWorld(waitingWorld, taskId);
            return (await jobStatuses(world, await listJobs(world))).filter(job => job.state === 'running').map(job => job.id);
          } catch { return []; } // Unreadable: park as before rather than keep a broken world up.
        });
        if (running.length) {
          await worldEvent('world.park-deferred', { reason: 'jobs-running', jobs: running });
          return;
        }
        if (!(await valid())) return;
      }
      if (before === 'ready') {
        if (deps.checkpoints) {
          try {
            // The branch is the portable checkpoint's committed layer. Push
            // it through the trusted broker before capturing the dirty delta.
            if (isRemote(waitingWorld.kind)) {
              const remoteWorld = await parkingTrace.measure('lifecycle.open', () => withTiming(parkingTrace, () => openWorld(waitingWorld, taskId)));
              if (!(await valid())) return;
              const projectId = String(remoteWorld.handle.meta?.projectId ?? (await store.getTask(taskId))?.projectId ?? '');
              if ((await store.listProjectRepositories(projectId)).length) {
                await parkingTrace.measure('lifecycle.enroll-repositories', () => enrollLiveProjectRepositories(remoteWorld, taskId));
                if (!(await valid())) return;
                const pushed = await parkingTrace.measure('lifecycle.publish-branch', () => withTiming(parkingTrace, () => publishTaskBranch(remoteWorld, taskId, true, true)));
                if (pushed.skipped.length) {
                  const reason = `could not persist branch for ${describePublishFailures(pushed)}`;
                  await markBranchUnpublished(store, remoteWorld.handle, reason);
                  throw new Error(reason);
                }
                await clearBranchUnpublished(store, remoteWorld.handle.id);
                (await record(taskId, 'push.branch', { branch: remoteWorld.handle.branch, repos: pushed.pushed, reason: 'checkpoint' }));
              }
            }
            if (!(await valid())) return;
            const checkpoint = await parkingTrace.measure('lifecycle.checkpoint', () => deps.checkpoints!.checkpoint(waitingWorld, { checkContinue, reuseClean: true }));
            (await worldEvent('checkpoint.created', { checkpointId: checkpoint.id,
              generation: checkpoint.generation, bytes: checkpoint.filesystemDelta?.bytes ?? 0 }));
          } catch (error) {
            if (error === deferred) return;
            if (ctx?.cancellationSignal.aborted) throw error;
            (await worldEvent('checkpoint.warning', { warning: error instanceof Error ? error.message : String(error),
              ...(error instanceof CheckpointRefusedError && error.files.length ? { files: error.files } : {}) }));
            // The world still parks, but hibernation must not trust an older checkpoint.
            await markCheckpointStale(store, waitingWorld, error instanceof Error ? error.message : String(error));
          }
        }

        if (!(await valid())) return;
        // A parked world's browser is not checkpointed: keep its sessions, then free them.
        await settleSessions(worldTask, async () => browserOutlivesTurns(waitingWorld.kind) ? openWorld(waitingWorld, taskId) : undefined, true);
        if (!(await valid())) return;
        await parkingTrace.measure('lifecycle.park', () => withTiming(parkingTrace, () => worlds.park(waitingWorld)));
      }
      // Retry after a worker crash between parking and lease cleanup must finish
      // the accounting even when the provider is already parked.
      if ((before === 'ready' || before === 'parked') && await worlds.status(waitingWorld) === 'parked') {
        const current = ((await store.currentWorld(waitingWorld.id)) ?? waitingWorld) as WorldHandle;
        const leaseId = typeof current.meta?.worldLeaseId === 'string' ? current.meta.worldLeaseId : undefined;
        if (leaseId) {
          (await deps.runners?.release(leaseId, current.kind));
          (await store.updateWorldMeta(current, { worldLeaseId: null }));
        }
        (await store.setWorldState(((await store.currentWorld(waitingWorld.id)) ?? waitingWorld) as WorldHandle, 'parked'));
        (await worldEvent('world.parked', { provider: waitingWorld.kind, reason: view.waitingFor?.kind ?? view.stage,
          ...(accessWait ? { waitedForAccessMs: accessWait.waitedMs, heldBy: accessWait.holders } : {}) }));
        // A park only the sweep made: a miss of any kind stays visible.
        if (swept && before === 'ready') (await worldEvent('world.park-swept', { task: taskId,
          waitingFor: view.waitingFor?.kind ?? view.status, idleMs: swept.idleMs }));
      }
    };
    try {
      // Keep quick replies and Review decisions out of expensive checkpoint work.
      // Do not hold the world's operation lock during this interruptible grace.
      // Neither the grace nor the wait for an access outlasts the wait itself:
      // the workflow's timer runs on only once this park returns.
      const waitEnds = typeof view.waitingFor?.until === 'number' ? view.waitingFor.until : Infinity;
      const idleUntil = Math.min(view.updatedAt + 15_000, Date.now() + 15_000, waitEnds);
      while (Date.now() < idleUntil) {
        if (!(await valid()) && !inUse) return;
        await new Promise(resolve => setTimeout(resolve, Math.min(250, idleUntil - Date.now())));
      }
      if (Date.now() >= waitEnds) return; // Over before it could park: nothing to save.
      // An access that holds the world (a request reading it, an activity
      // still in it) is waited out briefly, not taken as the end of the wait
      // (tavya#1599); one that outlasts PARK_IN_USE_WAIT is left to the sweep.
      // The wait is outside the operation lock, which its holder may need to
      // finish (an opener pins the world, then opens it under that lock).
      const waitStarted = Date.now();
      const deadline = Math.min(waitStarted + PARK_IN_USE_WAIT.ms, waitEnds);
      for (;;) {
        while (!(await valid())) {
          if (!inUse) return;
          const holders = await worlds.accessHolders?.(waitingWorld.id).catch(() => []) ?? [];
          accessWait = { waitedMs: Date.now() - waitStarted, holders };
          if (Date.now() >= deadline) {
            await worldEvent('world.park-deferred', { reason: 'in-use', waitedMs: accessWait.waitedMs, heldBy: holders });
            return;
          }
          ctx?.heartbeat({ phase: 'waiting-world', waitingFor: 'world-access' });
          await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(PARK_IN_USE_WAIT.roundMs, deadline - Date.now()))));
        }
        await parkingTrace.measure('lifecycle.waiting-publication', () => worlds.withOperation ? worlds.withOperation(waitingWorld.id, maintain) : maintain());
        // Something took the world while the park worked toward it: wait for it again.
        if (!inUse) return;
      }
    } catch (error) {
      if (ctx?.cancellationSignal.aborted) throw error;
      if (retryFailure) throw error; // Separate maintenance retries without republishing status.
      (await worldEvent('world.warning', { warning: `could not park waiting world: ${error instanceof Error ? error.message : String(error)}` }));
    }
  }

  /** The saved record of a draft sub-task its parent was asked to start: still
   * a draft, or prepared by an earlier attempt of this activity and never run. */
  async function queuedDraft(taskId: string, parentTaskId: string): Promise<TaskRecord> {
    const draft = (await store.getTask(taskId));
    const unavailable = (why: string) => ApplicationFailure.create({ message: why, type: 'subtask-draft-unavailable', nonRetryable: true });
    if (!draft || draft.parentTaskId !== parentTaskId) throw unavailable('it is no longer a draft sub-task of this task (it was deleted)');
    if (!draft.params?.draft && draft.lastView) throw unavailable('it has already started');
    return draft;
  }

  /** A sub-task's record and input: its parent's branch pushed and its
   * writable project data saved for it to start from (prepareChildTask). */
  async function prepareChild(args: PrepareChildArgs, work: { checkContinue: () => Promise<void>;
    onProgress: (progress: ResourceSaveProgress) => void }): Promise<TaskInput> {
    const draft = args.draftTaskId ? (await queuedDraft(args.draftTaskId, args.parentTaskId)) : undefined;
    if (draft) {
      const { prompt, ...fields } = draft.params;
      const ownFields = Object.fromEntries(Object.entries(fields).filter(([name]) => name.startsWith('agent:') || name === 'computer'));
      args = { ...args, title: draft.title, prompt: String(prompt ?? ''),
        ...(Object.keys(ownFields).length ? { params: ownFields as SubTaskRequest['params'] } : {}),
        // What its agent attached when it saved it (checked then; a person may have changed them since).
        ...(Array.isArray(fields.images) && fields.images.length ? { images: fields.images as unknown as SubTaskRequest['images'] } : {}),
        ...(Array.isArray(fields.files) && fields.files.length ? { files: fields.files as unknown as SubTaskRequest['files'] } : {}) };
    }
    // Its attachments are its parent's agent's word until checked here, as a message's are at the gateway.
    const attached = await subTaskAttachments(store, args.projectId, { images: args.images, files: args.files })
      .catch((error: unknown) => { throw ApplicationFailure.create({ message: error instanceof Error ? error.message : String(error), type: 'invalid-attachments', nonRetryable: true }); });
    const parent = (await store.getTask(args.parentTaskId));
    // It runs on its parent's own Computer unless it chose another: a parent
    // that sized itself for the work gives its sub-tasks the same machine, not
    // the project's defaults (one sub-task each took 8 CPUs of a shared 16).
    const computer = childComputer(parent?.params, args.params?.computer);
    if (computer || args.params?.computer) {
      const { computer: _own, ...rest } = args.params ?? {};
      args = { ...args, params: { ...rest, ...(computer ? { computer } : {}) } as SubTaskRequest['params'] };
    }
    // And its parent's own Do agent, unless it chose one: a parent on Codex
    // with the organization's OpenAI key had sub-tasks on the installation's
    // default (Claude), which with no Claude login ran on tavya's credit (#1170).
    const agent = args.pullRequest || args.params?.['agent:do'] ? undefined : inheritedAgent(parent?.params);
    if (agent) args = { ...args, params: { ...args.params, 'agent:do': agent } as SubTaskRequest['params'] };
    const currentProject = (await store.getProject(args.projectId));
    // Its Task defaults (several branches, remote policy, landing authority)
    // resolve as a new task's do: its own value, then the project's and
    // organization's rows, then the default (effectiveProjectConfig). They once
    // came from the project's config, a copy Task defaults never showed.
    const ownMultiPr = (args.params as Record<string, unknown> | undefined)?.multiPr;
    const project = currentProject ? { ...(await store.effectiveProjectConfig(currentProject)),
      ...(typeof ownMultiPr === 'boolean' ? { multiPr: ownMultiPr } : {}) } : args.project;
    const parentHandle = (await store.currentWorld(args.parentTaskId)) as WorldHandle | undefined;
    if (parentHandle && isRemote(parentHandle.kind) && !args.pullRequest) {
      const parentWorld = await openWorld(parentHandle);
      // A parent world that stays unreachable through the transport's own
      // reconnects is infrastructure, waited out, never the asking agent's
      // failure (pramana#39/#43: "the SSH connection to the VM was lost").
      try { await enrollLiveProjectRepositories(parentWorld, args.parentTaskId); }
      catch (error) { throw worldUnreachable(parentHandle, error); }
      // A project without repositories has no branch to seed: its child starts
      // from an empty world like its parent (upgrade rehearsal, #421).
      if (worldRepos(parentWorld.handle).length) {
        const persisted = await publishTaskBranch(parentWorld, args.parentTaskId, false, true);
        if (!persisted.pushed.length || persisted.skipped.length) {
          const message = `could not seed the parent branch for the child task${persisted.skipped.length ? `: ${describePublishFailures(persisted)}` : ''}`;
          if (persisted.unreachable) throw ApplicationFailure.create({ message, type: 'world-infra', nonRetryable: false });
          throw new Error(message);
        }
        (await record(args.parentTaskId, 'push.branch', {
          branch: parentWorld.handle.branch, repos: persisted.pushed, reason: 'subtask-bootstrap',
        }));
      }
    }
    // The parent's copies of its writable resources, saved for the child to
    // start from, as its branch was pushed above.
    const resourceRevisions = parentHandle && deps.resources && !args.pullRequest ? (await leasedResources((resources) => resources.snapshotForks(parentHandle, work)))! : {};
    let idempotencyKey: string | undefined;
    try {
      const { info } = activityContext.current();
      if (info.workflowExecution) idempotencyKey = `${args.parentTaskId}:${info.workflowExecution.runId}:${info.activityId}`;
    } catch { /* Direct calls represent distinct requests. */ }
    // The child's own agent fields first: its prompt and the parent's branch always win.
    const childParams = { ...args.params, prompt: args.prompt, ...attached, base: args.base, target: args.target,
      [REPOSITORY_BRANCHES_RESOLVED_PARAM]: true,
      ...(Object.keys(resourceRevisions).length ? { [PARENT_RESOURCES_PARAM]: resourceRevisions } : {}),
      // Stored so a replacement run of this child, which is rebuilt from
      // its record, keeps the parent's profiles as this first run does.
      ...(args.profiles ? { profiles: args.profiles } : {}) };
    let child: TaskRecord;
    if (draft) {
      // What else the draft holds (a Computer a person set, its tags) stays.
      const { _queuedAt: _queued, ...kept } = draft.params;
      (await store.updateTaskParams(draft.id, { ...kept, ...childParams, draft: true }));
      (await store.clearDraft(draft.id));
      child = (await store.getTask(draft.id))!;
      (await record(args.parentTaskId, 'subtask.started', { childTaskId: child.id, title: args.title }));
    } else {
      // Who set its max price: the agent that created it with one (it never takes its parent's).
      const priceBy = childPriceBy(normalizeComputer(args.params?.computer),
        { by: `task:${args.parentTaskId}`, label: `#${parent?.num ?? args.parentTaskId}'s agent`, at: Date.now() });
      child = (await store.createTask({
        projectId: args.projectId,
        idempotencyKey,
        listId: parent?.listId,
        title: args.title,
        workflow: 'software-dev',
        workflowVersion: parent?.workflowVersion ?? '1.0.0',
        params: { ...childParams, ...(priceBy ? { [MAX_PRICE_BY_PARAM]: priceBy } : {}) },
        parentTaskId: args.parentTaskId,
        createdBy: { kind: 'task-agent', taskId: args.parentTaskId, role: 'do' },
        assignee: { kind: 'task-agent', taskId: args.parentTaskId, role: 'do' },
      }));
      (await record(args.parentTaskId, 'subtask.created', { childTaskId: child.id, title: args.title, ...(args.pullRequest ? { pullRequest: true } : {}) }));
    }
    // Least-privilege grant (SPEC §8.2): the child's delegation caps are attenuated
    // by the parent's authority now (task-authority.ts), and its merge cap is scoped
    // to EXACTLY the parent's branch (which the parent owns and merges into). If no
    // branch is known, the child gets no merge capability — never a broad fallback.
    // This is the record it starts with; every turn it acts with its parent's
    // authority as it is then (delegation.ts).
    const parentNow = parent ? await taskAuthorityNow(store, deps.authorization, parent, { grant: args.parentGrant }) : undefined;
    const currentGrant = parentNow?.capabilities ?? args.parentGrant ?? [];
    const delegation = attenuate(CHILD_TASK_CEILING, currentGrant);
    const mergeBack = args.parentBranch && allows(currentGrant, `merge-into:${args.parentBranch}`)
      ? [`merge-into:${args.parentBranch}`] : [];
    // A sub-task without a computer holds back the irreversible capabilities,
    // as any task without one does (wiki features/computerless-tasks).
    const heldBack = isComputerless((computer && project ? applyComputer(project, computer) : project)?.worldProvider)
      ? IRREVERSIBLE_CAPABILITIES : [];
    const grant = withoutCapabilities([...delegation, ...mergeBack], heldBack);
    const parentAuthorization = parent?.params?._authorization as { delegationId?: string } | undefined;
    // The child's human delegation reaches as far as its tokens will: its parent's scope.
    const humanDelegation = parent && parentAuthorization?.delegationId && deps.tokens
      ? (await deps.tokens.deriveHumanDelegation(parentAuthorization.delegationId, { taskId: child.id,
          ...tokenScopeOf(parentNow!, args.projectId,
            (await store.getProject(args.projectId))?.organizationId) }))
      : undefined;
    (await store.updateTaskParams(child.id, {
      ...child.params,
      _authorization: { profileId: DELEGATED_PROFILE, principal: `task:${args.parentTaskId}`,
        capabilities: grant, attenuated: true, ...(heldBack.length ? { heldBack } : {}),
        ...(humanDelegation ? { delegationId: humanDelegation.id } : {}) },
      ...(humanDelegation?.externalIdentities?.githubAccountId
        ? { _githubAccountId: humanDelegation.externalIdentities.githubAccountId } : {}),
    }));
    child = (await store.getTask(child.id))!;
    const input: TaskInput = {
      taskId: child.id,
      projectId: args.projectId,
      title: args.title,
      prompt: args.prompt,
      ...attached,
      base: args.base,
      target: args.target,
      parentTaskId: args.parentTaskId,
      // Its world is made from this: where it runs and how big that machine is.
      project: computer && project ? applyComputer(project, computer) : project && withoutCheckoutsIfComputerless(project),
      profiles: args.profiles,
      // Each agent field overrides the inherited profile for its role, as the
      // same field does for create_task.
      ...(args.params ? { agents: assembleTaskInput(manifest('software-dev')!, args.params, {
        taskId: child.id, projectId: args.projectId, title: args.title, project }).agents } : {}),
      resolveAgentEnabled: args.resolveAgentEnabled,
      grant,
      grantPrincipal: `task:${args.parentTaskId}`,
      delegationId: humanDelegation?.id,
      authorizationProfile: DELEGATED_PROFILE,
    };
    // What its later runs keep and its Parameters show, as for any task (buildStart).
    const childManifest = manifest(child.workflow);
    if (childManifest) (await store.claimTaskStart(child.id, inputParamValues(childManifest, input), 'start'));
    return input;
  }

  const activities = {
    async createWorld(args: CreateWorldArgs): Promise<WorldHandle> {
      let activitySignal: AbortSignal | undefined;
      let heartbeat: (() => void) | undefined;
      let cancellationHeartbeat: NodeJS.Timeout | undefined;
      let ctx: ReturnType<typeof activityContext.current> | undefined;
      try {
        ctx = activityContext.current();
        heartbeat = () => ctx!.heartbeat({ waitingFor: 'world-capacity' });
      } catch {
        // Direct activity unit tests have no ambient Temporal context.
      }
      // Setup's own time: 30 minutes for everything but restoring the
      // project's data, which takes as long as it keeps moving (pramana #191:
      // a 31 GB restore outlived the 30 minutes setup had in all, on every
      // attempt). Its signal stands for the activity's everywhere below.
      const clock = new SetupClock({ parent: ctx?.cancellationSignal });
      activitySignal = clock.signal;
      // Its phases, as they happen, in the task's conversation (wiki features/setup-steps).
      // A run that stopped to wait for a machine goes on in the same group.
      const setup = await openSetupLog(store, args.taskId, 'setup', {
        record: (payload) => record(args.taskId, 'agent.activity', payload),
        scrubber: await setupScrubber(args.taskId),
        ended: (summary) => record(args.taskId, SETUP_ENDED_EVENT, { ...summary }),
      });
      // Temporal delivers activity cancellation at heartbeat boundaries. Keep
      // that boundary live while a provider allocates and provisions the
      // sandbox (again for each provider "Any" tries).
      const startCancellationHeartbeat = (kind: string) => {
        if (!ctx || cancellationHeartbeat) return;
        cancellationHeartbeat = setInterval(() => {
          try { ctx!.heartbeat({ provisioning: kind }); } catch { /* cancellation is checked by provisioning */ }
        }, 1_000);
        cancellationHeartbeat.unref();
      };
      const stopCancellationHeartbeat = () => {
        if (cancellationHeartbeat) clearInterval(cancellationHeartbeat);
        cancellationHeartbeat = undefined;
      };
      try {
      const trace = (await installationTiming(store, { taskId: args.taskId }, async row => (await record(args.taskId, 'timing', { ...row }))));
      trace.signal = clock.signal;
      // Out of time, setup fails at once as infrastructure, whether or not
      // the step it is in notices: as Temporal's own timeout once abandoned it.
      const made = await withSetupLog(setup, () => clock.bound(withTiming(trace, () => trace.measure('world.prepare', async () => {
      const projectId = args.projectId ?? (await store.getTask(args.taskId))?.projectId;
      const project = projectId ? (await store.getProject(projectId)) : undefined;
      // The workflow passes the provider its task had when it started. A new
      // world goes where the task's Computer says: its own, else the one it
      // started on (effectiveTaskConfig) — someone may have picked another
      // provider since. A task that never got a machine has none to keep: its
      // first goes where its project's or organization's default says now,
      // which may have become "Any" since (1d9fcff3: a task started while
      // tavya.io defaulted to an E2B the organization never connected).
      const current = project ? (await store.effectiveTaskConfig(project, args.taskId,
        { asStarted: Boolean(await store.currentWorld(args.taskId)) })).worldProvider : undefined;
      const kind = (isCloudProvider(args.kind) && isCloudProvider(current) ? current : args.kind) as WorldKind;
      // A task without a computer (wiki features/computerless-tasks): nothing to
      // allocate, clone, restore or bill, so no lease, no compute wait and no
      // repository. Its world only says so, and refuses to run anything.
      if (isComputerless(kind)) {
        const generation = (((await store.currentWorld(args.taskId))?.generation ?? 0) + 1);
        const made = await worlds.create(kind, { taskId: args.taskId, generation, organizationId: project?.organizationId,
          base: args.base, ...(args.target ? { target: args.target } : {}) });
        const handle = projectId ? (await store.registerWorld(made.handle, projectId)) as WorldHandle : made.handle;
        (await record(args.taskId, 'world.created', { handle }));
        (await record(args.taskId, 'world.ready', { provider: kind, generation: handle.generation ?? 1 }));
        return handle;
      }
      startCancellationHeartbeat(kind);
      // Provider "Any": the router picks the provider below (compute-router.ts).
      let routed = isAnyProvider(kind);
      const remote = routed || isRemote(kind);
      if (store.hosted && !remote)
        throw new Error(`hosted deployments cannot run task code in the control plane (${kind}); select a remote runner`);
      (await record(args.taskId, 'world.provisioning', { provider: kind }));
      await setup.begin();
      await setup.phase('pick', 'Picking a computer');
      const forkPlan = (await store.getTask(args.taskId))?.params._forkWorld as ForkWorldSource | undefined;
      const forkSource = forkPlan && forkPlan.base === args.base ? forkPlan : undefined;
      let forkCheckpoint: import('../domain/types.js').WorldCheckpoint | undefined;
      let lateForkFiles = false;
      if (forkSource) {
        const sourceTask = (await store.getTask(forkSource.taskId));
        if (!sourceTask || sourceTask.projectId !== projectId)
          throw new Error('fork world does not belong to this project');
        // A fork at a message starts from that point's commits (reset below)
        // or checkpoint, pinned when it was made, rather than the source's now.
        let files = forkSource.files;
        // "Now" was exact when the fork was made: is it still?
        if (files?.kind === 'now' && files.exact && forkSource.point) {
          const { messages, agent } = await sourceConversation(store, forkSource.taskId, forkSource.point.role);
          const cut = forkCut(messages, forkSource.point.at, agent);
          files = (cut && await forkFilesFor(store, { taskId: forkSource.taskId, participant: forkSource.point.role,
            landed: !forkSource.unpublished }, cut)) ?? { kind: 'now', exact: false };
          forkSource.files = files;
          if (!files.exact) lateForkFiles = true;
        }
        if (files?.kind === 'checkpoint' || (forkSource.unpublished && files?.kind !== 'commits')) {
          if (!deps.checkpoints) throw new Error('world checkpoints are required to fork unpublished work');
          const saved = (await store.kvGet(`fork-checkpoint:${args.taskId}`));
          if (saved) forkCheckpoint = (await store.getWorldCheckpoint(saved));
          if (!forkCheckpoint && files?.kind === 'checkpoint') {
            forkCheckpoint = await store.getWorldCheckpoint(files.checkpointId);
            if (!forkCheckpoint) throw ApplicationFailure.create({ type: 'agent-error', nonRetryable: true,
              message: 'The saved files this fork starts from are no longer kept. Choose another starting branch to fork only the conversation.' });
            (await store.pinWorldCheckpointForFork(args.taskId, forkCheckpoint.id));
          }
          if (!forkCheckpoint) {
            // Wait for an idle source, including workflow-owned Git operations.
            // A gap between two agent turns is not an idle world.
            const sourceBusy = async () => {
              const view = await store.taskExecutionState(forkSource.taskId);
              if (view && ['done', 'cancelled', 'failed'].includes(view.status ?? '')) return false;
              return view?.status === 'active' || Boolean(view?.agentTurn);
            };
            if ((await sourceBusy())) {
              (await record(args.taskId, 'world.fork-waiting', { sourceTaskId: forkSource.taskId }));
              await setup.phase('fork-wait', 'Waiting for the forked task to pause');
            }
            while ((await sourceBusy())) {
              let context: ReturnType<typeof activityContext.current> | undefined;
              try { context = activityContext.current(); } catch { /* direct activity test */ }
              activitySignal?.throwIfAborted();
              context?.heartbeat({ waitingFor: 'fork-source', taskId: forkSource.taskId });
              await new Promise((resolve) => setTimeout(resolve, 2_000));
            }
            const source = (await store.currentWorld(forkSource.taskId)) as WorldHandle | undefined;
            if (!source) throw new Error('source world is unavailable; choose another starting branch to fork only the conversation');
            // The source may finish while this fork waits for setup. Its world
            // is deliberately destroyed then; provider status can still say ready
            // (cached or after a worker restart). Never reopen that world or acquire
            // a new source lease: use its durable snapshot, preserving the fork's
            // original branch/files rather than silently switching to the target.
            const sourceStatus = (await store.getTask(forkSource.taskId))?.lastView?.status;
            const finished = (sourceStatus && ['done', 'cancelled', 'failed'].includes(sourceStatus))
              || (await store.worldState(source.id)) === 'released';
            if (finished) {
              forkCheckpoint = (await store.latestWorldCheckpoint(source.id));
              if (!forkCheckpoint || forkCheckpoint.generation !== (source.generation ?? 1))
                throw new Error('source world has finished without a checkpoint for its current generation; choose another starting branch to fork only the conversation');
            } else {
              const state = await worlds.status(source);
              if (state !== 'ready' && source.checkpointId)
                forkCheckpoint = (await store.getWorldCheckpoint(source.checkpointId));
            }
            if (!forkCheckpoint) {
              const sourceWorld = await openWorld(source, source.id);
              if (isRemote(source.kind)) {
                const pushed = await publishTaskBranch(sourceWorld, source.id);
                if (pushed.skipped.length) throw new Error(`could not persist fork branch: ${describePublishFailures(pushed)}`);
              }
              forkCheckpoint = await deps.checkpoints.checkpoint(sourceWorld.handle, { scrubSecrets: false });
            }
            (await store.pinWorldCheckpointForFork(args.taskId, forkCheckpoint.id));
          }
          if (forkCheckpoint.worldId !== forkSource.taskId || forkCheckpoint.projectId !== projectId)
            throw new Error('fork checkpoint does not belong to the source task');
        }
      }
      const organizationId = project?.organizationId ?? 'org_personal';
      // A provider the task's own Computer names is a pin: one that can never
      // serve its world stops the task for a person to choose another. One it
      // only inherits (its project's or organization's default) was never
      // chosen for this task: one that can't serve it gives way to "Any",
      // which picks one that can, as its refusal would have told a person to
      // (tavya-error e47f1fedac093871: every run of an automation stopped).
      const inherited = !routed && !(await taskProvider(store, args.taskId))
        && Boolean(project && deps.providerConnections?.list && deps.providerConnections.managedConnections);
      /** Why `kind` can never serve this world, when it gives way to "Any";
       * undefined when it serves it; the refusal when it is the task's own. */
      const servedHere = async (spec: ComputerFitSpec): Promise<string | undefined> => {
        try { await deps.providerConnections!.assertFits(organizationId, kind, spec); return undefined; }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (inherited && isComputerChoiceEscalation(message)) return message;
          throw unfitFailure(error) ?? (spec.reachesTavya ? ApplicationFailure.create({ type: 'computer-unfit', nonRetryable: true, message }) : error);
        }
      };
      /** Why the inherited provider gave way to "Any" (world.routed). */
      let gaveWay: string | undefined;
      // What its world must fetch from tavya itself (its data): an account
      // with basic internet never reaches tavya, so a named one is refused
      // before any machine is made, and "Any" passes it over (tavya-reach.ts).
      const tavyaNeed = projectId && remote ? await reachesTavya(store, projectId) : undefined;
      if (tavyaNeed && !routed && deps.providerConnections) {
        gaveWay = await servedHere({ reachesTavya: tavyaNeed });
        if (gaveWay) routed = true;
      }
      // Resolve the human creator's profile. A tenant-wide identity is only valid
      // for a system-created task with no human ancestor.
      const gitBinding = (await developmentGitBinding(args.taskId, projectId, args.gitProfile));
      const { profile, profiles: gitProfiles } = gitBinding;
      let gitIdentity: WorldSpec['gitIdentity'];
      let gitCredentials: WorldSpec['gitCredentials'];
      try {
        gitIdentity = profile
          ? (await gitProfiles.identity(profile, { taskId: args.taskId }))
          : gitBinding.userId
            ? { name: BRAND, email: `${BRAND}+${gitBinding.userId.replace(/[^a-z0-9.-]/gi, '-')}@localhost` }
            : organizationId === 'org_personal'
              ? undefined
              : { name: BRAND, email: `${BRAND}+${organizationId.replace(/[^a-z0-9.-]/gi, '-')}@localhost` };
      } catch (e) {
        (await record(args.taskId, 'world.warning', { warning: `git profile "${profile?.name}": ${e instanceof Error ? e.message : e}` }));
      }
      try {
        gitCredentials = {
          ...(gitBinding.scope === 'org_personal' ? {} : { isolated: true }),
          ...(profile ? (await gitProfiles.worldCredentials(profile, { taskId: args.taskId })) : {}),
        };
        if (!Object.keys(gitCredentials).length) gitCredentials = undefined;
      } catch (e) {
        (await record(args.taskId, 'world.warning', { warning: `git profile "${profile?.name}" clone credentials: ${e instanceof Error ? e.message : e}` }));
      }
      // The project wiki is a platform-owned companion repository for source
      // work. A zero-repo task reads and mutates project state through the
      // platform API, so attaching the wiki there would secretly reintroduce a
      // branch, worktree, Git credential, and merge into an otherwise non-Git run.
      const wikiRoot = project
        ? await ensureProjectWikiRepositoryAsync(deps.contentDir ?? paths().content, project.id)
        : undefined;
      if (project && !(await store.projectWiki(project.id))) (await store.setProjectWikiRepository(project.id));
      let wikiRepository = project ? (await store.projectWiki(project.id))?.repository : undefined;
      const developmentSources = forkDevelopmentSources((args.repos?.length ? args.repos : args.repo ? [args.repo] : [])
        .map((source) => source.trim()).filter(Boolean), forkCheckpoint, [wikiRoot, wikiRepository?.sshUrl]);
      // A cloud world clones the wiki from its remote: published here, on the
      // host the project's code is on, rather than trusting that the gateway's
      // background attempt already did (tavya-error 1d0724aaf3e40071: a project
      // on tavya's own Git never had one).
      if (remote && developmentSources.length > 0 && project && wikiRoot && !(await projectWikiRemoteReady(wikiRoot, wikiRepository))) {
        const ensured = await timed('world.wiki-remote', () => ensureProjectWikiRemote({ store, githubApp: deps.githubApp }, project, wikiRoot));
        wikiRepository = ensured.repository;
        if (!(await projectWikiRemoteReady(wikiRoot, wikiRepository)))
          throw new Error(`the project's Memory has no repository a cloud world can clone it from: ${ensured.reason ?? 'its repository is not private'}`);
      }
      // The wiki is checked out beside source work only (see above).
      const wikiCheckedOut = developmentSources.length > 0 && !!wikiRoot && (!remote || !!wikiRepository);
      const requestedSources = [...developmentSources, ...(wikiCheckedOut ? [wikiRoot!] : [])];
      // Sizes nobody set are Auto's (wiki features/auto-computers): what the
      // project's recent tasks used, within what this task may run on; on a
      // Retry, the size its last world had (raised if it ran out of memory).
      const autoSized = project && remote ? await sizedTaskConfig(store, project, args.taskId, {
        limits: () => autoSizeLimits(organizationId0(project), kind) }) : undefined;
      const executionConfig = autoSized?.config ?? (project ? (await store.effectiveTaskConfig(project, args.taskId)) : undefined);
      // The resource versions setup restores: a sub-task starts from its
      // parent's copy of each writable resource, saved when it was created
      // (prepareChildTask), as it starts from its branch; a fork from its source's.
      const setupRevisions = projectId ? { ...await parentResourceRevisions(projectId, args.taskId),
        ...Object.fromEntries((forkCheckpoint?.resources ?? []).map((resource) => [resource.attachmentId, resource.revisionId])) } : {};
      // What they take on its disk (data-disk.ts): a named computer that can't
      // hold them is refused before any machine is made, "Any" passes over
      // accounts that can't, and the machine made is asked for a disk that
      // holds them. Restoring 31 GB onto E2B's 22 GB filled the disk three
      // times over before a person heard of it (tavya-error 3b4ed193f5ec0941).
      const dataNeed = projectId && remote ? await setupDataNeed(store, projectId, setupRevisions,
        { taskId: args.taskId, ...(deps.resources ? { sizer: deps.resources.dataSizer() } : {}) }) : undefined;
      if (dataNeed && !routed && deps.providerConnections) {
        gaveWay = await servedHere({ holdsData: dataNeed });
        if (gaveWay) routed = true;
      }
      /** The task's Computer on `kind`'s account: each size Auto chose at
       * most what that account allows (fitAutoFill), never a reason to refuse it. */
      const fittedFor = async (kind: WorldKind): Promise<{ config: typeof executionConfig; auto?: AutoSizeMeta }> =>
        autoSized?.auto ? fitAutoFill(autoSized, await autoSizeLimits(organizationId, kind)) : { config: executionConfig };
      /** `config` (the task's Computer on `kind`), its disk large enough for the data. */
      const sizedFor = (kind: WorldKind, config: typeof executionConfig = executionConfig): typeof executionConfig => {
        const diskGb = diskHolding(kind, config?.resources?.diskGb, dataNeed?.diskGb);
        return !config || diskGb === config.resources?.diskGb ? config
          : { ...config, resources: { ...config.resources, diskGb } };
      };
      const githubIsAuthority = remotePolicyOf(executionConfig) === 'pr';
      // Remote providers always need a network transport. Local PR worlds also
      // resolve one when available so GitHub-backed sources can fork from the
      // actual PR target; a local-only companion remains project-authoritative.
      const sourceResolutions: CloudGitSource[] = remote
        ? await Promise.all(requestedSources.map((source) => cloudGitSource(source)))
        : githubIsAuthority
          ? await Promise.all(requestedSources.map(async (source) => {
              try { return await cloudGitSource(source); }
              catch { return { source }; }
            }))
          : requestedSources.map((source) => ({ source }));
      const transportSources = sourceResolutions.map((resolved) => resolved.source);
      const worldSources = remote ? transportSources : requestedSources;
      // A project whose top level holds files (wiki features/project-files) nests even a lone checkout: that data
      // lives at the world's root. With no development repository, that root is also the agent's working folder.
      const topLevelFiles = projectId ? await nestsCheckouts(store, projectId) : false;
      const nested = Boolean(args.multiPr) || topLevelFiles;
      for (let i = 0; i < sourceResolutions.length; i++) {
        if (remote && sourceResolutions[i]!.localPath)
          (await record(args.taskId, 'world.repository-resolved', {
            localPath: sourceResolutions[i]!.localPath, remote: sourceResolutions[i]!.source,
          }));
      }
      // Older/local workflow histories do not pass projectId into createWorld;
      // the durable task record is the compatibility source for repository
      // enrollment, credentials, and world ownership.
      const linkedRepositories = projectId ? (await store.listProjectRepositories(projectId)) : [];
      const organizationRepositories = project?.organizationId
        ? (await store.listRepositories(project.organizationId))
        : [];
      const hasCatalogedLocalSource = worldSources.some((_source, index) =>
        Boolean(sourceResolutions[index]?.localPath)
        && organizationRepositories.some((candidate) => sameRepository(candidate.sshUrl, transportSources[index]!)));
      const taskRecord = (await store.getTask(args.taskId));
      const commonBranchesResolved = taskRecord?.params[REPOSITORY_BRANCHES_RESOLVED_PARAM] === true;
      // A child is a stack on the parent's task branch in EVERY repository.
      // Project-level per-repository bases describe top-level task policy; they
      // must not detach one child checkout from the parent proposal it is meant
      // to merge back into. prepareChildTask publishes this parent ref before
      // provisioning, including repositories attached after the parent started.
      const childStack = Boolean(taskRecord?.parentTaskId && args.base);
      // Each repository's branches, in order: the task's own per-repository
      // entry (resolved and persisted when it was queued) or its project's
      // attachment policy, the forked task's own branches for it, then the
      // common pair (planRepositoryBranches). A common target nobody chose is
      // inherited: a repository lacking it lands on its own default.
      const taskRepoBranches = normalizeRepoBranches(taskRecord?.params.repoBranches);
      const common = { base: args.base, target: args.target, resolved: commonBranchesResolved,
        targetChosen: taskRecord?.params[TARGET_CHOSEN_PARAM] === true };
      const repositoryBranches: NonNullable<WorldSpec['repositoryBranches']> = Object.fromEntries(worldSources.flatMap((source, index) => {
        const candidate = linkedRepositories.find((entry) => sameRepository(entry.repository.sshUrl, transportSources[index]!));
        const saved = forkSource?.repos.find((repo) => sameRepository(repo.source, source)
          || sameRepository(repo.source, transportSources[index]!));
        const plan = planRepositoryBranches({ common, childStack,
          own: childStack ? undefined : repoBranchesFor(taskRepoBranches, [requestedSources[index], transportSources[index], source]),
          ...(candidate ? { attachment: { baseBranch: candidate.baseBranch, targetBranch: candidate.targetBranch,
            defaultBranch: candidate.repository.defaultBranch } } : {}),
          ...(saved ? { fork: { base: saved.base, target: saved.target } } : {}) });
        return plan ? [[source, plan]] : [];
      }));
      const repositoryAuthorities: Record<string, 'project' | 'origin'> = Object.fromEntries(worldSources.flatMap((source, index) =>
        githubIsAuthority && githubSlug(transportSources[index]!) ? [[source, 'origin' as const]] : []));
      forkRecordedAuthority(forkCheckpoint, requestedSources).forEach((authority, index) => {
        if (authority) repositoryAuthorities[worldSources[index]!] = authority;
      });
      const repositoryOrigins = Object.fromEntries(worldSources.flatMap((source, index) =>
        !remote && sourceResolutions[index]?.localPath && transportSources[index] !== source
          ? [[source, transportSources[index]!]]
          : []));
      // The wiki lands on its main branch, except a sub-task's: like its code,
      // it stacks on the parent's branch and reaches main with the parent's
      // proposal. Otherwise a sub-task that merged its parent's branch carried
      // the parent's unreviewed wiki commits onto main (pramana#39).
      // A fork's wiki starts from its source's wiki checkout and still lands there.
      if (wikiRoot && requestedSources.includes(wikiRoot)) {
        const wikiSource = remote ? worldSources[worldSources.length - 1]! : wikiRoot;
        const saved = forkSource?.repos.find((repo) => sameRepository(repo.source, wikiSource) || sameRepository(repo.source, wikiRoot));
        repositoryBranches[wikiSource] = { base: saved?.base ?? (childStack ? args.base! : PROJECT_WIKI_BRANCH),
          target: childStack ? args.target ?? args.base! : PROJECT_WIKI_BRANCH, targetInherited: false };
      }
      if (linkedRepositories.length || wikiRepository || hasCatalogedLocalSource) {
        if (!deps.githubApp && remote && !linkedRepositories.every(({ repository }) => isHostedRepository(repository)))
          throw new Error('hosted repositories require the configured GitHub App');
        const httpsTokens: Record<string, string> = {};
        let hostedGitBase: string | undefined;
        await concurrentMap(worldSources, 3, async (source, index) => {
          const transportSource = transportSources[index]!;
          const linked = linkedRepositories.find((candidate) => sameRepository(candidate.repository.sshUrl, transportSource));
          const repository = linked?.repository
            ?? (wikiRepository && sameRepository(wikiRepository.sshUrl, transportSource) ? wikiRepository : undefined)
            // Local filesystem sources are explicitly configured project
            // authorities. In a cloud world their origin becomes the clone
            // transport; match that origin against the connected GitHub App
            // catalog even when the project predates repository attachments.
            ?? (sourceResolutions[index]?.localPath
              ? organizationRepositories.find((candidate) => sameRepository(candidate.sshUrl, transportSource))
              : undefined);
          if (!repository) {
            // A configured host checkout remains usable without catalog
            // enrollment. Under local policy it is the authority; under PR
            // policy an un-enrolled GitHub transport can still use an explicit
            // Git profile/host credential while origin owns the base.
            if (sourceResolutions[index]?.localPath) return;
            if (remote) throw new Error(`repository ${source} is not enrolled in this project`);
            return;
          }
          // A repository tavya hosts: a read grant, and where `tavya:` points from the world.
          if (isHostedRepository(repository)) {
            const clone = await hostedCloneCredential(repository);
            httpsTokens[source] = clone.token;
            hostedGitBase = clone.base;
            return;
          }
          // GitHub shows a private repository to an App only where the App is
          // installed, even through the person's own sign-in: without a token
          // of theirs the pull request could neither be opened nor followed.
          if (repository.upstream?.private && gitBinding.userId && !profile?.githubToken)
            throw ApplicationFailure.create({ type: 'repository-access', nonRetryable: true,
              message: privateUpstreamGuidance(repository) });
          // A fork starts from its upstream's current state, not from whenever
          // it was last synced. Best effort: a diverged fork keeps its branch.
          if (repository.upstream && typeof deps.githubApp?.syncFork === 'function') {
            const branch = repositoryBranches[source]?.base ?? args.base;
            const synced = await deps.githubApp.syncFork(repository, branch)
              .catch((error) => ({ synced: false, detail: error instanceof Error ? error.message : String(error) }));
            (await record(args.taskId, 'repository.fork-synced', {
              repository: `${repository.owner}/${repository.name}`,
              upstream: `${repository.upstream.owner}/${repository.upstream.name}`, branch, ...synced,
            }));
          }
          if (deps.githubApp) httpsTokens[source] = await deps.githubApp.repositoryCloneToken(repository);
        });
        // Repository-scoped read-only installation tokens exist only during
        // trusted provisioning and are removed before the agent starts.
        if (Object.keys(httpsTokens).length) gitCredentials = { ...gitCredentials, httpsTokens, ...(hostedGitBase ? { hostedGitBase } : {}) };
      }
      // Whatever setup alone holds is never shown, even if a command prints it.
      setup.hide(gitCredentials?.sshKey, ...(gitCredentials?.sshKey?.split('\n') ?? []),
        ...Object.values(gitCredentials?.repositories ?? {}), ...Object.values(gitCredentials?.httpsTokens ?? {}));
      /** `kind`'s machine, made and prepared; `pick`: what "Any" chose and why
       * (setup's first phase says it). A failure fails the phase it was in. */
      const provisionOn = async (kind: WorldKind, routedReason?: string, pick?: string): Promise<WorldHandle> => {
        try { return await provisionOnce(kind, routedReason, pick); }
        catch (error) {
          // Waiting for a machine goes on in its phase; a machine refused for room fails its phase, uncounted.
          const room = waitsForRoom(error);
          if (!room || setup.phaseKey !== 'pick') await setup.failPhase(errorFailure(error), { counted: !room });
          throw error;
        }
      };
      const provisionOnce = async (kind: WorldKind, routedReason?: string, pick?: string): Promise<WorldHandle> => {
        startCancellationHeartbeat(kind);
        const fitted = await fittedFor(kind);
        const sized = sizedFor(kind, fitted.config);
        await setup.phase('pick', 'Picking a computer', pick ?? `${providerLabel(kind)} · ${describeMachine(machineShape(sized))}`);
        const environmentSelection = projectId
          ? (await selectProjectEnvironment(store, projectId, kind, executionConfig?.environment, forkCheckpoint?.environment, sized?.resources))
          : { built: false, environment: executionConfig?.environment };
        let acquired: { leaseId: string; runnerPoolId: string } | undefined;
        if (remote && project && deps.runners) {
          try {
            acquired = await timed('world.runner.wait', async () => deps.runners!.acquire({ project, taskId: args.taskId, worldId: args.taskId, provider: kind,
              resources: sized?.resources, work: true, waitUntil: ctx ? Math.min(leaseWaitDeadline(ctx.info) ?? Infinity, clock.leaseWaitUntil) : undefined,
              priority: Number((await store.getTask(args.taskId))?.params.priority ?? 0), signal: activitySignal,
              heartbeat }));
          } catch (error) {
            stopCancellationHeartbeat();
            // Managed compute that is spent or fully in use waits like a full provider limit.
            throw capacityFailure(error) ?? error;
          }
          // Admitted: what it picked, not the wait it had.
          await setup.phase('pick', 'Picking a computer', pick ?? `${providerLabel(kind)} · ${describeMachine(machineShape(sized))}`);
        }
        // The project's ready image (wiki features/ready-images): what this
        // world will look like is the plan of the next one; whether it may
        // start from the current one, or why not, is recorded either way.
        // Asked under the task's operation, as all that follows the lease: a
        // lease admitted to no world and no operation is a setup cut short,
        // which the lifecycle sweep gives back (runners.ts, pramana #316).
        const chooseReady = async () => {
          const readyPlan = { sources: worldSources, bases: Object.fromEntries(worldSources.map((source) =>
            [source, repositoryBranches[source]?.base ?? args.base])), ...(nested ? { nested: true } : {}),
            ...(wikiCheckedOut && remote ? { wiki: worldSources[worldSources.length - 1] } : {}) };
          if (remote && projectId && deps.readyImages && !forkSource && !childStack)
            await deps.readyImages.recordPlan({ projectId, organizationId, provider: kind, plan: readyPlan }).catch(() => undefined);
          return remote && projectId && project && deps.readyImages ? await deps.readyImages.choose({ projectId,
            organizationId, provider: kind, shape: machineShape(sized), flavor: executionConfig?.environment?.flavor,
            environment: environmentSelection.spec ?? undefined, plan: readyPlan, fork: Boolean(forkSource) })
            .catch(() => undefined) : undefined;
        };
        // Keep provisioning and durable registration in the same transition as
        // allocation. The orphan reaper must not mistake an in-flight replacement
        // for a duplicate of the previously registered sandbox. With a ready
        // image, a failure keeps the lease: the world is made again without it.
        const provision = async (image?: import('../store/ready-images.js').ReadyImage) => {
          let world: World;
          const generation = (((await store.currentWorld(args.taskId))?.generation ?? 0) + 1);
          await setup.phase('start', 'Starting the computer', image ? "from the project's ready image" : undefined);
          try {
            world = await worlds.create(kind, {
              taskId: args.taskId,
              signal: activitySignal,
              generation,
              organizationId: project?.organizationId,
              repo: worldSources.length === 1 ? worldSources[0] : undefined,
              repos: worldSources.length > 1 ? worldSources : undefined,
              scratch: developmentSources.length === 0 && !topLevelFiles,
              ...(nested ? { layout: 'nested' as const } : {}),
              base: args.base,
              target: args.target,
              // Nobody chose the common target: a repository lacking it lands on its own default.
              ...(!childStack && !common.targetChosen ? { targetInherited: true } : {}),
              branch: args.branch,
              resetBranch: args.resetBranch,
              copyGlobs: args.copyGlobs,
              ...(remote ? { copySources: sourceResolutions.map((source) => source.localPath) } : {}),
              gitIdentity,
              gitCredentials,
              ...(Object.keys(repositoryBranches).length ? { repositoryBranches } : {}),
              ...(Object.keys(repositoryAuthorities).length ? { repositoryAuthorities } : {}),
              ...(Object.keys(repositoryOrigins).length ? { repositoryOrigins } : {}),
              network: executionConfig?.network,
              environment: image?.ref ? { ...environmentSelection.environment, snapshot: image.ref } : environmentSelection.environment,
              ...(image ? { readyImage: { repos: image.detail.repos.map((repo) => ({ source: repo.source, root: repo.root })) } } : {}),
              resources: sized?.resources,
            });
          } catch (error) {
            if (acquired && !image) (await deps.runners?.release(acquired.leaseId, kind));
            stopCancellationHeartbeat();
            if (remote && isTransportError(error)) {
              const full = capacityFailure(error);
              if (full) throw full;
              const message = error instanceof Error ? error.message : String(error);
              throw ApplicationFailure.create({
                message,
                type: 'world-infra',
                nonRetryable: false,
                cause: error instanceof Error ? error : undefined,
              });
            }
            throw error;
          }
          try {
            // The wiki's role and the agent's working folder (world/workdir.ts; a ready image's builder does the same).
            const developmentRepos = selectWorkdir(world.handle,
              wikiRoot && requestedSources.includes(wikiRoot) ? (remote ? worldSources[worldSources.length - 1] : wikiRoot) : undefined);
            if (topLevelFiles && !developmentRepos.length) world.handle.workdir = world.handle.root;
            // Provisioning may have replaced a missing base with an actual named
            // branch. Persist that fact, so views, retries and new attempts do not
            // reintroduce the missing name. Never let a companion wiki set task policy.
            const adjustment = developmentRepos[0]?.branchAdjustment;
            if (adjustment) {
              const patch: Record<string, string> = {};
              if (adjustment.requestedBase === args.base) {
                world.handle.base = adjustment.base;
                patch.base = adjustment.base;
              }
              if ((adjustment.requestedTarget ?? adjustment.requestedBase) === (args.target ?? args.base)) {
                world.handle.target = adjustment.target;
                patch.target = adjustment.target;
                // Other checkouts may legitimately retain the old common target.
                for (const repo of developmentRepos) {
                  if (repo.target && repo.target !== adjustment.target) repo.targetPinned = true;
                }
              }
              if (taskRecord && Object.keys(patch).length) {
                const current = await store.getTask(args.taskId);
                // A target edit may have arrived while the clone was running.
                if (current?.params.target && current.params.target !== args.target) delete patch.target;
                await store.patchTaskParams(args.taskId, patch);
              }
            }

            if (forkCheckpoint) {
              activitySignal?.throwIfAborted();
              await setup.phase('fork', "Restoring the source task's files");
              await timed('world.fork-restore', () => deps.checkpoints!.applyFork(forkCheckpoint.id, world, projectId!, { signal: activitySignal }));
              if (forkCheckpoint.ignored?.entries.length || forkCheckpoint.ignored?.truncated)
                world.handle.warnings = [...(world.handle.warnings ?? []),
                  'The source checkpoint excludes unmanaged Git-ignored files. Recreate caches or attach required data as a project resource.'];
            }
            if (lateForkFiles) world.handle.warnings = [...(world.handle.warnings ?? []),
              'The source task worked on before this fork started, so its files are from after the message it forks from.'];
            if (forkSource?.files?.kind === 'commits')
              world.handle.warnings = [...(world.handle.warnings ?? []), ...await resetForkCommits(world, forkSource.files.commits)];
            if (image) await deps.readyImages!.tidy(world, image);
            if (projectId && deps.resources) {
              activitySignal?.throwIfAborted();
              world.handle = await timed('world.resources', () => deps.resources!.materialize(projectId, args.taskId, world, generation, setupRevisions,
                { signal: activitySignal, clock, ...(image ? { overImage: image.detail.resources } : {}) }));
            }
            if (projectId) {
              activitySignal?.throwIfAborted();
              // A ready image ran setup already.
              const runtime = await activateProjectRuntime({ world, store, projectId, taskId: args.taskId,
                selection: image ? { ...environmentSelection, built: true } : environmentSelection, resources: deps.resources,
                services: forkCheckpoint?.services, runSetupIfUnbuilt: true });
              world.handle = runtime.handle;
              for (const warning of runtime.warnings) (await record(args.taskId, 'world.warning', { warning }));
            }
            if (image) {
              const used = await deps.readyImages!.used(world, image);
              world.handle = used.handle;
              (await record(args.taskId, 'world.ready-image', used.event));
            }
            if (profile) world.handle.meta = { ...world.handle.meta,
              gitProfile: profile.name, gitProfileScope: gitBinding.scope };
            if (projectId) world.handle.meta = { ...world.handle.meta, projectId };
            if (acquired) world.handle.meta = { ...world.handle.meta, worldLeaseId: acquired.leaseId };
            // The machine this world was made as: the lifecycle sweep resizes it
            // when the task's Computer later asks for another (src/world/runners.ts).
            // The Computer as asked, not as sized for the data: the sweep must
            // not take a disk raised for the data for a change of size.
            if (remote && fitted.config) world.handle.meta = { ...world.handle.meta, computer: machineShape(fitted.config) };
            if (remote && fitted.auto) {
              world.handle.meta = { ...world.handle.meta, autoSize: fitted.auto };
              (await record(args.taskId, 'world.auto-sized', { ...fitted.auto, machine: machineShape(fitted.config) }));
            }
            // Where "Any" put it and why: the task page and the World prompt say so.
            if (routedReason) world.handle.meta = { ...world.handle.meta, routed: routedReason };
            // The ballast a full disk gives up so the agent can still start, and the first reading.
            if (remote) (await measureWorldDisk(world, args.taskId));
            activitySignal?.throwIfAborted();
            if (projectId) {
              world.handle = (await store.registerWorld(world.handle, projectId, {
                runnerPoolId: acquired?.runnerPoolId ?? (remote ? `managed-${kind}` : 'local'),
                environmentDigest: environmentSelection.digest
                  ?? (remote ? String(world.handle.meta?.environmentArtifact
                    ?? `${kind}:${executionConfig?.environment?.flavor ?? 'headless'}`) : 'karmax-local'),
              })) as WorldHandle;
            }
            activitySignal?.throwIfAborted();
            (await record(args.taskId, 'world.created', { handle: world.handle }));
            if (forkPlan) (await record(args.taskId, 'world.forked', { sourceTaskId: forkPlan.taskId,
              base: args.base, checkpointId: forkCheckpoint?.id, unpublished: Boolean(forkCheckpoint),
              ...(forkSource?.files ? { files: forkSource.files } : {}) }));
            (await record(args.taskId, 'world.ready', { provider: world.handle.kind, generation: world.handle.generation ?? 1 }));
            for (const warning of world.handle.warnings ?? []) (await record(args.taskId, 'world.warning', { warning }));
          } catch (error) {
            // `world` is still live on this path — pass it, or teardown addresses the
            // HOST daemon while the containers live inside the world (a silent no-op).
            await deps.resources?.release(world.handle, world).catch(() => undefined);
            await destroyWorldServices(args.taskId, world).catch(() => undefined);
            await world.destroy().catch(() => undefined);
            if (acquired && !image) (await deps.runners?.release(acquired.leaseId, kind));
            stopCancellationHeartbeat();
            throw error;
          }
          stopCancellationHeartbeat();
          return world.handle;
        };
        /** Whether the task's operation was entered: until then, the lease is all this attempt holds. */
        let entered = false;
        /** From the ready image if it may; anything that goes wrong there makes the world as always. */
        const provisionReady = async (): Promise<WorldHandle> => {
          entered = true;
          const readyChoice = await chooseReady();
          const image = readyChoice?.image;
          if (!image) {
            if (readyChoice?.reason) (await record(args.taskId, 'world.ready-image', { used: false, reason: readyChoice.reason }));
            return provision();
          }
          try { return await provision(image); }
          catch (error) {
            if (activitySignal?.aborted || capacityFailure(error)) {
              if (acquired) (await deps.runners?.release(acquired.leaseId, kind));
              throw error;
            }
            const reason = await deps.readyImages!.failed(image, error);
            (await record(args.taskId, 'world.ready-image', { used: false, imageId: image.id, reason }));
            // Made again without it: the phase it failed in says why.
            await setup.failPhase({ cause: `the ready image could not be used: ${failureLine(reason)}` });
            startCancellationHeartbeat(kind);
            return provision();
          }
        };
        try {
          return await (worlds.withOperation ? worlds.withOperation(args.taskId, provisionReady) : provisionReady());
        } catch (error) {
          // Never in the operation (busy past its wait, cancelled waiting): the lease ran nothing.
          if (acquired && !entered) await deps.runners?.release(acquired.leaseId, kind).catch(() => undefined);
          throw error;
        } finally { stopCancellationHeartbeat(); }
      };
      if (!routed) {
        // A named provider dearer than the task's price ceiling never gets
        // cheaper: the task stops for a person to raise the ceiling or change
        // its Computer, rather than wait for a machine (wiki
        // features/compute-routing § Quote; pramana #230).
        const above = remote && executionConfig?.maxPriceMicrosPerHour != null && deps.providerConnections?.list && deps.providerConnections.managedConnections
          ? await new ComputeRouter(store, deps.providerConnections as RouterConnections).ceilingTooLow(organizationId, kind, sizedFor(kind),
            { ...(tavyaNeed ? { reachesTavya: tavyaNeed } : {}), ...(autoSized?.auto ? { auto: autoSized.auto.dimensions } : {}) }) : undefined;
        if (above) { stopCancellationHeartbeat(); throw unfitFailure(above)!; }
        // A named provider: its own refusal queues the task for that account,
        // as admission's does (account-room.ts); a machine takes it off.
        try {
          const made = await provisionOn(kind);
          await dequeue(store, args.taskId).catch(() => undefined);
          return made;
        } catch (error) {
          if (capacityCause(error)?.name === 'ProviderCapacityFull' && remote) {
            const funding = await deps.providerConnections?.funding?.(organizationId, kind).catch(() => undefined);
            const shape = machineShape(sizedFor(kind, (await fittedFor(kind)).config));
            await enqueue(store, { taskId: args.taskId, organizationId, account: accountKey(funding === 'managed' ? MANAGED_COMPUTE : organizationId, kind),
              ...(shape.cpu !== undefined ? { cpu: shape.cpu } : {}), ...(shape.diskGb !== undefined ? { diskGb: shape.diskGb } : {}) }).catch(() => undefined);
          }
          throw error;
        }
      }
      // "Any": the first candidate with room takes it; a full one gives way to
      // the next, and the task waits only when every one is full.
      const router = deps.providerConnections?.list && deps.providerConnections.managedConnections
        ? new ComputeRouter(store, deps.providerConnections as RouterConnections) : undefined;
      if (!router || !project) throw new Error('provider "Any" needs a project and connected computers');
      const route = await router.route(organizationId, executionConfig, undefined, { taskId: args.taskId, worldId: args.taskId },
        { ...(tavyaNeed ? { reachesTavya: tavyaNeed } : {}), ...(dataNeed ? { holdsData: dataNeed } : {}),
          ...(autoSized?.auto ? { auto: autoSized.auto.dimensions } : {}) });
      const instead = gaveWay ? `${providerLabel(kind)}, the default, ${gaveWay.includes(DISK_CANNOT_HOLD_DATA)
        ? DISK_CANNOT_HOLD_DATA : `can't reach ${BRAND}`}` : undefined;
      try {
        return (await router.run(organizationId, route,
          (candidate, reason) => provisionOn(candidate.provider as WorldKind, instead ? `${instead}; ${reason}` : reason, candidatePick(candidate)),
          async (decision) => { await record(args.taskId, 'world.routed', { ...decision,
            ...(gaveWay ? { gaveWay: { provider: kind, reason: gaveWay } } : {}) }); })).value;
      } catch (error) {
        stopCancellationHeartbeat();
        throw unfitFailure(error) ?? capacityFailure(error) ?? error;
      }
      }))));
      await finishSetupLog(store, args.taskId, setup);
      await clearSetupFailures(store, args.taskId).catch(() => undefined);
      return made;
      } catch (error) {
        // Waiting for room (a full provider, every machine in use): the next
        // attempt carries the same group on. Cancelled (the task was stopped),
        // it stopped; anything else, running out of time too, failed.
        await finishSetupLog(store, args.taskId, setup, { error, waits: waitsForRoom(error), room: capacityCause(error)?.message,
          stopped: Boolean(ctx?.cancellationSignal?.aborted) && !clock.expired });
        // The same failure of setup's own work again, on a fresh computer: it
        // will fail the same way every time, so the task stops for a person now
        // with one plain line, not after 18 attempts (setup-repeats.ts, pramana #316).
        const failed = setup.failed;
        if (countsAsRepeatable(failed) && !unfitFailure(error)) {
          const times = await noteSetupFailure(store, args.taskId, failed).catch(() => 0);
          if (times >= SAME_SETUP_FAILURE_LIMIT)
            throw ApplicationFailure.create({ message: repeatedSetupLine(failed, times), type: SETUP_REPEATED, nonRetryable: true });
        }
        const expired = clock.expired;
        if (expired) throw ApplicationFailure.create({ message: expired.message, type: 'world-infra', nonRetryable: false, cause: expired });
        // A computer that can never hold the project's data (the router found
        // none, or the disk filled while restoring): no retry makes it fit.
        throw unfitFailure(error) ?? error;
      } finally { stopCancellationHeartbeat(); clock.dispose(); }
    },

    /** The effective provider for a role's turn (task override → seeded profile),
     *  so the workflow can lease an account of the right provider (SPEC §6.2). */
    async resolveProvider(args: { role: AgentRole; task: TaskInput }): Promise<string> {
      return (await turnProfile(args.task, args.role)).profile.provider;
    },

    /** Whether this turn takes a slot of the agent queue: on hosted, every turn
     * (the plan's entitlement); elsewhere, a turn that runs on this host. */
    async agentUsesHostCapacity(args: {
      role: AgentRole;
      task: TaskInput;
      worldHandle: WorldHandle;
      accountConfigHome?: string;
      accountApiKeyHandle?: string;
      accountCredentialKind?: 'login' | 'ambient' | 'key';
      accountCredentialProvider?: string;
    }): Promise<boolean> {
      // Hosted plans cap every active agent run, including subscription CLIs
      // executing inside a remote world. The coordinator activity resolves this
      // request to an organization-scoped entitlement queue; private installs
      // retain the host-resource-only behavior below.
      if (store.hosted) return true;
      return turnRunsOnHost(args.worldHandle.kind);
    },

    /** The ordered, enabled credential keys for a turn's provider, per the credential
     *  policy resolved global→project→task (SPEC §7/§9). The coordinator leases the
     *  first available one from this list. An empty compatible set resolves to a
     *  denied marker so explicit policy cannot fall through to profile defaults. */
    async resolveCredentialOrder(args: { taskId: string; projectId: string; provider: string; role?: AgentRole; task?: TaskInput }): Promise<string[]> {
      const { gatherCredentialSources, readPolicyLayers } = await import('../platform/credential-sources.js');
      const { enumerateCredentials, resolveCredentials } = await import('../platform/credentials.js');
      const organizationId = (await store.getProject(args.projectId))?.organizationId ?? 'org_personal';
      const sources = await gatherCredentialSources({ configHomes: deps.configHomes, broker: deps.broker, organizationId });
      const all = enumerateCredentials(sources);
      const layers = (await readPolicyLayers(async (k) => (await store.kvGet(k)), { organizationId, projectId: args.projectId, taskId: args.taskId }));
      const profile = args.role && args.task
        ? (await turnProfile(args.task, args.role)).profile
        : undefined;
      // A plan the operator keeps off here (feature-flags.ts) runs nothing:
      // neither its logins and keys, nor the harness it is.
      const features = await enabledFeatures(store, organizationId);
      const enabled = resolveCredentials(all, layers).filter((credential) => planAllowed(credential, features));
      const profileFlag = profile ? profilePlanFlag(profile) : undefined;
      let missingNamespace = args.provider;
      const openCodePrefix = profile?.provider === 'opencode' ? modelProviderFromModel(profile.model) : undefined;
      const recognizedOpenCodePrefix = !!openCodePrefix && (
        (MODEL_PROVIDERS as readonly string[]).includes(openCodePrefix) || !!openCodeSubscription(openCodePrefix)
        || all.some((candidate) =>
          candidate.kind === 'key' && credentialAliases(openCodePrefix).includes(candidate.provider),
        )
      );
      if (profile?.provider === 'opencode') {
        missingNamespace = recognizedOpenCodePrefix ? openCodePrefix! : 'opencode';
      }
      if (profile && profile.provider !== 'opencode' && enabled.length) missingNamespace = credentialProvider(profile);
      // Freehand waits for its model's vendor's key, as OpenCode does.
      if (profile?.provider === 'freehand') missingNamespace = credentialProvider(profile);
      // A task without a computer runs its agent on an API key host-side, or a
      // Claude Code / Codex login's CLI where one can run: a login sandbox on
      // hosted, this machine on a self-hosted install (wiki features/computerless-tasks).
      const computerlessTask = isComputerless(args.task?.project?.worldProvider);
      const loginRuns = computerlessTask && (profile ? runsLoginCli(profile, undefined) : ['claude', 'codex'].includes(args.provider))
        && (!store.hosted || !(await loginSandboxes.unavailable(organizationId)));
      const ordered = enabled.filter((credential) => (profile
        ? credentialServesProfile(profile, credential, all)
        : credentialAliases(args.provider).includes(credential.provider))
        && (!computerlessTask || credential.kind === 'key' || (loginRuns && credential.kind === 'login')));
      // A native OpenCode fork is stored in the source XDG home. Lease that
      // exact login first so account concurrency, quota failures, and policy
      // attribution remain honest; never reopen one account after leasing
      // another. Ambient/API-key sessions have no stored source home.
      const resume = args.role ? args.task?.agents?.[args.role]?.resumeFrom : undefined;
      if (profile?.provider === 'opencode' && resume?.taskId) {
        const srcRole = forkSourceRole(resume, args.role!);
        const raw = (await store.kvGet(`sessionmeta:${resume.taskId}:${srcRole}`));
        if (raw) {
          try {
            const meta = JSON.parse(raw) as { home?: string; provider?: string };
            if (meta.home && (!meta.provider || meta.provider === 'opencode')) {
              const index = ordered.findIndex((credential) =>
                credential.provider === 'opencode' && credential.configHome === meta.home,
              );
              // This is not merely a preference: another free OpenCode account
              // cannot resolve the source session. Restrict the lease request so
              // the coordinator waits for this home instead of skipping to a
              // different account.
              if (index >= 0) return [ordered[index]!.key];
              return [`missing:${organizationId}:opencode-fork`];
            }
          } catch {
            /* malformed historical metadata — adapter will report the missing session */
          }
        }
      }
      // `:operator`: what would serve this turn is switched off on this
      // installation; the task waits and says so rather than failing.
      const operatorOff = !!profile && ((!!profileFlag && !features.includes(profileFlag))
        || (!ordered.length && all.some((credential) => credentialServesProfile(profile, credential, all) && !planAllowed(credential, features))));
      if (operatorOff) return [`missing:${organizationId}:${missingNamespace}:operator`];
      const keys = ordered.map((c) => c.key);
      // A login whose usage shows this model's own weekly cap full serves other
      // models, not this one: leave it out until the cap resets. When every one
      // is capped, offer only the one that resets first: the turn's refusal
      // makes the task wait for that reset (avoiding, in the workflow) rather
      // than try each capped login in turn (auto-rubric#3: three Fable-capped
      // logins refused every follow-up before the one with Fable left ran it).
      const model = profile ? profile.model ?? defaultModel(profile.provider) : undefined;
      if (model && keys.length) {
        const capped = await cappedModelLogins(store, keys, model, Date.now());
        if (capped.size) {
          const open = keys.filter((key) => !capped.has(key));
          if (open.length) return open;
          return [[...capped].sort(([, a], [, b]) => (a ?? Infinity) - (b ?? Infinity))[0]![0]];
        }
      }
      // A model the credit pays for needs no credential of the organization's
      // own: the included model (wiki features/included-model), whose key the
      // turn makes itself, or Claude Code / Codex through a model gateway
      // (wiki features/model-gateways). Neither holds a login lease.
      if (!keys.length && profile && (await creditRail(store, deps.broker, profile))) return [];
      // An empty compatible set must not fall through to an ambient/profile
      // credential and bypass an explicit disable. A non-existent allow-list
      // entry makes the coordinator deny the turn with a credential action;
      // `:off` says one that would serve exists but is switched off here, so
      // the fix is switching it on rather than adding another.
      // Only logins would serve it, and nothing can run their CLI: the turn says why.
      if (computerlessTask && !loginRuns) return [];
      const switchedOff = !!profile && all.some((credential) => planAllowed(credential, features) && credentialServesProfile(profile, credential, all));
      return keys.length || profile?.provider === 'mock'
        ? keys
        : [`missing:${organizationId}:${missingNamespace}${switchedOff ? ':off' : ''}`];
    },

    async runAgentTurn({ messagesBase: base, ...input }: RunAgentTurnArgs) {
      const args: RunAgentTurnArgs = base ? { ...input, messages: [
        ...transcriptOf((await conversationSnapshot(input.taskId, base.reference)), base.role).slice(0, base.count),
        ...input.messages] } : input;
      const attemptStarted = Date.now();
      let timingAttempt = 1, timingTurnId = args.agentTurnId;
      let timingSignal: AbortSignal | undefined;
      let resultCheckpointed = false;
      let heartbeat: (() => void) | undefined;
      let hbSession: string | undefined;
      let workflowRunId: string | undefined;
      let scheduleToStartWallEstimateMs: number | undefined;
      let computeHoldId: string | undefined;
      let attemptCause: RestartCause | undefined;
      let attemptFailure: RestartFailure | undefined;
      try {
        const activity = activityContext.current();
        timingAttempt = activity.info.attempt;
        workflowRunId = activity.info.workflowExecution?.runId;
        timingSignal = activity.cancellationSignal;
        timingTurnId ??= `legacy:${activity.info.workflowExecution?.runId ?? 'standalone'}:${activity.info.activityId}`;
        hbSession = (activity.info.heartbeatDetails as { session?: string } | undefined)?.session
          ?? (activity.info.attempt > 1 ? (await store.kvGet(`turnsession:${timingTurnId}`)) : undefined);
        heartbeat = () => activity.heartbeat(hbSession ? { session: hbSession } : undefined);
        // First, before anything can fail: which process runs this attempt, and so what ended the one before.
        ({ cause: attemptCause, failure: attemptFailure } = await attemptRestart(store, timingTurnId, activity.info.attempt));
        // Cross-clock estimate only: Temporal schedule to worker receipt.
        if ((await timingEnabled(store))) scheduleToStartWallEstimateMs = Date.now() - activity.info.currentAttemptScheduledTimestampMs;
      } catch { /* direct fixture */ }
      const requestIds = (await timingEnabled(store)) ? args.messages.slice(args.deliveredMessages ?? 0)
        .filter(m => m.role === 'user').map(m => `${args.taskId}:${m.id}`) : undefined;
      const trace = (await installationTiming(store, { taskId: args.taskId, turnId: timingTurnId, workflowRunId,
        attempt: timingAttempt, role: args.role, requestIds }, async row => (await record(args.taskId, 'timing', { ...row }))));
      trace.signal = timingSignal;
      // Sandbox resume, history/tool preparation and final artifact retention
      // can each outlast the heartbeat timeout. Keep this entire activity alive,
      // retaining the exact retry session even before world.open finishes, and
      // stop on every exit. This is the turn's one liveness timer: it also
      // delivers cancellation through a silent provider stretch (LT-13).
      const keepAlive = heartbeat ? setInterval(() => {
        try { heartbeat!(); } catch { /* cancellation is handled by the activity */ }
      }, 1_000) : undefined;
      keepAlive?.unref();
      try {
      return await withTiming(trace, () => trace.measure('agent.attempt', async () => {
      (await trace.mark('activity.started', { scheduleToStartWallEstimateMs }));
      const spec = await routedSpec(args.taskId, args.role, args.participant, args.task.agents?.[args.role]);
      const turnTask = spec === args.task.agents?.[args.role] ? args.task : { ...args.task, agents: { ...args.task.agents, [args.role]: spec! } };
      const selectedTurn = (await turnProfile(turnTask, args.role, args.explicitProfileId));
      const avatar = selectedTurn.avatar;
      let profile = selectedTurn.profile;
      try { assertRunnableProvider(profile); } catch (error) {
        throw ApplicationFailure.create({ message: (error as Error).message, type: 'agent-error', nonRetryable: true });
      }
      const leasedCredentialProvider = args.accountCredentialProvider
        ? canonicalModelProvider(args.accountCredentialProvider)
        : undefined;
      if (profile.provider === 'opencode' && leasedCredentialProvider) {
        // Internal, per-turn resolution only. Persisted/task modelProvider values
        // are stripped by applyAgentSpec; the credential actually leased by the
        // general policy is the sole authority for custom/unprefixed model ids.
        profile = { ...profile, modelProvider: leasedCredentialProvider };
      }
      const organizationId = (await store.getProject(args.task.projectId))?.organizationId ?? 'org_personal';
      // A turn on managed compute is new work: once this month's compute credit
      // is spent it waits, parked, for more (wiki features/managed-compute).
      // It reserves its machine's next minutes first (compute holds) and keeps
      // renewing them while it runs (watchComputeHold below).
      const turnWorld = ((await store.currentWorld(args.worldHandle.id)) ?? args.worldHandle) as WorldHandle;
      const computeHold: ComputeHoldRequest | undefined = turnWorld.meta?.funding === 'managed' ? {
        id: `turn:${timingTurnId ?? `${args.taskId}:${args.participant ?? args.role}:${attemptStarted}`}`, organizationId, taskId: args.taskId,
        worldId: turnWorld.id, provider: turnWorld.kind, purpose: 'turn', shape: worldShape(turnWorld) } : undefined;
      let computeHoldEndsAt = Infinity;
      if (computeHold) {
        try { computeHoldEndsAt = await holdManagedCompute(store, computeHold); }
        catch (error) { throw capacityFailure(error) ?? error; }
        computeHoldId = computeHold.id;
      }
      const computeStop = new AbortController();
      let stopComputeWatch: (() => void) | undefined;
      let world: World;
      try {
        world = await timed('world.open', () => openWorld(args.worldHandle, args.taskId));
        // The turn is a use of its world from here to its end: whatever parks,
        // hibernates or stops a world asks first whether it is in use
        // (pramana#137, 2026-11-09: a park stopped the machine under the agent).
        const release = await worlds.holdAccess?.(world.handle.id);
        const holds = turnHolds.getStore();
        if (holds && release) holds.push(release); else release?.();
      } catch (error) {
        // Reconnecting/resuming a cloud sandbox is part of the turn's transport
        // boundary. A control-plane outage here is no more agent-actionable than
        // a PTY or filesystem request failing after the adapter starts, and no
        // provider failure to wake a world is the agent's (pramana#59: Hetzner's
        // power-on "Unknown Error" blocked the task as an agent error): it waits
        // out as infrastructure, then reaches a person, never Resolve.
        // A turn classifies what the provider said, not openWorld's wrapper.
        const full = capacityFailure(error);
        if (full) throw full;
        const cause = error instanceof ApplicationFailure && error.type === 'world-infra' && error.cause ? error.cause : error;
        const failure = classifyTurnError(cause, profile.provider);
        if (failure instanceof ApplicationFailure && failure.type === 'agent-error')
          throw ApplicationFailure.create({ message: failure.message, type: 'world-infra', nonRetryable: false, cause: cause instanceof Error ? cause : undefined });
        throw failure;
      }
      // A cloud world's disk, before its agent starts (wiki features/computers).
      const remoteWorld = isRemote(args.worldHandle.kind);
      // A task without a computer (wiki features/computerless-tasks): its agent
      // runs here with tavya's own tools only, so nothing below that prepares a
      // machine — disk, credentials as files, MCP servers, work environment — applies.
      const computerless = isComputerless(args.worldHandle.kind);
      // Runs beside the rest of the preparation; awaited before the prompt, and so
      // before the harness writes anything.
      const turnDiskReady = remoteWorld
        ? prepareTurnDisk(world, args.taskId, organizationId, args.role === 'do').catch(() => undefined) : Promise.resolve(undefined);
      let stopDiskWatch: (() => void) | undefined;

      // Fork a prior agent (SPEC §10.5) — set up below, AFTER auth resolution, since
      // materializing the source session needs this turn's config home + world path.
      // The agent speaking (v1.27 shared conversation), else the historical role.
      const speaker = args.participant ?? args.role;
      // Who this agent is in its world, which other tasks' agents may share (a
      // pull request's Reviewer works in its task's world): what a cloud
      // world's launcher records, and the only earlier process it may stop.
      const agent = `${args.taskId}:${speaker}`;
      const sharedConversation = !!args.participant;
      const conversationTaskId = args.role === 'confirm' && !sharedConversation ? (args.task.intentId ?? args.taskId) : args.taskId;
      let session = args.session;
      // A record moved to the object store comes back before anything looks
      // for it: a resume, a fork of it, a seed or a repair (wiki
      // features/agent-history-archive). A failure to fetch it is retried:
      // going on without it would silently lose the conversation.
      const restoreHistory = async (id: string | undefined) => {
        try { await deps.histories?.restore(id); } catch (error) {
          throw ApplicationFailure.create({ type: 'agent-infra', nonRetryable: false, cause: error instanceof Error ? error : undefined,
            message: `Could not fetch this agent's earlier conversation from storage: ${error instanceof Error ? error.message : String(error)}` });
        }
      };
      await restoreHistory(session);
      // One conversation, read as this agent hears it: its own replies stay its
      // own, everyone else's are labelled input (participants.ts). Historical
      // roles keep their own transcripts (and the shared confirmer transcript).
      // Each other agent's message carries a digest of what it did on the way,
      // read for just the turns this agent is about to be handed.
      let workOf: ((m: Message) => string | undefined) | undefined;
      if (sharedConversation) {
        const handed = args.session ? args.messages.slice(args.deliveredMessages ?? 0) : args.messages;
        const turns = new Set(handed.filter((m) => m.role === 'agent' && (m.author ?? 'do') !== speaker && m.sourceActivity)
          .map((m) => m.sourceActivity!.turnId));
        if (turns.size) {
          const byTurn = new Map<string, Map<string, { kind?: string; title?: string; phase?: string }>>();
          for (const event of (await store.eventsOfType(args.taskId, 'agent.activity'))) {
            const item = event.payload as { turnId?: string; id?: string; kind?: string; title?: string; phase?: string };
            if (!item.turnId || !turns.has(item.turnId) || !item.id) continue;
            const items = byTurn.get(item.turnId) ?? new Map();
            items.set(item.id, item);
            byTurn.set(item.turnId, items);
          }
          workOf = (m) => m.sourceActivity ? workDigest([...(byTurn.get(m.sourceActivity.turnId)?.values() ?? [])]) : undefined;
        }
      }
      const said = withPlatformNotices(args.messages);
      // Its peers by the names people see ("Agent 0" once an Agent 1 exists).
      const speakerLabels = participantLabels([speaker, ...conversationAgentKeys(said)]);
      const ownView = sharedConversation ? conversationFor(said, speaker, speakerLabels, workOf) : said;
      let messages = ownView;
      let deliveredMessages = args.deliveredMessages;
      let fork = false; // true → the adapter branches a NEW session id from `session`

      // Temporal wiring: cancellation aborts the in-flight turn (SPEC §5.6), and
      // heartbeats carry the live session id so a RETRY of this activity (stream
      // cut, host slept, heartbeat timeout) RESUMES the interrupted session from
      // heartbeat details instead of replaying the whole turn from scratch.
      let signal: AbortSignal | undefined;
      const turnDrain = activityDrain(true);
      let legacyAgentTurnId: string | undefined;
      let turnSessionKey: string | undefined;
      let resumedActivityAttempt = false;
      let activityAttempt = 1;
      // What earlier attempts of THIS turn recorded (open_pr, sub-tasks, decisions,
      // mid-turn deliveries). Restored so a retry never drops them.
      let restoredJournal: import('../agent/runtime.js').TurnJournal | undefined;
      // Live in-flight-injection channel: a streaming adapter polls the workflow for
      // follow-ups queued WHILE this turn runs and injects them into the live session
      // (SPEC §5.6). Off on a resumed retry — its `messages` were replaced by a single
      // continuation notice, so the workflow's msgs-index boundary no longer applies.
      let liveChannel = true;
      try {
        const actx = activityContext.current();
        activityAttempt = actx.info.attempt;
        // A deploy drain (wiki planned/deploy-drain) stops this turn like a
        // cancel, with a retryable failure instead: at once while it has not
        // started its harness yet, else at the drain's end.
        signal = AbortSignal.any([actx.cancellationSignal, turnDrain.signal]);
        heartbeat = () => actx.heartbeat(hbSession ? { session: hbSession } : undefined);
        // v1 workflows cannot add the new agentTurnId argument without changing
        // their recorded activity command. Derive a stable compatibility id from
        // the existing activity execution instead, so the activity can repair the
        // persisted view without changing workflow history.
        if (!args.agentTurnId && actx.info.workflowExecution) {
          legacyAgentTurnId = `legacy:${actx.info.workflowExecution?.runId}:${actx.info.activityId}`;
        }
        const stableTurnId = args.agentTurnId ?? legacyAgentTurnId;
        turnSessionKey = stableTurnId ? `turnsession:${stableTurnId}` : undefined;
        if (actx.info.attempt > 1 && turnSessionKey) {
          try { restoredJournal = JSON.parse((await store.kvGet(`${turnSessionKey}:journal`)) ?? 'null') ?? undefined; }
          catch { restoredJournal = undefined; }
        }
        // Heartbeat details are Temporal's primary retry checkpoint. The per-turn
        // SQLite key closes the small hard-kill window before a heartbeat reaches the
        // service; unlike session:<task>:<role>, it cannot accidentally pick up a
        // stale session from an earlier turn.
        const prior =
          (actx.info.heartbeatDetails as { session?: string } | undefined)?.session ??
          (actx.info.attempt > 1 && turnSessionKey ? (await store.kvGet(turnSessionKey)) : undefined);
        if (actx.info.attempt > 1 && prior) {
          resumedActivityAttempt = true;
          liveChannel = false;
          // The interrupted attempt's session already holds the original prompt and
          // any partial work — continue it rather than re-sending the turn input.
          session = prior;
          hbSession = prior;
          // `messages` is replaced by the single continuation notice below, so the
          // delivered-boundary from the workflow no longer applies — send all of it.
          deliveredMessages = 0;
          const interruption = turnSessionKey ? parseInterruption(await store.kvGet(`${turnSessionKey}:interruption`)) : undefined;
          messages = [
            {
              id: `retry-${actx.info.attempt}`,
              role: 'user',
              text: interruption
                // Tell the agent what broke, or it reruns the command that froze the sandbox.
                ? `(This turn was interrupted mid-run: ${interruption.summary}.${interruption.memoryExhausted
                  ? ' Keep memory-hungry commands (type checks, test suites, builds) within the memory `free -m` reports as available.' : ''}`
                  + ` ${INTERRUPTED_COMMANDS} ${INTERRUPTED_REPLY})`
                : attemptCause === 'deploy'
                  ? `(This turn was interrupted mid-run: ${BRAND} was updated to a new release. ${INTERRUPTED_COMMANDS} ${INTERRUPTED_REPLY})`
                  // The only undiagnosed cause left is a lost heartbeat: turns have no time limit.
                  : `(This turn was interrupted mid-run — the worker restarted, the connection dropped, or the host slept. ${INTERRUPTED_COMMANDS} ${INTERRUPTED_REPLY})`,
              ts: Date.now(),
            },
          ];
          (await record(args.taskId, 'turn.resumed', { role: args.role, attempt: actx.info.attempt, ...(attemptCause ? { cause: attemptCause } : {}) }));
        }
      } catch {
        /* not running inside a Temporal activity (e.g. a direct unit test) */
      }
      // A turn stopped mid-run — its compute hold ran out (watchComputeHold), or
      // its model provider was unavailable (modelProviderUnavailable) — is started
      // again by the workflow once its wait ends: continue the stopped session
      // with what it recorded, instead of handing it the turn's input again. What
      // reached the conversation meanwhile (a person's message ending the wait)
      // follows the notice, so it is read now, not after the continued work.
      let stoppedResumed: { seen: number } | undefined;
      // The size at which the model provider already failed the continued
      // session, with nothing finished since (so-arena#6): the turn stops at
      // its first provider failure there (TurnInput.stuckContext).
      let stuckFrom: { context: number; model?: string } | undefined;
      // The config home of the login that made `session`, when it may be another
      // than this turn's: the session is carried here (below), else dropped.
      let sessionHome = args.sessionHome;
      if (!resumedActivityAttempt) {
        let stopped: StoppedTurn | undefined;
        for (const key of [stoppedTurnKey(args.taskId, speaker), `compute-stopped:${args.taskId}:${speaker}`]) {
          try { stopped = JSON.parse((await store.kvGet(key)) ?? 'null') ?? undefined; } catch { stopped = undefined; }
          if (stopped) { (await store.kvDelete(key)); break; }
        }
        if (stopped?.session && stopped.role === args.role && (stopped.baseSession ?? null) === (args.session ?? null)
          && Date.now() - Number(stopped.at) < 7 * 24 * 60 * 60_000) {
          try { restoredJournal = stopped.journalKey ? JSON.parse((await store.kvGet(stopped.journalKey)) ?? 'null') ?? undefined : undefined; }
          catch { restoredJournal = undefined; }
          session = stopped.session;
          hbSession = stopped.session;
          // Its session is in the home of the login the stopped turn ran on; the
          // wait may have ended on another (tavya-error e3bd1d135d18dce3). A
          // record from before it names none: the workflow's, as before.
          sessionHome = stopped.home ?? sessionHome;
          liveChannel = false;
          deliveredMessages = 0;
          const read = Math.min(Math.max(Number(stopped.seen) || 0, restoredJournal?.delivered ?? 0), messages.length);
          stoppedResumed = { seen: messages.length };
          const reason = stopped.reason === 'provider' || stopped.reason === 'no-progress' ? stopped.reason : 'compute';
          // A person chose to go on: the guard counts afresh.
          if (reason === 'no-progress' && restoredJournal) delete restoredJournal.noProgress;
          const failedAt = reason !== 'compute' && stopped.finished === 0 && Number(stopped.context) > 0 ? Number(stopped.context) : undefined;
          if (failedAt) stuckFrom = { context: failedAt, ...(stopped.model ? { model: stopped.model } : {}) };
          // Once per size: what to do differently where the provider fails.
          const noteKey = `stuck-noted:${args.taskId}:${speaker}`;
          const noted = failedAt ? Number(await store.kvGet(noteKey).catch(() => undefined)) || 0 : 0;
          const sizeNote = failedAt && !sameContext(noted, failedAt)
            ? ` Your last requests failed at this conversation's size (~${Math.round(failedAt / 1000)}K tokens): do the next step in smaller pieces (long text to a file in parts, short tool arguments).`
            : '';
          if (sizeNote) (await store.kvSet(noteKey, String(failedAt)));
          const stuckStop = reason === 'no-progress' && failedAt !== undefined;
          messages = [{ id: `${reason}-resumed-${Date.now()}`, role: 'user', ts: Date.now(),
            text: stuckStop
              ? `(${BRAND} stopped this turn: the model provider kept failing at this conversation's size. A person chose to continue it.${sizeNote} ${INTERRUPTED_REPLY})`
              : reason === 'provider'
              ? `(This turn was interrupted mid-run because the model provider was unavailable${stopped.detail ? ` (${stopped.detail.replace(/[.\s]+$/, '')})` : ''}; ${BRAND} waited and is continuing it.${sizeNote} ${INTERRUPTED_COMMANDS} ${INTERRUPTED_REPLY})`
              : reason === 'no-progress'
                ? `(${BRAND} stopped this turn: ${stopped.detail?.replace(/\s*Retry continues[\s\S]*$/, '') ?? 'your responses did nothing for a long time.'} A person chose to continue it. `
                  + 'Do not repeat what did not work: if a tool call kept failing, put any long text in a file first and make the call short. '
                  + `${INTERRUPTED_REPLY})`
                : `(This turn was stopped because the organization ran out of ${BRAND} credits, and the computer was parked; there are credits again. ${INTERRUPTED_COMMANDS} ${INTERRUPTED_REPLY})` },
          ...messages.slice(read)];
          (await record(args.taskId, 'turn.resumed', { role: args.role, reason }));
        }
      }

      // The workflow mints the agent's scoped credential (SPEC §8.3).
      // Every declared agent role preserves the selected task authorization.
      // Workflow duty is enforced by stage/decision handlers, not a hidden lower
      // permission level for Confirm, Resolve, or legacy Merge turns.
      // Approved credential escalations recorded after creation
      // (wiki plans/PLAN-passwords §7 approve-for-task) extend the stored grant here,
      // so the next minted token carries them without touching workflow input.
      // Between turns a permanent co-ordinator that holds nothing bound to a
      // GitHub account takes its person's Active one (#1112).
      if (deps.tokens && deps.githubApp) {
        const stored = (await store.getTask(args.taskId));
        if (stored) (await followActiveGithubAccount({ store, tokens: deps.tokens, activeAccount: activeGithubAccountId },
          stored, world.handle).catch(async (error) => {
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`[karmax] ${args.taskId} could not follow its person's GitHub account:`, detail);
          await recordGithubAccountKept(store, stored, { reason: 'error', detail }).catch(() => undefined);
        }));
      }
      const { participant, preparationTask, orgVaultItems, grant, ceiling, effective, mintScope, narrowed } = await turnAuthority({
        taskId: args.taskId, task: args.task, role: args.role, participant: args.participant, organizationId, avatar });
      let token: string | undefined;
      if (deps.tokens) {
        const minted = (await deps.tokens.mint({
          ...mintScope,
          taskId: args.taskId,
          profileId: profile.id,
          role: args.role,
          participant,
          audience: 'karmax-platform',
          executionId: args.agentTurnId ?? legacyAgentTurnId,
          executionAttempt: activityAttempt,
          executionRunId: workflowRunId,
          // The generation this turn opened: a world restored from a checkpoint
          // (a resize, a hibernation) is newer than the workflow's handle, and
          // generation-bound calls (propose_project_resource) compare the two.
          worldGeneration: world.handle.generation ?? args.worldHandle.generation,
          ceiling,
          grantorCaps: grant,
        }));
        token = minted.token;
        (await record(args.taskId, 'token.minted', { tokenId: minted.record.id, profile: profile.id, caps: effective,
          audience: minted.record.audience, executionId: minted.record.executionId, expiresAt: minted.record.expiresAt,
          participant,
          ...(avatar ? { avatarId: avatar.id, avatarOwnerUserId: avatar.ownerUserId } : {}) }));
      }

      // JIT-resolve credentials via the broker (never journaled). Every current
      // turn receives its selection from the general Credentials policy.
      let resolvedAuth: TurnInput['resolvedAuth'];
      // The login this turn spends (its credential key), for the quota scheduler.
      let schedulingAccount: string | undefined;
      // The coordinator's pool spans organizations; a leased home or key is used
      // only if it is one of THIS organization's credentials. (The mock agent
      // reads no credential; its pool entries exist only in tests.)
      if ((args.accountConfigHome || args.accountApiKeyHandle) && profile.provider !== 'mock') {
        const { gatherCredentialSources } = await import('../platform/credential-sources.js');
        const { enumerateCredentials } = await import('../platform/credentials.js');
        const own = enumerateCredentials(await gatherCredentialSources({ configHomes: deps.configHomes, broker: deps.broker, organizationId }));
        schedulingAccount = own.find((c) => (args.accountConfigHome && c.configHome && path.resolve(c.configHome) === path.resolve(args.accountConfigHome))
          || (args.accountApiKeyHandle && c.apiKeyHandle === args.accountApiKeyHandle))?.key;
        if ((args.accountConfigHome && !own.some((c) => c.configHome && path.resolve(c.configHome) === path.resolve(args.accountConfigHome!)))
          || (args.accountApiKeyHandle && !own.some((c) => c.apiKeyHandle === args.accountApiKeyHandle)))
          throw ApplicationFailure.create({
            message: 'The credential leased for this turn is not available to this organization; reconnect the login or API key and retry.',
            type: 'agent-error',
            nonRetryable: true,
          });
      }
      // A coordinator-leased account home wins over the profile default so turns
      // rotate across connected logins (SPEC §6.2 token/account leasing).
      if (args.accountConfigHome) {
        // The login's credential is in the vault; the home caches it (data epoch 6).
        await deps.configHomes?.sync(args.accountConfigHome);
        const tok = tokenToInject(args.accountConfigHome);
        resolvedAuth = { ...resolvedAuth, configHome: args.accountConfigHome, ...(tok ? { oauthToken: tok } : {}) };
      }
      // A coordinator-leased API key wins over both (SPEC §6.2/§7). Vault handles
      // resolve JIT; reserved environment-key references carry only the provider
      // identity and let the adapter read that provider's process environment.
      if (args.accountApiKeyHandle && deps.broker) {
        const apiKey = await deps.broker.resolve(args.accountApiKeyHandle, { taskId: args.taskId, profileId: profile.id, caps: [`use-credential:${args.accountApiKeyHandle}`] });
        (await recordSecretRefs(store, args.taskId, [handleRef(args.accountApiKeyHandle)]));
        resolvedAuth = { apiKey };
      }
      // A remote world cannot inherit the host CLI's ambient subscription by
      // process environment: the adapter has to seed that home into the remote
      // sandbox. Normally the account coordinator supplies it. Keep passthrough
      // correct too, both for installations with no coordinator and for recovery
      // histories that already recorded a transient pool-size probe as zero.
      // API keys still win and hosted tenants must never inherit operator auth.
      if (!resolvedAuth && organizationId === 'org_personal' && isRemote(args.worldHandle.kind)) {
        const envKey = profile.provider === 'claude' ? process.env.ANTHROPIC_API_KEY
          : profile.provider === 'codex' ? process.env.OPENAI_API_KEY
          : undefined;
        const ambientHome = profile.provider === 'claude'
          ? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude')
          : profile.provider === 'codex'
            ? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')
            : undefined;
        if (!envKey && ambientHome) {
          const authPresent = profile.provider === 'codex'
            ? fs.existsSync(path.join(ambientHome, 'auth.json'))
            : fs.existsSync(path.join(ambientHome, '.credentials.json'))
              || fs.existsSync(path.join(path.dirname(ambientHome), '.credentials.json'));
          if (authPresent) {
            const tok = tokenToInject(ambientHome);
            resolvedAuth = { configHome: ambientHome, ...(tok ? { oauthToken: tok } : {}) };
          }
        }
      }
      // On the credit (wiki features/included-model, features/model-gateways):
      // with nothing of the organization's own leased (nor, for the personal
      // organization of a self-hosted installation, its ambient login), the
      // turn runs on the included model's OpenRouter key — OpenCode, or Claude
      // Code / Codex at OpenRouter's endpoints — or through an operator
      // gateway behind tavya's proxy. Refused, Out of compute, when too little
      // credit is left to start.
      const offered: CreditRail | undefined = !args.accountConfigHome && !args.accountApiKeyHandle && !!deps.broker
        && !resolvedAuth && (organizationId !== 'org_personal' || store.hosted || !ambientCredential(profile.provider))
        ? await creditRail(store, deps.broker, profile) : undefined;
      // A task without a computer runs no CLI, so only the included model's key serves it (computerlessApiKey).
      const rail = computerless && offered?.kind !== 'included' ? undefined : offered;
      // Claude Code and Codex send OpenRouter (or a gateway) no routing of ours, so
      // where the organization asked for zero data retention they do not run on the
      // credit: nothing would keep their prompts to providers that retain none.
      if ((rail?.kind === 'openrouter' || rail?.kind === 'gateway') && await zeroDataRetention(store, organizationId))
        throw ApplicationFailure.create({ nonRetryable: true, type: 'agent-error',
          message: `${profile.provider === 'claude' ? 'Claude Code' : 'Codex'} on ${BRAND}'s credit can't be limited to providers that keep no data, which this organization requires (${ZERO_DATA_RETENTION_WHERE}): `
            + `choose an OpenRouter model (OpenCode), connect a ${profile.provider === 'claude' ? 'Claude' : 'ChatGPT'} login or API key of your own in Settings → Agents, or turn the setting off.` });
      // Spend read back from the organization's OpenRouter key (included model, OpenRouter rail).
      const included = rail?.kind === 'included' || rail?.kind === 'openrouter';
      // A token for tavya's proxy in front of an operator gateway, good for this turn.
      let gatewayToken: string | undefined;
      const gatewayHome = (provider: Provider) => (deps.configHomes ?? new ConfigHomeManager()).gatewayHome(provider as 'claude' | 'codex', organizationId);
      try {
        if (rail?.kind === 'included')
          resolvedAuth = { apiKey: await includedModelKey(store, deps.broker!, organizationId), modelOptions: await includedModelOptions(store, organizationId) };
        else if (rail?.kind === 'openrouter')
          resolvedAuth = { configHome: gatewayHome(profile.provider), gateway: openRouterTurnAuth(profile.provider as 'claude' | 'codex', rail.model,
            await includedModelKey(store, deps.broker!, organizationId)) };
        else if (rail?.kind === 'gateway') {
          if (store.hosted) {
            const credit = await computeCredit(store, organizationId);
            if (credit.availableMicros != null && credit.availableMicros < INCLUDED_MODEL_MIN_MICROS)
              // A model on the credit: its alternative is a login of one's own (Settings → Agents), not a computer.
              throw await outOfCompute(store, organizationId, 'openrouter');
          }
          const root = proxyRoot(isRemote(args.worldHandle.kind));
          if (!root) throw ApplicationFailure.create({ nonRetryable: true, type: 'agent-error',
            message: `The model gateway ${rail.gateway.name} is reached through this installation's public address, which is not set (KARMAX_PUBLIC_URL), so an agent in a cloud computer cannot use it.` });
          gatewayToken = await issueGatewayToken(store, { gatewayId: rail.gateway.id, harness: profile.provider as 'claude' | 'codex',
            organizationId, projectId: args.task.projectId, taskId: args.taskId });
          resolvedAuth = { configHome: gatewayHome(profile.provider), gateway: proxyTurnAuth(rail.gateway, profile.provider as 'claude' | 'codex', rail.model, gatewayToken, root) };
        }
      } catch (error) { throw capacityFailure(error) ?? error; }
      // A task without a computer runs its agent here, in the worker, for any
      // organization: it spends only a key resolved for this organization,
      // never the worker's own environment on hosted (computerlessApiKey). A
      // subscription login is its CLI, which never runs on the shared host: on
      // hosted it runs in a small sandbox of the task's own (login-sandbox.ts),
      // on a self-hosted install on this machine. Nowhere to run it: say so
      // now, before the turn waits for a slot it could never use.
      let loginCli: 'host' | 'sandbox' | undefined;
      if (computerless) {
        const apiKey = computerlessApiKey(profile, { hosted: store.hosted, organizationId, resolvedAuth });
        // A self-hosted install's own sign-in serves its personal organization, as on a computer.
        const ambientLogin = !resolvedAuth && !store.hosted && organizationId === 'org_personal' && ambientCredential(profile.provider);
        const login = !apiKey && runsLoginCli(profile, resolvedAuth) && (!!resolvedAuth?.configHome || ambientLogin);
        const compute = !login ? undefined : !store.hosted ? true as const
          : (await loginSandboxes.unavailable(organizationId)) ?? true as const;
        const rail = { apiKey: !!apiKey, login, ...(compute ? { compute } : {}) };
        let need = computerlessModelNeed(profile, rail);
        // The refusal names the included model where it is an alternative.
        const included = need ? await offeredIncludedModelName(store, deps.broker) : undefined;
        if (included) need = computerlessModelNeed(profile, { ...rail, included }) ?? need;
        if (need) throw ApplicationFailure.create({ message: need.message, type: 'agent-error', nonRetryable: true });
        if (apiKey) resolvedAuth = { ...resolvedAuth, apiKey };
        else if (login) loginCli = store.hosted ? 'sandbox' : 'host';
      }
      if (
        organizationId !== 'org_personal'
        && profile.provider !== 'mock'
        && !args.accountConfigHome
        && !args.accountApiKeyHandle
        && !rail
      ) {
        throw new Error(`organization ${organizationId} has no usable ${credentialProvider(profile)} credential; connect an organization login or API key`);
      }
      // An API key's session lives on this host (Claude's Messages loop) or with
      // the vendor (a Responses chain), never in a world. Cloud subscription
      // sessions live in their sandbox; a requested cross-world session is
      // materialized explicitly below.
      const apiRail = !!resolvedAuth?.apiKey || (!resolvedAuth && (
        (profile.provider === 'claude' && !!process.env.ANTHROPIC_API_KEY) ||
        (profile.provider === 'codex' && !!process.env.OPENAI_API_KEY) ||
        (vendorModelHarness(profile.provider) && !!process.env[apiKeyEnv(credentialProvider(profile))])
      ));
      const remoteSubscriptionRail = isRemote(args.worldHandle.kind) && !apiRail;
      // What this turn may hand its model (wiki features/long-running § A
      // conversation never outgrows the model): derived from the model's own
      // context window — the harness's word when it gives one (the mock's), the
      // catalogue's, else its family's. Refined below by the window the
      // harness reported for the session it resumes.
      let turnBudget: ContextBudget = contextBudget(deps.adapters.get(profile.provider)?.contextWindow?.(profile.model) ?? modelWindowTokens(profile.model));
      // ── Fork a prior agent (SPEC §10.5) ──────────────────────────────────────
      // Same-provider task forks use the provider's native branch operation. Cross-
      // provider histories, uploads, and public shares go through panagent; API rails
      // and unsupported native targets receive a guarded context message instead.
      // A forked agent's history is another task's conversation: its first turn
      // is told which task it now is, so it works here instead of acting as the
      // source (which once opened yet another task for its own follow-up).
      let forkNotice: string | undefined;
      // A fork of another task's agent that starts from that agent's memory
      // (forkBriefingText) rather than its session or whole conversation: set
      // here when those cannot be carried whole; `briefFork` builds it again
      // if the provider refuses what was carried (#1802).
      let forkBriefing: string | undefined;
      let briefFork: ((reason: ForkBriefReason) => Promise<string>) | undefined;
      if (!session && spec?.resumeFrom) {
        const srcRole = forkSourceRole(spec.resumeFrom, args.role); // a task has many agents; pick the source's
        // A task fork reads the source's conversation, native session and world.
        // The API authorizes the pointer when it is set, but a pointer can
        // outlive that check (an old template's spawned run, a task created
        // before every agent spec was validated), so the turn re-checks it with
        // its own authority — the same check get_conversation would apply.
        if (spec.resumeFrom.taskId) {
          const source = (await store.getTask(spec.resumeFrom.taskId));
          const sourceOrganization = source ? (await store.getProject(source.projectId))?.organizationId ?? 'org_personal' : undefined;
          const readable = !!source && sourceOrganization === organizationId
            && (!deps.tokens || !token
              || (await engineFor({ store, tokens: deps.tokens, authorization: deps.authorization }).check(token, 'task:conversation:read', { taskId: source.id })).ok);
          if (!readable) {
            (await record(args.taskId, 'session.fork-failed', { from: spec.resumeFrom, role: args.role, reason: 'source-not-authorized' }));
            const sourceProject = source && sourceOrganization === organizationId ? (await store.getProject(source.projectId)) : undefined;
            throw ApplicationFailure.create({
              message: sourceProject
                ? `This agent cannot resume from task ${spec.resumeFrom.taskId}: its conversation is in project ${JSON.stringify(sourceProject.name)}, outside this task's authorization. Add that project to the task's Authorization, then retry.`
                : `This agent cannot resume from task ${spec.resumeFrom.taskId}: it is not in this task's organization or its conversation is outside this task's authority.`,
              type: 'agent-error',
              nonRetryable: true,
            });
          }
          forkNotice = `You are now task #${preparationTask?.num ?? args.taskId}, a fork of task #${source.num ?? source.id}'s ${participantLabel(srcRole, source.lastView?.participants?.map((p) => p.key))}: `
            + 'the conversation before this message happened there. Work here, in this task\'s own world and branch'
            + `${args.worldHandle.branch ? ` ${args.worldHandle.branch}` : ''}, and do what is asked yourself rather than creating a new task for it.`;
          // The fork carries the source's conversation, so what the source
          // received is scrubbed from everything kept about the fork (SS-3).
          (await recordSecretRefs(store, args.taskId, [taskRef(spec.resumeFrom.taskId)]));
        }
        // The config home THIS turn runs under — where the source session must be
        // visible for the provider to resolve it. Shared by both resume paths below.
        const ambientHome =
          profile.provider === 'codex' ? '.codex'
          : profile.provider === 'kimi' ? '.kimi-code'
          : profile.provider === 'grok' ? '.grok'
          : profile.provider === 'opencode' ? path.join('.local', 'share', 'opencode')
          : '.claude';
        const forkHome = resolvedAuth?.configHome || path.join(os.homedir(), ambientHome);
        // An import runs only while this role has no session; the same source
        // keeps one id. A retry continues the conversion an earlier attempt made
        // (in a cloud world, the world's copy): converting again gives other
        // bytes under that id, which the world refuses (#643).
        const applyPanagent = async (source: PanagentSource, mode: 'context' | 'transcript', origin: string) => {
          const native = !apiRail && (profile.provider === 'claude' || profile.provider === 'codex');
          const sessionId = stableImportSessionId(args.taskId, args.role, profile.provider, origin);
          if (native && await reuseNativeImport({
            provider: profile.provider as 'claude' | 'codex', sessionId, forkHome,
            worldPath: worldWorkingDirectory(world.handle),
            ...(remoteSubscriptionRail ? { readWorld: () => readRemoteImport(world, profile.provider as 'claude' | 'codex', forkHome, sessionId) } : {}),
          })) {
            session = sessionId;
            (await record(args.taskId, 'session.import.reused', { session: sessionId }));
            return 'native' as const;
          }
          const imported = await importWithPanagent({
            source,
            provider: profile.provider,
            forkHome,
            worldPath: worldWorkingDirectory(world.handle),
            mode,
            native,
            sessionId,
          });
          if (imported.kind === 'native') session = imported.sessionId;
          else {
            messages = [imported.message, ...ownView];
            deliveredMessages = 0;
          }
          if (imported.warnings?.length) await record(args.taskId, 'session.import.warnings', { warnings: imported.warnings });
          return imported.kind;
        };
        const upload = spec.resumeFrom.upload;
        const share = spec.resumeFrom.sessionId ? publicConversationShare(spec.resumeFrom.sessionId) : undefined;
        const allowProviderId = deps.hostLocal ?? deploymentHostLocal();
        if (spec.resumeFrom.sessionId && !share && looksLikeConversationUrl(spec.resumeFrom.sessionId)) {
          throw ApplicationFailure.create({
            message: `Use a public HTTPS share link of ${SHARE_APPS}, or upload a conversation file.`,
            type: 'agent-error',
            nonRetryable: true,
          });
        }
        if (spec.resumeFrom.sessionId && !share && !allowProviderId) {
          throw ApplicationFailure.create({
            message: `Provider conversation IDs are available only on a host-local ${BRAND}. Upload the Codex/Claude conversation file or use a public HTTPS share link of ${SHARE_APPS}.`,
            type: 'agent-error',
            nonRetryable: true,
          });
        }
        if (upload) {
          if (upload.projectId !== args.task.projectId)
            throw new Error('uploaded conversation belongs to a different project');
          if (!deps.objects) throw new Error('conversation import storage is unavailable');
          const data = await deps.objects.get(conversationImportObjectKey(args.task.projectId, upload.id));
          // A share read when it was given keeps a share's guarded context mode.
          const share = upload.share ? publicConversationShare(upload.share) : undefined;
          const kind = share
            ? await applyPanagent({ data, name: upload.name, format: share.format }, 'context', `share:${share.url}`)
            : await applyPanagent({ data, name: upload.name }, 'transcript', `upload:${upload.id}`);
          (await record(args.taskId, 'session.imported', { source: share ? 'share' : 'upload', format: upload.format, provider: profile.provider, kind }));
        } else if (share) {
          // A share of this installation is read from the store (exactly what
          // its public page shows) rather than fetched back over the internet.
          const local = share.id ? await publicShare(store, share.id) : undefined;
          const source: PanagentSource = local
            ? { data: Buffer.from(publicConversationHtml(local)), name: 'share.html' } : { url: share.url };
          const kind = await applyPanagent(source, 'context', `share:${share.url}`);
          (await record(args.taskId, 'session.imported', { source: 'share', provider: profile.provider, kind }));
        } else if (spec.resumeFrom.sessionId) {
          // A raw id is meaningful only on a host-local install, where the UI and
          // provider histories share one machine. Continue that exact session
          // (rather than branching it), copying its native file into the selected
          // config home/world when necessary.
          session = spec.resumeFrom.sessionId;
          await restoreHistory(session);
          let materialized =
            profile.provider === 'mock' || apiRail
              || profile.provider === 'opencode' || profile.provider === 'kimi' || profile.provider === 'grok'
              ? true
              : materializeFork({ provider: profile.provider, session, forkHome,
                worldPath: worldWorkingDirectory(world.handle), searchInstallation: true });
          // A local id may belong to the other native provider. Convert it into a
          // new independent destination session instead of rejecting the id merely
          // because the user selected a different agent above the source control.
          if (!materialized && (profile.provider === 'claude' || profile.provider === 'codex')) {
            const sourceProvider = profile.provider === 'claude' ? 'codex' : 'claude';
            const sourceFile = findProviderSession({ provider: sourceProvider, session, searchInstallation: true });
            if (sourceFile) {
              const kind = await applyPanagent({ path: sourceFile }, 'transcript', `session:${sourceProvider}:${session}`);
              materialized = true;
              (await record(args.taskId, 'session.imported', { source: 'local-id', sourceProvider, provider: profile.provider, kind }));
            }
          }
          if (!materialized) {
            (await record(args.taskId, 'session.resume-failed', { session, provider: profile.provider }));
            throw ApplicationFailure.create({
              message: `Cannot find conversation "${session}" in this ${BRAND} installation's Codex or Claude history. Check the provider conversation ID and try again.`,
              type: 'agent-error',
              nonRetryable: true,
            });
          }
          (await record(args.taskId, 'session.resumed', { session, materialized }));
        } else if (spec.resumeFrom.taskId) {
          const srcSession = (await store.kvGet(`session:${spec.resumeFrom.taskId}:${srcRole}`)) || undefined;
          let srcHome: string | undefined;
          let srcProvider: string | undefined;
          const metaRaw = (await store.kvGet(`sessionmeta:${spec.resumeFrom.taskId}:${srcRole}`));
          if (metaRaw) { try { const m = JSON.parse(metaRaw); srcHome = m.home || undefined; srcProvider = m.provider || undefined; } catch { /* ignore */ } }
          await restoreHistory(srcSession);
          let prepared = false;
          // "Fork from here": the session as it was at the end of one turn, from
          // the host's own copy (what came later never reaches this world).
          // Never the whole session: what cannot be cut starts from the
          // conversation's text up to there, and says why.
          const at = spec.resumeFrom.at;
          const conversation = at ? await sourceConversation(store, spec.resumeFrom.taskId, srcRole) : undefined;
          const cut = at ? forkCut(conversation!.messages, at, conversation!.agent) : undefined;
          if (at && !cut?.last) {
            (await record(args.taskId, 'session.fork-failed', { from: spec.resumeFrom, role: args.role, reason: 'message-not-found' }));
            throw ApplicationFailure.create({ type: 'agent-error', nonRetryable: true,
              message: 'The message this task forks from is no longer in its source conversation. Choose another message to fork from.' });
          }
          // The source agent's conversation as it read it, cut where this fork forks.
          const sourceId = spec.resumeFrom.taskId;
          const sourceTask = await store.getTask(sourceId);
          const sourceView = sourceTask?.lastView;
          const sourceLongRunning = longRunningOn(sourceTask?.params);
          const sourceMessages = (): Message[] => withPlatformNotices(cut
            ? (conversation!.agent === srcRole ? conversationFor(withPlatformNotices(cut.kept), srcRole) : cut.kept)
            : (sourceView?.participants?.length && sourceView.messages ? conversationFor(withPlatformNotices(sourceView.messages), srcRole) : undefined) ??
            sourceView?.transcripts?.find((t) => t.role === srcRole)?.messages ??
            (srcRole === 'do' ? sourceView?.messages : undefined) ??
            []);
          // What the source agent keeps of its work, as its own next fresh
          // session would read it (wiki features/long-running § Forks): its
          // working memory and Status card as they are now (not for a fork at a
          // message: they hold what came after it), its task's prompt and its
          // last exchanges. Never more than a few tens of thousands of tokens.
          briefFork = async (reason) => {
            const page = !cut && sourceTask && sourceLongRunning && keepsNotes(srcRole)
              ? await notesPinFor(store, deps.contentDir ?? paths().content, sourceTask.id, sourceTask.projectId).catch(() => undefined) : undefined;
            const notes = page ? (await page.read().catch(() => undefined))?.body ?? '' : undefined;
            const status = !cut && sourceTask ? statusText(await store.todoRows(sourceTask.id)) : undefined;
            return forkBriefingText({ source: `#${sourceTask?.num ?? sourceId}`, reason, messages: sourceMessages(),
              agent: participantLabel(srcRole, sourceView?.participants?.map((p) => p.key)),
              prompt: String(sourceTask?.params.prompt ?? ''),
              ...(notes !== undefined ? { notes } : {}), ...(status !== undefined ? { status } : {}) });
          };
          const brief = async (reason: ForkBriefReason, extra: Record<string, unknown> = {}) => {
            forkBriefing = await briefFork!(reason);
            prepared = true;
            (await record(args.taskId, 'session.forked', { from: spec.resumeFrom, role: args.role, native: false, briefed: reason,
              briefingChars: forkBriefing.length, ...(at ? { at } : {}), ...extra }));
            (await record(args.taskId, 'agent.activity', { id: 'fork-briefed', kind: 'status', phase: 'completed', title: FORK_BRIEFED_TITLES[reason],
              detail: `It starts from task #${sourceTask?.num ?? sourceId}'s working memory, Status card and last exchanges (${Math.round(forkBriefing.length / 1000)}k characters) instead of its whole conversation; it can read the rest with read_history.`,
              role: args.role, ...(sharedConversation ? { participant: speaker } : {}), attempt: activityAttempt, workflowRunId,
              ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
          };
          // Its last session was refused (the workflow starts it afresh): never
          // the source's session or whole conversation again. Else, as long-running
          // mode decides for the source's own next turn: a session it would
          // replace (large, idle past its cache, compacted) is not forked whole.
          const sourceMeter = !cut && sourceLongRunning && srcSession ? await readMeter(store, sourceId, srcRole).catch(() => undefined) : undefined;
          const rolled = sourceMeter ? rolloverReason(sourceMeter, srcSession, Date.now()) : undefined;
          if (args.freshSessionCause) await brief('refused');
          else if (rolled) await brief(rolled, sourceMeter?.contextTokens !== undefined ? { sourceTokens: sourceMeter.contextTokens } : {});
          let uncut: string | undefined;
          if (cut?.last && !prepared) {
            const end = await readTurnEnd(store, spec.resumeFrom.taskId, srcRole, cut.last);
            if (end?.session !== srcSession) await restoreHistory(end?.session);
            const turnProvider = (end?.provider ?? srcProvider ?? profile.provider) as typeof profile.provider;
            const source = { provider: turnProvider, last: cut.last, ...(end ? { end } : {}), ...(srcSession ? { session: srcSession } : {}),
              ...(srcHome ? { srcHome } : {}), worldPath: worldWorkingDirectory(world.handle), seed: `${args.taskId}:${speaker}` };
            if (turnProvider === profile.provider) {
              const made = await materializeForkAt({ ...source, forkHome, remote: isRemote(args.worldHandle.kind),
                messagesApi: apiRail && profile.provider === 'claude' });
              if ('session' in made) {
                prepared = true;
                session = made.session;
                fork = true;
                (await record(args.taskId, 'session.forked', { from: spec.resumeFrom, role: args.role, session: made.session, native: true, at }));
              } else uncut = made.reason;
            } else if (turnProvider === 'claude' || turnProvider === 'codex') {
              // Another harness: the cut history, converted like a whole one.
              const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-fork-'));
              try {
                const made = await materializeForkAt({ ...source, forkHome: directory, remote: false });
                const file = 'session' in made ? findProviderSession({ provider: turnProvider, session: made.session, srcHome: directory }) : undefined;
                if (file) {
                  const kind = await applyPanagent({ path: file }, 'transcript',
                    `task:${spec.resumeFrom.taskId}:${srcRole}:${turnProvider}:${(made as { session: string }).session}`);
                  prepared = true;
                  (await record(args.taskId, 'session.forked', { from: spec.resumeFrom, role: args.role, native: kind === 'native',
                    converted: true, sourceProvider: turnProvider, provider: profile.provider, at }));
                } else uncut = 'reason' in made ? made.reason : 'its history is not kept';
              } catch (error) {
                uncut = error instanceof Error ? error.message : String(error);
                (await record(args.taskId, 'session.fork-conversion-failed', { from: spec.resumeFrom, reason: uncut }));
              } finally { fs.rmSync(directory, { recursive: true, force: true }); }
            } else uncut = `${turnProvider} sessions continue only in ${turnProvider}`;
          }
          if (!cut && !prepared && srcSession && (!srcProvider || srcProvider === profile.provider)) {
            let forkedSession = srcSession;
            // OpenCode sessions live inside the harness's isolated XDG data home.
            // A native fork must start in the SOURCE home; otherwise account
            // rotation can hand session/fork to a different empty store. The
            // credential resolver above requests only this account.
            const openCodeSourceConnected =
              profile.provider !== 'opencode'
              || !srcHome
              || !!deps.configHomes?.list().some((account) =>
                account.provider === 'opencode'
                && account.path === srcHome
                && account.loggedIn,
              );
            if (
              profile.provider === 'opencode'
              && srcHome
              && (!openCodeSourceConnected || resolvedAuth?.configHome !== srcHome)
            ) {
              (await record(args.taskId, 'session.fork-failed', {
                session: srcSession,
                reason: 'source-account-unavailable',
              }));
              throw ApplicationFailure.create({
                message: 'Cannot fork this OpenCode session because its source login is disabled, disconnected, or was not leased. Enable that OpenCode account and retry.',
                type: 'agent-error',
                nonRetryable: true,
              });
            }
            // OpenCode advertises ACP session/fork and resolves its own opaque
            // ids. Kimi and Grok currently do not; their native harnesses are not
            // admitted, and any historical profile uses the honest replay path.
            // Freehand forks its own sessions too (`--karmax-fork`), from the
            // host's copy wherever the turn runs (freehand.ts).
            if (profile.provider === 'opencode' || profile.provider === 'freehand') {
              prepared = true;
            } else if (profile.provider === 'claude' && (apiRail || isMessagesSession(srcSession))) {
              // Claude on an API key continues its own sessions, kept on this
              // host (messages-session.ts); a Claude Code one starts from text
              // there, as one of those does on a login.
              prepared = apiRail && messagesSessionExists(srcSession);
            } else if (profile.provider !== 'kimi' && profile.provider !== 'grok') {
              if (remoteSubscriptionRail) {
                const sourceHandle = (await store.currentWorld(spec.resumeFrom.taskId)) as WorldHandle | undefined;
                // Only a sandbox still running or parked is read; a finished,
                // hibernated or vanished source is never rebuilt for this
                // (task #557 rebuilt #552's for eleven hours). Its session was
                // saved when it stopped: the durable home below has it.
                const sourceState = sourceHandle ? await store.worldState(sourceHandle.id) : undefined;
                if (sourceHandle && isRemote(sourceHandle.kind) && (sourceState === 'ready' || sourceState === 'parked')) {
                  try {
                    const sourceWorld = await openWorld(sourceHandle, spec.resumeFrom.taskId, { recover: false });
                    prepared = await materializeRemoteSession(sourceWorld, world, profile.provider, srcSession, forkHome, agent);
                  } catch (error) {
                    if (error instanceof CodexHistoryError) throw error;
                    /* Source world may have expired; try the durable local home. */
                  }
                }
              }
              if (!prepared) prepared = materializeFork({ provider: profile.provider, session: srcSession,
                forkHome, worldPath: worldWorkingDirectory(world.handle), srcHome });
              // A session its agent started this turn (a long-running renewal, a
              // first turn) is only in the agent's own computer until the turn
              // ends. The one it last finished is on this host: fork that, or,
              // when the source's own next turn would replace it (a renewal's
              // usual reason), brief the fork as #1802 does; never the whole
              // conversation as text (tavya-error e3bd1d135d18dce3, 2026-12-27).
              if (!prepared) {
                const finishedMeter = await readMeter(store, sourceId, srcRole).catch(() => undefined);
                const finished = finishedMeter?.session;
                if (finished && finished !== srcSession) {
                  const replaced = sourceLongRunning ? rolloverReason(finishedMeter, finished, Date.now()) : undefined;
                  if (replaced) await brief(replaced, { finished: true, ...(finishedMeter?.contextTokens !== undefined ? { sourceTokens: finishedMeter.contextTokens } : {}) });
                  else if (materializeFork({ provider: profile.provider, session: finished,
                    forkHome, worldPath: worldWorkingDirectory(world.handle), srcHome })) {
                    prepared = true;
                    forkedSession = finished;
                  }
                }
              }
            }
            if (prepared && forkBriefing === undefined) {
              session = forkedSession;
              fork = true; // adapter branches a NEW session id from it (native fork)
              (await record(args.taskId, 'session.forked', { from: spec.resumeFrom, role: args.role, session: forkedSession, native: true,
                ...(forkedSession !== srcSession ? { finished: true } : {}) }));
            }
          }
          // When the selected destination agent differs, panagent translates the
          // source's real native history into a fresh destination session. A missing
          // native file still degrades safely to the stored visible transcript.
          if (!cut && !prepared && srcSession && srcProvider && srcProvider !== profile.provider
            && ['claude', 'codex'].includes(srcProvider)) {
            const sourceFile = findProviderSession({ provider: srcProvider, session: srcSession, srcHome });
            if (sourceFile) {
              try {
                const kind = await applyPanagent({ path: sourceFile }, 'transcript',
                  `task:${spec.resumeFrom.taskId}:${srcRole}:${srcProvider}:${srcSession}`);
                prepared = true;
                (await record(args.taskId, 'session.forked', {
                  from: spec.resumeFrom, role: args.role, session: srcSession, native: kind === 'native', converted: true,
                  sourceProvider: srcProvider, provider: profile.provider,
                }));
              } catch (error) {
                if (error instanceof CodexHistoryError) throw error;
                (await record(args.taskId, 'session.fork-conversion-failed', {
                  from: spec.resumeFrom,
                  reason: error instanceof Error ? error.message : String(error),
                }));
              }
            }
          }
          if (!prepared) {
            if (!cut && srcSession && srcHome && profile.provider === 'codex' && !apiRail)
              throw new CodexHistoryError(`native source ${srcSession} is unavailable; preserving the task for recovery`);
            // Degraded fallback (no real source session file — e.g. the mock adapter,
            // a cleaned source, or a cross-provider jump): replay the source transcript
            // as context. NOT a native fork — flagged `native: false`.
            const srcMsgs = sourceMessages();
            // A source that never ran (an Avatar saved without running) has
            // no conversation yet: forking it starts from its prompt.
            const source = srcMsgs.length || srcRole !== 'do' ? undefined : sourceTask;
            // A long-running agent's memory is its working memory, not its
            // transcript (ceo #2's ran to thousands of messages): its fork is
            // briefed as its own fresh sessions are. Any other transcript is
            // replayed while it fits (#1802).
            const replayChars = srcMsgs.reduce((sum, message) => sum + message.text.length, 0);
            const briefReason: ForkBriefReason | undefined = source ? undefined
              : sourceLongRunning && !cut && srcMsgs.length ? 'long-running' : replayChars > turnBudget.handedMax ? 'too-large' : undefined;
            if (briefReason) await brief(briefReason, { messages: srcMsgs.length, replayChars, ...(uncut ? { reason: uncut } : {}) });
            const seed = briefReason ? [] : source && !source.lastView && String(source.params.prompt ?? '').trim()
              ? [{ id: `${source.id}:prompt`, role: 'user' as const, text: String(source.params.prompt), ts: source.createdAt,
                ...((source.params.files as FileRef[] | undefined)?.length ? { files: source.params.files as FileRef[] } : {}),
                ...((source.params.images as ImageRef[] | undefined)?.length ? { images: source.params.images as ImageRef[] } : {}) }]
              : srcMsgs;
            if (seed.length) {
              messages = [...seed, ...ownView];
              (await record(args.taskId, 'session.forked', { from: spec.resumeFrom, role: args.role, replayed: seed.length, native: false,
                ...(at ? { at, reason: uncut } : {}) }));
              if (cut) (await record(args.taskId, 'agent.activity', { id: 'fork-from-text', kind: 'status', phase: 'completed',
                title: "Started from the conversation's text, without the agent's own steps", detail: uncut, role: args.role,
                attempt: activityAttempt, workflowRunId, ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
            }
          }
        }
      }

      // Claude on an API key (the Messages loop) and Claude Code continue only
      // their own sessions: after a switch between them the agent starts a
      // fresh one with the whole conversation, as after a login change.
      // A Messages loop session this host no longer holds is as lost as a
      // Claude Code transcript a login's home lacks: no session, so
      // long-running mode briefs a fresh one ('lost') and any other task
      // replays the conversation, rather than the adapter quietly replaying
      // it while the meter believes the old session resumed.
      // A session another login made: its transcript is carried to this turn's
      // login (Claude Code's are plain files on this host, nothing in them the
      // login's own), else it is started afresh as before. A Codex thread is
      // not carried: its reasoning items are encrypted for the account.
      // A session this turn cannot resume: the agent starts a fresh one with the
      // whole conversation (or, long-running, a briefing: planned below), never
      // the continuation notice of a turn it no longer holds.
      const dropSession = () => {
        session = undefined;
        hbSession = undefined;
        messages = ownView;
        deliveredMessages = 0;
        resumedActivityAttempt = false;
        stoppedResumed = undefined;
        liveChannel = true;
      };
      if (session && !fork && sessionHome && sessionHome !== (resolvedAuth?.configHome ?? '(profile)')) {
        const carried = profile.provider === 'claude' && !apiRail && !isMessagesSession(session)
          && !!resolvedAuth?.configHome && sessionHome !== '(profile)'
          && carryClaudeSession(sessionHome, resolvedAuth.configHome, session);
        (await record(args.taskId, 'session.carried', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
          session, carried, ...(schedulingAccount ? { account: schedulingAccount } : {}) }));
        if (!carried) dropSession();
      }
      if (session && !fork && profile.provider === 'claude' && (isMessagesSession(session) !== apiRail
        || (apiRail && !messagesSessionExists(session)))) dropSession();
      // Whatever led here, Claude Code resumes a session only from its login's
      // home (the host's copy, or the sandbox's for that login): one neither
      // holds fails at once with "No conversation found with session ID", and
      // the task would stop for a person who can do nothing but the same again.
      // Start afresh instead, and say so (tavya-error e3bd1d135d18dce3).
      if (session && !fork && profile.provider === 'claude' && !apiRail && !isMessagesSession(session)
        && resolvedAuth?.configHome && loginCli !== 'sandbox'
        && !(await claudeHomeHoldsSession(world, resolvedAuth.configHome, session))) {
        (await record(args.taskId, 'session.missing', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
          session, ...(schedulingAccount ? { account: schedulingAccount } : {}) }));
        (await record(args.taskId, 'agent.activity', { id: 'session-missing', kind: 'status', phase: 'completed',
          title: "Started a new session: the agent's last one was not on this login",
          role: args.role, ...(sharedConversation ? { participant: speaker } : {}), attempt: activityAttempt, workflowRunId,
          ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
        dropSession();
      }

      // A login of a task without a computer: its sandbox (the task's own,
      // running or parked from an earlier turn, or a new one) is made ready
      // while the prompt is, and its CLI's home seeded beside it. A sandbox
      // whose transcript the leased login's home does not hold starts a new
      // session with the whole conversation (sandboxes come and go).
      let loginSandboxOpening: Promise<LoginSandbox> | undefined;
      if (loginCli === 'sandbox') {
        if (session && !fork && resolvedAuth?.configHome && !hostHoldsSession(resolvedAuth.configHome, profile.provider, session)) {
          session = undefined;
          messages = ownView;
          deliveredMessages = 0;
        }
        const turnId = args.agentTurnId ?? legacyAgentTurnId;
        let queued = false;
        loginSandboxOpening = loginSandboxes.open({ organizationId, projectId: args.task.projectId, taskId: args.taskId,
          ...(resolvedAuth?.configHome && profile.provider === 'claude' ? { cliHome: remoteAgentHomeRelative('claude', resolvedAuth.configHome) } : {}),
          ...(signal ? { signal } : {}), ...(heartbeat ? { heartbeat } : {}),
          // Beyond the organization's cap the turn waits its turn, and the task says so.
          onQueued: async ({ inUse, cap }) => {
            queued = true;
            await record(args.taskId, 'agent.activity', { id: 'login-sandbox-wait', kind: 'status', phase: 'started',
              title: `Waiting for a cloud computer (${inUse} of ${cap} in use)`, role: args.role, attempt: activityAttempt,
              workflowRunId, ...(turnId ? { turnId } : {}) });
          } }).then(async (opened) => {
          if (queued) await record(args.taskId, 'agent.activity', { id: 'login-sandbox-wait', kind: 'status', phase: 'completed',
            title: 'Cloud computer ready', role: args.role, attempt: activityAttempt, workflowRunId, ...(turnId ? { turnId } : {}) });
          prewarmRemoteAgentHome(opened.world, profile.provider, resolvedAuth?.configHome, session, [], agent);
          return opened;
        });
        loginSandboxOpening.catch(() => undefined);
        // Whatever way the turn ends, its sandbox stays for the next one and its slot is renewed no more;
        // one the failed turn lost is forgotten, so the retry gets another (tavya-error 392322d5fc85238d).
        const opening = loginSandboxOpening;
        turnHolds.getStore()?.push((failure) => { void opening.then((opened) => opened.settle(failure)).catch(() => undefined); });
      }

      // The sandbox bootstrap, and a native agent's home and browser tools, are
      // prepared while the prompt is (LT-1, LT-22).
      // OpenCode prepares its sandbox home on every rail, its login's or the
      // shared API-key one, exactly as its adapter will ask for it (remote-acp.ts).
      prewarmRemoteAgentHome(world, profile.provider, profile.provider === 'opencode'
        ? (resolvedAuth?.apiKey ? undefined : resolvedAuth?.configHome)
        : remoteSubscriptionRail && (profile.provider === 'codex' || profile.provider === 'claude')
          ? resolvedAuth?.configHome : undefined, session, profile.mcpConnections, agent);

      // Self-healing loop (SPEC §3.4): show the Resolve agent the INDEX of prior saved
      // resolutions (`{{skills}}`) so it reuses a known fix rather than rediscovering
      // one. Read here (an activity) since the workflow can't touch the filesystem.
      let bindings = args.bindings;
      if (args.role === 'resolve') {
        const { listResolveSkills, renderSkillsIndex } = await import('../resolve/skills.js');
        const { paths } = await import('../config/paths.js');
        const organizationId = (await store.getProject(args.task.projectId))?.organizationId ?? 'org_personal';
        bindings = { ...(bindings ?? {}), skills: renderSkillsIndex(listResolveSkills(deps.contentDir ?? paths().content,
          organizationId, args.task.projectId)) };
      }
      // Goal mode: the do agent is told to keep driving across turns until the
      // objective is verifiably complete. Appended to the built-in working
      // instructions so it flows through the wiki context and fallback alike.
      const promptEnd = (await trace.start('prompt.prepare'));
      const goalSuffix = args.role === 'do' && (args.task as { goalMode?: boolean }).goalMode
        ? `
- Goal mode is active. Continue autonomously across turns until the entire objective is complete and verified. A normal response does not finish the task: call signal_completion only when no required work remains. If you genuinely need a human decision, raise it with the appropriate task tool instead.`
        : '';
      const builtinInstructions = deps.globalInstructions;
      // Wiki context (SPEC §5.4 "global + project instructions"): the built-in
      // working instructions (a virtual unconditional wiki entry), then per
      // scope its unconditional entries in full and the indexed TOC. Read here
      // (an activity) and snapshotted into the journaled turn input — content
      // is free to edit between turns, never mid-turn. If the wiki is ever
      // unreadable, the agent still gets the built-in instructions.
      // Long-running mode (wiki features/long-running): the Do agent works from
      // its Notes and fresh sessions. Read as stored now: an agent may switch it
      // on. At this turn boundary — never mid-turn; a retried or resumed attempt
      // keeps the session it had — resume the session, or start a fresh one
      // from a briefing (after one upkeep step in the old one).
      // Every agent that works on the task — the main one and those called in
      // with @ — keeps its own Notes page and sessions under the same rules
      // (wiki features/long-running § Agents called in); the Responder and Reviewers do not.
      const turnParams = preparationTask?.params as Record<string, unknown> | undefined;
      const notesOwner = args.role === 'agent' ? notesAgent(speaker) : args.role === 'do' ? MAIN_AGENT : undefined;
      const calledIn = !!notesOwner && notesOwner !== MAIN_AGENT;
      const longRunning = keepsNotes(args.role) && !!notesOwner && longRunningOn(turnParams);
      const turnStartedAt = Date.now();
      const previousMeter = keepsNotes(args.role) ? await readMeter(store, conversationTaskId, speaker).catch(() => undefined) : undefined;
      // The window the harness itself reported for the session it resumes.
      if (session && previousMeter?.window && previousMeter.session === session) turnBudget = contextBudget(previousMeter.window);
      // Why this turn's session is new, said on the newest message so the
      // agent does not repeat what ended the last (the workflow's cause, or
      // the window it filled, below).
      let freshCause = args.freshSessionCause;
      // A session its harness let grow to the edge of the model's window — it
      // did not compact it (one that cannot, or a model it does not know) —
      // would be refused at its next request. Outside long-running mode (whose
      // own rules renew far earlier) it is replaced now, at this turn boundary,
      // by a fresh session handed a bounded conversation (below).
      if (!longRunning && session && !fork && !resumedActivityAttempt && !stoppedResumed && previousMeter?.session === session
        && (previousMeter.contextTokens ?? 0) >= turnBudget.renewAtTokens) {
        const held = previousMeter.contextTokens!;
        freshCause = `it held ${Math.round(held / 1000)}k tokens of the model's ${Math.round(turnBudget.windowTokens / 1000)}k-token context window, and the harness had not compacted it`;
        dropSession();
        const turnId = args.agentTurnId ?? legacyAgentTurnId;
        (await record(args.taskId, 'session.renewed', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
          reason: 'size', window: turnBudget.windowTokens, previousTokens: held, ...(turnId ? { turnId } : {}) }));
        (await record(args.taskId, 'agent.activity', { id: 'session-renewed', kind: 'status', phase: 'completed', title: SESSION_RENEWED_TITLES.size,
          detail: `The last session held about ${Math.round(held / 1000)}k tokens of the model's ${Math.round(turnBudget.windowTokens / 1000)}k: it starts afresh from the conversation, bounded to what the model takes.`,
          role: args.role, ...(sharedConversation ? { participant: speaker } : {}), attempt: activityAttempt, workflowRunId, ...(turnId ? { turnId } : {}) }));
      }
      // Its Notes ride in the project's inlined wiki pages, as they stood when
      // its session began: editing them never invalidates a running session's
      // prompt cache. The marker is filled in just before the provider call.
      const notesPin = longRunning ? await notesPinFor(store, deps.contentDir ?? paths().content, args.taskId, args.task.projectId, notesOwner).catch(() => undefined) : undefined;
      const notesNow = notesPin ? await notesPin.read().catch(() => undefined) : undefined;
      const notesEmpty = !!notesPin && !notesNow?.body;
      // A fork's first turn holds its source's whole conversation, whatever
      // carried it (a native fork, a converted history, the replayed text), and
      // is never renewed below: a briefing would keep only its last exchanges.
      const inheritsConversation = !!spec?.resumeFrom && !args.session;
      const longRunningPlan = longRunning && !resumedActivityAttempt && !stoppedResumed && !fork && !forkNotice
        ? await planLongRunningTurn(store, { taskId: conversationTaskId, speaker, params: turnParams,
          messages, ...(session ? { session } : {}), ...(deliveredMessages !== undefined ? { deliveredMessages } : {}), now: turnStartedAt,
          windowTokens: turnBudget.windowTokens, notesEmpty, ...(notesNow ? { notesChars: notesNow.body.length } : {}), ...(calledIn ? { agent: notesOwner } : {}) })
          .catch((error) => { console.warn(`[karmax] ${args.taskId}: long-running plan failed, resuming as before:`, error instanceof Error ? error.message : error); return undefined; })
        : undefined;
      let projectInstructions: string | undefined;
      let globalInstructions: string | undefined;
      let wikiSnapshot: { root: string; release(): void } | undefined;
      try {
        const { buildWikiPromptContext } = await import('../wiki/wiki.js');
        // Wiki pages the task references in its prompt/follow-ups (`[[proj:…]]`/`[[org:…]]`)
        // are inlined in full, as are the tokens in the task's wiki-context field
        // (`params.wikiContext`, read fresh here like the wiki content itself;
        // absent ⇒ the default `tag:default` tokens apply).
        const taggedText = [args.task.prompt, ...args.messages.filter((m) => m.role === 'user').map((m) => m.text)]
          .filter(Boolean)
          .join('\n');
        const wikiContext = preparationTask?.params?.wikiContext;
        try {
          wikiSnapshot = await trace.measure('prompt.wiki-snapshot', () => projectWikiPromptSnapshot(world));
        } catch { /* Keep organization and canonical project context available while the world is offline. */ }
        projectInstructions = buildWikiPromptContext({
          contentDir: deps.contentDir ?? paths().content,
          organizationId: (await store.getProject(args.task.projectId))?.organizationId,
          projectId: args.task.projectId,
          projectRoot: wikiSnapshot?.root,
          projectWikiCheckout: worldRepos(world.handle).find((repo) => repo.role === 'project-wiki')?.root,
          builtinInstructions,
          taggedText,
          contextTokens: Array.isArray(wikiContext) ? wikiContext.map(String) : undefined,
          ...(notesPin ? { pinnedProjectPages: [{ path: notesPin.path, body: NOTES_MARKER }] } : {}),
        }) || undefined;
        if (goalSuffix) projectInstructions = `${projectInstructions ?? ''}${goalSuffix}`;
      } catch {
        globalInstructions = `${deps.globalInstructions ?? GLOBAL_INSTRUCTIONS}${goalSuffix}`;
      } finally {
        wikiSnapshot?.release();
      }
      const liveTarget = preparationTask?.lastView?.targetBranch ?? args.task.target;
      // A co-ordinator's role prompt nobody edited reads as stored now, newer
      // role text included (wiki features/coordinator § Role prompt).
      const livePrompt = args.role === 'do' && args.task.coordinator && !args.task.parentTaskId
        ? coordinatorTurnPrompt(preparationTask?.params, args.task.prompt) : args.task.prompt;
      const promptTask = (liveTarget && liveTarget !== args.task.target) || livePrompt !== args.task.prompt
        ? { ...args.task, target: liveTarget, prompt: livePrompt }
        : args.task;
      const forkOrigin = preparationTask?.params._forkWorld as ForkWorldSource | undefined;
      const forkContext = forkOrigin ? `\n\nThis task forks the conversation of ${forkOrigin.taskId}. Starting branch: ${args.task.base}. `
        + (forkOrigin.base !== args.task.base
          ? 'The starting branch was changed. This world uses normal project initialization; the source task’s unpublished files and private resource snapshots were not copied. Verify remembered work against the files present here.'
          : forkOrigin.unpublished
            ? 'This independent world includes the source checkpoint’s unpublished work. Shared external services retain their configured sharing behavior.'
            : 'The source task landed. This world starts from its merge destination with the normal promoted project resources, rather than its old unpublished state.') : '';
      // Any other forked agent — one called into this conversation, or a main
      // agent whose world was not forked — remembers work done somewhere else.
      const agentFork = spec?.resumeFrom && !(forkOrigin && speaker === 'do') ? spec.resumeFrom : undefined;
      const agentForkSource = agentFork?.taskId ? (await store.getTask(agentFork.taskId)) : undefined;
      const agentForkContext = !agentFork ? ''
        : agentFork.taskId
          ? `\n\nYour earlier conversation is forked from task #${agentForkSource?.num ?? agentFork.taskId}'s ${participantLabel(forkSourceRole(agentFork, args.role), agentForkSource?.lastView?.participants?.map((p) => p.key))}, which worked in its own world. You now work in this task's world: check the files, branches and processes you remember before relying on them.`
            // A fork reviewing in place of that agent keeps its habits (#1121):
            // say plainly whose Review it is and how it is decided.
            + (args.role === 'confirm' ? ` Here you are not that agent: you are the REVIEWER of task #${preparationTask?.num ?? args.taskId}. End by calling confirm_decision ("confirm", "revise" with what to change, or "reject"); a report without it decides nothing. Your decision is the answer; nobody else is asked unless you do not decide.` : '')
            + (args.role === 'responder' ? ` Here you are not that agent: you are the RESPONDER of task #${preparationTask?.num ?? args.taskId}. Answer the question you are asked by your reply; it goes straight back to the agent that asked.` : '')
          : '\n\nYour earlier conversation was imported from outside this task; that work did not happen in this world. Check the files, branches and processes it mentions before relying on them.';
      const attemptGroup = (await store.attemptSummary(args.taskId));
      // A Reviewer decides one attempt (SPEC §13.1): the one this turn reviews, named.
      const reviewedAttempt = attemptGroup && attemptGroup.attempts > 1 && args.role === 'confirm'
        ? `You are reviewing attempt ${preparationTask?.attemptNumber ?? 1} (${args.taskId}): your decision lands or returns this attempt only; each other attempt is decided at its own Review. `
        : '';
      const attemptContext = attemptGroup && attemptGroup.attempts > 1
        ? `\n\nThis task has ${attemptGroup.attempts} attempts. Other attempts: ${attemptGroup.otherAttempts ?? (await store.otherAttemptsDefault(args.taskId))}. ${reviewedAttempt}`
          + (args.role === 'confirm' && !attemptGroup.committedAttemptId
            ? 'When accepting, set otherAttempts in confirm_decision to keep or cancel. Keep allows complementary proposals to continue and merge; cancel stops the alternatives. Follow an explicit project default; otherwise decide based on the value of the alternatives.'
              + (sharedConversation ? await siblingAttemptsContext(args.taskId) : '')
            : 'If other attempts are kept, integrate against the latest target and assess combined behavior, redundant changes, and incompatible assumptions, as well as textual conflicts. Validate the combined result.')
        : '';
      const paymentService = deps.payments ? new BudgetService(store, deps.paymentRegistry ?? deps.payments) : undefined;
      const paymentParticipant = args.participant ?? defaultParticipant(args.role);
      const paymentCtx = { projectId: args.task.projectId, taskId: args.taskId, capabilities: args.task.grant, participant: paymentParticipant };
      // The cards it may pay with, in the order request_spend picks them, each saying whose it is.
      const paymentOwners = new Map(((await paymentService?.describeCards(paymentCtx)) ?? []).map(({ card, owner }) => [card.id, owner]));
      const paymentCards = ((await paymentService?.cards(paymentCtx)) ?? []).map((card) => ({ ...card, owner: paymentOwners.get(card.id) }));
      // This agent's own cards (the task's, narrowed by its authority) and the task's budget.
      const paymentPolicy = (await paymentService?.participantPolicy(args.task.projectId, args.taskId, paymentParticipant));
      // And those it may ask for (wiki features/payments § Asking for a card), and those chosen for it that it can't even ask for.
      const paymentAsks = ((await paymentService?.describeRequestable(paymentCtx)) ?? []).map(({ card, owner, why }) => ({ ...card, owner, why }));
      const paymentExcluded = ((await paymentService?.excludedCards(paymentCtx)) ?? [])
        .filter(({ card }) => !paymentAsks.some((asked) => asked.id === card.id)).map(({ card, blocked }) => ({ label: card.label, why: blocked.reason }));
      const paymentContext = paymentPromptContext(paymentCards, paymentPolicy,
        paymentCards.length && paymentPolicy ? paymentPolicy.spent : 0, 'Task budget', paymentAsks, paymentExcluded);
      // The machine as recorded now (the workflow's copy of the handle predates a
      // size learned later), and the one the task's Computer asks for.
      let promptWorld = args.worldHandle;
      let requestedComputer: ReturnType<typeof machineShape> | undefined;
      // Where else this task could run (wiki features/computers: moving a running
      // task): the organization's other connected cloud providers, and the one
      // the task's own Computer now names if its world still runs elsewhere.
      let otherProviders: Array<{ provider: string; diskGb?: number }> = [];
      let moveTo: string | undefined;
      let anyProvider = false;
      try {
        const stored = (await store.currentWorld(args.taskId)) as WorldHandle | undefined;
        if (stored?.meta?.computer && (stored.generation ?? 1) === (args.worldHandle.generation ?? 1))
          promptWorld = { ...args.worldHandle, meta: { ...args.worldHandle.meta, computer: stored.meta.computer,
            ...(stored.meta.routed ? { routed: stored.meta.routed } : {}),
            ...(stored.meta.autoSize ? { autoSize: stored.meta.autoSize } : {}) } };
        // Only a cloud world has a machine to name; the task was read once above (RT-14).
        const project = promptWorld.meta?.computer ? (await store.getProject(args.task.projectId)) : undefined;
        // Auto's sizes are the world's own, raised when it ran out of memory (auto-size.ts).
        const effective = project ? (await fillAutoSize(store, { project, taskId: args.taskId, world: stored,
          config: applyComputer(await store.effectiveProjectConfig(project), normalizeComputer(preparationTask?.params.computer)) })).config : undefined;
        if (effective) requestedComputer = machineShape(effective);
        anyProvider = isAnyProvider(effective?.worldProvider);
        if (project?.organizationId) {
          const own = normalizeComputer(preparationTask?.params.computer)?.provider;
          if (own && own !== promptWorld.kind && !isAnyProvider(own)) moveTo = own;
          const ownConnections = await store.listWorldProviderConnections(project.organizationId);
          // Managed compute offers the providers the organization has not connected itself.
          const connections = [...ownConnections, ...(await store.listWorldProviderConnections(MANAGED_COMPUTE))
            .filter((managed) => !ownConnections.some((connection) => connection.provider === managed.provider))];
          otherProviders = await Promise.all(connections
            .filter((connection) => connection.enabled && connection.provider !== promptWorld.kind
              && (() => { try { return isRemote(connection.provider as WorldKind); } catch { return false; } })())
            .map(async (connection) => ({ provider: connection.provider,
              diskGb: (await accountLimits(project.organizationId!, connection.provider)).diskGb })));
        }
      } catch { /* the World section then names the machine as the workflow knows it */ }
      const turnDisk = await turnDiskReady;
      // A sub-task's siblings at work, which it may message directly.
      const siblings = (args.role === 'do' || args.role === 'agent') && promptTask.parentTaskId
        ? (await store.childTasks(promptTask.parentTaskId).catch(() => [] as TaskRecord[]))
          .filter((sibling) => sibling.id !== args.taskId && !sibling.params?.draft
            && !['done', 'cancelled', 'failed'].includes(sibling.lastView?.status ?? ''))
          .map((sibling) => ({ id: sibling.id, title: sibling.title, ...(sibling.num ? { num: sibling.num } : {}) }))
        : [];
      // Without a computer: the organization's projects its person reaches (ids the Ask needs for find_task, wikis…).
      const reach = isComputerless(promptWorld.kind)
        ? await (async () => {
          try {
            const own = await store.getProject(args.task.projectId);
            const organizationId = own?.organizationId ?? 'org_personal';
            const creator = preparationTask?.createdBy;
            if (creator?.kind !== 'user') return { organizationId };
            const reachable = new Set((await store.listProjectsReachableBy(creator.userId)).map((project) => project.id));
            const projects = (await store.listOrganizationProjects(organizationId))
              .filter((project) => reachable.has(project.id) || project.id === args.task.projectId)
              .map((project) => ({ id: project.id, name: project.name }));
            return { organizationId, projects };
          } catch { return {}; }
        })()
        : {};
      // Its console pages, so the agent links what it mentions (wiki features/agent-links).
      const links = await (async () => {
        try {
          const project = await store.getProject(args.task.projectId);
          if (!project) return undefined;
          const organization = project.organizationId ? await store.getOrganization(project.organizationId) : undefined;
          const origin = consoleOrigin();
          const pointer = await store.taskPointerAsync(args.taskId);
          return { task: origin + taskPath(pointer ?? { id: args.taskId, num: preparationTask?.num }, project, organization),
            project: origin + projectPath(project, organization),
            ...(organization ? { organization: origin + organizationPath(organization) } : {}) };
        } catch { return undefined; }
      })();
      // Files people attached (wiki features/project-files § Ask and tasks on files), read fresh like the wiki context.
      const attachedFiles = (() => { try { return parseProjectFileRefs(preparationTask?.params?.projectFiles); } catch { return undefined; } })();
      const attachedNames = attachedFiles ? Object.fromEntries(await Promise.all([...new Set(attachedFiles.map((ref) => ref.projectId))]
        .map(async (id) => [id, (await store.getProject(id).catch(() => undefined))?.name ?? '']))) : undefined;
      // Whose pull requests people outside the task read: the agent writes
      // open_pr's description for them (wiki features/pr-descriptions).
      const outsideReaders = (args.role === 'do' || args.role === 'agent') && !isComputerless(promptWorld.kind)
        && remotePolicyOf(promptTask.project) === 'pr'
        ? await (async () => {
          try {
            const readers: Array<{ checkout: string; to?: string }> = [];
            for (const repo of worldRepos(promptWorld as WorldHandle)) {
              if (repo.role === 'project-wiki') continue;
              const enrolled = await enrolledRepositoryForCheckout(promptWorld as WorldHandle, repo);
              if (enrolled?.upstream) readers.push({ checkout: repo.name, to: `${enrolled.upstream.owner}/${enrolled.upstream.name}` });
              else if (enrolled?.provider === 'github' && !enrolled.private) readers.push({ checkout: repo.name });
            }
            return readers;
          } catch { return []; }
        })()
        : [];
      const systemPrompt = assemblePrompt({
        ...reach,
        ...(attachedFiles ? { projectFiles: attachedFiles, projectFileNames: attachedNames } : {}),
        ...(outsideReaders.length ? { outsideReaders } : {}),
        ...(links ? { links } : {}),
        ...(longRunning ? { longRunning } : {}),
        ...(longRunning && notesPin ? { ownNotes: notesPin.own } : {}),
        profile,
        role: args.role,
        task: promptTask,
        world: promptWorld,
        ...(args.agentCheckout ? { agentCheckout: args.agentCheckout } : {}),
        // The other live trees at this turn's start (#1357 part A passes them).
        ...(args.peers?.length ? { peers: args.peers } : {}),
        ...(requestedComputer ? { computer: requestedComputer } : {}),
        ...(turnDisk?.check ? { disk: turnDisk.check.disk } : {}),
        ...(otherProviders.length ? { providers: otherProviders } : {}),
        ...(moveTo ? { moveTo } : {}),
        ...(anyProvider ? { anyProvider } : {}),
        ...(turnDisk?.limits ? { limits: turnDisk.limits } : {}),
        ...(siblings.length ? { siblings } : {}),
        globalInstructions: (globalInstructions ?? '') + forkContext + agentForkContext + attemptContext + paymentContext,
        projectInstructions,
        // In a shared conversation it is told its own name and the main
        // agent's, as people see them ("Agent 1", "Agent 0").
        bindings: sharedConversation ? { participant: speakerLabels(speaker), mainAgent: speakerLabels(MAIN_AGENT), ...bindings } : bindings,
      });
      // Snapshot the journaled turn input (SPEC §5.4).
      (await record(args.taskId, 'turn.prompt', { role: args.role, profile: profile.id, provider: profile.provider }));
      (await promptEnd());

      // Live follow-up poller (SPEC §5.6): a streaming adapter calls this mid-turn to
      // fetch follow-ups queued in the workflow at/after a `msgs` index and inject them
      // into the running session. Backed by the workflow's `pendingMessages` query;
      // absent when there's no client (unit tests) or the workflow doesn't define it
      // (the query throws → treated as "no new messages").
      // The query runs only once a follow-up has been journaled (LT-13).
      let followUpQueryFailed = false;
      const pullFollowUps: ((fromIndex: number) => Promise<Message[]>) | undefined =
        deps.client && liveChannel
          ? gateFollowUps({
              query: async (fromIndex: number) => {
                try {
                  const handle = deps.client!.workflow.getHandle(args.taskId);
                  const out = (await handle.query('pendingMessages', speaker, fromIndex)) as Message[] | undefined;
                  const pending = Array.isArray(out) && sharedConversation ? conversationFor(out, speaker, participantLabels([speaker, ...conversationAgentKeys([...said, ...out])])) : out;
                  return Array.isArray(pending) ? await materializeFileAttachments(world, (await spillLongMessages(world, pending, turnBudget.messageInline)).messages) : [];
                } catch (error) {
                  // Query not registered, workflow gone, a transient error or a bug: no
                  // injection this pull, said once per turn so a lasting cause is seen.
                  if (!followUpQueryFailed) console.warn(`[follow-ups] ${args.taskId}: asking the workflow for follow-ups failed (asked again at later pulls):`,
                    error instanceof Error ? error.message : error);
                  followUpQueryFailed = true;
                  return [];
                }
              },
              cursor: () => store.latestEventSeq(),
              mark: () => followUpMark(args.taskId),
              journaled: async (seq) => (await store.eventsOfType(args.taskId, FOLLOW_UP_JOURNAL_TYPES, seq))
                .map(event => ({ seq: event.seq, pending: event.type === 'subtask.parent-response', messageId: event.type === 'conversation.message'
                  ? String((event.payload as { message?: { id?: string } }).message?.id ?? `seq:${event.seq}`) : undefined })),
            })
          : undefined;

      // Confirm turns for sibling attempts share one durable transcript and run
      // serially. Fresh provider sessions replay that canonical transcript, which
      // also works across account/config-home rotation (native sessions are home-bound).
      // Reviews of an intent's attempts run one at a time, so their keep/cancel
      // choices cannot race (each attempt's Reviewer now reads its own thread).
      const releaseConfirm = args.role === 'confirm'
        ? await acquireConfirmLock(sharedConversation ? (args.task.intentId ?? args.taskId) : conversationTaskId, signal) : () => {};
      let confirmTranscript: Message[] | undefined;
      // The transcript holds every attempt's reviews: with several, each entry says which attempt
      // it is about, on its own line, so the request itself reads as it was written.
      const reviewedAttemptLabel = args.role === 'confirm' && !sharedConversation && (attemptGroup?.attempts ?? 1) > 1
        ? `[Attempt ${preparationTask?.attemptNumber ?? 1}]` : '';
      if (args.role === 'confirm' && !sharedConversation) {
        let shared: Message[];
        try { shared = JSON.parse((await store.kvGet(`confirm-transcript:${conversationTaskId}`)) ?? '[]'); }
        catch { shared = []; }
        confirmTranscript = shared;
        const request = [...args.messages].reverse().find((m) => m.role === 'user');
        if (request) {
          const id = `${args.taskId}:${request.id}`;
          if (!shared.some((m) => m.id === id)) shared.push({ ...request, id, text: reviewedAttemptLabel ? `${reviewedAttemptLabel}\n${request.text}` : request.text, ts: request.ts || Date.now() });
        }
        // Sibling task attempts deliberately start a fresh provider session and replay
        // the intent-wide transcript. A retry of THIS SAME Temporal activity is
        // different: it must resume the interrupted provider session checkpointed
        // above, otherwise a worker restart discards the in-flight confirmer turn.
        if (!resumedActivityAttempt) {
          messages = shared;
          session = undefined;
          deliveredMessages = 0;
        }
      }
      // Long-running mode (planned above, before the wiki context).
      // What the agent should hear about its context and its Notes, on the newest message it has not read.
      if (keepsNotes(args.role) && !resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const notes: string[] = [];
        if (longRunningPlan?.meter && !longRunningPlan.reason && !deps.adapters.get(profile.provider)?.ownContextMeter) notes.push(longRunningPlan.meter);
        // Notes past half their cap: what to drop (a harness's own meter never says).
        if (longRunningPlan?.notes && !longRunningPlan.reason) notes.push(longRunningPlan.notes);
        // Long-running, in a session that began without it (switched on since,
        // or forked): how the mode works, once — a Codex thread keeps the
        // instructions it started with — unless the agent switched it on in
        // this session and read it in long_running's answer. With empty Notes,
        // also to write them from what this session holds: nothing else keeps it.
        // A turn handed the whole conversation in a new session (an agent
        // called in whose session could not be resumed, with nothing yet to
        // brief from) holds the work as a fork's does: empty Notes are written now.
        const replays = !session && messages.some((message) => message.role === 'agent');
        if (longRunning && !longRunningPlan?.reason) {
          const note = sessionModeNote({ session, notesEmpty, inheritsConversation: inheritsConversation || replays, meter: previousMeter,
            pinned: !!session && (await pinnedNotes(store, conversationTaskId, speaker, session)) !== undefined,
            toldAt: Number(await store.kvGet(longRunningToldKey(args.taskId, notesOwner)).catch(() => undefined)) || 0,
            ...(notesPin ? { own: notesPin.own } : {}) });
          if (note) notes.push(note);
        }
        const edited = longRunning && !longRunningPlan?.reason ? await store.kvGet(notesNoticeKey(args.taskId, notesOwner)).catch(() => undefined) : undefined;
        if (edited) { notes.push(`${edited} edited your working memory since you last read it (read_working_memory shows it).`); await store.kvDelete(notesNoticeKey(args.taskId, notesOwner)); }
        // A session compacted outside long-running mode: suggest it, once.
        if (args.role === 'do' && !longRunning && previousMeter?.compacted && previousMeter.session === session && !(await store.kvGet(`long-running-suggested:${args.taskId}`))) {
          notes.push('Your session was compacted (its history replaced by a summary). If this work goes on for days or many turns, switch to long-running mode: long_running(enabled: true, working_memory: your plan, open threads, decisions, how-tos).');
          await store.kvSet(`long-running-suggested:${args.taskId}`, String(Date.now()));
        }
        if (notes.length) {
          const last = messages.length - 1;
          messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notes.join(' ')})` } : message);
        }
      }
      // A checkpoint refused (or incomplete) since the agent last worked: name the
      // files, so it can commit, ignore or move them. Rides on the newest message
      // the agent has not read yet; the workflow's message indices are unchanged.
      if (args.role === 'do' && !resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const notice = await deps.checkpoints?.takeNotice(args.taskId).catch(() => undefined);
        const last = messages.length - 1;
        if (notice) messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notice})` } : message);
      }
      // A session replaced because it grew too large: say why, or the new one
      // views the same images (or reads the same output) and fails the same way.
      if (freshCause && !session && !resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const last = messages.length - 1;
        const notice = freshSessionNotice(freshCause);
        messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notice})` } : message);
      }
      // A Responder or Reviewer forked from another task's agent carries that
      // agent's conversation and habits, so it is told plainly, at the start of
      // every turn, whose agent it is now — in words a model reads first. One
      // that took its own tool errors (another task's Notes and Status card
      // are not its own) as proof it was someone else retracted a right answer
      // and asked a person instead (#1391).
      const roleNotice = forkedRoleNotice(args.role, preparationTask?.num ?? args.taskId, agentFork, agentForkSource, args.taskId);
      if (roleNotice) forkNotice = undefined;
      if (roleNotice && !resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        // On the message it acts on, ahead of it: read before it answers.
        const last = messages.length - 1;
        messages = messages.map((message, index) => index === last ? { ...message, text: `(${roleNotice})\n\n${message.text}` } : message);
      }
      if (forkNotice && !resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const last = messages.length - 1;
        messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${forkNotice})` } : message);
        forkNotice = undefined;
      }
      // A form in the agent's last message nobody was shown (its final message
      // could not be refused as a tool call is): say why, on the newest message
      // it has not read (wiki features/message-forms).
      const formNoticeKey = `form-notice:${args.taskId}:${speaker}`;
      if (!resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const notice = await store.kvGet(formNoticeKey).catch(() => undefined);
        if (notice) {
          const last = messages.length - 1;
          messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notice})` } : message);
          await store.kvDelete(formNoticeKey);
        }
      }
      // What it wrote that named no open tab of this task, and the link to paste instead (wiki features/browser-extension § Tab links).
      const tabKey = tabNoticeKey(args.taskId, speaker);
      if (!resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const notice = await store.kvGet(tabKey).catch(() => undefined);
        if (notice) {
          const last = messages.length - 1;
          messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notice.split('\n').join(' ')})` } : message);
          await store.kvDelete(tabKey);
        }
      }
      // Who its last escalate_to_human reached, and through what: that call stopped
      // its turn before it could read the result (src/domain/alert-reach.ts askReachNotice).
      const reachNoticeKey = askReachNoticeKey(args.taskId, speaker);
      if (!resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const notice = await store.kvGet(reachNoticeKey).catch(() => undefined);
        if (notice) {
          const last = messages.length - 1;
          messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notice})` } : message);
          await store.kvDelete(reachNoticeKey);
        }
      }
      // What people changed on the task's to-do list since the agent was last
      // told: a quiet note on the newest message it has not read, never a wake
      // of its own (wiki features/task-status). Read once: a retried attempt
      // resumes a session that already has it.
      if (args.role === 'do' && !resumedActivityAttempt && messages.length > (deliveredMessages ?? 0)) {
        const notice = await new TaskTodos(store).takeNotice(args.taskId).catch(() => undefined);
        if (notice) {
          const last = messages.length - 1;
          messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n(${notice})` } : message);
        }
      }
      // What the agent should know about its disk and its reach (a turn narrowed
      // to what its person's permission covers) rides on the newest message it
      // has not read; with none, on its instructions for this turn.
      let diskPromptNotice = forkNotice ? `\n\n${forkNotice}` : '';
      const turnNotices = [...turnDisk?.notices ?? [], ...narrowed ? [narrowed.notice] : []];
      if (turnNotices.length && !resumedActivityAttempt) {
        const text = turnNotices.join('\n\n');
        if (messages.length > (deliveredMessages ?? 0)) {
          const last = messages.length - 1;
          messages = messages.map((message, index) => index === last ? { ...message, text: `${message.text}\n\n${text}` } : message);
        } else diskPromptNotice = `\n\n${text}`;
      }
      /** Compatibility publisher for immutable v1 histories. Those workflows
       * clear their in-memory account wait after a grant but cannot schedule a
       * publish there without becoming nondeterministic. The activity is already
       * a side-effect boundary, so it may keep the SQLite/UI snapshot truthful:
       * account granted → waiting for host slot → running. A matching id prevents
       * a late retry/cancellation from overwriting a newer turn's view. */
      const publishLegacyAgentState = async (state: 'waiting-slot' | 'running' | undefined) => {
        if (!legacyAgentTurnId) return;
        const taskRecord = (await store.getTask(args.taskId));
        // A late retry from a terminated v1 execution must never overwrite the
        // replacement run's v1.1+ snapshot. Workflow version is the stable guard;
        // view shape alone is not (a review wait legitimately has no agentTurn).
        if (taskRecord?.workflowVersion !== '1.0.0') return;
        const prev = taskRecord.lastView;
        if (!prev || prev.status === 'done' || prev.status === 'failed' || prev.status === 'cancelled') return;
        if (state) {
          if (prev.agentTurn && prev.agentTurn.turnId !== legacyAgentTurnId) return;
        } else if (prev.agentTurn?.turnId !== legacyAgentTurnId) {
          return;
        }
        const next: TaskView = state
          ? {
              ...prev,
              status: state === 'running' ? 'active' : 'waiting',
              waitingFor:
                state === 'waiting-slot'
                  ? { kind: 'agentSlot', provider: profile.provider, detail: 'Waiting for host capacity to run the agent' }
                  : undefined,
              agentTurn: { turnId: legacyAgentTurnId, role: args.role, provider: profile.provider, state },
            }
          : { ...prev, status: prev.status === 'waiting' ? 'active' : prev.status, waitingFor: undefined, agentTurn: undefined };
        (await store.saveView(args.taskId, next, undefined, undefined, undefined, { lifecycleEvent: false }));
        (await record(args.taskId, 'view.updated', {
          ...lifecycleEventPayload(next),
          compatibility: 'legacy-agent-turn',
        }));
      };

      // Host-wide agent-turn admission (SPEC §12): cap concurrent model
      // subprocesses so a burst can't OOM the host. Acquired around the model
      // call ONLY — the setup above is cheap — and released in `finally` below.
      let releaseSlot: () => void | Promise<void> = () => {};
      let mcpCleanup: (() => Promise<void>) | undefined;
      let turnKeys: World | string | undefined;
      let lastEmit: string | undefined;
      let lastPressureDetail: string | undefined;
      let finalActivity: NonNullable<Message['sourceActivity']> | undefined;
      /** What was wrong with forms the agent said this turn (told to it at its next). */
      const refusedForms = new Set<string>();
      // Its links to this task's tabs, resolved as it says them (wiki features/browser-extension § Tab links).
      const tabNotes: string[] = [];
      const withTabLinks = async (text: string): Promise<string> => {
        if (!text.includes('#tab-')) return text;
        const resolved = await resolveTaskTabLinks(store, args.taskId, text).catch(() => ({ text, notes: [] as string[] }));
        tabNotes.push(...resolved.notes);
        return resolved.text;
      };
      // Whatever the agent prints is archived (RT-12): its events, final answer,
      // journal and review info. Scrub every value this task was handed — the
      // turn's own credentials below, and every secret recorded as delivered to
      // the task, wherever it was revealed (SS-3). Refreshed before each write,
      // so a value revealed mid-turn is scrubbed from the next thing archived.
      const taskSecrets = new TaskSecrets({ store, broker: deps.broker,
        cardDetails: paymentCardDetails(store, deps.paymentRegistry) }, (await secretScope(store, args.taskId, preparationTask ?? null)));
      const secrets = taskSecrets.scrubber;
      const resultKey = timingTurnId ? `turnresult:${args.taskId}:${args.role}:${timingTurnId}` : undefined;
      const savedResult = resultKey ? await store.kvGet(resultKey) : undefined;
      const checkpoint: { result: TurnResult; admissionId?: string } | undefined = savedResult ? JSON.parse(savedResult) : undefined;
      let result = checkpoint?.result;
      // This turn renewed a session the provider refused (below): the meter starts a new one.
      let renewedOnRefusal = false;
      resultCheckpointed = !!checkpoint;
      let providerInvoked = false;
      let providerUsage: AdapterTurn['usage'];
      let providerStartedAt: number | undefined;
      let usageAdmissionId: string | undefined = checkpoint?.admissionId;
      let usageAdmissionFinished = false;
      const fundingSource: 'managed' | 'byok' | 'customer' = store.hosted
        ? ((args.accountApiKeyHandle || args.accountConfigHome || args.accountCredentialKind === 'login') ? 'byok' : 'managed')
        : 'customer';
      const modelProvider = canonicalModelProvider(args.accountCredentialProvider ?? credentialProvider(profile));
      // A managed turn runs on the credit: on an OpenRouter key whose spend is
      // read back after the turn (syncIncludedModelUsage), its limit bounding
      // it, or through an operator gateway, whose proxy books each request and
      // refuses the next once the credit is spent (wiki features/model-gateways).
      // What ran: tokens per task differ several-fold between efforts of one model.
      const usageMetadata = { role: args.role, model: profile.model, ...(profile.effort ? { effort: profile.effort } : {}) };
      const finishUsage = async (completed: boolean | undefined) => {
        if (usageAdmissionId) {
          const usage = result?.usage ?? providerUsage;
          const completedUsageEvents: any[] = [];
          if (usage) {
            const quantity = usage.totalTokens ?? usage.inputTokens + usage.outputTokens;
            completedUsageEvents.push({ id: `usage:tokens:${usageAdmissionId}`, organizationId, projectId: args.task.projectId,
              taskId: args.taskId, worldId: args.worldHandle.id, provider: modelProvider,
              kind: 'agent.tokens', quantity, unit: 'token', costMicros: 0, fundingSource, costClassification: 'none',
              startedAt: Date.now(), endedAt: Date.now(), metadata: { ...usageMetadata,
                metering: 'provider-reported', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
                cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0,
                inputTokensIncludeCacheRead: usage.inputTokensIncludeCacheRead ?? false,
                ...(usage.models ? { models: usage.models } : {}),
                ...(schedulingAccount ? { account: schedulingAccount } : {}) } });
          }
          // Completion and the turn's token report commit together; a duplicate
          // retry sees completed.
          (await store.finishUsageAdmission(usageAdmissionId, completed, Date.now(), completedUsageEvents));
          const firstFinish = !usageAdmissionFinished && completed !== undefined;
          if (firstFinish && included) (await syncIncludedModelUsage(store, deps.broker!, organizationId,
            { taskId: args.taskId, projectId: args.task.projectId }).catch((error) =>
            console.warn(`[karmax] could not read ${args.taskId}'s included model usage:`, error instanceof Error ? error.message : error)));
          usageAdmissionFinished = completed !== undefined;
          // The quota scheduler's ledgers: what this tree and this login spent (wiki features/quota-scheduling).
          if (firstFinish && usage) {
            try {
              const tree = await store.taskTree(args.taskId);
              const { recordTurnSpend } = await import('../scheduling/state.js');
              const { usageCostUsd } = await import('../scheduling/costs.js');
              // Priced at the models' list prices: read the catalogue first (cached
              // for hours), waiting at most 2 s; else the fallback table prices it.
              const { modelListPrice } = await import('../agent/model-prices.js');
              await Promise.race([Promise.all([...new Set([profile.model, ...Object.keys(usage.models ?? {})])]
                .map((name) => modelListPrice(name).catch(() => undefined))), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
              if (tree) await recordTurnSpend(store, { root: tree.root, organizationId: tree.organizationId,
                ...(schedulingAccount ? { credential: schedulingAccount } : {}), usd: usageCostUsd(usage, profile.model),
                minutes: providerStartedAt ? (Date.now() - providerStartedAt) / 60_000 : 0, at: Date.now() });
            } catch (error) {
              console.warn(`[karmax] could not record ${args.taskId}'s spend for the quota scheduler:`, error instanceof Error ? error.message : error);
            }
          }
        }
      };
      const admissionEnd = (await trace.start('admission.host'));
      try {
        if (!result) {
        const signalTurnState = async (
          state: 'running' | 'waiting-host',
          detail?: string,
        ): Promise<void> => {
          if (!deps.client || !args.agentTurnId) return;
          await deps.client.workflow
            .getHandle(args.taskId)
            .signal(SIG_AGENT_TURN_STATE, {
              turnId: args.agentTurnId,
              role: args.role,
              provider: profile.provider,
              state,
              ...(detail ? { detail } : {}),
            })
            .catch(() => undefined);
        };
        const publishPressure = async (state: { memoryTight: boolean; loadHigh: boolean }) => {
          const detail =
            state.memoryTight && state.loadHigh
              ? 'Waiting for host memory and load to start agent'
              : state.memoryTight
                ? 'Waiting for host memory to start agent'
                : 'Waiting for host load to start agent';
          if (detail === lastPressureDetail) return;
          lastPressureDetail = detail;
          await signalTurnState('waiting-host', detail);
        };
        // Trusted model admission: this runs inside the activity, immediately
        // before any provider process/API request. The stable turn id makes the
        // reservation retry-safe and binds every request to its org/project/task.
        if (profile.provider !== 'mock') {
          const turnId = args.agentTurnId ?? legacyAgentTurnId ?? `agent:${args.taskId}:${args.role}`;
          const admissionId = admissionIdFor(turnId, activityAttempt);
          (await store.admitAgentUsage({ id: admissionId, organizationId, projectId: args.task.projectId,
            taskId: args.taskId, provider: modelProvider, model: profile.model, fundingSource,
            ...(activityAttempt > 1 ? { retryOf: Array.from({ length: activityAttempt - 1 },
              (_, index) => admissionIdFor(turnId, index + 1)), ...(attemptCause ? { restartCause: attemptCause } : {}),
              ...(attemptFailure ? { restartFailure: attemptFailure } : {}) } : {}),
          }));
          // A rejected admission does not own the existing reservation and must
          // not release it in finally (it may belong to a different live turn).
          usageAdmissionId = admissionId;
          // Record the admitted request immediately, before the provider call. Its
          // stable id makes retries/duplicate delivery a no-op.
          (await store.recordUsage({ id: `usage:request:${usageAdmissionId}`, organizationId,
            projectId: args.task.projectId, taskId: args.taskId, worldId: args.worldHandle.id,
            provider: modelProvider, kind: 'agent.request', quantity: 1, unit: 'request',
            costMicros: 0, fundingSource, costClassification: 'none', startedAt: Date.now(), endedAt: Date.now(),
            metadata: { ...usageMetadata, costBasis: 'request-count-only' } }));
        }
        // What this turn leaves on the data volume (agent records, work profiles,
        // host-slot leases) names this process's pid namespace, and an app in
        // another container (a deploy's drain) judges it by this process's
        // anchor: without one, it starts nothing (src/util/process-liveness.ts).
        thisProcessOwner();
        // Only a turn running on this host waits for its capacity (turnRunsOnHost);
        // account-level concurrency is enforced separately for every rail.
        if (turnRunsOnHost(args.worldHandle.kind)) {
          (await publishLegacyAgentState('waiting-slot'));
          // Current workflows carry a stable turn id, so the activity enrolls that
          // turn in the durable/reorderable coordinator before starting the model.
          // Historical executions lack the id and retain the replay-safe file gate.
          if (args.agentAdmissionManaged) {
            if (!args.agentSlotGranted)
              throw new AgentAdmissionInfrastructureError('host-running turn started without its durable agent-slot grant');
            await awaitAgentResources(heartbeat, signal, publishPressure);
          } else if (args.agentTurnId && deps.client && deps.taskQueue) {
            releaseSlot = await acquireWorkflowAgentSlot({
              client: deps.client,
              taskQueue: deps.taskQueue,
              store,
              taskId: args.taskId,
              turnId: args.agentTurnId,
              role: args.role,
              provider: profile.provider,
              title: args.task.title,
              projectId: args.task.projectId,
              heartbeat,
              signal,
            });
            try {
              await awaitAgentResources(heartbeat, signal, publishPressure);
            } catch (e) {
              await releaseSlot();
              releaseSlot = () => {};
              throw e;
            }
          } else releaseSlot = await acquireAgentSlot(heartbeat, signal);
        }
        (await admissionEnd());
        // The workflow publishes `waiting-slot` immediately after the account grant;
        // only admission itself can truthfully report that the model is now running.
        await signalTurnState('running');
        (await publishLegacyAgentState('running'));
        // File bytes never enter Temporal history or a provider attachment API.
        // Recreate their stable world paths immediately before every turn so a
        // restored cloud sandbox or a repeatedly-forked session can still read them.
        // No one message is sent inline past what the model's window allows:
        // a longer one is written whole into the world (or left to read_history),
        // and the agent is told where (wiki features/long-running § One input
        // larger than the model takes).
        const spill = await spillLongMessages(world, messages, turnBudget.messageInline, session && !fork ? deliveredMessages ?? 0 : 0);
        if (spill.spilled.length) (await record(args.taskId, 'session.spilled', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
          messages: spill.spilled, max: turnBudget.messageInline }));
        const turnMessages = await materializeFileAttachments(world, spill.messages);
        const unreadyTools: string[] = [];
        const unreadyReasons: Record<string, string> = {};
        const chosenMcp = profile.mcpConnections === undefined || computerless ? [] : await timed('tool.connection.prepare', () => prepareConnections(
          deps.broker ? new McpConnections(store, deps.broker, organizationId) : undefined, world, profile.mcpConnections!, args.task.projectId, args.taskId, (cleanup) => { mcpCleanup = cleanup; },
          (values) => secrets.add(...values), { toolsOptional: activityAttempt > 1, onUnavailable: (name, reason) => { unreadyTools.push(name); if (reason) unreadyReasons[name] = reason; },
            // A server's question goes to whoever keeps the connection, as a card in this task (wiki features/mcp-elicitation).
            ...(deps.broker ? { elicit: (() => {
              const elicitations = new McpElicitations({ store, broker: deps.broker, authorization: deps.authorization,
                emit: async (event) => { await record(event.taskId, event.type, event.payload); } });
              return ({ connection, tool, args: toolArgs, params, signal: stop }: { connection: McpConnection; tool?: string; args?: unknown; params: unknown; signal: AbortSignal }) => elicitations.ask({
                organizationId, projectId: args.task.projectId, taskId: args.taskId, role: args.role, tool, args: toolArgs, params,
                signal: signal ? AbortSignal.any([stop, signal]) : stop,
                source: { kind: 'tools', connectionId: connection.id, label: connection.label,
                  server: connection.transport.type === 'stdio' ? path.basename(connection.transport.command) : new URL(connection.transport.url).host },
                deciders: connection.projectId ? { capability: PROJECT_OWNER_CAPABILITY, projectId: connection.projectId } : { capability: 'organization:edit' },
              });
            })() } : {}) }));
        // A retry goes on without a tool that still would not start; the agent and the conversation are told.
        if (unreadyTools.length) (await record(args.taskId, 'agent.activity', { ...toolsUnavailableActivity(unreadyTools, unreadyReasons),
          role: args.role, attempt: activityAttempt, workflowRunId,
          ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
        (await store.appendAudit({ principalId: `task:${args.taskId}`, action: 'mcp.selected', scopeKey: `project:${args.task.projectId}`, detail: { connections: profile.mcpConnections ?? [], role: args.role } }));
        let pullSecretEnv: (() => Promise<Record<string, string>>) | undefined;
        secrets.add(token, resolvedAuth?.apiKey, resolvedAuth?.oauthToken, resolvedAuth?.gateway?.apiKey);
        // Git-profile credentials for the agent subprocess (wiki plans/PLAN-git-config
        // §4B): an agent that pushes or runs `gh` acts as the project's account.
        const skippedEnv: SkippedEnv[] = [];
        // Credentials a person allowed "once" that this turn is given, for it alone.
        const onceEnv: Array<{ label: string; where: string }> = [];
        const turnEnv = computerless ? {} : await (async () => {
          // Remote provider tools receive repository credentials through the
          // broker, but the local harness process must still have host Git
          // credentials scrubbed for non-personal organizations.
          const gitEnv = isRemote(args.worldHandle.kind) && organizationId === 'org_personal'
            ? {}
            : (await gitEnvFor(args.worldHandle, args.taskId));
          // Granted `auto` vault items materialize into the work-command env
          // (wiki plans/PLAN-passwords §5A): .env bags, API keys under their envVar,
          // SSH keys as 0600 files inside the receiving world, removed when the
          // turn ends (AU-33).
          // Item resolution is per-organization (the tenant boundary), so bind
          // to the task's org — not the module-level personal-org instance.
          turnKeys = isRemote(args.worldHandle.kind) ? world : turnKeyDirectory();
          const vaultEnv = await orgVaultItems.envFor(args.taskId, effective, turnKeys, skippedEnv,
            { turn: args.agentTurnId ?? legacyAgentTurnId, once: onceEnv });
          // The platform MCP subprocess inherits this short-lived workflow
          // token. The gateway accepts it directly and enforces its project +
          // capability grant; no full-power browser session is ever acquired.
          const extraEnv = { ...gitEnv, ...(token ? { KARMAX_TOKEN: token } : {}) };
          // Values are resolved from resource leases and broker handles only
          // now, at the activity boundary. Keep application secrets separate
          // from runtime env so they cannot change model auth or startup.
          // Each source leaves out what a command cannot receive and says so;
          // screening the merge again keeps any source that forgets from
          // failing the whole turn (radnyee exten_epi #2).
          const secretEnv = screenEnvironment({ ...(await deps.resources?.environmentFor(world.handle, skippedEnv)), ...vaultEnv },
            () => 'a credential', skippedEnv);
          secrets.add(...Object.values(secretEnv),
            ...Object.entries(gitEnv).filter(([key]) => /token|password|secret|credential|key/i.test(key)).map(([, value]) => value));
          // Project settings keep applying while the agent runs (a secret added
          // after it started must reach the command it runs next), not only at
          // the next world open.
          const resources = deps.resources;
          if (resources) pullSecretEnv = async () => {
            const refreshed = screenEnvironment({ ...(await resources.refresh(world.withoutProjectEnvironment?.() ?? world)), ...vaultEnv },
              () => 'a credential');
            secrets.add(...Object.values(refreshed));
            return refreshed;
          };
          return {
            ...(Object.keys(extraEnv).length ? { extraEnv } : {}),
            ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
          };
        })();
        // Shown in the conversation, so whoever configured it can fix it.
        if (skippedEnv.length) (await record(args.taskId, 'agent.activity', {
          id: 'work-environment', kind: 'status', phase: 'failed',
          title: `${skippedEnv.length} credential${skippedEnv.length === 1 ? '' : 's'} not given to the agent`,
          detail: skippedEnv.map(({ source, reason }) => `${source}: ${reason}`).join('\n'),
          role: args.role, attempt: activityAttempt, workflowRunId,
          ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}),
        }));
        (await taskSecrets.refresh());
        // Plain `git` reaches the organization's GitHub repositories through tavya (wiki features/github-gateway).
        if (remoteWorld && !computerless && deps.githubApp) await configureGithubGateway(world, organizationId)
          .catch((error) => console.warn(`[github-gateway] ${args.taskId}: Git not configured:`, error instanceof Error ? error.message : error));
        if (remoteWorld && args.role === 'do' && deps.client) stopDiskWatch = watchTurnDisk(world, args.taskId, organizationId);
        if (computeHold && Number.isFinite(computeHoldEndsAt)) stopComputeWatch = watchComputeHold(computeHold, computeHoldEndsAt, { taskId: args.taskId,
          tell: args.role === 'do' && !!deps.client, stop: (reason) => computeStop.abort(reason) });
        // Where a login of a task without a computer runs its CLI this turn.
        let harnessWorld: World | undefined = loginCli === 'host' ? world : undefined;
        if (loginSandboxOpening) {
          try { harnessWorld = (await timed('login-sandbox.ready', () => loginSandboxOpening!)).world; }
          catch (error) { throw capacityFailure(error) ?? error; }
        }
        // Sign-ins a person took back while this world slept: signed out before the agent works (wiki features/browser-extension § Sign-in handover).
        if (!computerless) await taskHandovers().beforeTurn(args.taskId, () => ({ world, release: async () => {},
          cdpUrl: isRemoteAgentWorld(world) ? WORLD_CDP_URL : (() => { try { return localTaskBrowserUrl(args.taskId); } catch { return 'http://127.0.0.1:0'; } })() }))
          .catch((error) => console.warn(`[handover] ${args.taskId}: sign-outs not done:`, error instanceof Error ? error.message : error));
        // Browsing through the task's person's computer (wiki features/browsing-relay): this turn's session for the proxy.
        let relayNote = '';
        if (!computerless && token && relayBrowser(profile.mcpConnections)) {
          const warn = (error: unknown) => console.warn(`[relay] ${args.taskId}: no relay session this turn:`, error instanceof Error ? error.message : error);
          try {
            const session = await prepareRelaySession({ world, store, projectId: args.task.projectId, taskId: args.taskId, token, remote: remoteWorld });
            session.written.catch(warn);
            relayNote = relayPromptNote(session.mode);
          } catch (error) { warn(error); }
        }
        // A cloud world's browser tools own their port and profile (#1456: an agent's own Chrome on the port left every turn without them).
        if (!computerless && relayBrowser(profile.mcpConnections) && isRemoteAgentWorld(world)) relayNote += BROWSER_PORT_NOTE;
        // Concurrent agents (part C): who this turn is to the share guard, the
        // other agents' trees read only where the world allows, and what its
        // prompt says about both. Never holds the turn back.
        const agentKey = args.agentCheckout?.agent ?? args.participant ?? (args.role === 'do' ? 'do' : args.role);
        const agentEnv: Record<string, string> = args.concurrent || args.agentCheckout ? { TAVYA_AGENT: agentKey } : {};
        const isolation = !computerless && (args.agentCheckout || args.peers?.length)
          ? await turnIsolation(world, { agent: agentKey, ...(args.agentCheckout ? { checkout: args.agentCheckout } : {}), ...(args.peers ? { peers: args.peers } : {}) })
            .catch((error: unknown) => { console.warn(`[isolation] ${args.taskId}: ${error instanceof Error ? error.message : String(error)}`); return undefined; })
          : undefined;
        let priorUsage: AdapterTurn['usage'];
        // The harness starts now: a deploy drain lets it finish (up to the drain's end).
        turnDrain.draining();
        // Computer use on the person's own screen (wiki features/person-computer-use): offered where it is rolled out.
        const personScreen = await featureEnabled(store, organizationId, PERSON_SCREEN_FLAG).catch(() => false)
          && !!(await store.taskPersonUserId(args.taskId).catch(() => undefined));
        const turnInput: TurnInput = {
          profile,
          ...(personScreen ? { personScreen } : {}),
          // A called-in agent of a concurrent task works in its own checkout
          // (its worktrees, PORT, TAVYA_AGENT); everything else of this turn
          // (changed files, checkpoint, branch adoption) keeps the world's.
          world: args.agentCheckout ? agentCheckoutWorld(world, args.agentCheckout) : Object.keys(agentEnv).length ? agentEnvWorld(world, agentEnv) : world,
          ...(harnessWorld ? { harnessWorld } : {}),
          messages: turnMessages,
          session,
          deliveredMessages,
          // A briefed fork: its source agent's memory, then all of this task's messages.
          ...(forkBriefing !== undefined ? { briefing: forkBriefing, deliveredMessages: 0 } : {}),
          // Only on the model the provider failed it on: another model may take it.
          ...(stuckFrom && (!stuckFrom.model || stuckFrom.model === profile.model) ? { stuckContext: stuckFrom.context } : {}),
          fork,
          agent,
          ...(longRunning ? { longRunning } : {}),
          systemPrompt: systemPrompt + (isolation?.notice ? `\n\n${isolation.notice}` : '') + diskPromptNotice + relayNote + skippedEnvNotice(skippedEnv) + onceEnvNotice(onceEnv) + (unreadyTools.length ? `\n\n${toolsUnavailableNotice(unreadyTools, unreadyReasons)}` : '') + (profile.mcpConnections?.some(id => id.startsWith('composio:')) ? '\nSelected app accounts (use list_connections and the connection tools; existing sharing permissions still apply): ' + profile.mcpConnections.filter(id => id.startsWith('composio:')).map(id => id.slice(9)).join(', ') : ''),
          role: args.role,
          // An agent of a shared conversation is resumed after its pause
          // (software-dev-participant-waits-v1).
          ...(args.participant ? { resumable: true } : {}),
          maxTurns: profile.maxTurns,
          ...(resolvedAuth ? { resolvedAuth } : {}),
          ...turnEnv,
          ...(args.agentCheckout || Object.keys(agentEnv).length ? { extraEnv: { ...(turnEnv as { extraEnv?: Record<string, string> }).extraEnv,
            ...agentEnv, ...(args.agentCheckout ? agentCheckoutEnv(args.agentCheckout) : {}) } } : {}),
          ...(isolation?.wrapper ? { launchWrapper: isolation.wrapper } : {}),
          // MCP servers the workflow gives its agents (SPEC §7.5).
          agentMcp: computerless ? [] : [...(args.task.workflow ? manifest(args.task.workflow)?.agentMcp ?? [] : []), ...chosenMcp],
          ...(activityAttempt > 1 ? { toolsOptional: true } : {}),
          // Codex picks a model itself when its login lacks the one asked for.
          ...(profile.provider === 'codex' ? { allowedModels: (await store.getOrganizationUsagePolicy(organizationId)).allowedModels } : {}),
        };
        const turnDeps: RunTurnDeps = {
          adapters: deps.adapters,
          onProviderStart: async () => {
            // What the provider reported so far survives a killed worker that cannot run finally.
            if (fundingSource === 'managed') await finishUsage(undefined);
            providerInvoked = true;
            providerStartedAt ??= Date.now();
          },
          onQuotaReading: (reading) => {
            if (!schedulingAccount) return;
            const credential = schedulingAccount;
            void import('../scheduling/state.js').then(({ recordQuotaReading }) =>
              recordQuotaReading(store, credential, reading.window, { utilization: reading.utilization,
                ...(reading.resetsAt ? { resetsAt: reading.resetsAt } : {}), at: Date.now() }))
              .catch(() => undefined);
          },
          onProviderResult: turn => { providerUsage = addUsage(priorUsage, turn.usage); },
          // A turn the usage limit ends spent tokens too: meter them (funding-analysis#2).
          onProviderUsage: usage => { if (usage) providerUsage = addUsage(priorUsage, usage); },
          signal: computeHold ? AbortSignal.any([...(signal ? [signal] : []), computeStop.signal]) : signal,
          heartbeat,
          pullFollowUps,
          ...(sharedConversation ? { participant: speaker } : {}),
          // `open_pr` with `branch` (SPEC §11.1): the workflow ships it while this
          // turn goes on, and answers once the sub-task owning it exists.
          ...(deps.client && (args.role === 'do' || args.role === 'agent') ? { shipBranch: async (request: import('../agent/runtime.js').ShipBranchRequest) => {
            const turnId = args.agentTurnId ?? legacyAgentTurnId ?? 'turn';
            try {
              // A description is published: nothing the task received goes with it.
              const asked = { ...request, ...(request.description ? { description: (await taskSecrets.refresh()).scrub(request.description) } : {}) };
              return await deps.client!.workflow.getHandle(args.taskId).executeUpdate('shipBranch', {
                args: [{ ...asked, ...(args.participant && args.participant !== 'do' ? { participant: args.participant } : {}),
                  requestId: shipRequestId(turnId, asked) }],
              }) as import('../agent/runtime.js').ShipBranchOutcome;
            } catch (error) {
              return { ok: false as const, reason: `this task cannot open one branch's pull request on its own right now (${error instanceof Error ? error.message : String(error)}); finish with open_pr instead` };
            }
          } } : {}),
          ...(turnSessionKey ? { journal: {
            restored: restoredJournal,
            save: async (journal: import('../agent/runtime.js').TurnJournal) => {
              (await store.kvSet(`${turnSessionKey}:journal`, JSON.stringify((await taskSecrets.refresh()).scrubValue(journal))));
            },
          } } : {}),
          pullSecretEnv: () => pullSecretEnv?.() ?? Promise.resolve({}),
          // Coalesce the live-output stream: adapters re-emit the growing *cumulative*
          // message text, so consecutive identical/prefix emits carry no new info.
          // Dropping them cuts the single biggest events-table growth driver
          // (one row per chunk) without changing what the UI renders.
          onEmit: async (t, source) => {
            // Assistant text is still being generated and may end mid-secret.
            (await taskSecrets.refresh());
            const text = source === 'assistant' ? secrets.scrubPartial(t) : secrets.scrub(t);
            if (text === lastEmit || !text && source === 'assistant') return;
            lastEmit = text;
            const payload = { text, source, role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
              turnId: args.agentTurnId ?? legacyAgentTurnId, workflowRunId, attempt: activityAttempt };
            if (source !== 'assistant') { (await record(args.taskId, 'agent.output', payload)); return; }
            // Each publication supersedes the last (#396 review item 2).
            const event = { type: 'agent.output', taskId: args.taskId, ts: Date.now(), payload };
            deps.bus?.emit({ ...event, seq: (await store.appendLiveOutput(event)) });
          },
          subTaskParams: (params: unknown) => subTaskParams(store, { projectId: args.task.projectId, parentTaskId: args.taskId, params,
            ...(deps.providerConnections ? { computers: deps.providerConnections } : {}) }),
          shownReviewActions: async () => {
            const view = (await store.getTask(args.taskId))?.lastView;
            return view ? (await store.withPendingReviewInfo(args.taskId, view)).reviewInfo?.actions : undefined;
          },
          onReviewInfo: async (info, supplied) => {
            signal?.throwIfAborted();
            if (deps.objects) await preserveReviewArtifacts(store, deps.objects, world, args.taskId, supplied);
            // Which Artifacts changed, so each is new again to people only when it did (wiki features/task-status § Artifacts).
            await recordArtifactChanges(store, args.taskId, info, Array.isArray(supplied?.actions) ? supplied.actions : []);
            (await store.checkpointReviewInfo(args.taskId, (await taskSecrets.refresh()).scrubValue(info)));
            (await record(args.taskId, 'review.updated', {}));
          },
          onActivity: async (said) => {
            const turnId = args.agentTurnId ?? legacyAgentTurnId;
            // A bad form in what the agent says is shown as refused, with why (wiki features/message-forms).
            const checked = said.kind === 'message' && said.title ? withRefusedForms(said.title) : undefined;
            for (const problem of checked?.problems ?? []) refusedForms.add(problem);
            let activity = checked?.problems.length ? { ...said, title: checked.text } : said;
            if (activity.kind === 'message' && activity.title?.includes('#tab-')) activity = { ...activity, title: await withTabLinks(activity.title) };
            if (activity.kind === 'message' && !activity.bySubagent && turnId) {
              finalActivity = { turnId, id: activity.id, attempt: activityAttempt };
            }
            (await record(args.taskId, 'agent.activity', {
              ...(await taskSecrets.refresh()).scrubValue(activity),
              role: args.role,
              ...(sharedConversation ? { participant: speaker } : {}),
              attempt: activityAttempt, workflowRunId,
              ...(turnId ? { turnId } : {}),
            }));
          },
          // Publish the session id + its home the moment the adapter knows it (mid-turn),
          // so the drawer's live "fork this agent" command appears WHILE the turn runs,
          // not only at turn-end (RESOLVE-PLAN #3). Fire-once per session in the adapters.
          onSession: async (s) => {
            hbSession = s; // heartbeats now carry it → a retry resumes this session
            if (turnSessionKey) (await store.kvSet(turnSessionKey, s));
            // Do not wait for the 10-second liveness interval: checkpoint the newly
            // minted provider session immediately so a restart on the next instruction
            // still resumes this exact turn.
            heartbeat?.();
            (await store.kvSet(`session:${conversationTaskId}:${speaker}`, s));
            (await store.kvSet(
              `sessionmeta:${conversationTaskId}:${speaker}`,
              JSON.stringify({
                home: resolvedAuth?.configHome ?? '',
                provider: profile.provider,
                ...(profile.model ? { model: profile.model } : {}),
                ...(profile.effort ? { effort: profile.effort } : {}),
              }),
            ));
            (await record(args.taskId, 'session.started', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}) }));
          },
          ...(deps.payments
            ? {
                budget: new BudgetService(store, deps.paymentRegistry ?? deps.payments),
                spendCtx: {
                  projectId: args.task.projectId,
                  taskId: args.taskId,
                  organizationId: (await store.getProject(args.task.projectId))?.organizationId,
                  capabilities: effective,
                  participant,
                },
                onSpend: async (req: any, outcome: any) => {
                  await record(args.taskId, 'spend.requested', { ...req, status: outcome.status, reason: outcome.reason,
                    ...(outcome.requestId ? { requestId: outcome.requestId } : {}), ...(outcome.ownerUserId ? { ownerUserId: outcome.ownerUserId } : {}) });
                  // A person's card asks its owner (or their Authorizer); an organization's or project's
                  // card, the task's Authorizers who may approve it: the gateway routes it (wiki
                  // features/personal-items § Cards, features/task-authorizer).
                  // Its card short (wiki features/payments § A card's limit too low): whoever may raise the limit is
                  // asked, and the agent reads which card, by how much and who may raise it.
                  if (outcome.status === 'needs_funding' && outcome.requestId && outcome.cardId && token) {
                    const routed = await turnPlatformRequest({ token, method: 'POST', path: `/api/payments/requests/${encodeURIComponent(outcome.requestId)}/route`, signal })
                      .catch(async (error: unknown) => { await record(args.taskId, 'spend.route-failed', { requestId: outcome.requestId, error: error instanceof Error ? error.message : String(error) }); }) as { reason?: string; status?: string } | undefined;
                    // Its card had room by now: granted as it asked (the gateway's cardRoomGrew).
                    if (routed?.status === 'granted') return { ...outcome, status: 'granted', shortfall: undefined, reason: routed.reason };
                    if (routed?.reason) return { ...outcome, reason: routed.reason };
                  }
                  if (outcome.status === 'needs_approval' && outcome.requestId && token)
                    await turnPlatformRequest({ token, method: 'POST', path: `/api/payments/requests/${encodeURIComponent(outcome.requestId)}/route`, signal })
                      .catch(async (error: unknown) => { await record(args.taskId, 'spend.route-failed', { requestId: outcome.requestId, error: error instanceof Error ? error.message : String(error) }); });
                  return undefined;
                },
                fillPaymentCard: async (fill: {
                  requestId: string;
                  selectors: import('../autonomy/card-fill.js').CardFillSelectors;
                }) => {
                  // Fill the browser the agent's MCP drives: inside the world whenever
                  // the agent itself runs there (cloud sandboxes and containers), else
                  // the one this task's agent launched on the host (AU-32). Found
                  // before a fill attempt is counted against the reservation.
                  const cdpUrl = isRemoteAgentWorld(world) ? WORLD_CDP_URL : localTaskBrowserUrl(args.taskId);
                  const { request, domain } = await new BudgetService(store, deps.paymentRegistry ?? deps.payments!).claimFill({
                    projectId: args.task.projectId, taskId: args.taskId, capabilities: effective, participant,
                  }, fill.requestId);
                  const card = request.cardId ? (await store.getCard(request.cardId)) : undefined;
                  if (!card) throw new Error('secure fill requires a reserved card');
                  // Its card may be one granted to this payment alone (a card ask answered "once").
                  if (!(await new BudgetService(store, deps.paymentRegistry ?? deps.payments!).reachesFor({
                    projectId: args.task.projectId, taskId: args.taskId, capabilities: effective, participant,
                  }, card.id, request.id))) throw new Error('card is no longer selected for this task');
                  // Any rail that can resolve a card's secret half is fillable; the
                  // mock rail deliberately cannot, because it moves no real money.
                  const provider = deps.paymentRegistry?.forCard(card as any);
                  if (!provider?.retrieveCardDetails)
                    throw new Error(`the ${card.provider} rail has no card that can be filled into a checkout`);
                  if (!fill.selectors.number || !fill.selectors.cvc
                    || (!fill.selectors.expiry && !(fill.selectors.expMonth && fill.selectors.expYear)))
                    throw new Error('number, CVC, and either combined expiry or month/year selectors are required');
                  const details = await provider.retrieveCardDetails(card.id);
                  // The page now holds the card; keep its number out of what is archived.
                  secrets.add(details.number);
                  (await recordSecretRefs(store, args.taskId, [cardRef(card.id)]));
                  // In the world's own browser when the agent runs there, else in the host browser it launched.
                  const { origin, masked } = isRemoteAgentWorld(world)
                    ? await fillCardInWorld(world, { cdpUrl, domain, selectors: fill.selectors, details })
                    : await fillCardViaCdp({ cdpUrl, domain, selectors: fill.selectors, details });
                  (await store.appendAudit({ principalId: `task:${args.taskId}`, action: 'payment.card.filled',
                    detail: { taskId: args.taskId, requestId: request.id, cardId: card.id, origin } }));
                  return { filled: true as const, origin, masked };
                },
              }
            : {}),
          ...(token
            ? {
                ...turnPlatformAccess({ token, signal }),
                createSubTaskDraft: async (t: SubTaskRequest) => (await turnPlatformRequest({ token, method: 'POST',
                  path: `/api/tasks/${encodeURIComponent(args.taskId)}/sub-tasks`, body: { title: t.title, prompt: t.prompt, params: t.params,
                    ...(t.images?.length ? { images: t.images } : {}), ...(t.files?.length ? { files: t.files } : {}) },
                  signal }) as { id: string; dataChoices?: string[] }),
              }
            : {}),
        };
        // The Notes as this session began (or now, for a fresh one), where the marker stands.
        const withNotes = (prompt: string, text: string | undefined) => notesPin ? prompt.replace(NOTES_MARKER, text ?? notesPin.section(undefined)) : prompt;
        let pinnedText = notesPin ? await pinnedNotes(store, conversationTaskId, speaker, session) : undefined;
        if (longRunningPlan?.reason) {
          // A retry of a turn whose fresh session never started (its first
          // attempt failed after renewing) plans the renewal again: the old
          // session's upkeep step and the conversation's marker happen once.
          const renewalTurn = args.agentTurnId ?? legacyAgentTurnId;
          const renewalKey = renewalTurn ? `session-renewal:${conversationTaskId}:${speaker}:${renewalTurn}` : undefined;
          const renewedBefore = renewalKey ? !!(await store.kvGet(renewalKey).catch(() => undefined)) : false;
          // One short step for the old session to bring its Notes and the Status card up to date.
          if (longRunningPlan.upkeep && session && !renewedBefore) {
            const upkeep = await runRuntimeTurn({ version: KARMAX_RUNTIME_PROTOCOL, input: { ...turnInput,
              systemPrompt: withNotes(turnInput.systemPrompt, pinnedText ?? notesPin?.section(await notesPin.read())),
              messages: [{ id: `upkeep-${turnStartedAt}`, role: 'user', text: longRunningPlan.upkeep, ts: Date.now() }],
              session, deliveredMessages: 0, fork: false } }, { ...turnDeps, pullFollowUps: undefined, journal: undefined,
              shipBranch: undefined, onReviewInfo: undefined, createSubTaskDraft: undefined,
              // Not this turn's session: a retry must start the fresh one, never resume this.
              onSession: undefined,
              onActivity: (activity) => turnDeps.onActivity?.({ ...activity, id: `upkeep:${activity.id}` }) });
            priorUsage = upkeep.usage;
            (await record(args.taskId, 'session.upkeep', { role: args.role, reason: longRunningPlan.reason, session }));
          }
          finalActivity = undefined;
          // The fresh session: its memory first, then what the old one never read.
          turnInput.session = undefined;
          turnInput.fork = false;
          turnInput.deliveredMessages = longRunningPlan.boundary;
          // The Notes as the upkeep step left them: pinned, and their size in the briefing.
          const notesFresh = notesPin ? await notesPin.read() : undefined;
          turnInput.briefing = await briefingFor(store, { taskId: conversationTaskId, messages: turnInput.messages, plan: longRunningPlan,
            ...(calledIn ? { agent: notesOwner } : {}),
            ...(previousMeter?.contextTokens !== undefined ? { previousTokens: previousMeter.contextTokens } : {}),
            ...(notesFresh ? { notesChars: notesFresh.body.length } : {}) });
          pinnedText = notesPin?.section(notesFresh);
          // The conversation's marker where the new session began (one thread for people).
          if (!renewedBefore) {
            if (renewalKey) await store.kvSet(renewalKey, String(turnStartedAt)).catch(() => undefined);
            (await record(args.taskId, 'agent.activity', { id: 'session-renewed', kind: 'status', phase: 'completed',
              title: SESSION_RENEWED_TITLES[longRunningPlan.reason],
              detail: `Fresh session ${longRunningPlan.number}: it starts from the agent's working memory, the Status card, the last exchanges word for word and the new messages${
                previousMeter?.contextTokens ? ` (the last session held about ${Math.round(previousMeter.contextTokens / 1000)}k tokens)` : ''}.`,
              role: args.role, ...(sharedConversation ? { participant: speaker } : {}), attempt: activityAttempt, workflowRunId,
              ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
            (await record(args.taskId, 'session.renewed', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
              reason: longRunningPlan.reason, number: longRunningPlan.number, upkeep: !!longRunningPlan.upkeep,
              ...(previousMeter?.contextTokens !== undefined ? { previousTokens: previousMeter.contextTokens } : {}),
              briefingChars: turnInput.briefing.length, ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
          }
        }
        // The prompt as it was before its Notes were put in: a session renewed mid-turn pins them as they are then.
        const promptWithNotesMarker = turnInput.systemPrompt;
        if (notesPin) {
          pinnedText ??= notesPin.section(await notesPin.read());
          turnInput.systemPrompt = withNotes(turnInput.systemPrompt, pinnedText);
        }
        // Every session that starts this turn — fresh, or a fork — is handed a
        // bounded conversation (wiki features/long-running § Every session starts
        // bounded): a Reviewer's or Responder's (each starts afresh), an agent's
        // first turn when called in, a main agent's whose session was lost or
        // refused, a fork's own messages after its briefing. Past the bound it
        // reads the task's prompt, Status card, an outline of the rest and its
        // last exchanges, then the newest messages word for word (tavya-error
        // b5ad914ef9411687: a Reviewer was handed its task's 601 messages, 2.3M
        // characters, after its fork's briefing, and the provider refused it).
        // The bound is the model's (turnBudget), and a briefing ahead of it is
        // held to its share too, so what a starting session reads is bounded by
        // construction. A resumed session is the harness's own to keep (it
        // compacts; long-running mode renews it; one that outgrows the window is
        // renewed below, at once).
        let startsSession = !turnInput.session || !!turnInput.fork;
        const turnRef = { role: args.role, ...(sharedConversation ? { participant: speaker } : {}), attempt: activityAttempt, workflowRunId,
          ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) };
        const boundHandedConversation = async (reason: HandedBoundReason, limits: { max: number; tail: number }, extra: Record<string, unknown> = {}) => {
          // What may precede the newest messages: the rest of the bound, and never less than the tail.
          const briefRoom = Math.max(limits.tail, limits.max - limits.tail);
          const ahead = turnInput.briefing?.length ?? 0;
          if (turnInput.briefing !== undefined) turnInput.briefing = clampBriefing(turnInput.briefing, briefRoom);
          const clamped = (turnInput.briefing?.length ?? 0) < ahead;
          const from = turnInput.briefing !== undefined ? Math.min(Math.max(turnInput.deliveredMessages ?? 0, 0), turnInput.messages.length) : 0;
          const bound = boundHanded(turnInput.messages, from, { ...limits, extra: turnInput.briefing?.length ?? 0 });
          if (!bound) return clamped;
          // A long-running session's own briefing has the Status card already; a fork's has its source's.
          const status = turnInput.briefing !== undefined && turnInput.briefing !== forkBriefing ? undefined
            : statusText(await store.todoRows(args.taskId).catch(() => []));
          const text = handedBriefingText({ messages: turnInput.messages, from, bound, reason, key: sharedConversation ? speaker : MAIN_AGENT,
            max: Math.max(2_000, Math.min(HANDED_BRIEFING_CHARS, briefRoom - (turnInput.briefing?.length ?? 0))),
            ...(status !== undefined ? { status } : {}) });
          if (bound.last) turnInput.messages = [...turnInput.messages.slice(0, -1), bound.last];
          turnInput.briefing = turnInput.briefing !== undefined ? `${turnInput.briefing}\n\n${text}` : text;
          turnInput.deliveredMessages = bound.tailStart;
          const kept = turnInput.messages.length - bound.tailStart;
          const handedChars = turnInput.briefing.length + turnInput.messages.slice(bound.tailStart).reduce((sum, message) => sum + message.text.length, 0);
          (await record(args.taskId, 'session.bounded', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}), reason,
            messages: bound.messages, chars: bound.chars, kept, briefingChars: turnInput.briefing.length, handedChars,
            window: turnBudget.windowTokens, budget: limits.max || limits.tail * 2, ...extra }));
          (await record(args.taskId, 'agent.activity', { id: 'session-bounded', kind: 'status', phase: 'completed', title: HANDED_BOUND_TITLES[reason],
            detail: `It reads the newest ${kept} of ${bound.messages} messages (about ${Math.round(bound.chars / 1000)}k characters in all), after the task's prompt, Status card, an outline of the rest and its last exchanges; it can read the rest with read_history.`,
            ...turnRef }));
          return true;
        };
        // A resumed session the provider refuses as too large — it outgrew the
        // model's window mid-turn, its harness did not compact it, or the new
        // messages alone are too much — is renewed at once, inside this turn, the
        // way its own next turn would renew it: a long-running agent from its
        // working memory and briefing, any other from the conversation, told why
        // (the work in the world is as it left it); then bounded like any
        // starting session (wiki features/long-running § A conversation never
        // outgrows the model). Before this, only a Do agent's was retried, by the
        // workflow, once, and everyone else's stopped the task for a person.
        const renewRefusedSession = async (refusal: string) => {
          const boundary = Math.min(Math.max(turnInput.deliveredMessages ?? 0, 0), turnInput.messages.length);
          const number = (previousMeter?.number ?? 0) + 1;
          turnInput.session = undefined;
          turnInput.fork = false;
          renewedOnRefusal = true;
          if (longRunning && notesPin) {
            // Its working memory as it stands now (the turn may have written it), pinned for the new session.
            pinnedText = notesPin.section(await notesPin.read().catch(() => undefined));
            turnInput.systemPrompt = withNotes(promptWithNotesMarker, pinnedText);
            turnInput.deliveredMessages = boundary;
            turnInput.briefing = await briefingFor(store, { taskId: conversationTaskId, messages: turnInput.messages,
              plan: { reason: 'refused', boundary, number }, ...(calledIn ? { agent: notesOwner } : {}),
              ...(previousMeter?.contextTokens !== undefined ? { previousTokens: previousMeter.contextTokens } : {}) });
          } else {
            turnInput.deliveredMessages = 0;
            turnInput.briefing = undefined;
            const last = turnInput.messages.length - 1;
            if (last >= 0) turnInput.messages = turnInput.messages.map((message, index) => index === last
              ? { ...message, text: `${message.text}\n\n(${freshSessionNotice(refusal)})` } : message);
          }
          (await record(args.taskId, 'session.renewed', { role: args.role, ...(sharedConversation ? { participant: speaker } : {}),
            reason: 'refused', number, upkeep: false, window: turnBudget.windowTokens, refusal: refusal.slice(0, 300),
            ...(previousMeter?.contextTokens !== undefined ? { previousTokens: previousMeter.contextTokens } : {}),
            ...((args.agentTurnId ?? legacyAgentTurnId) ? { turnId: args.agentTurnId ?? legacyAgentTurnId } : {}) }));
          (await record(args.taskId, 'agent.activity', { id: 'session-renewed', kind: 'status', phase: 'completed', title: SESSION_RENEWED_TITLES.refused,
            detail: `${refusal.slice(0, 300)} — it goes on at once in a fresh session${longRunning && notesPin ? " from the agent's working memory, the Status card and its last exchanges" : ' from the conversation, bounded to what the model takes'}; the work in the world is as it was.`,
            ...turnRef }));
        };
        // What it was handed before any cut: a refused attempt starts again from it.
        let uncut = { messages: turnInput.messages, briefing: turnInput.briefing, deliveredMessages: turnInput.deliveredMessages };
        if (startsSession) await boundHandedConversation('too-large', { max: turnBudget.handedMax, tail: turnBudget.handedTail });
        let refusals = 0;
        for (;;) {
          try {
            result = await runRuntimeTurn({ version: KARMAX_RUNTIME_PROTOCOL, input: turnInput }, turnDeps);
            break;
          } catch (error) {
            // Whatever the provider refuses as too large (or as content it cannot
            // read) goes on at once, in this turn, in a session handed less each
            // time — a fork from its source agent's memory (#1802), any session
            // from its own memory and the newest part of its conversation — never
            // a stop for a person over the size of a conversation. Only the newest
            // message alone, at the tightest cut, refused still fails the turn.
            const refusal = error instanceof Error ? error.message : String(error);
            if (signal?.aborted || !isUnsendableSession(refusal) || refusals >= turnBudget.refusedTails.length) throw error;
            const tail = turnBudget.refusedTails[refusals++]!;
            let retried = false;
            if (!startsSession) {
              await renewRefusedSession(refusal);
              startsSession = true;
              retried = true;
              uncut = { messages: turnInput.messages, briefing: turnInput.briefing, deliveredMessages: turnInput.deliveredMessages };
            } else Object.assign(turnInput, uncut);
            if (briefFork && forkBriefing === undefined) {
              // Only this task's own messages follow the briefing: never the replayed source.
              turnInput.messages = turnInput.messages.slice(Math.max(0, turnInput.messages.length - ownView.length));
              turnInput.session = undefined;
              turnInput.fork = false;
              turnInput.deliveredMessages = 0;
              forkBriefing = turnInput.briefing = await briefFork('refused');
              uncut = { messages: turnInput.messages, briefing: turnInput.briefing, deliveredMessages: turnInput.deliveredMessages };
              retried = true;
              (await record(args.taskId, 'session.forked', { from: spec?.resumeFrom, role: args.role, native: false, briefed: 'refused',
                briefingChars: turnInput.briefing.length, retried: true, refusal: refusal.slice(0, 300) }));
              (await record(args.taskId, 'agent.activity', { id: 'fork-briefed', kind: 'status', phase: 'completed', title: FORK_BRIEFED_TITLES.refused,
                detail: `${refusal.slice(0, 300)} — it starts again from the source agent's working memory, Status card and last exchanges.`, ...turnRef }));
            }
            // Pictures past what the provider accepts go on as files in the world, viewed only if needed.
            if (isImageRefusal(refusal) && turnInput.messages.some((message) => message.images?.length)) {
              turnInput.messages = await imagesAsFiles(world, turnInput.messages);
              uncut = { ...uncut, messages: turnInput.messages };
              retried = true;
            }
            if (await boundHandedConversation('refused', { max: 0, tail }, { retried: true, attempt: refusals, refusal: refusal.slice(0, 300) })) retried = true;
            if (!retried) throw error;
            finalActivity = undefined;
          }
        }
        if (priorUsage) result = { ...result, usage: addUsage(priorUsage, result.usage) };
        if (notesPin && pinnedText !== undefined && result.session)
          await pinNotes(store, conversationTaskId, speaker, result.session, pinnedText).catch(() => undefined);
        // The result goes to workflow history: the final answer becomes a
        // conversation message (and later turns' input), review info, raises,
        // sub-task prompts and skills are stored. Read once more what the task
        // received before anything leaves the activity.
        result = (await taskSecrets.refresh()).scrubValue(result);
        if (result.output) {
          const checked = withRefusedForms(result.output);
          for (const problem of checked.problems) refusedForms.add(problem);
          if (checked.problems.length) result = { ...result, output: checked.text };
          if (result.output.includes('#tab-')) result = { ...result, output: await withTabLinks(result.output) };
        }
        // Each form's pictures and clips, saved as it is asked (wiki features/form-media § Media).
        if (deps.objects) {
          const media = { store, objects: deps.objects, ...(isComputerless(world.handle.kind) ? {} : { world }), fetchMedia: fetchFormMedia };
          if (result.output) {
            const saved = await withSavedFormMedia(media, args.taskId, result.output);
            for (const problem of saved.problems) refusedForms.add(problem);
            if (saved.problems.length) result = { ...result, output: saved.text };
          }
          const asked = result.wait?.needsInput?.message;
          if (asked && asked.trim() !== result.output?.trim()) {
            const saved = await withSavedFormMedia(media, args.taskId, asked);
            for (const problem of saved.problems) refusedForms.add(problem);
            if (saved.problems.length) result = { ...result, wait: { ...result.wait!, needsInput: { ...result.wait!.needsInput!, message: saved.text } } };
          }
          // Its first picture, for the notifications that ask it; a main agent's turn that asks none clears it.
          const question = result.wait?.needsInput?.message ?? (formFences(result.output ?? '').length ? result.output : undefined);
          if (question || (args.role === 'do' && !args.participant)) await recordAskImage(store, args.taskId, question);
        }
        if (refusedForms.size) await store.kvSet(`form-notice:${args.taskId}:${speaker}`, refusedFormsNotice([...refusedForms]));
        await noteTabLinks(store, args.taskId, speaker, tabNotes);
        // A pause that asks no one, ending a reply that asks a person for something: made an ask with
        // the same deadline, so it reaches them (wiki features/task-status § Waits nobody could see).
        // Here, not in the workflow: the judgement goes to history with the result, so replays agree.
        const asked = await proseAskedPause(store, args.taskId, result);
        if (asked) {
          result = { ...result, wait: { ...result.wait!, needsInput: {} }, proseAsk: asked };
          const key = askReachNoticeKey(args.taskId, speaker);
          const earlier = await store.kvGet(key).catch(() => undefined);
          await store.kvSet(key, [earlier, proseAskNotice(asked, result.wait!.minutes)].filter(Boolean).join('\n\n')).catch(() => undefined);
        }
        if (result.output?.trim() && finalActivity) result.finalActivity = answerActivity(finalActivity, result.outputActivities);
        if (resultKey) {
          await store.kvSet(resultKey, JSON.stringify({ result, admissionId: usageAdmissionId }));
          resultCheckpointed = true;
        }
        }
        // Defence in depth around the activity boundary. `runTurn` rejects an
        // adapter return after abort, but cancellation can race the few synchronous
        // instructions between that check and this await continuation. Never report
        // a normal Temporal activity result once shutdown/cancellation is visible.
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('agent turn cancelled');
        }
        await finishUsage(true);
        if (result.output?.trim() && finalActivity) {
          result.finalActivity = answerActivity(finalActivity, result.outputActivities);
        }
        // A resumed attempt was handed only a continuation notice, so its adapter's
        // count is not in the workflow's index space. The replaced attempt already
        // delivered the scheduled batch plus whatever it injected mid-turn.
        if (resumedActivityAttempt && (args.role !== 'confirm' || sharedConversation)) {
          result.delivered = Math.max(restoredJournal?.delivered ?? 0, args.messages.length);
        }
        if (stoppedResumed && (args.role !== 'confirm' || sharedConversation)) result.delivered = stoppedResumed.seen;
        if (args.role === 'confirm' && result.confirmDecision?.action === 'confirm' && result.confirmDecision.otherAttempts) {
          (await store.kvSet(`attempt-choice:${args.taskId}`, result.confirmDecision.otherAttempts));
        }
        if (confirmTranscript) {
          const outputId = timingTurnId ? `${timingTurnId}:out` : `${args.taskId}:out:${confirmTranscript.length}`;
          if (result.output?.trim() && !confirmTranscript.some(m => m.id === outputId))
            confirmTranscript.push({ id: outputId, role: 'agent', text: result.output, ts: Date.now() });
          if (result.confirmDecision) {
            const d = result.confirmDecision;
            const decisionId = timingTurnId ? `${timingTurnId}:decision` : `${args.taskId}:decision:${confirmTranscript.length}`;
            if (!confirmTranscript.some(m => m.id === decisionId)) confirmTranscript.push({ id: decisionId, role: 'system', text: `${reviewedAttemptLabel ? `${reviewedAttemptLabel} ` : ''}confirm_decision: ${d.action}${d.otherAttempts ? `; other attempts: ${d.otherAttempts}` : ''}${d.text ? ` — ${d.text}` : ''}`, ts: Date.now() });
          }
          (await store.kvSet(`confirm-transcript:${conversationTaskId}`, JSON.stringify(confirmTranscript)));
        }
      } catch (err) {
        (await admissionEnd(signal?.aborted ? 'cancelled' : 'failed'));
        if (token) (await deps.tokens?.revoke(token));
        // A provider error can quote the agent's output; it reaches workflow history.
        if (err instanceof Error) err.message = secrets.scrub(err.message);
        // Its compute hold ran out (watchComputeHold): keep the stopped session,
        // so the turn the Out of compute wait starts once there is credit
        // continues it rather than starting this one over.
        // The same when its model provider was unavailable: the workflow's wait
        // ends in a turn that continues this session (stoppedTurnKey).
        // A turn its model provider failed, or that a guard stopped: one event,
        // which the metrics count at write time (turn.model-failure, so-arena#6).
        const recordModelFailure = async (failure: unknown, trace: ProviderTrace | undefined) => {
          if (!(failure instanceof ApplicationFailure)) return;
          const kind = failure.type === 'agent-stalled'
            ? ((failure.details?.[0] as { stuck?: unknown } | undefined)?.stuck ? 'provider-stuck' : 'no-progress')
            : providerOutageReason(failure) !== undefined ? 'provider-drop' : undefined;
          if (!kind) return;
          (await record(args.taskId, 'turn.model-failure', { role: args.role, ...(args.participant ? { participant: args.participant } : {}),
            harness: profile.provider, ...(profile.model ? { model: profile.model } : {}), ...(profile.effort ? { effort: profile.effort } : {}),
            kind, ...(trace ? { drops: trace.drops, context: trace.context, ...(trace.error ? { error: trace.error } : {}) } : {}) })
            .catch(() => undefined));
        };
        const rememberStopped = async (reason: StoppedTurn['reason'], detail?: string, trace?: ProviderTrace) => {
          const session_ = hbSession ?? session;
          if (!session_) return;
          const record: StoppedTurn = { role: args.role, session: session_, baseSession: args.session ?? null,
            journalKey: turnSessionKey ? `${turnSessionKey}:journal` : undefined,
            seen: Math.max(stoppedResumed?.seen ?? args.messages.length, restoredJournal?.delivered ?? 0), at: Date.now(),
            reason, ...(detail ? { detail } : {}), home: resolvedAuth?.configHome ?? '(profile)',
            ...(trace?.context ? { context: trace.context, finished: trace.finished, model: profile.model } : {}) };
          (await store.kvSet(stoppedTurnKey(args.taskId, speaker), JSON.stringify(record)));
        };
        if (computeStop.signal.aborted && !signal?.aborted) {
          await rememberStopped('compute');
          throw capacityFailure(computeStop.signal.reason) ?? computeStop.signal.reason;
        }
        // Providers often surface their own generic AbortError after the activity
        // cancellation signal fires. Throw Temporal's cancellation reason instead
        // so WAIT_CANCELLATION_COMPLETED records an acknowledged cancellation,
        // rather than turning a user cancel into an ordinary workflow failure.
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : err;
        }
        // Tell the resumed attempt why it was interrupted, as for a sandbox freeze.
        if (err instanceof AgentChannelLost && turnSessionKey)
          (await store.kvSet(`${turnSessionKey}:interruption`, JSON.stringify({ summary: err.summary })));
        const stoppedBy = agentStopSignal(err instanceof Error ? err.message : String(err));
        if (stoppedBy && turnSessionKey)
          (await store.kvSet(`${turnSessionKey}:interruption`, JSON.stringify({ summary: stopSignalInterruption(stoppedBy) })));
        // A limit reported from inside a sandbox changes shared login availability
        // only when the host's own reading of the leased login confirms it (AD-7);
        // otherwise it stays with this task, which waits instead of escalating.
        let turnError = err;
        if (err instanceof SandboxProviderFailure) {
          const login = resolvedAuth?.configHome && !resolvedAuth.gateway && (profile.provider === 'claude' || profile.provider === 'codex')
            ? { provider: profile.provider, configHome: resolvedAuth.configHome } : undefined;
          const probe = deps.probeUsage ?? (({ provider, configHome }) => provider === 'codex'
            ? probeCodexUsage({ configHome }) : probeClaudeUsage({ configHome }));
          // The reading is the freshest there is: every task's next lease reads
          // it (resolveCredentialOrder skips a login whose cap covers its model).
          const account = schedulingAccount;
          const access = deps.probeAccess ?? (({ provider, configHome }) => provider === 'claude'
            ? probeClaudeAccess({ configHome }) : Promise.resolve(undefined));
          turnError = await confirmSandboxFailure(err, async () => (login ? probe(login) : undefined), Date.now(),
            profile.model ?? defaultModel(profile.provider), account ? (reading) => cacheUsageReading(store, account, reading) : undefined,
            async () => (login ? access(login) : undefined));
        }
        // On the credit, a turn that stopped because the credit ran out (its
        // OpenRouter key's limit, or the gateway proxy's refusal) waits for
        // more like work on tavya's computers.
        if (included) {
          const spent = await includedModelOutOfCredit(store, deps.broker!, organizationId,
            { taskId: args.taskId, projectId: args.task.projectId }, Date.now(), err).catch(() => undefined);
          if (spent) throw capacityFailure(spent) ?? spent;
        }
        if (rail?.kind === 'gateway' && store.hosted) {
          const credit = await computeCredit(store, organizationId).catch(() => undefined);
          if (credit?.availableMicros != null && credit.availableMicros < INCLUDED_MODEL_MIN_MICROS) {
            const spent = await outOfCompute(store, organizationId, 'openrouter');
            throw capacityFailure(spent) ?? spent;
          }
        }
        const failure = classifyTurnError(turnError, profile.provider);
        // Provider limits and policy rejections are authoritative; anything else
        // in a remote world may be the sandbox's fault: first a full disk (which
        // also stops a harness from starting at all — pramana#3's exit 127), then
        // what its metrics show.
        const sandboxSuspect = failure instanceof ApplicationFailure && ['agent-error', 'agent-infra'].includes(failure.type ?? '');
        // Both read the sandbox; a frozen one answers neither quickly, so ask at once.
        const diagnosing = sandboxSuspect && world.diagnose ? world.diagnose({ since: attemptStarted }).catch(() => undefined) : undefined;
        if (sandboxSuspect && (remoteWorld || isDiskFullMessage(failure.message))) {
          stopDiskWatch?.();
          const check = remoteWorld ? await measureWorldDisk(world, args.taskId, 20_000) : undefined;
          if (isDiskFullMessage(turnError instanceof Error ? turnError.message : String(turnError)) || diskWasFull(check)) {
            (await store.kvSet(`disk-full:${args.taskId}`, String(Date.now())).catch(() => undefined));
            if (remoteWorld) await noteWorldUsage(world.handle, args.taskId, { outOfDisk: true }).catch(() => undefined);
            const detail = turnError instanceof Error ? turnError.message : String(turnError);
            const cause = turnError instanceof Error ? turnError : undefined;
            // The disk it needs, without a person (outgrewDisk): grown in place,
            // the turn retries and resumes its session; else it moves at a park.
            const grew = remoteWorld ? await outgrewDisk(world, args.taskId, organizationId, check)
              .catch((error) => ({ failed: error instanceof Error ? error.message : String(error) })) : undefined;
            if (grew && 'growth' in grew && grew.growth.kind === 'in-place') {
              (await store.kvDelete(`disk-full:${args.taskId}`).catch(() => undefined));
              if (turnSessionKey) (await store.kvSet(`${turnSessionKey}:interruption`, JSON.stringify({
                summary: `the disk was full, and ${BRAND} grew it to ${grew.growth.diskGb} GB in place; every file is where it was` })));
              throw ApplicationFailure.create({ type: 'agent-infra', nonRetryable: false, cause, message: `${grew.line}.` });
            }
            if (grew && 'growth' in grew && grew.growth.kind === 'move') {
              (await store.kvDelete(`disk-full:${args.taskId}`).catch(() => undefined));
              throw ApplicationFailure.create({ type: 'world-disk-outgrown', nonRetryable: true, cause, message: grew.line! });
            }
            const maxDiskGb = remoteWorld ? await knownMaxDiskGb(organizationId, args.worldHandle.kind) : undefined;
            throw ApplicationFailure.create({ type: 'world-disk-full', nonRetryable: true, cause,
              message: outOfDiskMessage({ disk: check?.disk, maxDiskGb, taskId: args.taskId, detail,
                ...(grew && 'growth' in grew && grew.growth.kind === 'ask'
                  ? { neededGb: grew.growth.neededGb, mostGb: grew.growth.maxGb, ...(grew.line ? { refused: grew.line } : {}) } : {}) }) });
          }
        }
        if (!diagnosing) {
          const outage = providerOutageReason(failure);
          const trace = providerTraceOf(turnError);
          await recordModelFailure(failure, trace);
          if (outage !== undefined) await rememberStopped('provider', outage, trace);
          // A person's Retry continues this session, told why it stopped.
          if (failure instanceof ApplicationFailure && failure.type === 'agent-stalled') await rememberStopped('no-progress', failure.message, trace);
          throw failure;
        }
        const diagnosis = await diagnosing;
        if (diagnosis && turnSessionKey) (await store.kvSet(`${turnSessionKey}:interruption`, JSON.stringify(diagnosis)));
        // Out of memory: the project learns it, and an Auto-sized task asks for
        // the next size up, which it moves to at its next park (auto-size.ts).
        if (diagnosis?.memoryExhausted && remoteWorld) {
          await noteWorldUsage(world.handle, args.taskId, { outOfMemory: true }).catch(() => undefined);
          await outgrewMemory(world.handle, args.taskId, false).catch(() => undefined);
        }
        const diagnosed = classifyTurnError(turnError, profile.provider, { diagnosis });
        const outage = providerOutageReason(diagnosed);
        await recordModelFailure(diagnosed, providerTraceOf(turnError));
        if (outage !== undefined) await rememberStopped('provider', outage, providerTraceOf(turnError));
        throw diagnosed;
      } finally {
        turnDrain.dispose();
        stopDiskWatch?.();
        stopComputeWatch?.();
        // The proxy token dies with the turn (wiki features/model-gateways).
        if (gatewayToken) await revokeGatewayToken(store, gatewayToken).catch(() => undefined);
        try {
          if (usageAdmissionId && !usageAdmissionFinished) {
            if (providerInvoked || result) await finishUsage(false);
            else await store.finishUsageAdmission(usageAdmissionId, false);
          }
        } finally {
          try { await releaseSlot(); }
          finally {
            releaseConfirm();
            try { await mcpCleanup?.(); }
            finally {
              // A world that cannot be reached now drops its keys with the world.
              try { if (turnKeys) await removeTurnKeys(turnKeys).catch((e) => console.warn(`[vault] turn key files not removed: ${e instanceof Error ? e.message : e}`)); }
              finally { await publishLegacyAgentState(undefined); }
            }
          }
        }
      }
      if (token) (await deps.tokens?.revoke(token));
      // Persist the session id so other tasks can resume from this one (§10.5), plus
      // which config home + provider minted it — provider sessions are home-bound, so
      // the CLI resume-command needs the right CONFIG_DIR/CODEX_HOME (§2.5, #2/#3).
      if (result.session) {
        (await store.kvSet(`session:${conversationTaskId}:${speaker}`, result.session));
        (await store.kvSet(
          `sessionmeta:${conversationTaskId}:${speaker}`,
          JSON.stringify({
            home: resolvedAuth?.configHome ?? '',
            provider: profile.provider,
            ...(profile.model ? { model: profile.model } : {}),
            ...(profile.effort ? { effort: profile.effort } : {}),
          }),
        ));
      }

      // What this Do session is now, for the next turn's long-running choice
      // (kept for every task, so one switched on later already knows), and
      // the task's running model spend for the context meter.
      if (keepsNotes(args.role)) {
        (await recordMeter(store, { taskId: conversationTaskId, speaker, ...(result.session ? { session: result.session } : {}),
          ...(previousMeter ? { previous: previousMeter } : {}), ...(result.context ? { context: result.context } : {}),
          ...(schedulingAccount ? { login: schedulingAccount } : {}),
          turnStartedAt, now: Date.now(), renewed: !!longRunningPlan?.reason || renewedOnRefusal }).catch(() => undefined));
        if (result.usage) {
          const usage = result.usage;
          (await import('../scheduling/costs.js').then(({ usageCostUsd }) => addCost(store, args.taskId, usageCostUsd(usage, profile.model))).catch(() => undefined));
        }
      }

      // Where this turn left the session and the code, for a fork at its reply
      // ("Fork from here"). Best effort: without it the fork finds the turn by
      // its reply's own record, and says which files it starts from.
      if (result.finalActivity) {
        const home = resolvedAuth?.configHome;
        const point = result.session ? currentSessionPoint(profile.provider, result.session, home, result.finalActivity.id) : undefined;
        const commits = computerless ? undefined : await timed('turn.commits', () => turnCommits(world)).catch(() => undefined);
        await saveTurnEnd(store, conversationTaskId, speaker, result.finalActivity.turnId, { provider: profile.provider,
          ...(profile.model ? { model: profile.model } : {}), ...(profile.effort ? { effort: profile.effort } : {}),
          ...(result.session ? { session: result.session } : {}), ...(home ? { home } : {}), ...(point ? { point } : {}),
          ...(commits ? { commits } : {}), endedAt: Date.now() })
          .catch((error) => console.warn(`[karmax] could not keep where ${args.taskId}'s turn ended:`, error instanceof Error ? error.message : error));
      }

      // A branch the agent added with `create_branch` exists on disk now, but the
      // DURABLE handle is what merge, the PR stage and check-in re-open the world
      // from — so persist it here as well as returning it for the workflow to
      // adopt. Recorded before the turn result is consumed, so a checkout can
      // never be live on disk yet invisible to the stages that must land it.
      if (result.worldHandle?.repos?.length) {
        try {
          // Only the checkouts this turn added: the rest of the list may have
          // changed since the turn opened its world (a repository enrolled or
          // retired by another process), and the stored list is the true one.
          const had = new Set(worldRepos(args.worldHandle).map((repo) => repo.name));
          const added = result.worldHandle.repos.filter((repo) => !had.has(repo.name));
          (await store.updateWorldCheckouts(args.worldHandle, (repos) =>
            [...repos, ...added.filter((repo) => !repos.some((kept) => kept.name === repo.name))]));
          (await record(args.taskId, 'world.checkout_added', {
            checkouts: result.worldHandle.repos.map((repo) => ({ name: repo.name, branch: repo.branch, base: repo.base })),
          }));
        } catch (error) {
          // A stale generation means this turn's world was already replaced; the
          // branch belongs to a world nobody will merge, so say so rather than
          // failing a turn whose actual work succeeded.
          (await record(args.taskId, 'world.checkout_orphaned', { error: error instanceof Error ? error.message : String(error) }));
        }
      }

      if (result.skills?.length) {
        for (const s of result.skills) (await record(args.taskId, 'skill.saved', { name: s.name }));
      }
      // Adapters can also return review info directly without invoking the tool.
      if (deps.objects) await preserveReviewArtifacts(store, deps.objects, world, args.taskId, result.reviewInfo, true);
      // Each create_review_info call recorded its own changes: what is left unrecorded is from before records, seen by everyone.
      await recordArtifactChanges(store, args.taskId, result.reviewInfo);
      // The site may have rotated a saved session's cookies during the turn.
      await settleSessions(args.taskId, browserOutlivesTurns(world.handle.kind) ? world : undefined, false);
      if (result.subTaskResponses?.length) {
        const { kept, refused } = await ownSubTaskResponses(store, args.taskId, result.subTaskResponses);
        result.subTaskResponses = kept;
        if (refused.length) (await record(args.taskId, 'subtask.response_refused', { childTaskIds: refused }));
        // The workflow pushes a comment to its child as a follow-up once this
        // result returns. Journal it for the child now so a running child's
        // follow-up gate asks at its next poll, not at the backstop (#396 review item 8).
        const commented = (result.subTaskResponses ?? []).filter((response) => response.action === 'comment' && response.text);
        const children = commented.some((response) => !response.childTaskId) ? (await store.childTasks(args.taskId))
          .filter((child) => !['done', 'cancelled', 'failed'].includes(child.lastView?.status ?? '')).map((child) => child.id) : [];
        for (const childTaskId of new Set(commented.flatMap((response) => response.childTaskId ? [response.childTaskId] : children)))
          (await record(childTaskId, 'subtask.parent-response', { parentTaskId: args.taskId }));
      }
      (await record(args.taskId, 'turn.result', {
        completed: result.completed,
        providerCompleted: result.providerCompleted,
        providerTermination: result.providerTermination,
        subTasks: result.subTasks?.length ?? 0,
        hasReview: !!result.reviewInfo,
        // How a turn with no text handed over, so silent turns can be counted (#1114).
        ...(result.openPrRequested ? { openPr: true } : {}),
        ...(result.wait ? { paused: true } : {}),
        ...(result.proseAsk ? { proseAsk: result.proseAsk } : {}),
        ...(result.raise ? { raised: true } : {}),
        output: result.output.slice(0, 2000),
      }));
      return result;
      }, undefined, timingSignal));
      } catch (error) {
        if (timingSignal?.aborted) throw timingSignal.reason instanceof Error ? timingSignal.reason : error;
        const failure = resultCheckpointed ? ApplicationFailure.create({ type: 'agent-infra', nonRetryable: false,
          message: error instanceof Error ? error.message : String(error), cause: error instanceof Error ? error : undefined })
          : error instanceof ApplicationFailure ? error : classifyTurnError(error);
        // What kind of failure this was, for the attempt that resumes it (wiki features/metrics § Restarts).
        await recordAttemptFailure(store, timingTurnId, failure);
        throw failure;
      } finally {
        if (keepAlive) clearInterval(keepAlive);
        if (computeHoldId) (await store.closeComputeHold(computeHoldId).catch(() => undefined));
      }
    },

    /** Auto-derive the changed-files summary so Review always shows what changed
     *  (§5.5). Diffs are intentionally NOT computed — they were removed from the
     *  review packet; reviewers use the changed-files list + the in-world terminal.
     *  `landed`: per checkout, the head its latest pull request landed at (several
     *  branches): work up to it is no longer the task's to show, however it landed
     *  (a squash leaves no ancestry) and whether or not this world fetched it. */
    async buildReview(handle: WorldHandle, base: string, landed?: Record<string, string>): Promise<ChangedFilesReview> {
      const world = await openWorld(handle);
      const repos = worldRepos(handle);
      // One computation for every view: the list, its count and the summary.
      // tavya's own files (.karmax-injection) are never the task's work.
      const reviewed = (files: string[], summarize: (count: number, shown?: number) => string): ChangedFilesReview => {
        const own = withoutPlatformPaths(files);
        const { changedFiles, truncated } = reviewFiles(own);
        return { summary: summarize(own.length, truncated ? changedFiles.length : undefined), changedFiles, changedFileCount: own.length };
      };
      if (!repos.length) {
        const placed = placedByTavya(world.handle.meta);
        const review = reviewed((await world.listFiles()).filter((file) => !placed(file)).map((file) => `${file} (new)`), workspaceReviewSummary);
        (await record(handleTaskId(handle), 'review.built', { files: review.changedFileCount }));
        return review;
      }
      const roots = repos;
      const developmentRepos = repos.filter((repo) => repo.role !== 'project-wiki');
      const changedFiles: string[] = [];
      for (const repo of roots) {
        const repoBase = 'base' in repo ? repo.base : base;
        // Diff from the FORK POINT, not the base branch's current tip. `base` is a
        // live ref: while this world is open, other tasks merge into it, and a
        // two-dot `git diff <base>` would report their files as this task's work
        // (they feed the confirmer's review packet, so a reviewer would be shown —
        // and asked to approve — changes the task never made). The merge-base is
        // resolved to a commit so the comparison still includes the worktree, which
        // `<base>...HEAD` would drop along with every uncommitted change. The fork
        // point is taken against every ref standing for the base: the local branch
        // stays where the world was provisioned, so work that already landed (an
        // earlier pull request from this branch, merged back in) would be listed
        // again for approval (pramana#137).
        const landedHead = landed?.[repo.name];
        const landedRefs = landedHead && /^[0-9a-f]{40,64}$/i.test(landedHead)
          && (await world.exec('git', ['cat-file', '-e', `${landedHead}^{commit}`], { cwd: repo.root })).code === 0 ? [landedHead] : [];
        const forkPoint = await world.exec('git', ['merge-base', 'HEAD', ...(await prBaseRefs(world, repo, repoBase)), ...landedRefs], { cwd: repo.root });
        const since = forkPoint.code === 0 && forkPoint.stdout.trim() ? forkPoint.stdout.trim() : repoBase;
        // NUL-separated output is never C-quoted, whatever the world's Git config
        // (non-ASCII, quotes and newlines in names survive verbatim; WD-27).
        const tracked = await world.exec('git', ['diff', '-z', '--name-only', since], { cwd: repo.root });
        const untracked = await world.exec('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: repo.root });
        // A companion wiki must not make the sole development checkout appear
        // artificially nested. Keep a stable prefix for wiki changes, while
        // genuine multi-development-repo worlds retain repository prefixes.
        const prefix = 'role' in repo && repo.role === 'project-wiki'
          ? `${repo.name}/`
          : developmentRepos.length > 1
            ? `${repo.name}/`
            : '';
        changedFiles.push(
          ...tracked.stdout.split('\0').filter(Boolean).map((file) => `${prefix}${file}`),
          ...untracked.stdout.split('\0').filter(Boolean).map((file) => `${prefix}${file} (new)`),
        );
      }
      const review = reviewed(changedFiles, gitDerivedReviewSummary);
      (await record(handleTaskId(handle), 'review.built', { files: review.changedFileCount }));
      return review;
    },

    /** Readiness check for the explicit Open PR transition. The Do agent owns
     * commit-vs-ignore judgment; machinery refuses unresolved/uncommitted state
     * and may add the narrow, content-neutral ancestry repair described below. */
    async checkProposal(handle: WorldHandle): Promise<{
      ready: boolean;
      dirty?: string;
      conflict?: string;
      note?: string;
    }> {
      const world = await openWorld(handle);
      const dirty: string[] = [];
      const conflicts: string[] = [];
      for (const repo of worldRepos(world.handle)) {
        const unresolved = await world.exec('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U'], { cwd: repo.root });
        if (unresolved.stdout.trim()) {
          conflicts.push(...unresolved.stdout.trim().split('\n').filter(Boolean).map((file) => `${repo.name}/${file}`));
        }
        const status = await world.exec('git', ['-c', 'core.quotePath=false', 'status', '--porcelain'], { cwd: repo.root });
        if (status.code !== 0) {
          return { ready: false, note: `could not inspect checkout "${repo.name}": ${status.stderr || status.stdout || 'git status failed'}` };
        }
        dirty.push(...status.stdout.split('\n').filter(Boolean).map((line) => `${repo.name}/${line.slice(3).trim()}`));
      }
      if (conflicts.length) {
        return { ready: false, conflict: [...new Set(conflicts)].join('\n'), note: 'the proposal has unresolved merge conflicts' };
      }
      if (dirty.length) {
        return { ready: false, dirty: [...new Set(dirty)].join('\n'), note: 'the proposal has uncommitted changes' };
      }
      // Publication's immutable baseSha check used to be the first place a
      // reset/reparented recovery branch was discovered. Check at the explicit
      // Do → PR boundary instead. The helper repairs only the safe target-based,
      // content-neutral case and otherwise fails closed with local Git guidance.
      const liveTarget = (await store.getTask(handleTaskId(handle)))?.lastView?.targetBranch
        ?? world.handle.target ?? handle.target ?? world.handle.base;
      const ancestry = await ensureTaskBranchAncestry(world, liveTarget);
      if (ancestry.repaired.length) {
        for (const repair of ancestry.repaired) (await record(handleTaskId(handle), 'branch.ancestry-repaired', repair));
      }
      if (Object.keys(ancestry.errors).length) {
        return {
          ready: false,
          conflict: Object.entries(ancestry.errors).map(([repo, detail]) => `${repo}: ${detail}`).join('\n'),
          note: 'the proposal lost its recorded task-branch ancestry',
        };
      }
      return { ready: true };
    },

    async finalizeMergeActivity(handle: WorldHandle, target: string): Promise<MergeResult> {
      const world = await openWorld(handle);
      // Merge commits carry the world's profile identity too (wiki plans/PLAN-git-config
      // §4A) — they land on the target, where worktree-scoped config doesn't reach.
      let identity;
      const profileName = handle.meta?.gitProfile;
      if (typeof profileName === 'string' && profileName) {
        try {
          const binding = (await gitBindingFromHandle(handle, handleTaskId(handle)));
          identity = binding.profile ? (await binding.profiles.identity(binding.profile, { taskId: handleTaskId(handle) })) : undefined;
        } catch {
          identity = undefined; // fall back to ensureIdentity inside finalizeMerge
        }
      }
      // A local world whose checkouts were all enrolled from their origin
      // while it ran (it began without repositories) has no host repository
      // to merge in: it lands through the broker, as a cloud world does.
      const enrolledOnly = worldRepos(world.handle).length > 0
        && worldRepos(world.handle).every((repo) => !path.isAbsolute(repo.repo) && repo.sourceAuthority === 'origin');
      const result = isRemote(handle.kind) || enrolledOnly
        ? await brokerFinalizeMerge(world, target, identity, (await brokerAuthFor(handle, handleTaskId(handle))))
        : await finalizeMerge(world, target, identity);
      (await record(handleTaskId(handle), 'merge.result', { merged: result.merged, sha: result.sha, conflict: result.conflict, dirty: result.dirty }));
      if (result.merged) {
        // Each repository that landed something: its target's tip now is the merge commit.
        const repos = worldRepos(world.handle);
        const landed = repos.filter((repo) => repos.length === 1 ? result.landedFiles.length > 0
          : result.landedFiles.some((file) => file.startsWith(`${repo.name}/`)));
        await recordLandings(handle, landed.map((repo) => ({ repository: repo.name, branch: worldRepoTarget(repo, target) })),
          !(isRemote(handle.kind) || enrolledOnly));
      }
      return result;
    },

    async runScript(args: { taskId: string; worldHandle: WorldHandle; command: string }): Promise<{ code: number; output: string }> {
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct invocation */ }
      const pulse = setInterval(() => { try { context?.heartbeat(); } catch { /* completion */ } }, 10_000);
      try {
        const world = await openWorld(args.worldHandle, args.taskId);
        (await record(args.taskId, 'script.start', { command: args.command }));
        const r = await world.exec('bash', ['-lc', args.command], { timeoutMs: 30 * 60_000 });
        const output = scriptOutput(`${r.stdout}${r.stderr}`);
        (await record(args.taskId, 'script.done', { code: r.code, output: output.slice(0, 4000) }));
        return { code: r.code, output };
      } finally { clearInterval(pulse); }
    },

    async runWorkflowChecks(args: { taskId: string; worldHandle: WorldHandle }): Promise<{ passed: boolean; detail?: string }> {
      const world = await openWorld(args.worldHandle, args.taskId);
      const hasPkg = (await world.exec('bash', ['-lc', 'test -f package.json && echo yes || echo no'])).stdout.includes('yes');
      if (!hasPkg) {
        (await record(args.taskId, 'checks.skip', { reason: 'no package.json' }));
        return { passed: true, detail: 'no test suite found' };
      }
      const r = await world.exec('bash', ['-lc', 'set -o pipefail; npm test --silent 2>&1 | tail -40'], { timeoutMs: 10 * 60_000 });
      (await record(args.taskId, 'checks.done', { code: r.code }));
      if (r.code !== 0) return { passed: false, detail: r.stdout.slice(-600) };

      // Compare this organization's running tasks against the current bundle.
      // Shared coordinator histories belong to the installation release gate.
      // Pre-existing incompatibilities are reported but do not make unrelated edits
      // impossible; any history that regresses from baseline-pass to candidate-fail
      // blocks the merge.
      if (!deps.client) return { passed: false, detail: 'tests passed, but replay compatibility could not run: no Temporal client' };

      // INTENDED: the replay gate applies only to a repo that actually carries a
      // karmax workflow bundle. `propose_workflow_edit` also targets external
      // workflow *package* repos, which declare their own entrypoint and have no
      // `src/workflows/index.ts` — blocking those for a "missing bundle" made the
      // package flow unusable. Probe INSIDE the world so the answer is identical
      // on a remote sandbox, where the host cannot see the world's files at all.
      const bundleRel = path.posix.join('src', 'workflows', 'index.ts');
      const hasBundle = (await world.exec('bash', ['-lc', `test -f ${bundleRel} && echo yes || echo no`])).stdout.includes('yes');
      if (!hasBundle) {
        (await record(args.taskId, 'checks.replay', { skipped: 'repo carries no karmax workflow bundle' }));
        return { passed: true, detail: 'tests passed; replay gate does not apply (this repo carries no karmax workflow bundle)' };
      }

      // The Temporal replay bundler needs a real HOST filesystem tree. A remote
      // world's `root` is a path inside the provider sandbox, so `fs` on it always
      // missed and every hosted workflow edit failed the gate with a misleading
      // "bundle is missing". Mirror the candidate sources out in ONE exec (a
      // per-file download over the provider API is hundreds of round-trips) and
      // borrow the running install's node_modules for module resolution.
      let mirror: string | undefined;
      let candidatePath = path.join(args.worldHandle.root, 'src', 'workflows', 'index.ts');
      if (isRemote(args.worldHandle.kind)) {
        mirror = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-replay-'));
        const packed = await world.exec('bash', ['-lc', 'tar czf - src package.json | base64 -w0'], { timeoutMs: 5 * 60_000 });
        if (packed.code !== 0) {
          fs.rmSync(mirror, { recursive: true, force: true });
          return { passed: false, detail: `tests passed, but the candidate sources could not be read from the remote world: ${(packed.stderr || packed.stdout).slice(-400)}` };
        }
        fs.writeFileSync(path.join(mirror, 'src.tgz'), Buffer.from(packed.stdout.trim(), 'base64'));
        try {
          await pexec('tar', ['xzf', 'src.tgz'], { cwd: mirror });
        } catch (e) {
          fs.rmSync(mirror, { recursive: true, force: true });
          return { passed: false, detail: `tests passed, but the candidate sources could not be unpacked: ${(e instanceof Error ? e.message : String(e)).slice(-400)}` };
        }
        // Symlink rather than install: the candidate is a karmax checkout, so the
        // running install's dependencies are exactly the ones its imports resolve to.
        fs.symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), path.join(mirror, 'node_modules'));
        candidatePath = path.join(mirror, 'src', 'workflows', 'index.ts');
      }
      try {
        if (!fs.existsSync(candidatePath)) return { passed: false, detail: `tests passed, but candidate workflow bundle is missing: ${candidatePath}` };
        const snapshot = await snapshotReplayHistories(store, deps.client, args.taskId);
        try {
          const { Worker } = await import('@temporalio/worker');
          const replay = async (workflowBundle: WorkflowBundle) => {
            const failures = new Map<string, string>();
            for await (const result of Worker.runReplayHistories({ workflowBundle }, snapshot.histories())) {
              if (result.error) failures.set(result.workflowId, result.error.message);
            }
            return failures;
          };
          const baselineBundle = deps.workflowBundle?.() ?? await buildVersionedBundle([]);
          const baselineFailures = await replay(baselineBundle);
          const candidateFailures = await replay(await buildVersionedBundle([], { workflowsPath: candidatePath, cache: !mirror }));
          const regressions = [...candidateFailures.entries()].filter(([id]) => !baselineFailures.has(id));
          const fixed = [...baselineFailures.keys()].filter((id) => !candidateFailures.has(id));
          const existing = [...candidateFailures.keys()].filter((id) => baselineFailures.has(id));
          (await record(args.taskId, 'checks.replay', {
            histories: snapshot.count,
            regressions: regressions.map(([id]) => id),
            preExisting: existing,
            fixed,
          }));
          if (regressions.length) {
            const detail = regressions.map(([id, error]) => `${id}: ${error}`).join('\n');
            return { passed: false, detail: `tests passed; replay REGRESSED ${regressions.length}/${snapshot.count} active histories:\n${detail}`.slice(-4000) };
          }
          return {
            passed: true,
            detail: `tests + replay passed (${snapshot.count} active histories; ${existing.length} pre-existing incompatibilities${fixed.length ? `; ${fixed.length} repaired` : ''})`,
          };
        } finally { snapshot.release(); }
      } catch (e) {
        return { passed: false, detail: `tests passed, but replay compatibility failed to run: ${e instanceof Error ? e.message : String(e)}` };
      } finally {
        if (mirror) fs.rmSync(mirror, { recursive: true, force: true });
      }
    },

    /**
     * Head commit of every checkout in the world, keyed by checkout name.
     *
     * Review approval for a multi-PR task is bound to `(checkout, head sha)`,
     * so the gate needs the heads to tell an approval that
     * still stands from one the Do agent has since invalidated. A branch whose
     * head cannot be read is simply absent, which the domain helpers treat as
     * unapproved — the gate fails closed rather than passing by omission.
     */
    async checkoutHeads(handle: WorldHandle): Promise<Record<string, string>> {
      const world = await openWorld(handle);
      const heads: Record<string, string> = {};
      for (const repo of worldRepos(world.handle)) {
        const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: repo.root }).catch(() => undefined);
        if (head?.code === 0 && head.stdout.trim()) heads[repo.name] = head.stdout.trim();
      }
      return heads;
    },

    /**
     * Every checkout's head, or nothing if any has uncommitted or untracked
     * work (or cannot be read): the proposal as it stands, comparable with the
     * one Review showed. Read-only.
     */
    async cleanCheckoutHeads(handle: WorldHandle): Promise<Record<string, string> | undefined> {
      const world = await openWorld(handle);
      const heads: Record<string, string> = {};
      for (const repo of worldRepos(world.handle)) {
        const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: repo.root });
        const status = await world.exec('git', ['status', '--porcelain'], { cwd: repo.root });
        if (head.code !== 0 || !head.stdout.trim() || status.code !== 0 || status.stdout.trim()) return undefined;
        heads[repo.name] = head.stdout.trim();
      }
      return heads;
    },

    /**
     * Can this checkout's pull request open now (`open_pr` with `branch`, SPEC
     * §11.1)? `handle` is the running turn's: a branch added this turn is not in
     * the durable handle yet. Refusals say what to do instead. `current`: the
     * branch must already contain its target, because work it builds on (an
     * earlier pull request from it, or the branch it is stacked on) has landed
     * there and must not be proposed again.
     */
    async checkShipment(handle: WorldHandle, args: { checkout: string; target: string; current?: boolean; stackedOn?: string }): Promise<
      { ok: true; checkout: WorldRepo; head: string; target: string } | { ok: false; empty?: boolean; reason: string }> {
      const repos = worldRepos(handle);
      const repo = repos.find((candidate) => candidate.name === args.checkout)
        ?? repos.find((candidate) => candidate.branch === args.checkout);
      if (!repo) return { ok: false, reason: `this task has no branch named "${args.checkout}"; its branches are ${repos.map((candidate) => `"${candidate.name}"`).join(', ')}` };
      const world = await openWorld(handle);
      const status = await world.exec('git', ['-c', 'core.quotePath=false', 'status', '--porcelain'], { cwd: repo.root });
      if (status.code !== 0) return { ok: false, reason: `could not inspect "${repo.name}": ${status.stderr || status.stdout}` };
      if (status.stdout.trim()) return { ok: false, reason: `"${repo.name}" has uncommitted changes: commit what should land and ignore or remove what should not, then open its pull request again.\n${status.stdout.trim()}` };
      const target = worldRepoTarget(repo, args.target);
      const ahead = await commitsAheadOfPrBase(world, repo, target);
      if (ahead.code !== 0) return { ok: false, reason: `could not compare "${repo.name}" with ${target}: ${ahead.stderr || ahead.stdout}` };
      if (Number(ahead.stdout.trim()) === 0) return { ok: false, empty: true, reason: `"${repo.name}" has no commits to propose beyond ${target}` };
      const sibling = repos.find((candidate) => candidate !== repo && candidate.branch === repo.base);
      if (sibling && sibling.name !== args.stackedOn) return { ok: false, reason: `"${repo.name}" builds on "${sibling.name}", which has not landed: open "${sibling.name}"'s pull request first; once it has landed, bring "${repo.name}" up to date with ${target} and open it.` };
      if (args.current || sibling) {
        const refs = [`refs/heads/${target}`, `refs/remotes/origin/${target}`];
        const listed = await world.exec('git', ['for-each-ref', '--format=%(refname)', ...refs], { cwd: repo.root });
        for (const ref of listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean)) {
          const contained = await world.exec('git', ['merge-base', '--is-ancestor', ref, 'HEAD'], { cwd: repo.root });
          if (contained.code !== 0) return { ok: false, reason: `bring "${repo.name}" up to date with ${target} first (refresh_upstream, then merge or rebase), so its pull request shows only its own new work.` };
        }
      }
      const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: repo.root });
      if (head.code !== 0 || !head.stdout.trim()) return { ok: false, reason: `could not read the head of "${repo.name}": ${head.stderr || head.stdout}` };
      return { ok: true, checkout: repo, head: head.stdout.trim(), target };
    },

    /**
     * Put a pull request's snapshot in place in its task's world (SPEC §11.1):
     * a worktree of the checkout's repository on the pull request's own branch
     * (`tavya/<sub-task>`) at `head` — created the first time, moved to the new
     * head when the agent opens the pull request again. Returns the view handle
     * the sub-task lands it through.
     */
    async openPullRequest(handle: WorldHandle, args: { checkout: WorldRepo; head: string; childTaskId: string; target: string }): Promise<WorldHandle> {
      const world = await openWorld(handle);
      const view = pullRequestHandle(world.handle, args.checkout, args.childTaskId, args.target);
      const repo = worldRepos(view)[0]!;
      const exists = (await world.exec('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repo.root }).catch(() => undefined))?.code === 0;
      if (exists) await commitInto(world, repo.root, args.head, args.checkout.root);
      const moved = exists
        ? await placePullRequest(world, repo, args.head)
        : await world.exec('git', ['worktree', 'add', '-q', '-B', repo.branch, repo.root, args.head], { cwd: args.checkout.root });
      if (moved.code !== 0) throw new Error(`could not put the pull request of "${args.checkout.name}" in place: ${moved.stderr || moved.stdout}`);
      (await record(handle.id, 'pull-request.snapshot', { checkout: args.checkout.name, childTaskId: args.childTaskId, branch: repo.branch, head: args.head }));
      return view;
    },

    /** Move a pull request's worktree (and branch) to `head`, the commit its
     * task's agent opened it at again. Only before its Review: what is reviewed
     * is exactly what lands. */
    async movePullRequest(view: WorldHandle, head: string): Promise<void> {
      const world = await openWorld(view);
      const repo = worldRepos(world.handle)[0];
      if (!repo) throw new Error('this pull request has no worktree');
      const full = await openWorld({ ...view, meta: { ...view.meta, pullRequest: undefined } });
      const source = worldRepos(full.handle).find((candidate) => candidate.name === repo.name && candidate.root !== repo.root);
      await commitInto(world, repo.root, head, source?.root);
      const moved = await placePullRequest(world, repo, head);
      if (moved.code !== 0) throw new Error(`could not move the pull request to ${head}: ${moved.stderr || moved.stdout}`);
      (await record(view.id, 'pull-request.snapshot', { checkout: repo.name, childTaskId: view.meta?.pullRequest, branch: repo.branch, head }));
    },

    /** The checkouts with something to propose — uncommitted changes, or
     * commits beyond their target — and their heads (SPEC §11.1: what a task
     * with several branches proposes itself when its agent finishes). */
    async checkoutsWithWork(handle: WorldHandle, target: string): Promise<Array<{ name: string; head?: string }>> {
      const world = await openWorld(handle);
      const out: Array<{ name: string; head?: string }> = [];
      for (const repo of worldRepos(world.handle)) {
        const status = await world.exec('git', ['status', '--porcelain'], { cwd: repo.root });
        const ahead = await commitsAheadOfPrBase(world, repo, worldRepoTarget(repo, target));
        if (status.code === 0 && !status.stdout.trim() && ahead.code === 0 && Number(ahead.stdout.trim()) === 0) continue;
        const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: repo.root });
        out.push({ name: repo.name, ...(head.code === 0 && head.stdout.trim() ? { head: head.stdout.trim() } : {}) });
      }
      return out;
    },

    /** Remove a settled pull request's worktree from its task's world. Its
     * branch stays; the world goes on (it is the task's). Git runs in a checkout
     * of the same repository: the world root is no repository. A failure is
     * recorded, never silent: a leftover worktree takes the task's disk. */
    async closePullRequest(view: WorldHandle): Promise<{ removed: boolean }> {
      if (!isPullRequestView(view)) return { removed: false };
      const repo = worldRepos(view)[0];
      if (!repo) return { removed: false };
      const world = await openWorld({ ...view, meta: { ...view.meta, pullRequest: undefined } });
      const sibling = worldRepos(world.handle).find((candidate) => candidate.repo === repo.repo);
      const removed = sibling
        ? await world.exec('git', ['worktree', 'remove', '--force', repo.root], { cwd: sibling.root })
        : { code: 1, stdout: '', stderr: `no checkout of "${repo.name}" left in the world` };
      if (sibling) await world.exec('git', ['worktree', 'prune'], { cwd: sibling.root });
      if (removed.code !== 0 && (await world.exec('git', ['rev-parse', '--git-dir'], { cwd: repo.root }).catch(() => undefined))?.code === 0) {
        (await record(view.id, 'pull-request.cleanup-failed', { checkout: repo.name, childTaskId: view.meta?.pullRequest,
          root: repo.root, error: (removed.stderr || removed.stdout).slice(0, 500) }));
        return { removed: false };
      }
      return { removed: true };
    },

    /** The current world, including checkouts added during Do, determines whether
     * Git persistence is needed. A missing configured checkout is never treated
     * as a resource-only success. Checkpoint before releasing remote compute:
     * ordinary reports and reviewed resource revisions survive independently of
     * Git, without promoting any project resource head. */
    async checkpointResourceOnlyWork(handle: WorldHandle, configuredRepos: string[]): Promise<boolean> {
      const world = await openWorld(handle);
      if (worldRepos(world.handle).length) {
        // Began without repositories and gained one mid-task: its Git work is
        // committed and published as usual, and the files it made before stay
        // in a checkpoint (those outside the checkout are in nothing else).
        if (!configuredRepos.length && deps.checkpoints) {
          const checkpoint = await deps.checkpoints.checkpoint(world.handle);
          (await record(handle.id, 'checkpoint.created', { checkpointId: checkpoint.id,
            generation: checkpoint.generation, bytes: checkpoint.filesystemDelta?.bytes ?? 0 }));
        }
        return false;
      }
      // The task's own configuration named a repository its world lacks: a
      // provisioning failure, never resource-only output. A repository the
      // project gained after the task started is not the task's (it joins at
      // the agent's next turn, `adoptAttachedRepositories`), so the world it
      // has is the work and is saved.
      if (configuredRepos.length) throw new Error('configured repositories are missing from the task world');
      if (deps.checkpoints) {
        const checkpoint = await deps.checkpoints.checkpoint(world.handle);
        (await record(handle.id, 'checkpoint.created', { checkpointId: checkpoint.id,
          generation: checkpoint.generation, bytes: checkpoint.filesystemDelta?.bytes ?? 0 }));
      } else if (isRemote(world.handle.kind) || world.handle.meta?.releaseOnCompletion === true) {
        throw new Error('world checkpoints are required to preserve resource-only task output');
      }
      // Local worlds that are retained remain directly inspectable even when
      // the caller does not configure the optional checkpoint service.
      return true;
    },

    /** A repository attached to the project after this task's world was made
     * (by anyone: Settings → Git & GitHub, or the API) joins a world that has
     * no checkout yet, at the agent's next turn. The workflow learns the
     * world's checkouts here, never from its creation-time project snapshot.
     * Undefined while the world has none (nothing attached, or a repository
     * it cannot take: a failure is recorded and tried again next turn). */
    async adoptAttachedRepositories(handleInput: WorldHandle, taskId: string): Promise<AdoptedRepositories | undefined> {
      // A task without a computer has nowhere to check one out; it stays without.
      if (isComputerless(handleInput.kind)) return undefined;
      const projectId = (await store.getTask(taskId))?.projectId ?? String(handleInput.meta?.projectId ?? '');
      const development = (handle: WorldHandle) => worldRepos(handle).filter((repo) => repo.role !== 'project-wiki');
      const linked = projectId ? (await store.listProjectRepositories(projectId)) : [];
      let current = ((await store.currentWorld(taskId)) ?? handleInput) as WorldHandle;
      if ((await detachedCheckouts(current, taskId)).length) {
        try {
          await retireDetachedCheckouts(await openWorld(current, taskId), taskId);
        } catch (error) {
          (await record(taskId, 'world.warning', { warning: `could not retire a repository removed from this project: ${error instanceof Error ? error.message : String(error)}` }));
        }
        current = ((await store.currentWorld(taskId)) ?? current) as WorldHandle;
      }
      if (linked.some((attachment) => !development(current)
        .some((repo) => sameRepository(worldRepoSource(repo), attachment.repository.sshUrl)))) {
        try {
          await enrollLiveProjectRepositories(await openWorld(current, taskId), taskId);
        } catch (error) {
          (await record(taskId, 'world.warning', { warning: `could not add the repository attached to this project: ${error instanceof Error ? error.message : String(error)}` }));
        }
        current = ((await store.currentWorld(taskId)) ?? current) as WorldHandle;
      }
      const checkouts = development(current);
      if (!checkouts.length) return undefined;
      const project = (await store.effectiveProjectConfig(projectId));
      return {
        world: current,
        checkouts: checkouts.map((repo) => ({ name: repo.name, path: path.posix.relative(current.root, repo.root) || '.',
          branch: repo.branch, base: repo.base, source: worldRepoSource(repo) })),
        project: { repos: checkouts.map(worldRepoSource),
          ...(project.defaultBase ? { defaultBase: project.defaultBase } : {}),
          ...(project.defaultTarget ? { defaultTarget: project.defaultTarget } : {}),
          ...(project.remote ? { remote: project.remote } : {}),
          ...(project.openGithubPr !== undefined ? { openGithubPr: project.openGithubPr } : {}),
          ...(project.landingAuthority ? { landingAuthority: project.landingAuthority } : {}) },
      };
    },

    /** A task without repositories is finishing: its world is its work. Keep
     * a final checkpoint before the world is released, so Confirm never
     * discards what the agent made; it is kept as a finished task's saved
     * workspace, and Continue starts from it. A world that gained a checkout
     * meanwhile publishes its branch first (the checkpoint's committed layer).
     * `destroy: false` keeps a local world when nothing can checkpoint it. */
    async keepFinalWorkspace(handle: WorldHandle): Promise<KeptWorkspace> {
      // Nothing was made there: a task without a computer's work is its conversation.
      if (isComputerless(handle.kind)) return { destroy: true };
      const world = await openWorld(handle);
      if (!deps.checkpoints) {
        if (isRemote(world.handle.kind) || world.handle.meta?.releaseOnCompletion === true)
          throw new Error('world checkpoints are required to keep the work of a task without repositories');
        return { destroy: false };
      }
      if (isRemote(world.handle.kind) && worldRepos(world.handle).length) {
        const pushed = await publishTaskBranch(world, handleTaskId(handle), true);
        if (pushed.skipped.length) throw new Error(`could not persist branch for ${describePublishFailures(pushed)}`);
        (await record(handleTaskId(handle), 'push.branch', { branch: world.handle.branch, repos: pushed.pushed, reason: 'checkpoint' }));
      }
      const checkpoint = await deps.checkpoints.checkpoint(world.handle);
      (await record(handle.id, 'checkpoint.created', { checkpointId: checkpoint.id,
        generation: checkpoint.generation, bytes: checkpoint.filesystemDelta?.bytes ?? 0 }));
      return { destroy: true, checkpointId: checkpoint.id, files: checkpoint.filesystemDelta?.files ?? 0,
        keptDays: Math.round(STORAGE_POLICY.finishedTaskCheckpointMs / 86_400_000) };
    },

    async commitWork(handle: WorldHandle, message: string): Promise<{ committed: boolean; sha?: string }> {
      // No computer, no files: nothing to commit (before a sub-task, a fork…), and its world runs no git.
      if (isComputerless(handle.kind)) return { committed: true };
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct tests */ }
      // git walks every checkout: minutes in a world with a large data tree
      // (pramana#137). Heartbeats say it is alive, for callers that time it by them.
      const beat = () => { try { context?.heartbeat({ operation: 'commit-work' }); } catch { /* completion/cancellation */ } };
      beat();
      const pulse = setInterval(beat, 5_000);
      try {
        const world = await openWorld(handle);
        const repos = worldRepos(world.handle);
        const roots = repos.length ? repos.map((repo) => repo.root) : [world.handle.root];
        let committed = true;
        let sha: string | undefined;
        for (const root of roots) {
          context?.cancellationSignal.throwIfAborted();
          const add = await world.exec('git', ['add', '-A'], { cwd: root });
          const commit = add.code === 0 ? await world.exec('git', ['commit', '-q', '-m', message], { cwd: root }) : add;
          const head = await world.exec('git', ['rev-parse', 'HEAD'], { cwd: root });
          const nothing = /nothing to commit|no changes added/i.test(`${commit.stdout}${commit.stderr}`);
          committed &&= add.code === 0 && (commit.code === 0 || nothing) && head.code === 0;
          sha = head.stdout.trim() || sha;
        }
        (await record(handleTaskId(handle), 'work.committed', { committed, repos: roots.length }));
        return { committed, sha };
      } finally { clearInterval(pulse); }
    },

    /** Persist a cloud task branch before releasing its sandbox. Unlike the
     * best-effort post-merge push policy, this is the only durable copy of a
     * just-do world's result, so any skipped repository is a hard failure. */
    async publishTaskBranch(handle: WorldHandle): Promise<{ pushed: string[] }> {
      if (!isRemote(handle.kind)) return { pushed: [] };
      const world = await openWorld(handle);
      await enrollLiveProjectRepositories(world, handle.id);
      const ancestry = await ensureTaskBranchAncestry(world,
        (await store.getTask(handleTaskId(handle)))?.lastView?.targetBranch ?? world.handle.target ?? world.handle.base);
      if (Object.keys(ancestry.errors).length)
        throw new Error(`cloud task branch was not persisted for: ${Object.entries(ancestry.errors)
          .map(([repo, detail]) => `${repo}: ${detail}`).join('; ')}`);
      for (const repair of ancestry.repaired) (await record(handleTaskId(handle), 'branch.ancestry-repaired', repair));
      const result = await publishTaskBranch(world, handleTaskId(handle));
      if (!result.pushed.length || result.skipped.length) {
        throw new Error(`cloud task branch was not persisted${result.skipped.length ? ` for: ${describePublishFailures(result)}` : ' because it has no remote repository'}`);
      }
      (await record(handleTaskId(handle), 'push.branch', { branch: handle.branch, repos: result.pushed }));
      return { pushed: result.pushed };
    },

    async destroyWorld(handle: WorldHandle): Promise<void> {
      let runId: string | undefined;
      try { runId = activityContext.current().info.workflowExecution?.runId; } catch { /* direct tests */ }
      const destroy = async () => {
        const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
        const ownerRun = (await store.taskMetadata(handle.id))?.params._workflowRunId;
        // A restored sandbox can legitimately advance generation within the
        // same workflow run. Without that proof, a stale handle cannot authorize
        // destroying whichever replacement the resolver currently returns.
        if (ownerRun && runId && ownerRun !== runId) return;
        if ((current.kind !== handle.kind || (current.generation ?? 1) !== (handle.generation ?? 1))
          && !(await runOwnsTask(handle.id))) return;
        const owns = async () => {
          const latest = await store.currentWorld(handle.id);
          const latestRun = (await store.taskMetadata(handle.id))?.params._workflowRunId;
          return (!latest || latest.kind === current.kind && (latest.generation ?? 1) === (current.generation ?? 1))
            && latestRun === ownerRun;
        };
        const leaseId = typeof current.meta?.worldLeaseId === 'string' ? current.meta.worldLeaseId : undefined;
        const alreadyReleased = await store.worldState(handle.id) === 'released';
        // A failed artifact upload must propagate before best-effort teardown:
        // this world may hold the only remaining copy of a review attachment.
        if (!alreadyReleased && deps.objects
          && (await unsavedReviewArtifacts(store, handle.id, (await store.getTask(handle.id))?.lastView?.reviewInfo))) {
          const world = await worlds.open(current);
          if (!(await owns())) return;
          await preserveReviewArtifacts(store, deps.objects, world, handle.id,
            (await store.getTask(handle.id))?.lastView?.reviewInfo, true);
        }
        try {
          if (!(await owns()) || alreadyReleased) return;
          await endHandovers(handle.id);
          if ((await store.taskMetadata(handle.id))?.lastView?.status === 'cancelled')
            await deps.resources?.discardTaskCandidates(handle.id, 'system:task-cancel');
          if (!(await owns())) return;
          await deps.resources?.release(current);
          if (!(await owns())) return;
          const provider = worlds.get(current.kind);
          if (isRemote(current.kind) && provider.destroy && await store.worldState(handle.id) === 'parked') {
            // Never wake a parked world only to delete it: a VM would boot (a
            // Hetzner one as a new, billed server) and replay its hooks first.
            // Its sessions were settled as it parked, and nothing runs in it.
            await settleSessions(handle.id, undefined, true);
            if (!(await owns())) return;
            await provider.destroy(current);
          } else {
            const world = await worlds.open(current);
            if (!(await owns())) return;
            await settleSessions(handle.id, browserOutlivesTurns(current.kind) ? world : undefined, true);
            if (!(await owns())) return;
            // A remote sandbox takes its jobs with it; a host-side world must stop them.
            if (!isRemote(current.kind)) await stopJobs(world).catch(() => undefined);
            await world.destroy();
          }
          if (!(await owns())) return;
          await store.setWorldState(current, 'released');
          await record(handle.id, 'world.destroyed', {});
        } catch (error) {
          if (!(await owns())) return;
          // A transient provider failure remains visible, without rewriting a
          // replacement generation's state or retaining this run's capacity.
          const pending = await store.updateWorldMeta(current, { teardownPending: true });
          await store.setWorldState(pending, 'degraded');
          await record(handle.id, 'world.destroy_failed', { error: error instanceof Error ? error.message : String(error) });
        } finally {
          if (await owns()) {
            await destroyWorldServices(handle.id).catch(() => undefined);
            if (leaseId && await owns()) await deps.runners?.release(leaseId, current.kind);
          }
        }
      };
      await (worlds.withOperation ? worlds.withOperation(handle.id, destroy) : destroy());
    },

    /** Preserve a reversible task cancellation without retaining billable
     * compute where the provider can park. Draft/reset remains the operation
     * that deliberately discards this state. */
    async suspendWorldForRecovery(workflowHandle: WorldHandle): Promise<void> {
      let ctx: ReturnType<typeof activityContext.current> | undefined;
      try { ctx = activityContext.current(); } catch { /* direct tests */ }
      const handle = await ownWorld(workflowHandle);
      const valid = async () => {
        const current = await store.currentWorld(handle.id);
        const task = await store.taskMetadata(handle.id);
        return !!current && current.kind === handle.kind
          && (current.generation ?? 1) === (handle.generation ?? 1)
          && !['released', 'hibernated'].includes((await store.worldState(handle.id)) ?? '')
          && task?.lastView?.status === 'cancelled'
          && (!task.params._workflowRunId || !ctx
            || task.params._workflowRunId === ctx.info.workflowExecution?.runId);
      };
      try {
        if (!(await valid())) return;
        // Cancelled: the task has ended, and the sign-ins given to it with it.
        await endHandovers(handle.id);
        let current = (await store.currentWorld(handle.id)) as WorldHandle;
        // A parked VM is already what this makes of a world: parking pushed its
        // branch, took its checkpoint, released its capacity and stopped every
        // process. Waking it to suspend it again costs a machine (a Hetzner
        // server-hour) and, with the project's CPUs full, failed and left the
        // world marked ready, never parked or hibernated (pramana#60, #61, #75).
        if (worlds.get(current.kind).parkStopsProcesses && (await store.worldState(handle.id)) === 'parked') {
          (await record(current.id, 'world.suspended', { provider: current.kind, parkable: true, alreadyParked: true }));
          return;
        }
        // Capacity admission cannot hold the transition lock: an existing
        // accessor may need that lock to release the capacity we are awaiting.
        // A remote world is opened even without repositories: a paused E2B
        // sandbox keeps its processes, so its jobs must be stopped first.
        const remote = isRemote(current.kind) ? await openWorld(current, current.id) : undefined;
        const suspend = async () => {
          if (!(await valid())) return;
          current = (await store.currentWorld(handle.id)) as WorldHandle;
          const idle = async () => {
            if (await worlds.hasActiveAccess?.(handle.id))
              throw new Error('world remains in use; preserving it for recovery');
          };
          await idle();
          // Cancelling stops the task's durable jobs as well as its agent.
          const live = remote ?? await worlds.open(current);
          await stopJobs(live).catch(() => undefined);
          // A parked world's browser is not checkpointed: keep its sessions, then free them.
          await settleSessions(current.id, browserOutlivesTurns(current.kind) ? live : undefined, true);
          if (deps.checkpoints) {
            if (remote && worldRepos(current).length) {
              const projectId = String(current.meta?.projectId ?? '');
              if ((await store.listProjectRepositories(projectId)).length) {
                const pushed = await publishTaskBranch(remote, current.id, false, true);
                if (pushed.skipped.length)
                  throw new Error(`could not persist branch for ${describePublishFailures(pushed)}`);
              }
            }
            await deps.checkpoints.checkpoint(current);
          }
          if (!(await valid())) return;
          await idle();
          const provider = worlds.get(current.kind);
          if (provider.parkable) {
            await worlds.park(current);
            if (await worlds.status(current) === 'parked') {
              const parked = ((await store.currentWorld(current.id)) ?? current) as WorldHandle;
              const leaseId = typeof parked.meta?.worldLeaseId === 'string' ? parked.meta.worldLeaseId : undefined;
              if (leaseId) {
                (await deps.runners?.release(leaseId, parked.kind));
                (await store.updateWorldMeta(parked, { worldLeaseId: null }));
              }
              (await store.setWorldState(((await store.currentWorld(current.id)) ?? parked) as WorldHandle, 'parked'));
            }
          }
          (await clearSaveFailure(store, current.id));
          (await record(current.id, 'world.suspended', { provider: current.kind, parkable: !!provider.parkable }));
        };
        const operation = <T>(work: () => Promise<T>) => worlds.withOperation ? worlds.withOperation(handle.id, work) : work();
        try { await operation(suspend); }
        catch (error) {
          // A save that found the disk full gets a bigger disk, once, and is
          // tried again (world/save-failure.ts).
          const failing = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
          const organizationId = (await store.getProject(String(failing.meta?.projectId ?? '')))?.organizationId ?? 'org_personal';
          if (!(await valid()) || !(await operation(() => growForSave(saveDeps, failing, error, organizationId)).catch(() => false))) throw error;
          await operation(suspend);
        }
      } catch (error) {
        // Cancellation itself remains reliable. Persistence, parking, or busy
        // access failures leave the world's files intact and emit a
        // diagnostic, but never its machine running with nothing holding it:
        // the save woke it, so it is stopped again, its disk kept (task #1297).
        const failing = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
        const stopped = await valid() && await (worlds.withOperation
          ? worlds.withOperation(handle.id, () => stopAfterFailedSave(saveDeps, failing, error))
          : stopAfterFailedSave(saveDeps, failing, error)).catch(() => false);
        (await record(handle.id, 'world.suspend_failed', {
          error: error instanceof Error ? error.message : String(error),
          ...(stopped ? { stopped: true } : {}),
        }));
      }
    },

    /** Wait, durably, for an agent's jobs (src/world/jobs.ts) to exit or for
     * `untilMs` to pass. A small in-world waiter process keeps a cloud sandbox
     * awake meanwhile; if its stream drops (a provider pause, a worker restart)
     * the loop re-reads the job files and starts another. Cancelled when the
     * task gets a message or is cancelled. */
    async awaitJobs(handle: WorldHandleRef, jobs: string[], untilMs: number): Promise<{ finished: boolean; summary: string; disk?: boolean }> {
      const ctx = activityContext.current();
      // A deploy drain hands the watch to the new worker at once: it re-reads the jobs' files there.
      const handover = activityDrain(true);
      const signal = AbortSignal.any([ctx.cancellationSignal, handover.signal]);
      const beat = setInterval(() => ctx.heartbeat(), 5_000);
      let diskWatch: ReturnType<typeof setInterval> | undefined;
      let holdId: string | undefined;
      try {
        const world = await openWorld(handle as WorldHandle);
        // A job can fill the disk while its agent waits (pramana#3's rebuild):
        // measure it every minute, and past 90% wake the agent to act.
        let diskAlert: string | undefined;
        let wake = () => {};
        if (isRemote(handle.kind)) {
          const projectId = String((handle as WorldHandle).meta?.projectId ?? '');
          const organizationId = (projectId ? (await store.getProject(projectId))?.organizationId : undefined) ?? 'org_personal';
          let measuring = false;
          diskWatch = setInterval(() => {
            if (measuring || diskAlert) return;
            measuring = true;
            void (async () => {
              const check = await measureWorldDisk(world, handle.id);
              if (!check) return;
              const ratio = diskRatio(check.disk);
              if (ratio < DISK_REARM_RATIO) { (await store.kvDelete(`disk-alert:${handle.id}`)); return; }
              if (ratio < DISK_WARN_RATIO || (await store.kvGet(`disk-alert:${handle.id}`))) return;
              (await store.kvSet(`disk-alert:${handle.id}`, String(Date.now())));
              const largest = await largestWorldPaths(world).catch(() => undefined);
              diskAlert = diskNotice({ kind: 'nearly-full', disk: check.disk, largest, taskId: handle.id,
                maxDiskGb: await knownMaxDiskGb(organizationId, handle.kind) });
              wake();
            })().catch(() => undefined).finally(() => { measuring = false; });
          }, Number(process.env.KARMAX_DISK_WATCH_MS) || 60_000);
          diskWatch.unref?.();
        }
        const managedCompute = ((await store.currentWorld(handle.id)) ?? handle as WorldHandle).meta?.funding === 'managed';
        holdId = `jobs:${handle.id}:${ctx.info.workflowExecution?.runId ?? ''}:${ctx.info.activityId}`;
        let holdEndsAt = Infinity;
        const projectOrganization = async () => (await store.getProject(String((handle as WorldHandle).meta?.projectId
          ?? (await store.taskProjectIdAsync(handle.id)) ?? '')))?.organizationId;
        for (;;) {
          signal.throwIfAborted();
          ctx.heartbeat();
          const running = (await jobStatuses(world, jobs)).filter((job) => job.state === 'running').map((job) => job.id);
          // A job on managed compute runs on a compute hold like a turn, renewed
          // each pass; once the credit cannot renew it, the job stops being
          // waited for: the agent's next turn waits for credit, and the world
          // parks meanwhile.
          if (managedCompute && running.length) {
            const organizationId = await projectOrganization();
            if (organizationId) {
              const now = Date.now();
              // The world as registered now: the handle this wait was given can
              // predate its size (production, 2026-10-29: a 50 GB disk held as 20).
              const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
              holdEndsAt = await holdManagedCompute(store, { id: holdId!, organizationId, taskId: handle.id, worldId: handle.id,
                provider: handle.kind, purpose: 'jobs', shape: worldShape(current) }, now)
                .catch((error: Error) => error.name === 'ComputeCreditExhausted' ? now : holdEndsAt);
              if (holdEndsAt <= now) {
                const spent = (await outOfCompute(store, organizationId, handle.kind)).message;
                return { finished: false, summary: `${spent}\n\n${describeJobs(await jobStatuses(world, jobs, { tailLines: 30 }))}` };
              }
            }
          }
          if (diskAlert && running.length)
            return { finished: false, disk: true, summary: `${diskAlert}\n\n${describeJobs(await jobStatuses(world, jobs, { tailLines: 30 }))}` };
          if (!running.length || Date.now() >= untilMs) {
            return { finished: !running.length, summary: describeJobs(await jobStatuses(world, jobs, { tailLines: 30 })) };
          }
          // Re-check at least every ten minutes even if the waiter never reports.
          // And before the hold must be renewed.
          const renewIn = holdEndsAt - Date.now() > COMPUTE_HOLD.renewBeforeMs ? holdEndsAt - Date.now() - COMPUTE_HOLD.renewBeforeMs : holdEndsAt - Date.now();
          const waiter = await startJobWaiter(world, running, Math.max(1, Math.min(600, Math.ceil((untilMs - Date.now()) / 1000),
            Math.ceil(renewIn / 1000))));
          let abort = () => {};
          await new Promise<void>((resolve) => {
            abort = resolve;
            wake = resolve;
            waiter.onExit(() => resolve());
            signal.addEventListener('abort', abort, { once: true });
          });
          wake = () => {};
          signal.removeEventListener('abort', abort);
          if (signal.aborted || diskAlert) await Promise.resolve(waiter.kill()).catch(() => undefined);
        }
      } catch (error) {
        // Stopped for the drain, not cancelled: run again on the new worker.
        if (handover.signal.aborted && !ctx.cancellationSignal.aborted) throw handover.signal.reason;
        throw error;
      } finally {
        handover.dispose();
        clearInterval(beat); if (diskWatch) clearInterval(diskWatch);
        if (holdId) (await store.closeComputeHold(holdId).catch(() => undefined));
      }
    },

    /**
     * Start the task's own command — Do runs code instead of an agent (wiki
     * features/events-and-automations) — as a durable job in its
     * world. A retried activity re-attaches to the job it already started. The
     * command acts with exactly the Do agent's authority (`turnAuthority`): its
     * platform token, granted vault items, Git profile and project secrets, with
     * `tavya` on its PATH; a run an event started finds it at $TAVYA_EVENT.
     */
    async startTaskCommand(args: { taskId: string; worldHandle: WorldHandle; task: TaskInput; command: string; runKey: string }): Promise<{ jobId: string }> {
      const key = `task-command:${args.taskId}:${args.runKey}`;
      const started = await store.kvGet(key);
      if (started) return { jobId: (JSON.parse(started) as { jobId: string }).jobId };
      const world = await openWorld(args.worldHandle, args.taskId);
      const organizationId = (await store.getProject(args.task.projectId))?.organizationId ?? 'org_personal';
      if (isRemote(args.worldHandle.kind) && deps.githubApp) await configureGithubGateway(world, organizationId)
        .catch((error) => console.warn(`[github-gateway] ${args.taskId}: Git not configured:`, error instanceof Error ? error.message : error));
      const { participant, preparationTask, orgVaultItems, grant, ceiling, effective, mintScope } = await turnAuthority({
        taskId: args.taskId, task: args.task, role: 'do', organizationId });
      const minted = deps.tokens ? (await deps.tokens.mint({ ...mintScope, taskId: args.taskId, profileId: 'command', role: 'do',
        participant, audience: 'karmax-platform', worldGeneration: world.handle.generation ?? args.worldHandle.generation, ceiling, grantorCaps: grant })) : undefined;
      if (minted) (await record(args.taskId, 'token.minted', { tokenId: minted.record.id, profile: 'command', caps: effective,
        audience: minted.record.audience, expiresAt: minted.record.expiresAt, participant }));
      const skippedEnv: SkippedEnv[] = [];
      const gitEnv = isRemote(args.worldHandle.kind) && organizationId === 'org_personal' ? {} : (await gitEnvFor(args.worldHandle, args.taskId));
      const vaultEnv = screenEnvironment((await orgVaultItems.envFor(args.taskId, effective, world, skippedEnv)), () => 'a credential', skippedEnv);
      // Paths as the world sees them (a container maps its root elsewhere).
      const shim = '#!/bin/sh\n# The tavya CLI, signed in by KARMAX_GATEWAY_URL and KARMAX_TOKEN.\nexec npx --yes --no-audit --no-fund @tavya/cli@latest "$@"\n';
      const installed = await world.exec('bash', ['-c', 'mkdir -p .karmax-injection/bin && printf "%s" "$1" > .karmax-injection/bin/tavya'
        + ' && chmod 755 .karmax-injection/bin/tavya && cd .karmax-injection && pwd', 'karmax-command', shim], { cwd: args.worldHandle.root, timeoutMs: 30_000 });
      const injection = installed.stdout.trim().split('\n').at(-1) ?? '';
      if (installed.code !== 0 || !injection.startsWith('/'))
        throw new Error(`could not prepare the command: ${(installed.stderr || installed.stdout).trim().slice(0, 300)}`);
      const trigger = preparationTask?.params?.trigger;
      if (trigger) await world.writeFile('.karmax-injection/event.json', JSON.stringify(trigger, null, 2));
      const gateway = process.env.KARMAX_PUBLIC_URL ?? process.env.KARMAX_GATEWAY_URL;
      const job = await startJob(world, {
        command: `export PATH="${injection}/bin:$PATH"\n${args.command}`,
        name: 'Task command',
        env: { ...gitEnv, ...vaultEnv, ...(minted ? { KARMAX_TOKEN: minted.token } : {}), ...(gateway ? { KARMAX_GATEWAY_URL: gateway } : {}),
          ...(trigger ? { TAVYA_EVENT: `${injection}/event.json` } : {}) },
      });
      (await store.kvSet(key, JSON.stringify({ jobId: job.id, ...(minted ? { tokenId: minted.record.id } : {}) })));
      (await record(args.taskId, 'command.started', { jobId: job.id, command: args.command.slice(0, 2000),
        ...(skippedEnv.length ? { skipped: skippedEnv.map(({ source, reason }) => `${source}: ${reason}`) } : {}) }));
      return { jobId: job.id };
    },

    /** The outcome of `startTaskCommand`'s job once it has ended: its exit code
     *  and output tail with every secret the task received scrubbed. Its token
     *  is revoked, so one the output printed is already dead. */
    async taskCommandResult(args: { taskId: string; worldHandle: WorldHandle; runKey: string }):
      Promise<{ state: 'running' | 'exited' | 'lost'; exitCode?: number; tail: string }> {
      const saved = JSON.parse((await store.kvGet(`task-command:${args.taskId}:${args.runKey}`)) ?? 'null') as { jobId: string; tokenId?: string } | null;
      if (!saved) return { state: 'lost', tail: 'The command was never started.' };
      const world = await openWorld(args.worldHandle, args.taskId);
      const [job] = await jobStatuses(world, [saved.jobId], { tailLines: 80 });
      if (job?.state === 'running') return { state: 'running', tail: '' };
      if (saved.tokenId) await deps.tokens?.revokeById(saved.tokenId);
      const scrubber = await new TaskSecrets({ store, broker: deps.broker, cardDetails: paymentCardDetails(store, deps.paymentRegistry) },
        (await secretScope(store, args.taskId, (await store.getTask(args.taskId)) ?? null))).refresh();
      const tail = scrubber.scrub(job?.tail ?? '').slice(-8000);
      const exited = job?.state === 'exited' && job.exitCode !== undefined;
      (await record(args.taskId, 'command.done', { jobId: saved.jobId, ...(exited ? { exitCode: job!.exitCode } : { state: job?.state ?? 'missing' }) }));
      return exited ? { state: 'exited', exitCode: job!.exitCode!, tail } : { state: 'lost', tail: tail || 'The command stopped without an exit code.' };
    },

    /** Requests of the task that still wait on someone (an ask: software-dev EXPLICIT_ASKS). */
    async openRequests(taskId: string): Promise<number> {
      const task = (await store.getTask(taskId));
      const organizationId = task ? (await store.getProject(task.projectId))?.organizationId : undefined;
      return organizationId ? openTaskRequests(store, organizationId, taskId) : 0;
    },

    /** The titles of the agent's own work on the task's Status card that is
     * not finished (Not started, Working or Blocked): a turn that asked
     * nothing while any is open is not its final report
     * (software-dev UNFINISHED_WORK_NOT_REPORT). */
    async unfinishedWork(taskId: string): Promise<string[]> {
      return (await store.todoRows(taskId))
        .filter((row) => row.section === 'work' && !todoClosed(row))
        .map((row) => row.title);
    },

    /**
     * A step a person must take on their own device for this task (wiki
     * features/person-devices § The ask: their one step for their browser or
     * computer, shared by every task waiting on it): the wait's words, or null
     * when none holds the task. `autoAsk` (a turn that ended without opening a
     * pull request): a refusal it ended on for a device that cannot come back
     * by itself (never set up, too old) opens the step anyway (CEO, 2026-12-20),
     * joining an open one, never a second. The task resumes when the device
     * connects or the step is put aside (a message either way). `leave` (a
     * turn that opened its pull request, or a person's Open PR): the task
     * finished without the device, so it stops waiting on every device it
     * waited on and leaves their steps (one no other task waits on closes),
     * and nothing holds it (tavya-error 30025cdc780b9978). A wait its person
     * put aside (Not now on the task's card: its signature is among the task's
     * put-aside waits, which hide it from every Needs-you list) holds no more
     * either, whenever it was put aside: a hold nobody can see is never kept
     * (admin-docs #13, put aside before Not now left the step itself).
     */
    async pendingRelayAsk(taskId: string, opts: { autoAsk?: boolean; leave?: boolean } = {}): Promise<{ detail: string } | null> {
      const { PersonDevices } = await import('../platform/person-devices.js');
      // No hubs here: it reads and writes the kept waiters and steps only (a wake is the gateway's).
      const devices = new PersonDevices({ store, wake: async () => { throw new Error('woken from the gateway only'); } });
      if (opts.leave) {
        const steps = (await devices.asksFor(taskId)).map(({ ask }) => ask.title);
        const ended = await devices.withdraw(taskId);
        if (ended || steps.length) await record(taskId, 'person-device.left', { ended, ...(steps.length ? { steps } : {}), reason: 'finished' });
        return null;
      }
      if (opts.autoAsk) await devices.askIfStuck(taskId).catch((error) => console.warn('[devices] could not ask by itself:', error?.message ?? error));
      let putAside: string[] | undefined;
      for (const held of await devices.asksFor(taskId)) {
        const name = (await store.userDisplayName(held.user)) ?? undefined;
        const detail = deviceWaitDetail({ kind: held.kind, ...(name ? { ownerName: name } : {}), title: held.ask.title });
        if (putAside === undefined) {
          const raw = await store.kvGet(askDismissalsKey(taskId));
          try { putAside = readAskDismissals(raw ? JSON.parse(raw) : undefined).waits; } catch { putAside = []; }
        }
        if (!putAside.includes(waitSignature(detail, undefined))) return { detail };
        const ended = await devices.withdraw(taskId, held.kind);
        await record(taskId, 'person-device.left', { ended, steps: [held.ask.title], reason: 'put-aside' });
      }
      return null;
    },

    async pendingServiceConnections(taskId: string): Promise<number> {
      return (await store.kvEntries('service-connection:')).filter(row => {
        const c = JSON.parse(row.value);
        return c.taskId === taskId && connectionHoldsTask(c);
      }).length;
    },

    /** Returns how many writable copies its Review decides on (inspectReviewResources). */
    async beginResourceReview(taskId: string, reviewId: string): Promise<number> {
      return (await leasedResources((resources) => resources.beginReview(taskId, reviewId))) ?? 0;
    },

    /** Save the writable copies Review decides on and measure what each
     * changes, so that it lists only those that changed. */
    async inspectReviewResources(taskId: string): Promise<void> {
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct tests */ }
      let progress: StagingProgress | undefined;
      let reported = 0;
      const pulse = setInterval(() => {
        try { context?.heartbeat({ taskId, operation: 'inspecting-resources', ...(progress ? { progress } : {}) }); }
        catch { /* activity completion/cancellation */ }
      }, 5_000);
      try {
        await leasedResources((resources) => resources.inspectReview(taskId, {
          checkContinue: async () => { context?.cancellationSignal.throwIfAborted(); },
          onProgress: (next) => {
            progress = next;
            if (Date.now() - reported < STAGING_PROGRESS_EVERY_MS) return;
            reported = Date.now();
            void record(taskId, 'staging.progress', { ...next }).catch(() => undefined);
          },
        }));
      } catch (error) { throw providerUnavailable(error); } finally { clearInterval(pulse); }
    },

    /** `keepOwn`: files this task and a newer version changed differently keep
     * this task's version (the person chose it on the conflict escalation). */
    async settleResourceReview(taskId: string, choice: { keepOwn?: boolean } = {}): Promise<void> {
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct tests */ }
      let progress: StagingProgress | undefined;
      let reported = 0;
      const pulse = setInterval(() => {
        try { context?.heartbeat({ taskId, operation: 'applying-resources', ...(progress ? { progress } : {}) }); }
        catch { /* activity completion/cancellation */ }
      }, 5_000);
      try {
        let cleared = false; let grown = false;
        for (;;) {
          try {
            await leasedResources((resources) => resources.settleReview(taskId, {
              ...(choice.keepOwn ? { keepOwn: true } : {}),
              checkContinue: async () => { context?.cancellationSignal.throwIfAborted(); },
              // Publishing a changed resource is a save too: Review shows how far it has got.
              onProgress: (next) => {
                progress = next;
                if (Date.now() - reported < STAGING_PROGRESS_EVERY_MS) return;
                reported = Date.now();
                void record(taskId, 'staging.progress', { ...next }).catch(() => undefined);
              },
            }));
            break;
          } catch (error) {
            // No room for what it must write: what earlier restores left on the
            // disk goes first, then the disk it needs; then again (once each).
            if (!syncCannotRetry(error)) throw error;
            if (!cleared) {
              cleared = true;
              if (await clearDataLeftovers(taskId)) continue;
            }
            if (grown) throw ApplicationFailure.create({ type: 'resource-no-room', nonRetryable: true,
              message: error instanceof Error ? error.message : String(error) });
            grown = true;
            await dataNeedsRoom(taskId, error);
          }
        }
      } catch (error) {
        if (error instanceof ApplicationFailure) throw error;
        // Saving again cannot resolve a conflict: the task's people must.
        // Its guide is what the agent needs to combine them.
        if (error instanceof ResourceConflictError)
          throw ApplicationFailure.create({ message: error.message, type: 'resource-conflict', nonRetryable: true,
            ...(error.guide ? { details: [{ guide: error.guide }] } : {}) });
        throw providerUnavailable(error);
      } finally { clearInterval(pulse); }
      // The environment change that rode with this Review, unless excluded (wiki features/project-environment).
      // Applying is recorded once: a retried attempt finds it applied.
      const { settleReviewedEnvironmentChanges } = await import('../platform/environment-changes.js');
      await settleReviewedEnvironmentChanges(store, taskId, deps.providerConnections as import('../world/environment-build-start.js').BuildConnections | undefined);
    },

    /** Bring into a parent's world what its sub-tasks handed it: their
     * changes to the writable resources it forked, and their proposed output. */
    async refreshResourceForks(taskId: string): Promise<ResourceRefresh[]> {
      return bringingDataIn(taskId, 'refreshing-resources', (work) => leasedResources((resources) => resources.takeDeliveries(taskId, work)));
    },

    /** Before Review, merge into the world's copies of writable resources
     * what was published since they forked; conflicts are reported. */
    async integratePublishedResources(taskId: string): Promise<ResourceRefresh[]> {
      return bringingDataIn(taskId, 'integrating-resources', (work) => leasedResources((resources) => resources.integratePublished(taskId, work)));
    },

    /** Snapshot staged path candidates while the producing world is still live.
     * Only the final attempt gives up on a candidate (discarding it with its
     * reason); earlier failures retry with what is already staged kept. */
    async stageResourceCandidates(taskId: string): Promise<{ staged: number; failed: number }> {
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct tests */ }
      let progress: StagingProgress | undefined;
      let reported = 0;
      const pulse = setInterval(() => {
        try { context?.heartbeat({ taskId, operation: 'staging-resources', ...(progress ? { progress } : {}) }); }
        catch { /* activity completion/cancellation */ }
      }, 5_000);
      try {
        const info = context?.info;
        const maximumAttempts = info?.retryPolicy?.maximumAttempts ?? 0;
        const result = await leasedResources((resources) => resources.stageCandidates(taskId, {
          final: !info || (maximumAttempts > 0 && info.attempt >= maximumAttempts),
          checkContinue: async () => { context?.cancellationSignal.throwIfAborted(); },
          // Review shows how far a multi-GB save has got, so it never looks stuck.
          onProgress: (next) => {
            progress = next;
            if (Date.now() - reported < STAGING_PROGRESS_EVERY_MS) return;
            reported = Date.now();
            void record(taskId, 'staging.progress', { ...next }).catch(() => undefined);
          },
        }));
        return { staged: result?.staged.length ?? 0, failed: result?.failed.length ?? 0 };
      } catch (error) { throw providerUnavailable(error); } finally { clearInterval(pulse); }
    },

    async unsavedResourceCandidates(taskId: string): Promise<Array<{ path: string; error?: string }>> {
      return (await deps.resources?.unsavedCandidates(taskId)) ?? [];
    },

    /** Data this task would publish at its Review (SPEC §11.1: a task whose
     * branches all landed as their own pull requests still reviews its data). */
    async resourcesToReview(taskId: string): Promise<boolean> {
      return (await deps.resources?.hasChangesToReview(taskId)) ?? false;
    },

    /** Snapshot the task's data for a pull request that carries it (SPEC §11.1). */
    async snapshotPullRequestData(taskId: string, key: string): Promise<{ ok: true; data: import('../domain/types.js').PullRequestData[] } | { ok: false; reason: string }> {
      if (!deps.resources) return { ok: true, data: [] };
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct tests */ }
      const pulse = setInterval(() => { try { context?.heartbeat({ taskId, operation: 'saving-pull-request-data' }); } catch { /* done */ } }, 5_000);
      try {
        return { ok: true, data: (await leasedResources((resources) => resources.snapshotForPullRequest(taskId, key,
          { checkContinue: async () => { context?.cancellationSignal.throwIfAborted(); } })))! };
      } catch (error) {
        // A conflict, or a version it could not take in: the agent's to resolve before opening again.
        if (error instanceof ResourceConflictError)
          return { ok: false, reason: `${error.message}${error.guide ? `\n${error.guide}` : ''}` };
        if (error instanceof Error && /newer version/.test(error.message)) return { ok: false, reason: error.message };
        throw error;
      } finally { clearInterval(pulse); }
    },

    /** Publish the data a pull request carries, once it is approved. */
    async publishPullRequestData(taskId: string, key: string): Promise<{ ok: true } | { ok: false; reason: string }> {
      try { await leasedResources((resources) => resources.publishPullRequestData(taskId, key)); return { ok: true }; }
      catch (error) {
        if (error instanceof Error && /newer version|snapshot of .* is gone/.test(error.message)) return { ok: false, reason: error.message };
        throw error;
      }
    },

    async releasePullRequestData(key: string): Promise<void> {
      await deps.resources?.releasePullRequestData(key);
    },

    async pendingResourceCandidates(taskId: string): Promise<number> {
      return (await store.listResourceCandidates(taskId)).filter((candidate) =>
        candidate.state === 'pending' || candidate.state === 'discarding').length;
    },

    /**
     * The PR stage under remote policy 'pr' (SPEC §5.2, wiki plans/PLAN-git-config §5):
     * push every repo's task branch and open — or update — its pull request.
     *
     * Idempotent by construction: the PR is keyed on the task branch, so a
     * retried stage, a follow-up that reopened Do, or a replacement execution
     * all land on the same PR with a refreshed title/body. Unlike the earlier
     * best-effort `gh` path, a policy that asks for PRs and cannot get one is an
     * error the human is told about (through Resolve), not a silent skip.
     */
    async openPr(handle: WorldHandle, target: string, details: OpenPrDetails = {}): Promise<TaskPullRequest[]> {
      const world = await openWorld(handle);
      await retireDetachedCheckouts(world, handle.id);
      const repos = worldRepos(world.handle);
      const targets = await githubPrCheckouts(world, handle);
      if (!targets.length) {
        throw new Error('This project\'s tasks open GitHub pull requests, but none of this task\'s repositories is on GitHub.'
          + ' In Project settings → Task defaults, set Remote policy to "Push after merging", or move the repositories to GitHub; then press Retry.');
      }
      const task = (await store.getTask(handleTaskId(handle)));
      const workflowMinor = Number(String(task?.workflowVersion ?? '').split('.')[1] ?? 0);
      if (workflowMinor >= 21) {
        const githubCheckoutNames = new Set(targets.map(({ repo }) => repo.name));
        const changedWithoutPr: string[] = [];
        for (const repo of repos.filter((candidate) => !githubCheckoutNames.has(candidate.name))) {
          const base = worldRepoTarget(repo, target);
          const ahead = await commitsAheadOfPrBase(world, repo, base);
          if (ahead.code !== 0) {
            throw new Error(`could not verify non-GitHub checkout "${repo.name}" before opening the multi-repository proposal:`
              + ` ${ahead.stderr || ahead.stdout || 'git rev-list failed'}`);
          }
          if (Number(ahead.stdout.trim()) > 0) changedWithoutPr.push(repo.name);
        }
        // A project-wide PR policy cannot silently declare success after only
        // its GitHub participants land.  Hybrid provider/local sagas need an
        // explicit landing contract; until one exists, reject before any branch
        // is pushed or PR opened so no partial publication can occur.
        if (changedWithoutPr.length) {
          throw new Error(`remote policy "pr" cannot publish this multi-repository proposal because changed checkout(s) `
            + `${changedWithoutPr.map((name) => `"${name}"`).join(', ')} have no GitHub PR target. `
            + 'Configure GitHub origins for every changed checkout, or use a non-PR workflow for an explicitly local landing.');
        }
      }
      const proposals: Array<(typeof targets)[number] & { base: string }> = [];
      for (const candidate of targets) {
        const { repo } = candidate;
        // A checkout whose base is a SIBLING's branch is a stacked pull request:
        // open it against that branch so GitHub renders the stack and its diff
        // shows only this branch's own change, not the base's as well.
        const stacked = repos.some((other) => other !== repo && other.branch === repo.base);
        const base = stacked ? repo.base : worldRepoTarget(repo, target);
        // karmax's own model lets a worktree stay dirty until the merge stage
        // (wiki plans/PLAN-git-config §6 loops that back to the merge agent), so arriving
        // here with nothing committed is a state the design produces. GitHub
        // answers it with an opaque 422 — diagnose it ourselves instead.
        const ahead = await commitsAheadOfPrBase(world, repo, base);
        if (ahead.code !== 0) {
          throw new Error(`could not compare branch "${repo.branch}" of repo "${repo.name}" with "${base}":`
            + ` ${ahead.stderr || ahead.stdout || 'git rev-list failed'}`);
        }
        if (ahead.stdout.trim() === '0') {
          (await record(handleTaskId(handle), 'pr.skipped', { repo: repo.name, reason: `no commits ahead of ${base}` }));
          continue;
        }
        proposals.push({ ...candidate, base });
      }
      // Only now, for the checkouts that have a proposal, ask who acts on GitHub.
      const changed: Array<(typeof proposals)[number] & Awaited<ReturnType<typeof githubPrAccess>>> = [];
      for (const candidate of proposals) changed.push({ ...candidate, ...(await githubPrAccess(handle, candidate)) });
      // No committed proposal is a successful PR no-op, even when EVERY checkout
      // is unchanged. Historical workflow pins (notably softwareDev@1.10.0) can
      // legitimately reach this activity with a dirty-but-uncommitted branch and
      // have their already-recorded Merge stage prepare it afterwards. Failing
      // here strands those executions before the Merge agent can do its job.
      // Current workflows prepare before PR, while finalizeMergeActivity still
      // rejects dirty worktrees, so returning [] neither loses work nor weakens
      // the protected-target merge invariant.
      const pushed = await pushTaskBranches(world, handle, (await gitEnvFor(handle, handleTaskId(handle))), changed.map(({ repo }) => repo));
      const opened: TaskPullRequest[] = [];
      for (const { repo, slug, api, base, headRepository, canWrite } of changed) {
        if (!pushed.pushed.includes(repo.name)) {
          const pushError = pushed.errors?.[repo.name] ?? '';
          if (isGithubWorkflowPermissionRejection(pushError)) {
            const repository = await enrolledRepositoryForCheckout(handle, repo);
            const guidance = repository && deps.githubApp
              ? await deps.githubApp.workflowPermissionGuidance(repository).catch(() =>
                `Grant the ${BRAND} GitHub App Workflows: read and write, approve the updated installation permission, then retry the task.`)
              : `Grant the ${BRAND} GitHub App Workflows: read and write, approve the updated installation permission, then retry the task.`;
            throw ApplicationFailure.create({
              message: `GitHub App workflow permission required for ${slug}. ${guidance}`,
              type: 'github-workflows-permission',
              nonRetryable: true,
            });
          }
          // GitHub refused to let tavya write at all (an installation without
          // Contents: write, a repository it no longer covers): the
          // repository's GitHub side must grant it, so say who and where
          // (tavya-error 40d814688b2054c8 reached people as raw git output).
          if (isGithubWriteRefusal(pushError)) {
            const repository = await enrolledRepositoryForCheckout(handle, repo);
            const fallback = `${BRAND}'s GitHub App needs Contents: read and write on ${slug}: approve it in organization settings → GitHub, then retry the task.`;
            const guidance = repository && deps.githubApp
              ? await deps.githubApp.writePermissionGuidance(repository).catch(() => fallback)
              : fallback;
            const said = /GitHub said: (.*)$/s.exec(pushError)?.[1]?.trim();
            throw ApplicationFailure.create({
              message: `GitHub refused to let ${BRAND} write to ${slug}. ${guidance}${said ? ` GitHub said: ${said}` : ''}`,
              type: 'repository-access',
              nonRetryable: true,
            });
          }
          // Push protection found a secret in the branch's history, or the
          // branch adds more data than may be published (pramana: 1.2 GB of
          // data committed, escalated to the parent as an error): only the
          // agent's rewrite of its commits can publish it, as for a conflict.
          if (isBranchContentRejection(pushError)) {
            throw ApplicationFailure.create({
              message: `Could not publish ${repo.name}/${repo.branch}: ${pushError}`,
              type: 'task-branch-conflict',
              nonRetryable: true,
            });
          }
          if (isNonFastForwardPush(pushError)) {
            throw ApplicationFailure.create({
              message: `Could not publish ${repo.name}/${repo.branch}: ${pushError}\n`
                + `Use refresh_upstream with branch "${repo.branch}", inspect and integrate origin/${repo.branch} `
                + 'into the task branch, resolve conflicts, verify the result, then call open_pr again.',
              type: 'task-branch-conflict',
              nonRetryable: true,
            });
          }
          throw new Error(`could not push branch "${repo.branch}" of repo "${repo.name}" to origin`
            + `${pushError ? `: ${pushError}` : ''}`);
        }
        if (headRepository) {
          // The branch is in the fork now. A pull request to someone else's
          // repository is opened only after Review (proposeUpstream); one that
          // already exists follows the branch and is adopted here.
          const title = details.title?.trim() || `${BRAND}: ${repo.branch}`;
          const existing = await api.findByHead(slug, repo.branch, headRepository.split('/')[0]);
          if (!existing || existing.merged) {
            (await record(handleTaskId(handle), 'pr.upstream-pending', { repo: repo.name, slug, headRepository, base }));
            continue;
          }
          // Someone's own words in it stand (pr-description.ts).
          const body = canWrite && existing.state === 'open'
            ? refreshedPrBody(existing.body, { text: upstreamPrText(details, title, await branchCommitMessages(world, repo, base)) })
            : undefined;
          const live = canWrite && existing.state === 'open'
            ? await api.update(slug, existing.number, { title, ...(body !== undefined ? { body } : {}) }).catch(() => existing)
            : existing;
          const ref = upstreamRef(repo.name, slug, headRepository, live);
          (await record(handleTaskId(handle), 'pr.updated', { ...ref, base, branch: repo.branch }));
          opened.push(ref);
          continue;
        }
        // The agent's report reaches only a private repository's readers.
        const description = {
          text: pullRequestText(details, await api.isPrivate(slug) ? 'private' : 'public'),
          footer: prFooter(handle, (await store.getTask(handleTaskId(handle)))?.num, changed.length > 1 ? repo.name : undefined,
            openedByApp.get(api)?.requestedBy),
        };
        const propose = async () => api.openOrUpdate(slug, {
          head: repo.branch, base,
          // With several branches in flight the task title alone names none of
          // them; say which pull request this one is.
          title: changed.length > 1
            ? `${details.title?.trim() || BRAND} (${repo.name})`
            : details.title?.trim() || `${BRAND}: ${repo.branch}`,
          description,
        });
        const hidden = (error: unknown) => error instanceof GithubApiError && error.status === 404 && !!api.actor;
        // Invited, but never clicked GitHub's e-mail: accept as them, then once more.
        const proposeAsActor = () => propose().catch(async (error) => {
          if (hidden(error) && await acceptPendingInvitation(handle, api.actor!, slug)) return propose();
          throw error;
        });
        let opening: Awaited<ReturnType<typeof api.openOrUpdate>>;
        try {
          opening = await proposeAsActor().catch(async (error) => {
            // GitHub answers a person who cannot see a private repository with 404.
            if (!hidden(error)) throw error;
            const actor = api.actor!;
            const request = actor.invitationUrl ? undefined : await requestRepositoryAccess(handle, actor, slug);
            if (request?.status !== 'granted')
              throw repositoryAccessFailure(actor, slug, request?.approvers.map((approver) => approver.login) ?? []);
            // Approved at once under its Authorizer's "Approve all I hold": once more, now that they can see it.
            return proposeAsActor().catch((again) => {
              if (!hidden(again)) throw again;
              throw ApplicationFailure.create({ type: 'github-repository-access', nonRetryable: true,
                message: `${actor.login} was given access to ${slug}, but GitHub doesn't show it to them yet. Retry in a minute.` });
            });
          });
        } catch (error) {
          if (error instanceof ApplicationFailure) throw error;
          if (!refusedAsEmpty(error)) throw error;
          (await record(handleTaskId(handle), 'pr.skipped', { repo: repo.name, reason: `GitHub has no commits between ${base} and ${repo.branch}` }));
          continue;
        }
        const { pr, created } = opening;
        if (api.actor) await withdrawRepositoryAccess(handle, api.actor, slug).catch((error) => {
          console.warn(`[karmax] could not withdraw the GitHub access requests for ${slug}:`, error instanceof Error ? error.message : error);
        });
        const ref: TaskPullRequest = {
          repo: repo.name, slug, number: pr.number, url: pr.url, state: pr.state, merged: pr.merged,
          ...(pr.headSha ? { headSha: pr.headSha } : {}),
          ...(pr.nodeId ? { nodeId: pr.nodeId } : {}),
        };
        (await record(handleTaskId(handle), created ? 'pr.opened' : 'pr.updated', { ...ref, base, branch: repo.branch,
          ...(opening.bodyKept ? { descriptionKept: true } : {}) }));
        const byApp = openedByApp.get(api);
        if (byApp) (await record(handleTaskId(handle), 'pr.opened-by-app', { repo: repo.name, slug, number: pr.number, url: pr.url,
          created, userId: byApp.userId, requestedBy: byApp.requestedBy, reason: byApp.reason }));
        opened.push(ref);
      }
      return opened;
    },

    /**
     * Propose a reviewed fork branch to its upstream (software-dev 1.28): the
     * step between Review and Landing for repositories someone else owns. It
     * adopts a pull request that already exists, opens one when the person's
     * own GitHub token allows it, and otherwise returns GitHub's prefilled
     * "Open a pull request" page for them. Idempotent, like openPr.
     */
    async proposeUpstream(ref: WorldHandleRef, target: string, details: OpenPrDetails = {}): Promise<UpstreamProposal> {
      const handle = ref as WorldHandle;
      // Which checkouts are forks is project data, not world state. With none,
      // there is nothing to propose: opening the world would wake a parked
      // computer for nothing, and every Confirm waited 1–2½ minutes for it
      // (longer when compute was short or the restore hung; task #826).
      // The same checkouts githubPrCheckouts reads from the opened world.
      const current = ((await store.currentWorld(handle.id)) ?? handle) as WorldHandle;
      let fork = false;
      for (const repo of worldRepos(current)) {
        if ((await enrolledRepositoryForCheckout(handle, repo))?.upstream) { fork = true; break; }
      }
      if (!fork) return { prs: [], pending: [] };
      const world = await openWorld(handle);
      const targets = (await githubPrCheckouts(world, handle)).filter((candidate) => candidate.headRepository);
      const changed: Array<(typeof targets)[number] & { base: string } & Awaited<ReturnType<typeof githubPrAccess>>> = [];
      for (const candidate of targets) {
        const base = worldRepoTarget(candidate.repo, target);
        const ahead = await commitsAheadOfPrBase(world, candidate.repo, base);
        if (ahead.code !== 0) {
          throw new Error(`could not compare branch "${candidate.repo.branch}" of repo "${candidate.repo.name}" with "${base}":`
            + ` ${ahead.stderr || ahead.stdout || 'git rev-list failed'}`);
        }
        if (ahead.stdout.trim() !== '0') changed.push({ ...candidate, base, ...(await githubPrAccess(handle, candidate)) });
      }
      if (!changed.length) return { prs: [], pending: [] };
      const pushed = await pushTaskBranches(world, handle, (await gitEnvFor(handle, handleTaskId(handle))), changed.map(({ repo }) => repo));
      const result: UpstreamProposal = { prs: [], pending: [] };
      for (const { repo, slug, api, base, headRepository, canWrite } of changed) {
        if (!pushed.pushed.includes(repo.name)) {
          throw new Error(`could not push branch "${repo.branch}" of repo "${repo.name}" to its fork ${headRepository}`
            + `${pushed.errors?.[repo.name] ? `: ${pushed.errors[repo.name]}` : ''}`);
        }
        const title = changed.length > 1
          ? `${details.title?.trim() || BRAND} (${repo.name})`
          : details.title?.trim() || `${BRAND}: ${repo.branch}`;
        const description = { text: upstreamPrText(details, title, await branchCommitMessages(world, repo, base)) };
        const headOwner = headRepository!.split('/')[0]!;
        let pr = await api.findByHead(slug, repo.branch, headOwner);
        if (pr?.merged) pr = undefined;
        if (!pr && canWrite) {
          // The fork's copy of the base is synced only at Setup, so the
          // upstream may already have these commits.
          const opening = await api.openOrUpdate(slug, { head: repo.branch, base, title, description, headOwner })
            .catch((error) => { if (refusedAsEmpty(error)) return undefined; throw error; });
          if (!opening) {
            (await record(handleTaskId(handle), 'pr.skipped', { repo: repo.name, slug,
              reason: `GitHub has no commits between ${slug}:${base} and ${headOwner}:${repo.branch}` }));
            continue;
          }
          pr = opening.pr;
          (await record(handleTaskId(handle), opening.created ? 'pr.opened' : 'pr.updated',
            { ...upstreamRef(repo.name, slug, headRepository!, pr), base, branch: repo.branch }));
        }
        if (pr) {
          result.prs.push(upstreamRef(repo.name, slug, headRepository!, pr));
          continue;
        }
        const url = upstreamPullRequestUrl(slug, { base, headRepository: headRepository!, head: repo.branch, title, description });
        (await record(handleTaskId(handle), 'pr.upstream-pending', { repo: repo.name, slug, headRepository, base, url }));
        result.pending.push({ repo: repo.name, slug, url });
      }
      return result;
    },

    /**
     * GitHub-authoritative merge for current PR-policy workflows.
     *
     * krmax first selects a consenting human (the creator or someone who
     * confirmed a human Review layer), then checks that person's repository
     * role live. Current tasks enter GitHub's native queue or atomically
     * fast-forward the target to the exact validated head; historical versions
     * retain direct PR merge behavior. The App installation is not a candidate
     * of its own: it lands work only for a consenting person who has no GitHub
     * account and whom tavya lets merge into the target (`appLanding`), so it
     * never bypasses the merge rights of anyone GitHub knows.
     */
    async mergeGithubPrs(handle: WorldHandle, prs: TaskPullRequest[], options?: {
      mode?: 'submit' | 'observe' | 'inspect-exact' | 'submit-exact' | 'preflight' | 'claim-provider' | 'submit-fallback' | 'review-ci';
      authority?: LandingAuthority;
      /** submit-fallback only: walk every pull request up to its merge without
       * merging, and answer `planned` when each one would merge now. */
      readyCheck?: boolean;
      /** Report the tightest GitHub budget this look's calls saw (`rateLimit`). */
      rateBudget?: boolean;
    }): Promise<GitHubMergeAuthorization> {
      if (options?.rateBudget) {
        const { value, tightest } = await observeGithubRateLimits(() =>
          activities.mergeGithubPrs(handle, prs, { ...options, rateBudget: false }));
        return tightest ? { ...value, rateLimit: { limit: tightest.limit, remaining: tightest.remaining, resetAt: tightest.resetAt } } : value;
      }
      // A PR-policy task may legitimately make no changes. There is nothing
      // external to authorize in that case, so do not manufacture a human gate.
      if (!prs.length) return { status: 'merged', prs };
      // A task's pull requests land together or not at all: merging each the
      // moment it alone was ready landed the code while its wiki PR still
      // waited, and that PR then conflicted (task_mv4cq5d21b04c13faf). Merge
      // only once every one of them would merge now; what is not ready gets
      // its update or its wait first, with nothing landed.
      if (options?.mode === 'submit-fallback' && !options.readyCheck && prs.filter((ref) => !ref.merged).length > 1) {
        const check = await activities.mergeGithubPrs(handle, prs, { ...options, readyCheck: true });
        if (check.status !== 'planned') return check;
      }
      const readyCheck = options?.mode === 'submit-fallback' && options.readyCheck === true;
      // While a proposal waits for Review: the same CI and conflict verdicts
      // landing would reach, so a red or conflicting head goes back to Do before
      // anyone approves it. Reruns are fine; it never changes the PR branch.
      const reviewCi = options?.mode === 'review-ci';
      // A pull request of a task with several branches lands through its
      // parent's world (its `handle.id`), but it is its own task's landing.
      const taskId = handleTaskId(handle);
      const task = (await store.getTask(taskId));
      if (!task || !deps.githubApp) {
        return { status: 'needs-authorizer', prs, detail: 'GitHub is not connected for human-attributed merges.' };
      }
      const workflowMinor = Number(String(task.workflowVersion ?? '').split('.')[1] ?? 0);
      const intentAuthorizedLanding = workflowMinor >= 16;
      const fairLanding = workflowMinor >= 20;
      // Its own landing authority, as it started (domain/task-start.ts): never
      // the Task defaults of now, which the run's own checks before landing do
      // not see either.
      const landingAuthority = options?.authority ?? (await startedLandingAuthority(store, deps.client, task));
      const observeOnly = intentAuthorizedLanding && options?.mode === 'observe';
      const participantPreflight = workflowMinor >= 21 && options?.mode === 'preflight';
      const claimProviderOnly = workflowMinor >= 21 && options?.mode === 'claim-provider';
      const inspectExact = workflowMinor >= 17 && options?.mode === 'inspect-exact';
      const submitExact = workflowMinor >= 17 && options?.mode === 'submit-exact';
      const frontHeldExact = inspectExact || submitExact;
      // Whom the task is for: the person who made it or, for an automation tavya
      // installed, its sponsor (wiki features/events-and-automations § Who an
      // automation is for). Never someone who has left the organization: their
      // GitHub account no longer merges for it.
      const taskFor = (await store.taskCreatorUserId(taskId));
      const organizationId = (await store.getProject(task.projectId))?.organizationId ?? 'org_personal';
      const forLeft = !!taskFor && !(await store.organizationMembership(organizationId, taskFor));
      const creator = forLeft ? undefined : taskFor;
      const landingTypes = [
        'task.confirmation-voted', 'github.merge.authorization-revoked', 'github.merge.review-stale',
        'github.ci.external-wait', 'github.ci.cancelled-reconciled', 'github.ci.repair-requested',
        'github.ci.rerun-requested', 'github.ci.rerun-refused', 'github.ci.superseded', 'github.ci.target-red', 'github.ci.terminal-observed',
        'github.ci.triaged', 'github.ci.held', 'github.ci.elsewhere-red', 'github.ci.target-related-change',
        'github.ci.validation-current', 'github.pr.branch-update-requested', 'github.pr.queued',
        'github.pr.review-approved', 'github.pr.review-skipped',
      ];
      let events = await store.eventsOfTypes(taskId, landingTypes);
      // Until tavya-error c3c93b22a5054075 a pull request's landing was recorded
      // on its parent's task: what those records say of its own pull requests
      // (never the parent's votes) still counts, so a landing under way keeps
      // its holds, reruns and repairs across the deploy.
      if (taskId !== handle.id) {
        const aboutOwn = (event: { payload?: any }) => prs.some((ref) =>
          event.payload?.slug === ref.slug && Number(event.payload?.number) === ref.number);
        const recordedOnWorld = (await store.eventsOfTypes(handle.id, landingTypes.filter((type) => type.startsWith('github.'))))
          .filter(aboutOwn);
        if (recordedOnWorld.length) events = [...recordedOnWorld, ...events].sort((a, b) => a.seq - b.seq);
      }
      const eventAuthorizesCurrentHeads = (event: { payload?: any }) => {
        const heads = event.payload?.githubPrHeads;
        return Array.isArray(heads) && prs.filter((ref) => !ref.merged).every((ref) =>
          Boolean(ref.headSha) && heads.some((head: any) => head?.slug === ref.slug
            && Number(head?.number) === ref.number && head?.headSha === ref.headSha));
      };
      const latestRevocation = intentAuthorizedLanding
        ? events.map((event, index) => ({ event, index }))
          .filter(({ event }) => event.type === 'github.merge.authorization-revoked').at(-1)?.index ?? -1
        : -1;
      const authorizationEvents = events.slice(latestRevocation + 1);
      const currentHeadVoters = authorizationEvents
        .filter((event) => event.type === 'task.confirmation-voted'
          && event.payload?.satisfied !== false && event.payload?.githubMergeAuthorized === true
          && eventAuthorizesCurrentHeads(event))
        .map((event) => typeof event.payload?.userId === 'string' ? event.payload.userId : undefined)
        .filter((userId): userId is string => Boolean(userId));
      const voters = intentAuthorizedLanding
        ? authorizationEvents
          .filter((event) => event.type === 'task.confirmation-voted'
            && event.payload?.satisfied !== false
            && (event.payload?.githubMergeIntentAuthorized === true
              || (event.payload?.githubMergeAuthorized === true && eventAuthorizesCurrentHeads(event))))
          .map((event) => typeof event.payload?.userId === 'string' ? event.payload.userId : undefined)
          .filter((userId): userId is string => Boolean(userId))
        : currentHeadVoters;
      // The most recent Review decision is the clearest explicit consent. The
      // creator remains a valid sponsor when a task auto-confirms or uses an
      // agent reviewer, but never after GitHub reports that the reviewed head
      // moved: that replacement needs an exact-head human confirmation too.
      const requiresFreshReview = !intentAuthorizedLanding && events.some((event) => event.type === 'github.merge.review-stale'
        && prs.some((ref) => event.payload?.slug === ref.slug && event.payload?.number === ref.number
          && event.payload?.liveHead === ref.headSha));
      // Consent is not authorship: whoever confirmed, the pull requests are
      // merged as the person whose work it is, with the account the task acts
      // as (the one that pushed and opened them). A confirmer's own account
      // lands them only when that one cannot (GitHub refuses it the merge), and
      // never instead of it (#1112).
      const sponsor = creator && (!requiresFreshReview || voters.includes(creator)) ? creator : undefined;
      const candidates = [...new Set([
        ...(sponsor ? [sponsor] : []), ...voters.reverse(),
      ])];
      const accountFor = async (userId: string) => userId === creator
        ? (await taskGithubAccountId(taskId)) ?? (await deps.githubApp!.activeUserAccountId(userId))
        : (await deps.githubApp!.activeUserAccountId(userId));

      // GitHub could not say who may merge: this landing step is retried (the
      // workflow's GitHub backoff), and nobody is asked as if they could not
      // (#1006: one dropped call put the creator's own task in front of them).
      const couldNotCheck = (error: unknown): GitHubMergeAuthorization => ({
        status: 'retryable-error', prs, detail: GitHubUnreachableError.from(error).message,
      });
      let actorUserId: string | undefined;
      let actorPermissions = new Map<string, GitHubRepositoryPermission>();
      for (const userId of candidates) {
        const accountId = (await accountFor(userId));
        if (!accountId) continue;
        // A configured external authority lands under its own repository
        // integration. Karmax only needs an account able to read the PR it
        // already opened; requiring that person to have merge rights would
        // defeat external ownership before observation even began.
        // A proposal to someone else's repository is landed by its maintainers.
        if (fairLanding && (landingAuthority === 'external'
          || prs.every((candidate) => candidate.merged || candidate.headRepository))) {
          actorUserId = userId;
          break;
        }
        let eligible = true;
        const permissions = new Map<string, GitHubRepositoryPermission>();
        for (const ref of prs.filter((candidate) => !candidate.merged && !candidate.headRepository)) {
          let permission: GitHubRepositoryPermission | undefined;
          try { permission = await mergePermission(deps.githubApp, userId, ref.slug, accountId); }
          catch (error) { return couldNotCheck(error); }
          if (!permission?.canMerge) { eligible = false; break; }
          permissions.set(ref.slug, permission);
        }
        if (eligible) { actorUserId = userId; actorPermissions = permissions; break; }
      }

      // Nobody with a GitHub account can merge: a consenting person without
      // one, whom tavya lets land work on this branch (`merge-into:<target>`),
      // has it landed by the App. tavya's roles are the only rights such a
      // person has; anyone who linked GitHub is judged by GitHub's instead.
      let landedByApp: Awaited<ReturnType<typeof appLanding>>;
      if (!actorUserId) {
        try { landedByApp = await appLanding(task, candidates, prs); }
        catch (error) {
          if (!githubRefused(error)) return couldNotCheck(error);
          console.warn(`[karmax] could not prepare an App merge for ${taskId}:`, error instanceof Error ? error.message : error);
        }
        if (landedByApp) { actorUserId = landedByApp.userId; actorPermissions = landedByApp.permissions; }
      }

      if (!actorUserId) {
        // This scan is advisory only (for the reviewer picker); it is the same
        // answer GET /api/tasks/:id/merge-eligibility gives. Revalidation above
        // always happens again immediately before a real merge request.
        let eligibleUserIds: string[];
        try {
          eligibleUserIds = await mergeCapableUsers(deps.githubApp, (await store.humanAudience(taskId, ['@project'])),
            [...new Set(prs.filter((ref) => !ref.merged).map((ref) => ref.slug))]);
        } catch (error) {
          if (!(error instanceof GitHubUnreachableError)) throw error;
          return couldNotCheck(error);
        }
        // For nobody here, it may still act for someone outside the organization
        // (indike-org #77: an operator who is no member started the attempt its
        // chain came from, so no creator was recorded): name them, so the wait
        // says why nobody here asked for it.
        const actsFor = taskFor ? undefined : (await store.taskPersonUserId(taskId));
        const outsider = actsFor && !(await store.organizationMembership(organizationId, actsFor)) ? actsFor : undefined;
        (await record(taskId, 'github.merge.authorization-required', { eligibleUserIds, repositories: prs.map((ref) => ref.slug),
          ...(taskFor ? { taskFor } : {}), ...(forLeft ? { taskForLeft: true } : {}), ...(outsider ? { outsider } : {}) }));
        // Why nobody it acts for lands it, naming only someone who exists.
        const why = !taskFor
          ? outsider
            ? `${await requesterName(outsider, task.projectId)}, who started this work, is not a member of this organization, so this task is for nobody here.`
            : 'This task is for nobody who can merge these pull requests.'
          : forLeft ? `${await requesterName(taskFor, task.projectId)}, who this task is for, has left the organization.`
            : sponsor ? `${await requesterName(taskFor, task.projectId)}, who this task is for, cannot merge these pull requests on GitHub.`
              : 'The reviewed pull request changed since it was approved.';
        return {
          status: 'needs-authorizer', prs,
          detail: eligibleUserIds.length
            ? `${why} Ask a listed project member with GitHub merge access to authorize the merge.`
            : `${why} No connected project member currently has GitHub merge access for every pull request.`,
          eligibleUserIds,
        };
      }

      const accountId = landedByApp ? undefined : (await accountFor(actorUserId));
      const api = landedByApp?.api ?? prApiForUser(actorUserId, accountId);
      // A Review is mirrored on GitHub as the person who gave it, while the
      // merge stays the task's (#1112): when the one merging gave no Review,
      // the latest voter with a GitHub account approves as themselves. (A pull
      // request's author cannot approve it on GitHub anyway.)
      let reviewerUserId = actorUserId;
      let reviewApi = api;
      if (!voters.includes(actorUserId)) {
        for (const userId of voters) {
          const reviewerAccount = (await accountFor(userId));
          if (!reviewerAccount) continue;
          reviewerUserId = userId;
          reviewApi = prApiForUser(userId, reviewerAccount);
          break;
        }
      }
      if (landedByApp && !readyCheck && !observeOnly && !inspectExact && !participantPreflight && !claimProviderOnly && !reviewCi)
        (await record(taskId, 'github.merge.by-app', { userId: actorUserId, requestedBy: landedByApp.requestedBy,
          repositories: prs.filter((ref) => !ref.merged).map((ref) => ref.slug),
          reason: `${landedByApp.requestedBy} has no GitHub account linked; ${BRAND} lets them land work on this branch` }));
      // PR authorship, approval and landing remain attributable to the selected
      // human. Read-only policy/CI inspection belongs to the repository
      // installation instead: it has the exact repository-scoped Checks and
      // Commit-status permissions declared by the App, without lending those
      // observations the human's identity.
      const inspectionFor = async (slug: string): Promise<{ api: GithubPrApi; actions?: GithubActionsApi; connectionId?: string }> => {
        const repository = (await enrolledGithubRepository(task.projectId, slug));
        const connection = repository?.gitConnectionId
          ? (await store.getGitConnection(repository.gitConnectionId))
          : undefined;
        return connection && typeof (deps.githubApp as any).installationToken === 'function'
          ? {
            api: new GithubPrApi(
              () => deps.githubApp!.installationToken(connection, [repository!.providerId ?? '']),
              deps.githubPr ?? {},
            ),
            ...(repository && typeof (deps.githubApp as any).actions === 'function'
              ? { actions: (await deps.githubApp!.actions(repository)) }
              : {}),
            connectionId: connection.id,
          }
          : { api };
      };
      const settled: TaskPullRequest[] = [];
      const participants: GithubLandingParticipant[] = [];
      const observations: string[] = [];
      let lastSha: string | undefined;
      let queued = false;
      let queuedOwner: GitHubMergeAuthorization['landingOwner'];
      let pendingDetail: string | undefined;
      const errorDecision = (error: unknown, current: TaskPullRequest[]): GitHubMergeAuthorization => {
        const detail = error instanceof Error ? error.message : String(error);
        const rateLimited = error instanceof GithubApiError
          && (error.status === 429 || (error.status === 403 && /rate.?limit|secondary limit|abuse/i.test(detail)));
        if (!rateLimited && error instanceof GithubApiError && (error.status === 401 || error.status === 403)) {
          return {
            status: 'needs-authorizer', prs: current, actorUserId,
            detail: `${detail} Reconnect GitHub or ask another selected project member with merge access to continue.`,
          };
        }
        if (error instanceof GithubApiError && [404, 410, 422].includes(error.status)) {
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `${detail} The pull request or branch needs human attention on GitHub before ${BRAND} can continue.`,
          };
        }
        return {
          status: 'retryable-error', prs: current, actorUserId,
          detail: `GitHub could not be inspected or updated: ${detail}`,
        };
      };
      // Brings the target into one PR branch with GitHub's expected-head
      // guarded update. A conflict is the only outcome that returns to Do; the
      // new head is accepted as this landing's own (fair landing, above).
      const updateFromTarget = async (ref: TaskPullRequest, current: TaskPullRequest[],
        conflictFingerprint: (message: string) => string | undefined): Promise<GitHubMergeAuthorization> => {
        (await record(taskId, 'github.pr.branch-update-requested', {
          ...ref, actorUserId, expectedHeadSha: ref.headSha,
        }));
        let update;
        try { update = await api.updateBranch(ref.slug, ref.number, ref.headSha!); }
        catch (error) { return errorDecision(error, current); }
        if (!update.requested) {
          const fingerprint = conflictFingerprint(update.message);
          return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: `GitHub could not mechanically update ${ref.slug}#${ref.number} from its target: ${update.message}. Resolve the actual conflict in Do; this task has already released fallback admission.`,
            repair: { kind: 'conflict', preserveAuthorization: true, ...(fingerprint ? { fingerprint } : {}) },
          };
        }
        if (update.headSha) (await record(taskId, 'github.pr.branch-updated', {
          ...ref, actorUserId, previousHeadSha: ref.headSha, headSha: update.headSha,
        }));
        return {
          status: 'waiting',
          prs: current.map((pr) => update.headSha && pr.slug === ref.slug && pr.number === ref.number
            ? { ...pr, headSha: update.headSha } : pr),
          actorUserId,
          detail: update.headSha
            ? `GitHub mechanically updated ${ref.slug}#${ref.number} to ${update.headSha.slice(0, 8)}; fallback admission is waiting for repository checks.`
            : `GitHub accepted the mechanical update for ${ref.slug}#${ref.number}; fallback admission is waiting for the new head and its checks.`,
          landingOwner: 'karmax',
        };
      };
      /** Marks a reviewed draft pull request ready with the repository's App
       * installation. When GitHub refuses, `why` names the permission it
       * lacks, and where (the App's registration or its installation). */
      const markDraftReady = async (ref: TaskPullRequest, nodeId: string,
        inspection: Awaited<ReturnType<typeof inspectionFor>>): Promise<{ ready: true } | { ready: false; why: string } | { ready: false; unreachable: unknown }> => {
        if (!inspection.connectionId)
          return { ready: false, why: `its GitHub App is not installed on ${ref.slug}, and ${BRAND} never uses a person's GitHub account for this` };
        let result: Awaited<ReturnType<GithubPrApi['markReadyForReview']>>;
        try { result = await inspection.api.markReadyForReview(nodeId); }
        catch (error) {
          // GitHub not answering is retried, never put to a person.
          if (!githubRefused(error)) return { ready: false, unreachable: error };
          result = { ready: false, message: error instanceof Error ? error.message : String(error),
            forbidden: error instanceof GithubApiError && [401, 403, 404].includes(error.status) };
        }
        if (result.ready) {
          (await record(taskId, 'github.pr.marked-ready', { ...ref, by: 'app', connectionId: inspection.connectionId }));
          return { ready: true };
        }
        let missing = '';
        if (result.forbidden) {
          const connection = (await store.getGitConnection(inspection.connectionId));
          const status = connection
            ? (await deps.githubApp!.permissionStatus(connection).catch(() => undefined)) : undefined;
          const pulls = status?.permissions.find((permission) => permission.key === 'pull_requests');
          missing = !pulls ? ' It needs Pull requests: Read and write on this repository.'
            : pulls.app !== 'write'
              ? ` Its App registration lacks Pull requests: Read and write${status!.appSettingsUrl ? ` (${status!.appSettingsUrl})` : ''}.`
              : pulls.installation !== undefined && pulls.installation !== 'write'
                ? ` Its installation on ${connection!.accountLogin} has not approved Pull requests: Read and write${status!.installationSettingsUrl ? ` (${status!.installationSettingsUrl})` : ''}.`
                : ' Its App holds Pull requests: Read and write, so GitHub refused for another reason.';
        }
        (await record(taskId, 'github.pr.mark-ready-failed', { ...ref, detail: result.message }));
        return { ready: false, why: `GitHub answered "${result.message}".${missing}` };
      };
      // `brief` is for people: a line of each check's output, not its log.
      const ciFailureDetail = (ref: TaskPullRequest, readiness: GithubPullRequestReadiness, brief = false) => {
        const failures = (readiness.failedChecks ?? []).slice(0, 12).map((check) => {
          const detail = check.detail?.trim();
          const limit = brief ? 300 : 12_000;
          const shown = detail && detail.length > limit ? `${detail.slice(0, limit)}…` : detail;
          return `- ${check.name}: ${check.state}${check.url ? ` (${check.url})` : ''}${shown ? `\n${shown}` : ''}`;
        });
        return [
          `Pull request ${ref.slug}#${ref.number} has terminally failing CI (${readiness.checks}).`,
          ...(failures.length ? failures : ['GitHub did not expose an individual failed-check summary; inspect the PR checks page.']),
        ].join('\n').slice(0, 64_000);
      };
      const ciFailureDecision = async (
        ref: TaskPullRequest,
        readiness: GithubPullRequestReadiness,
        current: TaskPullRequest[],
        inspection: Awaited<ReturnType<typeof inspectionFor>>,
        target?: string,
      ): Promise<GitHubMergeAuthorization | { status: 'checks-satisfied' }> => {
        const summary = ciFailureDetail(ref, readiness);
        const briefSummary = ciFailureDetail(ref, readiness, true);
        const runIds = [...new Set((readiness.failedChecks ?? [])
          .map((check) => githubActionsRunIdFromUrl(check.url)).filter((id): id is number => Boolean(id)))];
        const fallbackIdentityKey = githubRequiredCheckKey({
          repository: ref.slug, pullRequest: ref.number, headSha: ref.headSha ?? 'unknown', workflowId: 0,
          check: (readiness.failedChecks ?? []).map((check) => check.name).sort().join('|') || 'unknown',
        });
        const recordedObservations = new Set(events
          .filter((event) => event.type === 'github.ci.terminal-observed')
          .map((event) => String(event.payload?.observationKey ?? event.payload?.key ?? '')));
        const recordedCurrents = new Set(events
          .filter((event) => event.type === 'github.ci.validation-current')
          .map((event) => `${event.payload?.key}:${event.payload?.runId}:${event.payload?.attempt}:${event.payload?.state}`));
        const recordedSupersessions = new Set(events
          .filter((event) => event.type === 'github.ci.superseded')
          .map((event) => `${event.payload?.key}:${event.payload?.runId}:${event.payload?.attempt}:${event.payload?.supersedingRunId}:${event.payload?.supersedingAttempt}`));
        const terminalObservation = async (decision: GithubActionsFailureDecision, key: string) => {
          const run = decision.inspection.run;
          const state = String(run.conclusion ?? run.status).toLowerCase();
          const observationKey = `${key}:run:${run.id}:attempt:${run.attempt}:state:${state}`;
          if (!recordedObservations.has(observationKey)) {
            (await record(taskId, 'github.ci.terminal-observed', {
              key, observationKey, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
              runId: run.id, attempt: run.attempt, state, disposition: decision.disposition,
            }));
            recordedObservations.add(observationKey);
          }
          return { decision, key };
        };
        const currentObservation = async (key: string, run: { id: number; attempt: number; status: string; conclusion?: string }) => {
          const state = String(run.conclusion ?? run.status).toLowerCase();
          const observation = `${key}:${run.id}:${run.attempt}:${state}`;
          if (recordedCurrents.has(observation)) return;
          (await record(taskId, 'github.ci.validation-current', {
            key, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
            runId: run.id, attempt: run.attempt, state,
          }));
          recordedCurrents.add(observation);
        };
        const externalWait = async (key: string, detail: string, exhausted?: string): Promise<GitHubMergeAuthorization> => {
          const previous = events.filter((event) => event.type === 'github.ci.external-wait'
            && event.payload?.key === key).length;
          (await record(taskId, 'github.ci.external-wait', { key, slug: ref.slug, number: ref.number,
            candidateHead: ref.headSha, poll: previous + 1 }));
          if (previous + 1 >= MAX_SUPERSEDED_CI_POLLS) return {
            status: 'needs-human', prs: current, actorUserId, releaseAdmission: true,
            detail: `${detail}\n\n${exhausted ?? `GitHub still exposes the same externally blocked CI state after ${MAX_SUPERSEDED_CI_POLLS} bounded observations and no newer terminal result. Inspect the repository concurrency/runner configuration, then retry.`} The task owns no admission slot while parked.`,
            eligibleUserIds: [actorUserId],
          };
          return { status: 'waiting', prs: current, actorUserId, releaseAdmission: true, detail };
        };
        const fallbackObservation = async (key: string, disposition: string) => {
          const observationKey = `${key}:run:${runIds[0] ?? 0}:attempt:0:state:${disposition}`;
          const repeated = recordedObservations.has(observationKey);
          if (!repeated) {
            (await record(taskId, 'github.ci.terminal-observed', {
              key, observationKey, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
              runId: runIds[0] ?? 0, attempt: 0, disposition, inspectionUnavailable: true,
            }));
            recordedObservations.add(observationKey);
          }
          return repeated;
        };
        const decisions: Array<Awaited<ReturnType<typeof terminalObservation>>> = [];
        const inspectionFailures: Array<{ runId: number; error: unknown }> = [];
        const followed: Array<{ key: string; run: { id: number; attempt: number; status: string; conclusion?: string } }> = [];
        const satisfied: Array<{ key: string; run: { id: number; attempt: number; status: string; conclusion?: string } }> = [];
        const satisfiedRunIds = new Set<number>();
        const reconciling: string[] = [];
        let actionReconciliationFailed = false;
        const listedRuns = new Map<number, Awaited<ReturnType<GithubActionsApi['listRuns']>>>();
        if (inspection.actions) {
          for (const runId of runIds.slice(0, 4)) {
            try {
              let inspected = await inspection.actions.inspectFailure(ref.slug, runId);
              // A stale check URL must never cause a rerun or repair of a
              // different revision than the proposal whose landing is held.
              // A pull_request run's head_sha is the PR head it tested.
              if (inspected.run.headSha && ref.headSha && inspected.run.headSha !== ref.headSha) continue;
              const check = (readiness.failedChecks ?? [])
                .find((candidate) => githubActionsRunIdFromUrl(candidate.url) === runId);
              const identity = {
                repository: ref.slug,
                pullRequest: ref.number,
                headSha: ref.headSha ?? inspected.run.headSha ?? 'unknown',
                workflowId: inspected.run.workflowId,
                check: check?.name ?? inspected.run.name,
              };
              let listed = listedRuns.get(inspected.run.workflowId);
              if (!listed) {
                const options = {
                  workflow: inspected.run.workflowId || undefined,
                  event: inspected.run.event || undefined,
                  perPage: 100,
                };
                listed = await inspection.actions.listRuns(ref.slug, options);
                // Reconciliation is bounded but not first-page-only. Duplicate
                // deliveries can push the relevant same-head run off page one
                // in a busy repository.
                for (let page = 2; page <= 5 && listed.runs.length < listed.total; page++) {
                  const next = await inspection.actions.listRuns(ref.slug, { ...options, page });
                  listed = { ...listed, runs: [...listed.runs, ...next.runs] };
                  if (!next.runs.length) break;
                }
                listedRuns.set(inspected.run.workflowId, listed);
              }
              const reconciliation = reconcileGithubActionsRuns(identity, inspected.run, listed.runs);
              (await currentObservation(reconciliation.key, reconciliation.current));
              if (reconciliation.successful) {
                if (String(inspected.run.conclusion ?? '').toLowerCase() === 'cancelled'
                  && reconciliation.successful.id !== inspected.run.id) {
                  const supersession = `${reconciliation.key}:${inspected.run.id}:${inspected.run.attempt}:${reconciliation.successful.id}:${reconciliation.successful.attempt}`;
                  if (!recordedSupersessions.has(supersession)) {
                    (await record(taskId, 'github.ci.superseded', {
                      key: reconciliation.key, slug: ref.slug, number: ref.number,
                      candidateHead: ref.headSha, runId: inspected.run.id, attempt: inspected.run.attempt,
                      supersedingRunId: reconciliation.successful.id,
                      supersedingAttempt: reconciliation.successful.attempt,
                    }));
                    recordedSupersessions.add(supersession);
                  }
                }
                satisfied.push({ key: reconciliation.key, run: reconciliation.successful });
                satisfiedRunIds.add(runId);
                continue;
              }
              const currentState = String(reconciliation.current.conclusion
                ?? reconciliation.current.status).toLowerCase();
              if (['requested', 'queued', 'pending', 'waiting', 'in_progress'].includes(currentState)) {
                followed.push({ key: reconciliation.key, run: reconciliation.current });
                continue;
              }
              // A newer terminal duplicate, rather than the stale check URL,
              // owns classification for this validation identity.
              if (reconciliation.current.id !== inspected.run.id
                || reconciliation.current.attempt !== inspected.run.attempt)
                inspected = await inspection.actions.inspectFailure(ref.slug, reconciliation.current.id);
              const conclusion = String(inspected.run.conclusion ?? '').toLowerCase();
              if (conclusion === 'cancelled') {
                const prior = events.filter((event) => event.type === 'github.ci.cancelled-reconciled'
                  && event.payload?.key === reconciliation.key
                  && Number(event.payload?.runId) === inspected.run.id
                  && Number(event.payload?.attempt) === inspected.run.attempt).length;
                if (prior + 1 < CANCELLED_RUN_RECONCILIATIONS) {
                  (await record(taskId, 'github.ci.cancelled-reconciled', {
                    key: reconciliation.key, slug: ref.slug, number: ref.number,
                    candidateHead: ref.headSha, runId: inspected.run.id,
                    attempt: inspected.run.attempt, observation: prior + 1,
                  }));
                  reconciling.push(reconciliation.key);
                  continue;
                }
              }
              const checkContext = inspected.run.id === runId && check ? `${check.name}: ${check.state}\n${check.detail ?? ''}` : '';
              decisions.push((await terminalObservation(
                classifyGithubActionsFailure(inspected, { checkContext }),
                reconciliation.key,
              )));
            } catch (error) {
              inspectionFailures.push({ runId, error });
              actionReconciliationFailed = true;
              (await record(taskId, 'github.ci.inspection-failed', {
                ...ref, runId, detail: error instanceof Error ? error.message : String(error),
              }));
            }
          }
        }
        if (!decisions.length) {
          const everyFailedCheckSatisfied = Boolean(readiness.failedChecks?.length)
            && readiness.failedChecks!.every((check) => {
              const id = githubActionsRunIdFromUrl(check.url);
              return Boolean(id && satisfiedRunIds.has(id));
            });
          if (satisfied.length && everyFailedCheckSatisfied) return { status: 'checks-satisfied' };
          if (followed.length) {
            const replacement = followed[0]!;
            const state = String(replacement.run.conclusion ?? replacement.run.status).toLowerCase();
            return {
              status: 'waiting', prs: current, actorUserId,
              detail: `Following equivalent same-head GitHub Actions run ${replacement.run.id} (attempt ${replacement.run.attempt}), currently ${state}. The older cancellation is informational; no rerun, proposal change, or human action is needed.`,
            };
          }
          if (reconciling.length) return {
            status: 'waiting', prs: current, actorUserId,
            detail: `A current GitHub Actions run was cancelled with no replacement yet visible. ${BRAND} is performing bounded exact-head reconciliation before classification or rerun.`,
          };
          const providerFailure = classifyGithubCheckStates((readiness.failedChecks ?? []).map(check => check.state));
          if (providerFailure?.disposition === 'human') return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `${briefSummary}\n\n${providerFailure.reason}`,
            waitReason: providerFailure.waitReason,
            eligibleUserIds: [actorUserId],
          };
          if (providerFailure?.disposition === 'retry') {
            (await fallbackObservation(fallbackIdentityKey, providerFailure.disposition));
            return (await externalWait(fallbackIdentityKey,
              `${briefSummary}\n\nGitHub reports an interrupted check, but exact-head Actions inspection is unavailable. Waiting for a replacement without rerunning or reopening the proposal; admission is released while inspection is unavailable.`));
          }
          const permissionFailure = inspectionFailures.find(({ error }) =>
            error instanceof GithubActionsApiError && [401, 403].includes(error.status));
          if (permissionFailure || (runIds.length > 0 && !inspection.actions)) return {
            status: 'needs-human', prs: current, actorUserId, releaseAdmission: true,
            waitReason: 'GitHub Actions inspection unavailable',
            detail: `${briefSummary}\n\nExact-head Actions inspection is unavailable. Restore the GitHub App Actions read permission or inspect the run on GitHub before deciding whether code needs repair. Check text alone cannot establish the cause.`,
            eligibleUserIds: [actorUserId],
          };
          if (actionReconciliationFailed && runIds.length && !permissionFailure) return {
            status: 'retryable-error', prs: current, actorUserId,
            detail: `${briefSummary}\n\nExact-head GitHub Actions reconciliation was unavailable. Retrying inspection without rerunning or reopening the proposal.`,
          };
          const fallbackKey = fallbackIdentityKey;
          (await fallbackObservation(fallbackKey, 'revision'));
          const repairRequested = events.some((event) => event.type === 'github.ci.repair-requested'
            && event.payload?.key === fallbackKey);
          if (repairRequested) return (await externalWait(fallbackKey,
            `${briefSummary}\n\nThis exact terminal CI result was already sent for repair, but the pull-request candidate is unchanged. Waiting for a new run or candidate instead of waking Do again.`));
          (await record(taskId, 'github.ci.repair-requested', {
            key: fallbackKey, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
            runId: runIds[0] ?? 0, attempt: 0,
          }));
          return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: summary,
            ...(intentAuthorizedLanding ? { repair: { kind: 'ci' as const, preserveAuthorization: true,
              fingerprint: fallbackKey } } : {}),
          };
        }
        const detail = decisions.map(({ decision }) => renderGithubActionsFailure(decision)).join('\n\n').slice(0, 128_000);
        // Full diagnostics are for the agent; a person gets the brief form.
        const brief = decisions.map(({ decision }) => summarizeGithubActionsFailure(decision)).join('\n\n');
        // Reruns the failed jobs of one exact run; returns a decision only when
        // GitHub refuses. A run already running or queued again is no refusal
        // (#1861: GitHub's 403 "This workflow is already running" parked a task
        // on its owner for 18 h): it is recorded as this rerun, and landing
        // follows that attempt as after an accepted one. Only a real refusal
        // reaches a person, as a CI hold saying what to do on GitHub.
        const rerunRuns = new Set<string>();
        const rerun = async (
          candidate: (typeof decisions)[number], rerunNumber: number, reason?: string,
        ): Promise<GitHubMergeAuthorization | undefined> => {
          const { decision, key } = candidate;
          const { id, attempt, url } = decision.inspection.run;
          // A refusal stands until the next Confirm (Retry CI): later looks
          // hold again without asking GitHub again.
          const lastConfirm = events.filter((event) => event.type === 'task.confirmation-voted'
            && event.payload?.satisfied !== false).at(-1)?.seq ?? -1;
          const refused = events.filter((event) => event.type === 'github.ci.rerun-refused' && event.payload?.key === key
            && Number(event.payload?.runId) === id && Number(event.payload?.observedAttempt) === attempt
            && (event.seq ?? 0) > lastConfirm).at(-1);
          if (refused) return ciHold(`${brief}\n\n${String(refused.payload?.advice ?? '')}`, 'GitHub refused the CI rerun');
          // One rerun per run attempt: several failing checks can name the same
          // run (a check of an older duplicate run is classified by the newest),
          // and GitHub refuses the second request (#1861).
          const runAttempt = `${id}:${attempt}`;
          let underway = rerunRuns.has(runAttempt) || events.some((event) => event.type === 'github.ci.rerun-requested'
            && Number(event.payload?.runId) === id && Number(event.payload?.observedAttempt) === attempt
            && (reason !== 'confirmed-after-hold' || event.payload?.reason === 'confirmed-after-hold'));
          if (!underway) try {
            await inspection.actions!.rerun(ref.slug, id, true);
          } catch (error) {
            const refusal = classifyRerunRefusal(error, { slug: ref.slug, runId: id, runUrl: url, app: BRAND });
            if (refusal.kind === 'transient') return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `${brief}\n\nGitHub did not answer the automatic rerun: ${error instanceof Error ? error.message : String(error)}`,
            };
            if (refusal.kind === 'refused') {
              (await record(taskId, 'github.ci.rerun-refused', {
                ...ref, key, runId: id, observedAttempt: attempt, rerunNumber, ...(reason ? { reason } : {}),
                detail: error instanceof Error ? error.message : String(error), advice: refusal.advice,
              }));
              return ciHold(`${brief}\n\n${refusal.advice}`, 'GitHub refused the CI rerun');
            }
            underway = true;
          }
          rerunRuns.add(runAttempt);
          (await record(taskId, 'github.ci.rerun-requested', {
            ...ref, key, runId: id, observedAttempt: attempt, rerunNumber, ...(reason ? { reason } : {}),
            ...(underway ? { underway: true } : {}),
          }));
          return undefined;
        };
        // A target that moved on since this head may already carry the fix
        // (task 597: a restore fix landed while a PR without it kept failing
        // the rehearsal, and Confirm only re-read that failure). Before
        // rerunning a head that keeps failing, or asking a person about it,
        // test the proposal as it would land.
        const updateFromMovedTarget = async (): Promise<GitHubMergeAuthorization | undefined> => {
          if (!fairLanding || reviewCi || !ref.headSha || !readiness.baseSha) return undefined;
          const behind = await inspection.api.compare(ref.slug, readiness.baseSha, ref.headSha)
            .then((comparison) => comparison.behindBy > 0, () => false);
          return behind ? updateFromTarget(ref, current, (message) =>
            `${ref.slug.toLowerCase()}#${ref.number}:${ref.headSha}:${readiness.baseSha}:conflict:${message}`) : undefined;
        };
        // Each failed job is triaged before anyone is woken (src/integrations/
        // ci-triage.ts; #1140: an audit advisory, a test timing out on every
        // branch, a flake and two apt outages each woke the agent, which patched
        // master-wide problems into its own pull request and spent its repairs):
        // - infrastructure is rerun with backoff;
        // - a failure the target shares, or other branches share, waits for the
        //   target's fix, which is then brought in (#597, #553);
        // - a test failure this change does not touch is rerun once first;
        // - only what remains is this change's: Do repairs it, and it counts.
        // A person is reached only when that runs out, in plain words, with
        // Retry CI (Confirm) and Send to the agent.
        const fullDetail = detail;
        const failing = decisions.filter(({ decision }) => decision.disposition === 'revision' || decision.disposition === 'retry');
        const firstHuman = decisions.find(({ decision }) => decision.disposition === 'human');
        const runLinks = [...new Set(decisions.map(({ decision }) => decision.inspection.run.url).filter(Boolean))]
          .map((url) => `Run: ${url}`).join('\n');
        const heldAt = (candidate: (typeof decisions)[number]) => events.filter((event) => event.type === 'github.ci.held'
          && event.payload?.key === candidate.key && Number(event.payload?.runId) === candidate.decision.inspection.run.id
          && Number(event.payload?.attempt) === candidate.decision.inspection.run.attempt).at(-1)?.seq;
        // A hold a person answers with Retry CI (Confirm) or Send to the agent.
        // Its text says what failed and whose fault it is; the logs stay on
        // GitHub and in what the agent gets if it is sent to it.
        const ciHold = async (text: string, waitReason: string, links = true): Promise<GitHubMergeAuthorization> => {
          for (const candidate of [...failing, ...(firstHuman ? [firstHuman] : [])]) if (heldAt(candidate) === undefined) {
            const { id, attempt } = candidate.decision.inspection.run;
            (await record(taskId, 'github.ci.held', { key: candidate.key, slug: ref.slug, number: ref.number,
              candidateHead: ref.headSha, runId: id, attempt }));
          }
          const shown = `${text}${links && runLinks ? `\n\n${runLinks}` : ''}`;
          return {
            status: 'needs-human', prs: current, actorUserId, releaseAdmission: true,
            detail: shown, brief: shown, waitReason, eligibleUserIds: [actorUserId],
            ci: { repair: fullDetail },
          };
        };
        // Retry CI on a hold: this attempt stays failed until it runs again
        // (task #735: a billing lock lifted, yet each Confirm re-read the same
        // unstarted jobs). One rerun per Confirm.
        const retried = async (): Promise<GitHubMergeAuthorization | undefined> => {
          const held = [...failing, ...(firstHuman ? [firstHuman] : [])]
            .map((candidate) => ({ candidate, seq: heldAt(candidate) }))
            .filter((entry): entry is { candidate: (typeof decisions)[number]; seq: number } => entry.seq !== undefined);
          if (!held.length) {
            // A hold from before `github.ci.held` was recorded: its run's first
            // observation stands for it.
            if (!firstHuman) return undefined;
            const { id, attempt } = firstHuman.decision.inspection.run;
            const observed = events.find((event) => event.type === 'github.ci.terminal-observed'
              && event.payload?.key === firstHuman.key && Number(event.payload?.runId) === id
              && Number(event.payload?.attempt) === attempt)?.seq;
            if (observed === undefined) return undefined;
            held.push({ candidate: firstHuman, seq: observed });
          }
          const since = Math.min(...held.map((entry) => entry.seq));
          if (!events.some((event) => event.seq > since && event.type === 'task.confirmation-voted'
            && event.payload?.satisfied !== false)) return undefined;
          const reruns = events.filter((event) => event.type === 'github.ci.rerun-requested' && event.payload?.reason === 'confirmed-after-hold');
          for (const { candidate } of held) {
            const { id, attempt } = candidate.decision.inspection.run;
            if (reruns.some((event) => event.payload?.key === candidate.key && Number(event.payload?.runId) === id
              && Number(event.payload?.observedAttempt) === attempt)) continue;
            const rejected = await rerun(candidate, reruns.filter((event) => event.payload?.key === candidate.key).length + 1, 'confirmed-after-hold');
            if (rejected) return rejected;
          }
          return { status: 'waiting', prs: current, actorUserId, detail: 'Rerunning CI' };
        };
        const retry = await retried();
        if (retry) return retry;
        if (firstHuman) return (await ciHold(`${brief}\n\n${firstHuman.decision.reason}\n\nOnce it is resolved, Retry CI reruns the failed jobs.`,
          firstHuman.decision.waitReason ?? 'GitHub Actions needs attention', false));
        if (!failing.length) return {
          status: 'needs-revision', prs: current, actorUserId, detail,
          ...(intentAuthorizedLanding ? { repair: { kind: 'ci' as const, preserveAuthorization: true } } : {}),
        };

        const actions = inspection.actions!;
        const now = Date.now();
        // A completed run attempt never changes, so its triage is kept for
        // every poll (and for every task that consults the same run).
        // Another run's logs are read only for jobs that failed in a step one
        // of this run's failures did: nothing else could be the same failure.
        const ownSteps = new Set(failing.flatMap(({ decision }) => decision.inspection.failedJobs)
          .flatMap((job) => failedSteps(job).map((step) => unsharded(step.name))));
        const triagedRun = async (run: GithubActionsRun): Promise<FailedJob[]> => {
          const cacheKey = `${ref.slug.toLowerCase()}#${run.id}#${run.attempt}#${[...ownSteps].sort().join('|')}`;
          const cached = triagedRuns.get(cacheKey);
          if (cached) return cached;
          const jobs = triageFailedJobs(await actions.inspectFailure(ref.slug, run.id, {
            logsFor: (job) => failedSteps(job).some((step) => ownSteps.has(unsharded(step.name))),
          }));
          triagedRuns.set(cacheKey, jobs);
          if (triagedRuns.size > 200) triagedRuns.delete(triagedRuns.keys().next().value!);
          return jobs;
        };
        // The same failure on other branches' recent runs: one run (the newest
        // failure) per branch, at most five branches, from the last day.
        const elsewhereFailures = async (run: GithubActionsRun) => {
          const listed = await actions.listRuns(ref.slug, { workflow: run.workflowId || undefined, status: 'completed', perPage: 50 });
          // A manual release run failing (a store upload) is not CI failing: elsewhereCandidates reads CI runs only.
          const picked = elsewhereCandidates(listed.runs, run, (Date.parse(run.updatedAt) || now) - ELSEWHERE_WINDOW_MS);
          const failures: Array<ElsewhereFailure & { signature: string }> = [];
          for (const other of picked) {
            const jobs = await triagedRun(other).catch(() => []);
            for (const job of jobs) for (const signature of job.signatures)
              failures.push({ signature, branch: other.branch!, at: Date.parse(other.updatedAt) || 0, url: other.url });
          }
          return failures;
        };
        const targetEvidence = async (run: GithubActionsRun) => {
          if (!target) return undefined;
          const listed = await actions.listRuns(ref.slug, {
            workflow: run.workflowId || undefined, branch: target, event: 'push', status: 'completed', perPage: 5,
          });
          const latest = listed.runs.find((candidate) => candidate.branch === target && candidate.event === 'push');
          if (!latest) return undefined;
          const conclusion = String(latest.conclusion ?? '').toLowerCase();
          const jobs = conclusion === 'failure' ? await triagedRun(latest) : [];
          return { run: latest, jobs, evidence: { url: latest.url, conclusion, at: Date.parse(latest.updatedAt) || 0,
            signatures: new Set(jobs.flatMap((job) => job.signatures)) } satisfies TargetEvidence };
        };
        // What this run attempt shows, kept in the task's events so every
        // later look weighs the same facts. The target is read again each time:
        // its fix is what a waiting proposal is waiting for.
        type Facts = { jobs: FailedJob[]; elsewhere: Array<ElsewhereFailure & { signature: string }>; changedFiles?: string[] };
        const factsOf = async (candidate: (typeof decisions)[number]): Promise<Facts> => {
          const { run } = candidate.decision.inspection;
          const recorded = events.find((event) => event.type === 'github.ci.triaged' && event.payload?.key === candidate.key
            && Number(event.payload?.runId) === run.id && Number(event.payload?.attempt) === run.attempt)?.payload?.facts as Facts | undefined;
          if (recorded) return recorded;
          const jobs = triageFailedJobs(candidate.decision.inspection);
          const real = jobs.filter((job) => !job.infrastructure);
          const elsewhere = real.length ? await elsewhereFailures(run).catch(() => []) : [];
          const changedFiles = real.some((job) => job.tests.length) && readiness.baseSha && ref.headSha
            ? await inspection.api.compare(ref.slug, readiness.baseSha, ref.headSha).then((comparison) => comparison.files, () => undefined)
            : undefined;
          const facts: Facts = { jobs, elsewhere, ...(changedFiles ? { changedFiles } : {}) };
          (await record(taskId, 'github.ci.triaged', { key: candidate.key, slug: ref.slug, number: ref.number,
            candidateHead: ref.headSha, runId: run.id, attempt: run.attempt, facts }));
          return facts;
        };
        type Assessed = (typeof decisions)[number] & { facts: Facts; verdict: ReturnType<typeof decideCiFault>;
          targetRun?: Awaited<ReturnType<typeof targetEvidence>> };
        const assessed: Assessed[] = [];
        for (const candidate of failing) {
          const facts = await factsOf(candidate);
          const targetRun = await targetEvidence(candidate.decision.inspection.run).catch(() => undefined);
          const elsewhere = new Map<string, ElsewhereFailure[]>();
          for (const { signature, ...failure } of facts.elsewhere) elsewhere.set(signature, [...(elsewhere.get(signature) ?? []), failure]);
          // A later attempt nobody here asked for is a rerun too: a person
          // reran the failed jobs on GitHub (as a refused rerun's hold asks).
          const { run } = candidate.decision.inspection;
          const rerunOnGithub = run.attempt > 1 && !events.some((event) => event.type === 'github.ci.rerun-requested'
            && Number(event.payload?.runId) === run.id && Number(event.payload?.observedAttempt) === run.attempt - 1);
          const flakeReruns = events.filter((event) => event.type === 'github.ci.rerun-requested' && event.payload?.key === candidate.key
            && ['flake-check', 'elsewhere-check', 'unchanged-after-repair'].includes(String(event.payload?.reason))).length
            + (rerunOnGithub ? 1 : 0);
          const verdict = decideCiFault(facts.jobs, { target: targetRun?.evidence, elsewhere, changedFiles: facts.changedFiles, flakeReruns });
          // The task repairing this workflow never waits for the target: what
          // the target still fails is its own to fix, and nobody else's.
          if ((verdict.fault === 'target' || verdict.fault === 'elsewhere')
            && await repairsWorkflow(store, task, ref.slug, candidate.decision.inspection.run.name)) verdict.fault = 'repairing';
          assessed.push({ ...candidate, facts, verdict, targetRun });
        }
        const rank: Record<CiFault, number> = { 'this-change': 0, repairing: 1, unproven: 2, target: 3, elsewhere: 4, infrastructure: 5 };
        assessed.sort((a, b) => rank[a.verdict.fault] - rank[b.verdict.fault]);
        const worst = assessed[0]!;
        const targetName = target ?? 'the target';
        const said = `${describeFailure(worst.verdict)}. ${describeFault(worst.verdict, targetName)}`;
        const plainly = (next: string) => `${said} ${next}${runLinks ? `\n\n${runLinks}` : ''}`;
        const recordedFor = (type: string, key: string) => events.some((event) => event.type === type && event.payload?.key === key);
        const rerunsOf = (candidate: (typeof assessed)[number], reason: string, after = -1) => events.filter((event) =>
          event.type === 'github.ci.rerun-requested' && event.payload?.key === candidate.key
          && event.payload?.reason === reason && (event.seq ?? 0) > after);
        const rerunRequested = (candidate: (typeof assessed)[number]) => events.some((event) => event.type === 'github.ci.rerun-requested'
          && event.payload?.key === candidate.key && Number(event.payload?.runId) === candidate.decision.inspection.run.id
          && Number(event.payload?.observedAttempt) === candidate.decision.inspection.run.attempt);
        // Reruns every failing run once, for `reason`, unless already done.
        const rerunAll = async (reason: string, waiting: string): Promise<GitHubMergeAuthorization> => {
          for (const candidate of assessed) {
            if (rerunRequested(candidate)) continue;
            const rejected = await rerun(candidate, rerunsOf(candidate, reason).length + 1, reason);
            if (rejected) return rejected;
          }
          // A rerun of the failed jobs is an ordinary CI wait: admission is kept.
          return { status: 'waiting', prs: current, actorUserId, detail: plainly(waiting) };
        };
        // Waiting on a failure that is not this change's means someone is
        // fixing it: one repair task per repository and failure, shared by
        // every pull request that waits (src/integrations/shared-ci-failures.ts).
        // People hear of it once, and only when nobody could be put on it or it
        // has lasted hours.
        const awaitRepair = async (reason: string): Promise<GitHubMergeAuthorization> => {
          const repository = (await enrolledGithubRepository(task.projectId, ref.slug));
          const onTarget = worst.verdict.fault === 'target';
          const run = onTarget ? worst.targetRun!.run : worst.decision.inspection.run;
          // What several branches share is fixed on the default branch, even
          // for a sub-task that lands on its parent's.
          const branch = onTarget || !repository ? targetName : repository.defaultBranch;
          // The same failure before and after the branch was green is two.
          // Unknown (GitHub did not answer): the next look asks.
          const lastPassedRunId = await actions.listRuns(ref.slug, {
            workflow: run.workflowId || undefined, branch, event: 'push', status: 'success', perPage: 1,
          }).then(({ runs }) => runs.find((candidate) => candidate.branch === branch
            && candidate.conclusion?.toLowerCase() === 'success')?.id ?? 0, () => undefined);
          const shared: SharedFailure | undefined = repository && lastPassedRunId !== undefined ? {
            repository, projectId: task.projectId, branch, lastPassedRunId,
            signatures: worst.verdict.deciding.flatMap((job) => job.signatures),
            run, onBranch: onTarget,
            failure: describeFailure(worst.verdict), branches: worst.verdict.branches,
          } : undefined;
          const state = shared ? (await ensureSharedRepair(store, shared, now)) : undefined;
          const repair = state?.repair;
          const pointer = repair && 'taskId' in repair ? (await store.taskPointerAsync(repair.taskId)) : undefined;
          const project = pointer ? (await store.getProject(pointer.projectId)) : undefined;
          const organization = project?.organizationId ? (await store.getOrganization(project.organizationId)) : undefined;
          const name = pointer ? (pointer.num != null ? `#${pointer.num}` : 'Its repair task') : '';
          const url = pointer && project ? consoleOrigin() + taskPath(pointer, project, organization) : undefined;
          const status = (who: string) => repair?.state === 'working' ? `${who} is fixing it`
            : repair?.state === 'finished' ? `${who} finished, but it has not passed CI yet`
              : repair?.state === 'starting' ? 'a task to fix it is starting'
                : repair ? 'no task could be started to fix it' : 'its fix';
          const summary = `Waiting for ${branch}: ${status(name)}`;
          const linked = status(url ? `[${name}](${url})` : name);
          if (shared && state && (await claimSharedFailureNotice(store, shared, state, now))) {
            const why = state.repair.state === 'none' && state.repair.reason ? ` (${state.repair.reason})` : '';
            (await record(taskId, 'task.mentioned', { recipients: ['@admins'], by: 'tavya', ask: false,
              text: `${branch} needs a fix in ${ref.slug}: ${linked}${why}. ${describeFailure(worst.verdict)} (${shared.run.url}).${
                state.repair.state === 'none' ? '' : ' It has lasted over 4 hours.'} Pull requests that fail the same way wait for it.`.slice(0, 900) }));
          }
          return {
            status: 'waiting', prs: current, actorUserId, releaseAdmission: true, waitReason: summary,
            ...(repair && 'taskId' in repair && url ? { repairTask: { id: repair.taskId, ...(pointer?.num != null ? { num: pointer.num } : {}), url } } : {}),
            detail: plainly(`${reason} Waiting for "${branch}": ${linked}. The fix is then brought into this pull request and CI runs again. Nothing for this task's agent to repair.`),
          };
        };
        // A rerun asked for this very attempt: GitHub has not started it yet.
        if (assessed.some(rerunRequested)) return { status: 'waiting', prs: current, actorUserId,
          detail: plainly('Rerunning the failed jobs.') };

        // The target was failing the same way, or other branches were, and is
        // no longer: its fix may be all this head lacks (#597). Bring it in
        // before anything else is tried.
        if (worst.verdict.fault !== 'target'
          && assessed.some((candidate) => recordedFor('github.ci.target-red', candidate.key) || recordedFor('github.ci.elsewhere-red', candidate.key))) {
          const updated = await updateFromMovedTarget();
          if (updated) return updated;
        }
        switch (worst.verdict.fault) {
          case 'infrastructure': {
            // Reruns since a person's last Retry CI count; each Retry starts afresh.
            const afterRetry = Math.max(-1, ...rerunsOf(worst, 'confirmed-after-hold').map((event) => event.seq ?? -1));
            const done = rerunsOf(worst, 'infrastructure', afterRetry).length;
            const failedAt = Date.parse(worst.decision.inspection.run.updatedAt) || now;
            const due = nextInfrastructureRerunAt(failedAt, done);
            if (due === undefined) {
              const updated = await updateFromMovedTarget();
              if (updated) return updated;
              return ciHold(`${said} It failed ${done + 1} times in a row, with automatic reruns in between.`, 'CI keeps failing on GitHub’s side');
            }
            if (now < due) return { status: 'waiting', prs: current, actorUserId, releaseAdmission: true,
              detail: plainly(`Rerunning the failed jobs at ${new Date(due).toISOString().slice(11, 16)} UTC.`) };
            return rerunAll('infrastructure', 'Rerunning the failed jobs.');
          }
          case 'unproven':
            return rerunAll('flake-check', 'Rerunning the failed jobs once to see whether it is flaky.');
          case 'target': {
            const run = worst.targetRun!.run;
            const checks = [...new Set(worst.verdict.deciding.map(describeFailedJob))];
            if (!events.some((event) => event.type === 'github.ci.target-red' && event.payload?.key === worst.key
              && Number(event.payload?.targetRunId) === run.id)) {
              (await record(taskId, 'github.ci.target-red', {
                key: worst.key, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
                target, targetRunId: run.id, checks,
              }));
            }
            return awaitRepair(`"${targetName}" fails the same check on its own latest run (${run.url}).`);
          }
          case 'elsewhere': {
            if (!rerunsOf(worst, 'elsewhere-check').length) return rerunAll('elsewhere-check', 'Rerunning the failed jobs once first.');
            // The target may have the fix already.
            const updated = await updateFromMovedTarget();
            if (updated) return updated;
            const branches = worst.verdict.branches ?? [];
            if (!recordedFor('github.ci.elsewhere-red', worst.key))
              (await record(taskId, 'github.ci.elsewhere-red', { key: worst.key, slug: ref.slug, number: ref.number,
                candidateHead: ref.headSha, branches }));
            return awaitRepair(`It fails on ${branches.slice(0, 5).join(', ')} too.`);
          }
          case 'repairing':
          case 'this-change':
            break;
        }

        // This change's own failure. Before the agent repairs it, bring in a
        // target that may already carry the fix: one that was failing the same
        // way (#597), or that has since changed the files the failure names —
        // otherwise the agent re-makes a fix master already has (#1140).
        const revision = worst;
        const named = new Set(revision.verdict.deciding.flatMap((job) => job.files));
        if (named.size && target && ref.headSha && fairLanding && !reviewCi
          && !events.some((event) => event.type === 'github.ci.target-related-change' && event.payload?.candidateHead === ref.headSha)) {
          const moved = await inspection.api.compare(ref.slug, ref.headSha, target).catch(() => undefined);
          const overlap = (moved?.files ?? []).filter((file) => named.has(file));
          if (moved && moved.aheadBy > 0 && overlap.length) {
            (await record(taskId, 'github.ci.target-related-change', { key: revision.key, slug: ref.slug, number: ref.number,
              candidateHead: ref.headSha, target, files: overlap.slice(0, 20) }));
            return updateFromTarget(ref, current, (message) =>
              `${ref.slug.toLowerCase()}#${ref.number}:${ref.headSha}:${target}:conflict:${message}`);
          }
        }
        const repairRequested = recordedFor('github.ci.repair-requested', revision.key);
        // The key pins the head, so a repair that is already recorded means
        // Do resubmitted the exact revision: it found nothing to fix. Only a
        // new run can change GitHub's answer, so start one (task 389). A
        // second failure on the same revision is evidence the agent missed
        // something, which a person must weigh.
        if (repairRequested) {
          const updated = await updateFromMovedTarget();
          if (updated) return updated;
          if (rerunsOf(revision, 'unchanged-after-repair').length)
            return ciHold(`${describeFailure(revision.verdict)}. The agent found nothing to fix in this change, and it failed again after a rerun.`,
              'CI failed again after a rerun');
          return (await rerun(revision, 1, 'unchanged-after-repair'))
            ?? { status: 'waiting', prs: current, actorUserId, detail: 'Rerunning CI' };
        }
        (await record(taskId, 'github.ci.repair-requested', {
          key: revision.key, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
          runId: revision.decision.inspection.run.id, attempt: revision.decision.inspection.run.attempt,
        }));
        const why = `Why this comes to you: ${describeFailure(revision.verdict)}. ${describeFault(revision.verdict, targetName)}`
          + ` If "${targetName}" has moved on since this branch, merge it in first and check that the failure remains: do not re-make a fix it already has.`;
        return {
          status: 'needs-revision', prs: current, actorUserId, detail: `${why}\n\n${detail}`,
          brief: `${describeFailure(revision.verdict)}. ${describeFault(revision.verdict, targetName)}${runLinks ? `\n\n${runLinks}` : ''}`,
          ...(intentAuthorizedLanding ? { repair: { kind: 'ci' as const, preserveAuthorization: true,
            fingerprint: revision.key } } : {}),
        };
      };
      // GitHub reports BEHIND only under strict required checks, which a
      // parent's task branch cannot carry: they would also reject its agents'
      // own pushes. A sub-task landing there is karmax's own integration, so
      // karmax enforces freshness itself (GH-26); every other target keeps its
      // repository's policy.
      const parentBranch = task.parentTaskId
        ? ((await store.currentWorld(task.parentTaskId)) as WorldHandle | undefined)?.branch
        : undefined;
      for (let ref of prs) {
        // Upstream maintainers, not this project, own landing a proposal from
        // a fork; it is observed like any external landing authority.
        const refAuthority: LandingAuthority = ref.headRepository ? 'external' : landingAuthority;
        let live;
        try {
          live = await api.get(ref.slug, ref.number);
        } catch (error) {
          return errorDecision(error, [...settled, ref, ...prs.slice(settled.length + 1)]);
        }
        let next: TaskPullRequest = {
          ...ref, state: live.state, merged: live.merged,
          ...(live.headSha ? { headSha: live.headSha } : {}),
          ...(live.nodeId ? { nodeId: live.nodeId } : {}),
        };
        let current = [...settled, next, ...prs.slice(settled.length + 1)];
        const participant = (
          owner: GithubLandingParticipant['owner'],
          state: GithubLandingParticipant['state'],
        ): GithubLandingParticipant | undefined => live.base ? {
          key: `${ref.slug.toLowerCase()}#${ref.number}`,
          repo: ref.repo,
          slug: ref.slug,
          number: ref.number,
          ...(live.headSha ? { headSha: live.headSha } : ref.headSha ? { headSha: ref.headSha } : {}),
          target: live.base,
          domain: `github:${ref.slug.toLowerCase()}:${live.base}`,
          owner,
          state,
        } : undefined;
        if (live.merged) {
          if (ref.headSha && live.headSha !== ref.headSha) return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: 'The merged pull request does not contain the reviewed head. Open a new pull request for the current proposal.',
          };
          if (!live.base) {
            return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `GitHub reports pull request ${ref.slug}#${ref.number} merged but did not report its target branch; local coherence cannot be established yet.`,
            };
          }
          const localSync = ref.headRepository ? {} as { sha?: string }
            : await syncGithubTargetToLocal(handle, ref, live.base, live.mergeCommitSha);
          lastSha = live.mergeCommitSha ?? localSync.sha ?? lastSha;
          const landedParticipant = participant('merged', 'merged');
          if (landedParticipant) participants.push(landedParticipant);
          settled.push(next);
          continue;
        }
        if (live.state === 'closed') {
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `Pull request ${ref.slug}#${ref.number} was closed without merging. Reopen it on GitHub and retry, send the task back to Do, or cancel it.`,
          };
        }
        if (fairLanding && ref.headSha && live.headSha && ref.headSha !== live.headSha) {
          const requested = events.findLast((event) => event.type === 'github.pr.branch-update-requested'
            && event.payload?.slug === ref.slug && Number(event.payload?.number) === ref.number
            && event.payload?.expectedHeadSha === ref.headSha);
          if (requested) {
            (await record(taskId, 'github.pr.branch-updated', {
              ...ref, actorUserId, previousHeadSha: ref.headSha, headSha: live.headSha,
            }));
            ref = { ...next, headSha: live.headSha };
            next = ref;
            current = [...settled, next, ...prs.slice(settled.length + 1)];
          }
        }
        if (!ref.headSha || !live.headSha || ref.headSha !== live.headSha) {
          (await record(taskId, 'github.merge.review-stale', { ...ref, reviewedHead: ref.headSha, liveHead: live.headSha }));
          if (intentAuthorizedLanding) {
            (await record(taskId, 'github.merge.authorization-revoked', {
              ...ref, reason: 'head-changed-outside-repair', reviewedHead: ref.headSha, liveHead: live.headSha,
            }));
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `Pull request ${ref.slug}#${ref.number} changed outside ${BRAND}'s authorized repair cycle. Inspect the new head and send the proposal through human Review before landing.`,
              repair: { kind: 'head-changed', preserveAuthorization: false },
            };
          }
          return {
            status: 'stale-review', prs: [...settled, next, ...prs.slice(settled.length + 1)], actorUserId,
            detail: `Pull request ${ref.slug}#${ref.number} changed after Review. Review the new head before merging.`,
            eligibleUserIds: [actorUserId],
          };
        }
        // Current explicit-PR workflows classify GitHub's live policy state:
        // proposal failures return to Do, external decisions wait for a human,
        // and only genuinely transient checks/queues remain a polling wait.
        let readiness: GithubPullRequestReadiness | undefined;
        let readinessError: unknown;
        const inspection = (await inspectionFor(ref.slug));
        const inspectionApi = inspection.api;
        const freshnessTarget = parentBranch && live.base === parentBranch ? parentBranch : undefined;
        // A head without the parent branch's tip passed CI on an older base:
        // read it as BEHIND, so the paths below update it and wait for new CI.
        const readinessOf = async (): Promise<GithubPullRequestReadiness> => {
          const observed = await inspectionApi.readiness(ref.slug, ref.number);
          if (!freshnessTarget || !['CLEAN', 'UNSTABLE'].includes(observed.mergeStateStatus)) return observed;
          const comparison = await inspectionApi.compare(ref.slug, freshnessTarget, observed.headSha);
          return comparison.behindBy > 0 ? { ...observed, mergeStateStatus: 'BEHIND',
            ...(comparison.baseSha ? { baseSha: comparison.baseSha } : {}) } : observed;
        };
        const repairFingerprint = (kind: 'conflict' | 'base-moved', suffix?: string) =>
          readiness?.baseSha ? `${ref.slug.toLowerCase()}#${ref.number}:${ref.headSha ?? 'unknown'}:${readiness.baseSha}:${kind}${suffix ? `:${suffix}` : ''}` : undefined;
        if (live.nodeId) {
          try {
            readiness = await readinessOf();
          } catch (error) {
            // Readiness enriches the decision, but a head-bound REST landing
            // may still succeed when GraphQL is degraded or incomplete.
            readinessError = error;
          }
          if (readiness?.mergeable === 'CONFLICTING' || readiness?.mergeStateStatus === 'DIRTY') {
            return {
              status: 'needs-revision',
              prs: current,
              actorUserId,
              detail: intentAuthorizedLanding
                ? fairLanding
                  ? `Pull request ${ref.slug}#${ref.number}${prCheckoutPhrase(handle, ref)} conflicts with the latest target or landing candidate. It has no ${BRAND} admission slot; resolve it against the newest target, verify it, and request landing again.`
                  : `Pull request ${ref.slug}#${ref.number}${prCheckoutPhrase(handle, ref)} conflicts with the latest target or merge group. GitHub has ejected this entry; resolve it against the newest target and reopen it for automated integration review.`
                : `Pull request ${ref.slug}#${ref.number}${prCheckoutPhrase(handle, ref)} conflicts with its target. Resolve it in the task branch, reopen the proposal, and review the new head.`,
              ...(intentAuthorizedLanding ? { repair: { kind: 'conflict' as const, preserveAuthorization: true,
                ...(repairFingerprint('conflict') ? { fingerprint: repairFingerprint('conflict') } : {}) } } : {}),
            };
          }
          // A reviewed draft is marked ready by tavya's GitHub App, never a
          // person's account (#1202): the task's agent cannot (no `gh`
          // login), and nothing a person decides is left in it.
          if (readiness?.draft) {
            const marked = reviewCi ? undefined : (await markDraftReady(ref, live.nodeId, inspection));
            if (marked?.ready) return {
              status: 'waiting', prs: current, actorUserId,
              detail: `${BRAND} marked pull request ${ref.slug}#${ref.number} ready for review; waiting for its checks.`,
            };
            if (marked && 'unreachable' in marked) return errorDecision(marked.unreachable, current);
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `Pull request ${ref.slug}#${ref.number} is a draft${marked ? ` and ${BRAND} could not mark it ready: ${marked.why}` : ''}. Mark it ready for review on GitHub and retry, send it back to Do, or cancel it.`,
            };
          }
          if (readiness?.checks === 'FAILURE' || readiness?.checks === 'ERROR') {
            const checkDecision = await ciFailureDecision(ref, readiness, current, inspection, live.base);
            if (checkDecision.status !== 'checks-satisfied') return checkDecision;
            // GitHub's rollup can briefly retain an older cancelled duplicate
            // after an equivalent run on this exact head succeeds. The
            // canonical validation is green even though that stale projection
            // still says FAILURE/UNSTABLE.
            readiness = { ...readiness, checks: 'SUCCESS', failedChecks: undefined,
              ...(readiness.mergeStateStatus === 'UNSTABLE' ? { mergeStateStatus: 'CLEAN' as const } : {}) };
          }
          if (readiness?.reviewDecision === 'CHANGES_REQUESTED') {
            if (intentAuthorizedLanding)
              (await record(taskId, 'github.merge.authorization-revoked', { ...ref, reason: 'changes-requested' }));
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `GitHub reviewers requested changes on pull request ${ref.slug}#${ref.number}. Inspect their review comments and update the proposal.`,
              ...(intentAuthorizedLanding ? { repair: { kind: 'changes-requested' as const, preserveAuthorization: false } } : {}),
            };
          }
          if (!intentAuthorizedLanding && readiness?.mergeStateStatus === 'BEHIND') {
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `Pull request ${ref.slug}#${ref.number} must be updated with its target branch before it can merge. Refresh the task branch, resolve any resulting conflict, and review the new head.`,
            };
          }
        }
        if (reviewCi) {
          settled.push(next);
          continue;
        }
        // Native queue CI runs on a speculative merge-group commit, so the PR
        // head can remain completely green after GitHub ejects it. Correlate
        // the durable timeline removal with *our latest enqueue event*; older
        // removals must not poison a repaired PR that has since rejoined.
        if (fairLanding && observeOnly && !readiness?.mergeQueueEntryId
          && readiness?.removedFromMergeQueue) {
          const latestEnqueue = events.findLast((event) => event.type === 'github.pr.queued'
            && event.payload?.slug === ref.slug && Number(event.payload?.number) === ref.number
            && (!event.payload?.headSha || event.payload.headSha === ref.headSha));
          const removedAt = Date.parse(readiness.removedFromMergeQueue.createdAt);
          if (latestEnqueue && Number.isFinite(removedAt) && removedAt >= latestEnqueue.ts - 2_000) {
            const removal = readiness.removedFromMergeQueue;
            const failedChecks = removal.beforeCommitSha
              ? await inspectionApi.failedChecksForRef(ref.slug, removal.beforeCommitSha).catch(() => [])
              : [];
            const reason = removal.reason?.trim() || 'GitHub did not expose a removal reason.';
            const renderedChecks = failedChecks.slice(0, 12).map((check) => {
              const detail = check.detail?.trim();
              return `- ${check.name}: ${check.state}${check.url ? ` (${check.url})` : ''}${detail ? `\n${detail.slice(0, 12_000)}` : ''}`;
            });
            (await record(taskId, 'github.pr.queue-ejected', {
              ...ref, actorUserId, reason, removedAt: removal.createdAt,
              ...(removal.beforeCommitSha ? { mergeGroupSha: removal.beforeCommitSha } : {}),
              failedChecks: failedChecks.map((check) => ({ name: check.name, state: check.state, url: check.url })),
            }));
            const detail = [
              `GitHub removed pull request ${ref.slug}#${ref.number} from its merge queue: ${reason}`,
              ...(removal.beforeCommitSha
                ? [`Speculative merge-group commit: ${removal.beforeCommitSha}`]
                : []),
              ...(renderedChecks.length
                ? ['Failed merge-group checks:', ...renderedChecks]
                : ['GitHub exposed no failed check output for the speculative commit; the queue removal reason above is the complete available diagnostic.']),
            ].join('\n').slice(0, 64_000);
            // A deliberate human dequeue is an external decision: never undo
            // it by entering fallback or re-enqueueing. Automated ejections go
            // to Do with the exact failure unless structured check states require
            // inspection or retry. Check descriptions never establish ownership.
            if (/\buser\b|manual|request(?:ed|ing)? (?:a )?remov|dequeue/i.test(reason)) {
              return {
                status: 'needs-human', prs: current, actorUserId, detail,
                eligibleUserIds: [actorUserId],
              };
            }
            const conflict = /conflict/i.test(reason);
            if (!conflict) {
              const providerFailure = classifyGithubCheckStates(failedChecks.map(check => check.state));
              if (providerFailure) {
                const runId = failedChecks.map((check) => githubActionsRunIdFromUrl(check.url))
                  .find((id): id is number => Boolean(id)) ?? 0;
                const key = githubRequiredCheckKey({
                  repository: ref.slug, pullRequest: ref.number, headSha: ref.headSha ?? 'unknown',
                  workflowId: 0, check: failedChecks.map((check) => check.name).sort().join('|') || 'merge-group',
                });
                const observationKey = `${key}:run:${runId}:attempt:0:state:${providerFailure.disposition}`;
                const observed = events.some((event) => event.type === 'github.ci.terminal-observed'
                  && (event.payload?.observationKey === observationKey || event.payload?.key === key));
                if (!observed) (await record(taskId, 'github.ci.terminal-observed', {
                  key, observationKey, slug: ref.slug, number: ref.number, candidateHead: ref.headSha,
                  runId, attempt: 0, disposition: providerFailure.disposition, inspectionUnavailable: true,
                }));
                if (providerFailure.disposition === 'human') return {
                  status: 'needs-human', prs: current, actorUserId, detail, releaseAdmission: true,
                  waitReason: providerFailure.waitReason,
                  eligibleUserIds: [actorUserId],
                };
                if (providerFailure.disposition === 'retry') return {
                  status: 'retryable-error', prs: current, actorUserId, detail: `${detail}\n\nThe speculative queue check failed transiently. Retrying GitHub inspection without reopening the proposal.`,
                  releaseAdmission: true,
                };
              }
            }
            return {
              status: 'needs-revision', prs: current, actorUserId, detail,
              repair: { kind: conflict ? 'conflict' : 'ci', preserveAuthorization: true,
                ...(conflict && removal.beforeCommitSha
                  ? { fingerprint: `${ref.slug.toLowerCase()}#${ref.number}:${ref.headSha ?? 'unknown'}:${removal.beforeCommitSha}:conflict` }
                  : {}) },
            };
          }
        }
        if (frontHeldExact && (readiness?.mergeQueueEntryId || readiness?.autoMerge)) {
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `Pull request ${ref.slug}#${ref.number} is already controlled by GitHub's merge queue or auto-merge. Remove it there before retrying: this workflow keeps one authoritative ${BRAND} queue position through exact-candidate review and repair.`,
            eligibleUserIds: [actorUserId],
          };
        }
        if (frontHeldExact && readiness?.checksUnavailable) {
          if (inspection.connectionId && typeof (deps.githubApp as any).invalidateInstallationToken === 'function')
            deps.githubApp.invalidateInstallationToken(inspection.connectionId);
          const appSlug = typeof (deps.githubApp as any).status === 'function'
            ? (await deps.githubApp.status()).appSlug
            : undefined;
          return {
            status: 'waiting', prs: current, actorUserId,
            detail: `GitHub has not granted ${BRAND} read access to CI for ${ref.slug}#${ref.number}. `
              + 'Grant the GitHub App read-only Checks and Commit statuses permissions, then approve the updated installation permissions; '
              + `this task will retain the front landing slot and retry automatically.${appSlug
                ? ` App settings: https://github.com/settings/apps/${appSlug}/permissions`
                : ''}`,
          };
        }
        if (!frontHeldExact && intentAuthorizedLanding && (readiness?.mergeQueueEntryId
          || (readiness?.autoMerge && (!fairLanding || readiness.mergeStateStatus !== 'BEHIND')))) {
          const entryIds = readiness.mergeQueueEntryId ? [readiness.mergeQueueEntryId] : [];
          if (fairLanding) {
            queued = true;
            queuedOwner = readiness.mergeQueueEntryId ? 'provider'
              : refAuthority === 'external' ? 'external' : 'provider';
            pendingDetail = readiness.mergeQueueEntryId
              ? 'GitHub is validating the pull requests in its merge queue.'
              : 'GitHub auto-merge is waiting for repository requirements.';
            const activeParticipant = participant(queuedOwner, 'queued');
            if (activeParticipant) participants.push(activeParticipant);
            settled.push(next);
            continue;
          }
          return {
            status: 'queued', prs: current, actorUserId,
            detail: readiness.mergeQueueEntryId
              ? 'GitHub is validating this pull request in its merge queue.'
              : 'GitHub auto-merge is waiting for repository requirements.',
            providerQueue: { state: 'validating', ...(entryIds.length ? { entryIds } : {}) },
            landingOwner: readiness.mergeQueueEntryId ? 'provider' : refAuthority === 'external' ? 'external' : 'provider',
          };
        }
        const reviewEvents = events;
        const mirroredReviews = reviewEvents.filter((event) =>
          event.type === 'github.pr.review-approved'
          && event.payload?.slug === ref.slug && event.payload?.number === ref.number
          && event.payload?.actorUserId === reviewerUserId);
        const alreadyMirrored = reviewEvents.some((event) =>
          (event.type === 'github.pr.review-approved'
            || (event.type === 'github.pr.review-skipped'
              && /cannot approve your own pull request|can not approve your own pull request/i.test(String(event.payload?.detail ?? ''))))
          && event.payload?.slug === ref.slug && event.payload?.number === ref.number
          && event.payload?.headSha === ref.headSha && event.payload?.actorUserId === reviewerUserId);
        const exactHeadConfirmed = currentHeadVoters.includes(reviewerUserId);
        if (intentAuthorizedLanding && readiness?.reviewDecision === 'REVIEW_REQUIRED'
          && mirroredReviews.length > 0 && !exactHeadConfirmed) {
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `Repository policy requires a fresh human approval of repaired pull request ${ref.slug}#${ref.number}. This PR is parked outside the provider queue; authorize the merge here after reviewing the current head, or approve it on GitHub and retry.`,
            eligibleUserIds: [reviewerUserId],
          };
        }
        const mayMirrorApproval = exactHeadConfirmed
          || (!intentAuthorizedLanding && voters.includes(reviewerUserId))
          || (intentAuthorizedLanding && mirroredReviews.length === 0 && voters.includes(reviewerUserId));
        // An author's approval of their own upstream proposal means nothing there.
        if (mayMirrorApproval && !alreadyMirrored && !ref.headRepository) {
          await reviewApi.approve(ref.slug, ref.number, ref.headSha,
            `Approved in ${BRAND} after reviewing this exact pull-request head.`)
            .then(async () => (await record(taskId, 'github.pr.review-approved', { ...ref, actorUserId: reviewerUserId })))
            .catch(async (error) => (await record(taskId, 'github.pr.review-skipped', {
              ...ref, actorUserId: reviewerUserId, detail: error instanceof Error ? error.message : String(error),
            })));
        }
        // A mirrored approval may have satisfied GitHub's own required-review
        // rule. Re-read only when that rule was previously blocking; if it still
        // is, this is a real external-human wait rather than an opaque merge poll.
        // Upstream maintainers' review is part of their landing, observed below.
        if (readiness?.reviewDecision === 'REVIEW_REQUIRED' && !ref.headRepository) {
          try {
            readiness = await readinessOf();
          } catch (error) {
            return errorDecision(error, current);
          }
          if (readiness.checks === 'FAILURE' || readiness.checks === 'ERROR') {
            const checkDecision = await ciFailureDecision(ref, readiness, current, inspection, live.base);
            if (checkDecision.status !== 'checks-satisfied') return checkDecision;
            readiness = { ...readiness, checks: 'SUCCESS', failedChecks: undefined,
              ...(readiness.mergeStateStatus === 'UNSTABLE' ? { mergeStateStatus: 'CLEAN' as const } : {}) };
          }
          if (readiness.reviewDecision === 'CHANGES_REQUESTED') {
            if (intentAuthorizedLanding)
              (await record(taskId, 'github.merge.authorization-revoked', { ...ref, reason: 'changes-requested' }));
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `GitHub reviewers requested changes on pull request ${ref.slug}#${ref.number}. Inspect their review comments and update the proposal.`,
              ...(intentAuthorizedLanding ? { repair: { kind: 'changes-requested' as const, preserveAuthorization: false } } : {}),
            };
          }
          if (readiness.reviewDecision === 'REVIEW_REQUIRED') {
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `Pull request ${ref.slug}#${ref.number} still requires a GitHub review under repository policy. Complete that review on GitHub, then retry here.`,
            };
          }
        }
        // v1.21 separates read-only participant classification from every
        // landing mutation.  The workflow first preflights ALL PRs; only after
        // that barrier succeeds may it ask provider queues to claim unowned
        // participants or acquire the exact fallback domains.
        if (participantPreflight) {
          if (!readiness) {
            if (readinessError) return { ...errorDecision(readinessError, current), participants };
            return {
              status: 'retryable-error', prs: current, actorUserId, participants,
              detail: `GitHub did not expose policy and check state for ${ref.slug}#${ref.number}; the multi-repository preflight will not mutate any participant without it.`,
            };
          }
          if (!live.base) return {
            status: 'retryable-error', prs: current, actorUserId, participants,
            detail: `GitHub did not report the target branch for pull request ${ref.slug}#${ref.number}; multi-repository landing cannot identify its scheduler domain.`,
          };
          observations.push(createHash('sha256').update(JSON.stringify([ref.slug, ref.number, readiness])).digest('hex'));
          const planned = participant(
            refAuthority === 'external' ? 'external'
              : refAuthority === 'karmax' ? 'karmax' : 'unowned',
            refAuthority === 'external' ? 'queued' : 'ready',
          );
          if (planned) participants.push(planned);
          settled.push(next);
          continue;
        }
        if (frontHeldExact) {
          if (!readiness) {
            if (readinessError) return errorDecision(readinessError, current);
            return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `GitHub did not expose policy and check state for ${ref.slug}#${ref.number}; ${BRAND} cannot certify the exact candidate yet.`,
            };
          }
          if (readiness.mergeStateStatus === 'BEHIND') {
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `Pull request ${ref.slug}#${ref.number} is behind its target. While this task retains the front landing slot, update the task branch from the target, resolve any conflicts, and rebuild the exact candidate.`,
              repair: { kind: 'base-moved', preserveAuthorization: true,
                ...(repairFingerprint('base-moved') ? { fingerprint: repairFingerprint('base-moved') } : {}) },
            };
          }
          if (['PENDING', 'EXPECTED'].includes(readiness.checks ?? '')) {
            return {
              status: 'waiting', prs: current, actorUserId,
              detail: 'Waiting for CI on the exact pull-request head while this task retains the front landing slot.',
            };
          }
          // GitHub commonly reports UNKNOWN for a short window while it
          // recomputes mergeability after the target moves. That is neither a
          // repository-policy decision nor grounds to eject the task: keep the
          // authoritative front slot and poll until GitHub has a real answer.
          if (readiness.mergeable === 'UNKNOWN' || readiness.mergeStateStatus === 'UNKNOWN') {
            return {
              status: 'waiting', prs: current, actorUserId,
              detail: `GitHub is still computing mergeability for ${ref.slug}#${ref.number}; this task retains the front landing slot and will retry automatically.`,
            };
          }
          if (readiness.mergeStateStatus !== 'CLEAN') {
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `GitHub reports ${readiness.mergeStateStatus} for ${ref.slug}#${ref.number}. The task is being released from the landing queue until repository policy or PR state is resolved.`,
              eligibleUserIds: [actorUserId],
            };
          }
          const mergeMethod = actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge';
          if (mergeMethod !== 'merge') {
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `Repository policy requests ${mergeMethod} landing for ${ref.slug}, but an exact reviewed head can only be advanced atomically with a merge commit strategy. Change the repository landing policy or use a workflow that can validate the provider-generated ${mergeMethod} candidate.`,
              eligibleUserIds: [actorUserId],
            };
          }
          if (!live.base) {
            return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `GitHub did not report the target branch for pull request ${ref.slug}#${ref.number}; exact landing cannot proceed safely.`,
            };
          }
          if (inspectExact) {
            settled.push(next);
            continue;
          }
          let advanced;
          try { advanced = await api.fastForwardTarget(ref.slug, live.base, ref.headSha); }
          catch (error) { return errorDecision(error, current); }
          if (advanced.updated) {
            const landed: TaskPullRequest = { ...next, state: 'closed', merged: true };
            const localSync = await syncGithubTargetToLocal(handle, ref, live.base, ref.headSha);
            lastSha = ref.headSha;
            settled.push(landed);
            (await record(taskId, 'github.pr.merged', {
              ...ref, sha: ref.headSha, actorUserId, strategy: 'front-held-exact-fast-forward',
            }));
            await landedOnGithub(handle, ref, live.base, ref.headSha, readiness.baseSha);
            continue;
          }
          if (/fast.?forward|behind|reference update failed|not a valid head/i.test(advanced.message)) {
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `The target moved outside ${BRAND}'s landing coordinator before exact head ${ref.headSha} could land for ${ref.slug}#${ref.number}: ${advanced.message}. Repair against that live target while retaining the front slot.`,
              repair: { kind: 'base-moved', preserveAuthorization: true,
                ...(repairFingerprint('base-moved', advanced.message) ? { fingerprint: repairFingerprint('base-moved', advanced.message) } : {}) },
            };
          }
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `GitHub refused the exact landing for ${ref.slug}#${ref.number}: ${advanced.message}. The task is being released from the landing queue until repository policy is fixed.`,
            eligibleUserIds: [actorUserId],
          };
        }
        if (observeOnly && !fairLanding) {
          return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: `GitHub ejected pull request ${ref.slug}#${ref.number} from its merge queue without merging it. Inspect the merge-group checks and the newest target, repair the branch if needed, and revalidate before requeueing.`,
            repair: { kind: 'ci', preserveAuthorization: true },
          };
        }
        if (fairLanding && observeOnly && refAuthority !== 'external') {
          // The provider previously owned this PR but no queue/auto-merge entry
          // is visible now. Observation must not mutate a stale branch without
          // admission. Hand control back to the workflow; its next iteration
          // acquires fair fallback admission before update/requeue/direct merge.
          return {
            status: 'waiting', prs: current, actorUserId,
            detail: `The provider no longer reports an active landing entry for ${ref.slug}#${ref.number}; requesting fair fallback admission before any mutation.`,
            landingOwner: 'karmax',
          };
        }
        if (fairLanding) {
          // An explicitly configured third-party authority is triggered by the
          // repository/PR itself. Karmax observes terminal checks, conflicts and
          // merge completion above, but never creates a competing order or
          // mutates the branch merely because it is behind.
          if (refAuthority === 'external') {
            queued = true;
            queuedOwner = 'external';
            pendingDetail = ref.headRepository
              ? `Proposed to ${ref.slug}: waiting for its maintainers to review and merge it.`
              : `The configured external landing authority owns landing; ${BRAND} is observing the PRs and will act only on a terminal failure or merge.`;
            const externalParticipant = participant('external', 'queued');
            if (externalParticipant) participants.push(externalParticipant);
            settled.push(next);
            continue;
          }

          // Prefer a real provider queue. It can accept an out-of-date PR and
          // construct speculative candidates without rewriting the PR branch.
          if (refAuthority !== 'karmax' && live.nodeId) {
            let queueResult;
            let queueError: unknown;
            try { queueResult = await api.enqueue(live.nodeId, ref.headSha); }
            catch (error) { queueError = error; }
            if (queueResult?.queued) {
              queued = true;
              queuedOwner = 'provider';
              pendingDetail = 'GitHub accepted the pull requests into its merge queue and now owns landing order.';
              const providerParticipant = participant('provider', 'queued');
              if (providerParticipant) participants.push(providerParticipant);
              settled.push(next);
              (await record(taskId, 'github.pr.queued', { ...ref, actorUserId }));
              continue;
            }
            // GraphQL mutation errors are commonly the capability probe saying
            // this branch has no native queue. Authentication/transport errors
            // still surface; a returned mutation message falls through safely.
            if (queueError) return errorDecision(queueError, current);
          }

          if (claimProviderOnly) {
            // Auto-merge is also provider ownership, but enabling it for an
            // already-behind branch does not make the provider update that
            // branch.  Such a participant belongs to guarded fallback instead.
            if (refAuthority !== 'karmax' && live.nodeId
              && readiness?.mergeStateStatus !== 'BEHIND') {
              const mergeMethod = actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge';
              let autoMerge;
              try { autoMerge = await api.enableAutoMerge(live.nodeId, ref.headSha, mergeMethod); }
              catch { /* Capability probe: absence means fallback owns it. */ }
              if (autoMerge?.enabled) {
                const providerParticipant = participant('provider', 'queued');
                if (providerParticipant) participants.push(providerParticipant);
                settled.push(next);
                (await record(taskId, 'github.pr.auto-merge-enabled', { ...ref, actorUserId, mergeMethod }));
                continue;
              }
            }
            const fallbackParticipant = participant('karmax', 'ready');
            if (fallbackParticipant) participants.push(fallbackParticipant);
            settled.push(next);
            continue;
          }

          // Behind is scheduling state, not agent work. Only the proposal that
          // owns fallback admission is updated, using GitHub's expected-head
          // guarded mechanical operation. A conflict is the only branch-update
          // outcome that returns to Do.
          if (readiness?.mergeStateStatus === 'BEHIND')
            return updateFromTarget(ref, current, (message) => repairFingerprint('conflict', message));

          // Auto-merge is provider-owned completion. It is safe to release
          // Karmax admission while current; if strict freshness later reports
          // BEHIND, reconciliation enters fallback admission and updates only
          // that one candidate instead of waking every stale task.
          if (refAuthority !== 'karmax' && live.nodeId) {
            const mergeMethod = actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge';
            let autoMerge;
            try { autoMerge = await api.enableAutoMerge(live.nodeId, ref.headSha, mergeMethod); }
            catch { /* Not available or immediately mergeable: fall through. */ }
            if (autoMerge?.enabled) {
              queued = true;
              queuedOwner = 'provider';
              pendingDetail = 'GitHub auto-merge owns completion while repository requirements are pending.';
              settled.push(next);
              (await record(taskId, 'github.pr.auto-merge-enabled', { ...ref, actorUserId, mergeMethod }));
              continue;
            }
          }

          if (readiness && ['PENDING', 'EXPECTED'].includes(readiness.checks ?? '')) {
            return {
              status: 'waiting', prs: current, actorUserId,
              detail: 'Fallback admission is waiting for required checks on the current pull-request head.',
              landingOwner: 'karmax',
            };
          }
          // A failed read is not GitHub computing: a `waiting` here is watched
          // through preflights, which can read the same as before the failure.
          if (!readiness && readinessError) return errorDecision(readinessError, current);
          if (!readiness || readiness.mergeable === 'UNKNOWN' || readiness.mergeStateStatus === 'UNKNOWN') {
            return {
              status: 'waiting', prs: current, actorUserId,
              detail: `GitHub is still computing landing readiness for ${ref.slug}#${ref.number}.`,
              landingOwner: 'karmax',
            };
          }
          if (!['CLEAN', 'UNSTABLE'].includes(readiness.mergeStateStatus)) {
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `GitHub policy is blocking ${ref.slug}#${ref.number} (${readiness.mergeStateStatus}). Resolve that repository or PR policy before requesting landing again.`,
              eligibleUserIds: [actorUserId],
            };
          }

          if (readyCheck) {
            settled.push(next);
            continue;
          }
          let merged;
          try {
            merged = await api.merge(ref.slug, ref.number, ref.headSha,
              actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge');
          } catch (error) { return errorDecision(error, current); }
          if (merged.merged) {
            if (!live.base) return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `GitHub merged ${ref.slug}#${ref.number} but did not report its target branch; local coherence cannot be established yet.`,
            };
            const landed: TaskPullRequest = { ...next, state: 'closed', merged: true };
            const localSync = await syncGithubTargetToLocal(handle, ref, live.base, merged.sha);
            settled.push(landed);
            lastSha = merged.sha ?? localSync.sha ?? lastSha;
            (await record(taskId, 'github.pr.merged', { ...ref, sha: merged.sha, actorUserId, strategy: 'provider-policy' }));
            await landedOnGithub(handle, ref, live.base, merged.sha);
            continue;
          }
          const refusal = merged.message ?? 'GitHub refused the merge';
          if (/conflict|not mergeable/i.test(refusal)) return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: `GitHub reports an actual conflict for ${ref.slug}#${ref.number}${prCheckoutPhrase(handle, ref)}: ${refusal}`,
            repair: { kind: 'conflict', preserveAuthorization: true,
              ...(repairFingerprint('conflict', refusal) ? { fingerprint: repairFingerprint('conflict', refusal) } : {}) },
          };
          if (/checks?|pending|expected|behind|update.*branch/i.test(refusal)) return {
            status: 'waiting', prs: current, actorUserId,
            detail: `Fallback admission is waiting for GitHub policy: ${refusal}`,
            landingOwner: 'karmax',
          };
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `GitHub refused to land ${ref.slug}#${ref.number}: ${refusal}`,
            eligibleUserIds: [actorUserId],
          };
        }
        if (intentAuthorizedLanding) {
          // The provider queue is the preferred owner because it builds and
          // validates a merge group against the then-current target. Crucially,
          // do this BEFORE a direct PR merge: GitHub's REST merge binds the head
          // SHA but not the base SHA, so a target race could land a candidate CI
          // never saw.
          let queueResult;
          let queueError: unknown;
          if (live.nodeId) {
            try { queueResult = await api.enqueue(live.nodeId, ref.headSha); }
            catch (error) { queueError = error; }
          }
          if (queueResult?.queued) {
            queued = true;
            pendingDetail = 'GitHub accepted the pull request into its merge queue.';
            settled.push(next);
            (await record(taskId, 'github.pr.queued', { ...ref, actorUserId }));
            continue;
          }
          if (queueError) return errorDecision(queueError, current);

          // A repository without a native merge queue can still land safely,
          // but only by advancing its target to the exact tested PR head. The
          // head must contain the latest base, and GitHub's force:false ref
          // update atomically rejects a target race as non-fast-forward.
          if (readiness?.mergeStateStatus === 'BEHIND') {
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `Pull request ${ref.slug}#${ref.number} is behind its target and this repository did not accept it into a native merge queue. Repair the branch against the newest target and revalidate the exact resulting head.`,
              repair: { kind: 'base-moved', preserveAuthorization: true,
                ...(repairFingerprint('base-moved') ? { fingerprint: repairFingerprint('base-moved') } : {}) },
            };
          }
          if (readiness && ['PENDING', 'EXPECTED'].includes(readiness.checks ?? '')) {
            return {
              status: 'waiting', prs: current, actorUserId,
              detail: `Waiting for checks on the exact pull-request head before attempting an atomic fast-forward landing.`,
            };
          }
          if (readiness && readiness.mergeStateStatus !== 'CLEAN') {
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `GitHub did not accept pull request ${ref.slug}#${ref.number} into a merge queue and reports ${readiness.mergeStateStatus}. Resolve the repository policy, or enable a GitHub merge queue so candidate construction and CI remain provider-owned.`,
              eligibleUserIds: [actorUserId],
            };
          }
          const mergeMethod = actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge';
          if (mergeMethod !== 'merge') {
            return {
              status: 'needs-human', prs: current, actorUserId,
              detail: `Repository policy requests ${mergeMethod} landing, but GitHub did not accept this PR into a merge queue. Enable the native queue for ${mergeMethod} landing; ${BRAND} will not substitute an unvalidated direct merge.`,
              eligibleUserIds: [actorUserId],
            };
          }
          if (!live.base) {
            return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `GitHub did not report the target branch for pull request ${ref.slug}#${ref.number}; exact landing cannot proceed safely.`,
            };
          }
          let advanced;
          try { advanced = await api.fastForwardTarget(ref.slug, live.base, ref.headSha); }
          catch (error) { return errorDecision(error, current); }
          if (advanced.updated) {
            const landed: TaskPullRequest = { ...next, state: 'closed', merged: true };
            const localSync = await syncGithubTargetToLocal(handle, ref, live.base, ref.headSha);
            lastSha = ref.headSha;
            settled.push(landed);
            (await record(taskId, 'github.pr.merged', {
              ...ref, sha: ref.headSha, actorUserId, strategy: 'exact-fast-forward',
            }));
            await landedOnGithub(handle, ref, live.base, ref.headSha, readiness?.baseSha);
            continue;
          }
          if (/fast.?forward|behind|reference update failed|not a valid head/i.test(advanced.message)) {
            return {
              status: 'needs-revision', prs: current, actorUserId,
              detail: `The target moved before GitHub could land exact head ${ref.headSha} for ${ref.slug}#${ref.number}: ${advanced.message}`,
              repair: { kind: 'base-moved', preserveAuthorization: true,
                ...(repairFingerprint('base-moved', advanced.message) ? { fingerprint: repairFingerprint('base-moved', advanced.message) } : {}) },
            };
          }
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `GitHub refused the exact fast-forward landing for ${ref.slug}#${ref.number}: ${advanced.message}. The PR is outside every queue; fix its branch policy or enable the native merge queue, then retry.`,
            eligibleUserIds: [actorUserId],
          };
        }
        let merged;
        try {
          merged = await api.merge(ref.slug, ref.number, ref.headSha,
            actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge');
        } catch (error) {
          return errorDecision(error, current);
        }
        if (merged.merged) {
          if (!live.base) {
            return {
              status: 'retryable-error', prs: current, actorUserId,
              detail: `GitHub merged pull request ${ref.slug}#${ref.number} but did not report its target branch; local coherence cannot be established yet.`,
            };
          }
          const landed: TaskPullRequest = { ...next, state: 'closed', merged: true };
          const localSync = await syncGithubTargetToLocal(handle, ref, live.base, merged.sha);
          lastSha = merged.sha ?? localSync.sha ?? lastSha;
          settled.push(landed);
          (await record(taskId, 'github.pr.merged', { ...ref, sha: merged.sha, actorUserId }));
          await landedOnGithub(handle, ref, live.base, merged.sha);
          continue;
        }
        let queueResult;
        let fallbackError: unknown;
        if (live.nodeId) {
          try { queueResult = await api.enqueue(live.nodeId, ref.headSha); }
          catch (error) { fallbackError = error; }
        }
        if (queueResult?.queued) {
          queued = true;
          pendingDetail = 'GitHub accepted the pull request into its merge queue.';
          settled.push(next);
          (await record(taskId, 'github.pr.queued', { ...ref, actorUserId }));
          continue;
        }
        const mergeMethod = actorPermissions.get(ref.slug)?.mergeMethod ?? 'merge';
        let autoMerge;
        if (live.nodeId) {
          try { autoMerge = await api.enableAutoMerge(live.nodeId, ref.headSha, mergeMethod); }
          catch (error) { fallbackError ??= error; }
        }
        if (autoMerge?.enabled) {
          queued = true;
          pendingDetail = 'GitHub auto-merge is enabled for the reviewed pull-request head.';
          settled.push(next);
          (await record(taskId, 'github.pr.auto-merge-enabled', { ...ref, actorUserId, mergeMethod }));
          continue;
        }
        const refusal = [merged.message, queueResult?.message, autoMerge?.message].filter(Boolean).join('; ');
        if (/head branch was modified|head (?:sha|oid).*(?:changed|mismatch)|expected head/i.test(refusal)) {
          return {
            status: 'stale-review', prs: current, actorUserId,
            detail: `Pull request ${ref.slug}#${ref.number} changed while GitHub was attempting to merge it. Re-inspect and repair the live head before opening it for Review again.`,
            eligibleUserIds: [actorUserId],
          };
        }
        if (/merge conflicts?|conflict(?:ing)? with (?:the )?(?:base|target)|not mergeable|base branch was modified|update (?:the )?branch/i.test(refusal)) {
          return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: `Pull request ${ref.slug}#${ref.number} conflicts with its target. ${refusal} Resolve it in the task branch, then reopen and review the updated proposal.`,
          };
        }
        if (/changes? (?:have been |were )?requested/i.test(refusal)) {
          return {
            status: 'needs-revision', prs: current, actorUserId,
            detail: `GitHub reviewers requested changes on pull request ${ref.slug}#${ref.number}. Inspect their comments and update the proposal.`,
          };
        }
        if (/draft pull request|pull request is (?:a )?draft|review is required|required approving review/i.test(refusal)) {
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `GitHub requires a human PR-state or review decision for ${ref.slug}#${ref.number}: ${refusal}`,
          };
        }
        if (fallbackError) return errorDecision(fallbackError, current);
        if (readinessError) return errorDecision(readinessError, current);
        if (readiness
          && !['PENDING', 'EXPECTED'].includes(readiness.checks ?? '')
          && ['BLOCKED', 'DRAFT', 'HAS_HOOKS'].includes(readiness.mergeStateStatus)) {
          return {
            status: 'needs-human', prs: current, actorUserId,
            detail: `GitHub policy is blocking pull request ${ref.slug}#${ref.number} (${readiness.mergeStateStatus}). Inspect the repository rule or PR state, then retry or send the task back to Do.`,
          };
        }
        const explicitlyPending = Boolean(readiness && ['PENDING', 'EXPECTED'].includes(readiness.checks ?? ''))
          || /(?:checks?|status checks?).*(?:pending|expected)|(?:pending|expected).*(?:checks?|status checks?)/i.test(refusal);
        if (!explicitlyPending) return {
          status: 'retryable-error', prs: current, actorUserId,
          detail: `GitHub refused to merge pull request ${ref.slug}#${ref.number}: ${refusal || merged.message}`,
        };
        (await record(taskId, 'github.pr.merge-waiting', { ...ref, actorUserId, detail: merged.message }));
        return {
          status: 'waiting', prs: [...settled, next, ...prs.slice(settled.length + 1)], actorUserId,
          detail: merged.message,
        };
      }
      if (participantPreflight) return {
        status: 'planned', prs: settled, actorUserId, participants, observationKey: observations.join(':'),
        detail: 'Every pull request passed the read-only multi-repository landing preflight.',
      };
      if (claimProviderOnly) {
        const fallback = participants.some((candidate) => candidate.owner === 'karmax');
        const external = participants.length > 0 && participants.every((candidate) => candidate.owner === 'external');
        return {
          status: fallback ? 'waiting' : 'queued',
          prs: settled,
          actorUserId,
          participants,
          landingOwner: fallback ? 'karmax' : external ? 'external' : 'provider',
          detail: fallback
            ? `No repository landing scheduler accepted this participant; it requires guarded ${BRAND} fallback admission.`
            : pendingDetail ?? 'The repository landing authority accepted this participant.',
          ...(!fallback ? { providerQueue: { state: 'queued' as const } } : {}),
        };
      }
      if (readyCheck) return {
        status: 'planned', prs: settled, actorUserId, participants,
        detail: 'Every fallback pull request of this task would merge now.',
      };
      if (inspectExact && settled.length === prs.length)
        return {
          status: 'candidate-ready', prs: settled, actorUserId, participants,
          detail: 'The exact pull-request head is current, CI-complete, and ready for integration review.',
        };
      if (settled.every((ref) => ref.merged))
        return { status: 'merged', prs: settled, actorUserId, participants, ...(lastSha ? { sha: lastSha } : {}) };
      return {
        status: queued ? 'queued' : 'waiting', prs: settled, actorUserId, participants,
        detail: queued ? pendingDetail : 'Waiting for GitHub merge policy.',
        ...(intentAuthorizedLanding && queued ? { providerQueue: { state: 'queued' as const } } : {}),
        ...(queuedOwner ? { landingOwner: queuedOwner } : {}),
      };
    },

    /** Stop still-pending provider participants after a sibling fails.  This is
     * best-effort saga cleanup: a participant that already crossed GitHub's
     * atomic merge point remains merged and is reconciled on the next preflight. */
    async withdrawGithubPrs(
      handle: WorldHandle,
      prs: TaskPullRequest[],
      actorUserId?: string,
    ): Promise<{ withdrawn: string[]; failed: Record<string, string>; reconciled: TaskPullRequest[] }> {
      const task = (await store.getTask(handleTaskId(handle)));
      const actor = actorUserId ?? (await store.taskCreatorUserId(handleTaskId(handle)));
      if (!task || !actor || !deps.githubApp) return {
        withdrawn: [], failed: Object.fromEntries(prs.map((ref) => [`${ref.slug}#${ref.number}`, 'no GitHub actor is available'])),
        reconciled: prs,
      };
      const accountId = actor === (await store.taskCreatorUserId(handleTaskId(handle)))
        ? (await taskGithubAccountId(handleTaskId(handle))) ?? (await deps.githubApp.activeUserAccountId(actor))
        : (await deps.githubApp.activeUserAccountId(actor));
      const api = prApiForUser(actor, accountId);
      const withdrawn: string[] = [];
      const failed: Record<string, string> = {};
      const reconciled: TaskPullRequest[] = [];
      for (const ref of prs.filter((candidate) => !candidate.merged && candidate.nodeId)) {
        const key = `${ref.slug.toLowerCase()}#${ref.number}`;
        try {
          const live = await api.get(ref.slug, ref.number);
          if (live.merged) {
            const landed = { ...ref, state: 'closed' as const, merged: true,
              ...(live.headSha ? { headSha: live.headSha } : {}) };
            reconciled.push(landed);
            if (live.base) await syncGithubTargetToLocal(handle, ref, live.base, live.mergeCommitSha).catch(() => undefined);
            (await record(handleTaskId(handle), 'github.pr.merged', { ...ref, sha: live.mergeCommitSha, actorUserId: actor, strategy: 'provider-raced-cleanup' }));
            await landedOnGithub(handle, ref, live.base, live.mergeCommitSha);
            continue;
          }
        } catch { /* Continue with best-effort withdrawal under the known node id. */ }
        const outcomes = await Promise.allSettled([
          api.dequeue(ref.nodeId!),
          api.disableAutoMerge(ref.nodeId!),
        ]);
        const accepted = outcomes.some((outcome) => outcome.status === 'fulfilled' && outcome.value.withdrawn);
        if (accepted) {
          withdrawn.push(key);
          reconciled.push(ref);
          (await record(handleTaskId(handle), 'github.pr.landing-withdrawn', { ...ref, actorUserId: actor, reason: 'sibling-failed' }));
        } else {
          reconciled.push(ref);
          const details = outcomes.map((outcome) => outcome.status === 'fulfilled'
            ? outcome.value.message
            : outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason));
          failed[key] = details.join('; ').slice(0, 2_000);
          (await record(handleTaskId(handle), 'github.pr.landing-withdraw-failed', { ...ref, actorUserId: actor, detail: failed[key] }));
        }
      }
      return { withdrawn, failed, reconciled };
    },

    /**
     * Reconcile the PRs with what actually landed, after the merge and the
     * policy push. The local merge is the deliverable, so this never fails the
     * task — but it is where the PR stops being a fire-and-forget artifact: the
     * outcome is commented on it, a PR GitHub already marked merged is recorded
     * as such, and one left open because the target push never reached GitHub
     * says so instead of dangling silently.
     */
    async finalizePrs(handle: WorldHandle, prs: TaskPullRequest[], outcome: { target: string; sha?: string; pushed: string[] }):
    Promise<TaskPullRequest[]> {
      const settled: TaskPullRequest[] = [];
      for (const ref of prs) {
        try {
          const api = await prApiFor(handle, ref.slug);
          const landed = outcome.pushed.includes(ref.repo);
          const as = outcome.sha ? ` as ${outcome.sha}` : '';
          // Settle the PR first, then describe the state it settled in. GitHub
          // marks a PR merged by itself once its commits reach the base, and it
          // can do so moments after the push — so deciding the wording from a
          // read taken beforehand narrates a state the PR has already left.
          if (landed && !(await api.get(ref.slug, ref.number)).merged) {
            // The merge commit is on the pushed target but GitHub still shows the
            // PR open (a squash/rebase-shaped history, or a base it can't match).
            // Close it explicitly — the work is in, the PR is done.
            await api.update(ref.slug, ref.number, { state: 'closed' }).catch(() => undefined);
          }
          const after = await api.get(ref.slug, ref.number);
          await worlds.withOperation(handle.id, () => api.commentOnce(ref.slug, ref.number,
            after.merged ? `Merged into \`${outcome.target}\` by ${BRAND}${as}.`
            : landed ? `${BRAND} merged this branch into \`${outcome.target}\`${as} and pushed it. Closing.`
            : `${BRAND} merged this branch into \`${outcome.target}\` locally${as}, but could not push`
              + ` \`${outcome.target}\` to origin. This pull request stays open until that target lands.`,
            JSON.stringify([handleTaskId(handle), 'finalize', outcome.target, outcome.sha, landed])));
          const next = { ...ref, state: after.state, merged: after.merged };
          (await record(handleTaskId(handle), after.merged ? 'pr.merged' : after.state === 'closed' ? 'pr.closed' : 'pr.open', next));
          settled.push(next);
        } catch (error) {
          (await record(handleTaskId(handle), 'pr.finalize_failed', { ...ref, error: error instanceof Error ? error.message : String(error) }));
          settled.push(ref);
        }
      }
      return settled;
    },

    /** Close the task's still-open PRs (cancellation), returning GitHub's live
     *  state for the task view. Best-effort: a task that is going away must not
     *  be held up by GitHub being unreachable. */
    async closePrs(handle: WorldHandle, prs: TaskPullRequest[], reason: string): Promise<TaskPullRequest[]> {
      // Opening a PR can authorize a local checkout by matching its configured
      // GitHub origin against the organization repository catalog. Preserve the
      // same checkout context here; resolving only by project attachment made
      // cancellation unable to close exactly those otherwise-valid PRs.
      const world = await openWorld(handle).catch(() => undefined);
      const checkouts = world ? worldRepos(world.handle) : [];
      const reconciled: TaskPullRequest[] = [];
      for (const ref of prs) {
        try {
          const checkout = checkouts.find((candidate) => candidate.name === ref.repo);
          const api = await prApiFor(handle, ref.slug, checkout);
          const live = await api.get(ref.slug, ref.number);
          if (live.state === 'closed') {
            const next = { ...ref, state: live.state, merged: live.merged,
              ...(live.headSha ? { headSha: live.headSha } : {}) };
            reconciled.push(next);
            if (live.merged) (await record(handleTaskId(handle), 'pr.merged', next));
            continue;
          }
          await worlds.withOperation(handle.id, () => api.commentOnce(ref.slug, ref.number, reason,
            JSON.stringify([handleTaskId(handle), 'close', reason])));
          const closed = await api.update(ref.slug, ref.number, { state: 'closed' });
          const next = { ...ref, state: closed.state, merged: closed.merged,
            ...(closed.headSha ? { headSha: closed.headSha } : {}) };
          reconciled.push(next);
          (await record(handleTaskId(handle), closed.merged ? 'pr.merged' : 'pr.closed', { ...next, reason }));
        } catch (error) {
          (await record(handleTaskId(handle), 'pr.close_failed', { ...ref, error: error instanceof Error ? error.message : String(error) }));
          reconciled.push(ref);
        }
      }
      return reconciled;
    },

    /**
     * Push the landed target branch to each repo's origin (remote policy
     * 'push'/'pr', wiki plans/PLAN-git-config §5). Best-effort by contract: the local
     * merge is the deliverable; every skip/failure is recorded, never thrown.
     */
    async pushTarget(handle: WorldHandle, target: string): Promise<{ pushed: string[]; skipped: string[] }> {
      const env = { GIT_TERMINAL_PROMPT: '0', ...(await gitEnvFor(handle, handleTaskId(handle))) };
      const world = await openWorld(handle);
      const pushed: string[] = [];
      const skipped: string[] = [];
      if (isRemote(handle.kind)) {
        for (const r of worldRepos(handle)) {
          if (!r.localPath) {
            // brokerFinalizeMerge already performed the authenticated target push;
            // report the policy step as satisfied without re-exporting credentials.
            pushed.push(r.name);
            continue;
          }
          // Locally-authoritative repo: the broker landed the merge in the local
          // checkout and pushed nothing, so the policy push runs from there —
          // exactly like a worktree world's. Honor an in-flight (non-pinned)
          // retarget so we push the branch the merge actually landed on, matching
          // the origin-authoritative branch below.
          const repoTarget = r.targetPinned === false ? target : (r.target ?? target);
          const repository = await enrolledRepositoryForCheckout(handle, r);
          const push = await hostGitWithRepositoryCredential(repository, r.localPath,
            ['push', 'origin', repoTarget], env);
          if (push.code === 0) {
            pushed.push(r.name);
            (await record(handleTaskId(handle), 'push.done', { repo: r.name, target: repoTarget }));
          } else {
            skipped.push(r.name);
            (await record(handleTaskId(handle), 'push.failed', { repo: r.name, target: repoTarget, detail: (push.stderr || push.stdout).slice(0, 300) }));
          }
        }
        return { pushed, skipped };
      }
      for (const r of worldRepos(handle)) {
        const repoTarget = r.targetPinned === false ? target : (r.target ?? target);
        const repository = await enrolledRepositoryForCheckout(handle, r);
        const appConnected = Boolean(repository?.gitConnectionId && deps.githubApp);
        const hasOrigin = appConnected
          ? await hostGit(r.repo, ['remote', 'get-url', 'origin'], { env })
          : await world.exec('git', ['remote', 'get-url', 'origin'], { cwd: r.repo, env });
        if (hasOrigin.code !== 0) {
          skipped.push(r.name);
          (await record(handleTaskId(handle), 'push.skipped', { repo: r.name, reason: 'no origin remote' }));
          continue;
        }
        const push = appConnected
          ? await hostGitWithRepositoryCredential(repository, r.repo, ['push', 'origin', repoTarget], env)
          : await world.exec('git', ['push', 'origin', repoTarget], { cwd: r.repo, env });
        if (push.code === 0) {
          pushed.push(r.name);
          (await record(handleTaskId(handle), 'push.done', { repo: r.name, target }));
        } else {
          skipped.push(r.name);
          (await record(handle.id, 'push.failed', { repo: r.name, target, detail: (push.stderr || push.stdout).slice(0, 300) }));
        }
      }
      return { pushed, skipped };
    },

    async confirmManualPr(taskId: string, userId: string): Promise<boolean> {
      const task = (await store.getTask(taskId));
      const held = deps.authorization ? await deps.authorization.capabilities(`user:${userId}`, task?.projectId) : undefined;
      const signals = !held || allows(held, 'task:signal');
      if (!signals) return false;
      // A maintainer may confirm a Review that waits on someone else (#1704): as their own session would.
      const maintains = !!held && allows(held, 'review:approve');
      const view = task?.lastView;
      if (!task || view?.stage !== 'review' || view.waitingFor?.kind !== 'human'
        || !view.actions.some((action) => action.name === 'confirm' && action.enabled)) return false;
      // Whether they may Confirm it is the engine's `confirmation` rule, judged from facts (they are not here to hold a token).
      const engine = deps.tokens && engineFor({ store, tokens: deps.tokens, authorization: deps.authorization });
      const decision = await judgeConfirmation(store, task, { signals, person: userId, ...(maintains ? { maintains } : {}) }, 'confirm', async () => undefined);
      // The code it replaced, as the shadow comparator (wiki features/permission-engine § Migration).
      await engine?.shadow('confirmation.manual-pr', { kind: 'person' }, decision, async () => maintains || (await store.humanAudience(taskId)).includes(userId), { taskId });
      if (!decision.allow) return false;
      (await recordHumanConfirmation(store, taskId, userId, undefined, { asMaintainer: confirmedAsMaintainer(decision) }));
      return true;
    },

    /** A run about to continue as new unpins itself, so the platform addresses
     * the workflow id's live run meanwhile. 'foreign': another run holds the
     * pin (a replacement is starting), so this run must not continue. */
    async releaseTaskRun(taskId: string): Promise<'released' | 'unpinned' | 'foreign'> {
      const runId = activityContext.current().info.workflowExecution?.runId ?? '';
      if (!(await store.taskMetadata(taskId))?.params?._workflowRunId) return 'unpinned';
      if (await store.swapTaskRun(taskId, runId, '')) return 'released';
      const stale = (await closedRunPin(taskId));
      return stale && (await store.swapTaskRun(taskId, stale, '')) ? 'released' : 'foreign';
    },

    /** The next run takes the pin its predecessor released, unless another
     * run claimed the task in between. */
    async adoptTaskRun(taskId: string): Promise<boolean> {
      const runId = activityContext.current().info.workflowExecution?.runId ?? '';
      if (await store.swapTaskRun(taskId, '', runId)) return true;
      const stale = (await closedRunPin(taskId));
      return !!stale && (await store.swapTaskRun(taskId, stale, runId));
    },

    /** A continued run's transcripts, in pages well inside Temporal's 2 MB
     * payload limit (see conversationPage). */
    async readConversationPage(taskId: string, reference: string, offset: number) {
      return conversationPage((await conversationSnapshot(taskId, reference)), offset, CONVERSATION_PAGE_BYTES);
    },

    async publishView(taskId: string, { conversationRetain: retain, ...publication }: PublishedView, conversationReference?: string, options?: { separateLifecycle: boolean }): Promise<string | undefined> {
      // WF-27: an attempt that timed out still completes, and a stopped run's
      // last publication can land after its successor's. Drop what the task has
      // already moved past, before it can rewrite the view. A full publication
      // still records its snapshot first: the run's next frames may refer to it.
      let order: ViewPublicationOrder | undefined;
      try {
        const runId = activityContext.current().info.workflowExecution?.runId;
        const revision = runId && conversationReference?.startsWith(`${runId}:`)
          ? Number(conversationReference.slice(runId.length + 1)) : undefined;
        if (runId && typeof publication.updatedAt === 'number')
          order = { runId, seq: publication.updatedAt, ...(Number.isSafeInteger(revision) ? { revision } : {}) };
      } catch { /* direct invocation has no run to order by */ }
      const stale = order !== undefined && (await store.viewPublicationStale(taskId, order));
      if (stale && !(conversationReference && (publication.messages !== undefined || publication.conversationPatch))) return;
      let view: TaskView;
      // Immutable, task-scoped snapshots survive worker restarts and activity
      // retries, including retries after another publication has completed.
      const key = `view-conversation:${taskId}:${conversationReference}`;
      if (publication.conversationPatch) {
        const { conversationPatch: patch, ...rest } = publication;
        // A retry whose snapshot is already saved needs no base: the save
        // may have superseded it since. A stale delta still records its
        // snapshot, which the run's next frames may refer to.
        if (conversationReference && (await store.kvHas(key))) publication = rest;
        else {
          const base = (await store.kvGet(`view-conversation:${taskId}:${patch.base}`));
          if (base === undefined && stale) return;
          if (base === undefined) throw ApplicationFailure.nonRetryable('Conversation publication snapshot is missing', 'view-publication');
          publication = { ...rest, ...applyConversationPatch(JSON.parse(base), patch) };
        }
      }
      if (conversationReference) {
        if (publication.messages !== undefined) {
          const json = JSON.stringify({ messages: publication.messages, transcripts: publication.transcripts });
          const existing = (await store.kvGet(key));
          if (existing !== undefined && existing !== json)
            throw ApplicationFailure.nonRetryable('Conversation publication reference was reused', 'view-publication');
          (await store.kvSet(key, json));
          if (stale) return;
        }
        if (!(await store.kvHas(key)) && !(await store.conversationSupersedesReference(taskId, conversationReference))) {
          // A concurrent, newer publication of this run may have replaced and
          // dropped the snapshot since the order check above (DB-2). A stored
          // newer revision of the run makes the snapshot unnecessary: saveView
          // then keeps that conversation and applies this frame's status.
          if (order && (await store.viewPublicationStale(taskId, order))) return;
          throw ApplicationFailure.nonRetryable('Conversation publication snapshot is missing', 'view-publication');
        }
        // The store can reuse the immutable conversation directly in SQL. A
        // status publication must never parse/rewrite the historical transcript.
        view = { ...publication, messages: publication.messages ?? [] };
      } else {
        if (publication.messages === undefined)
          throw ApplicationFailure.nonRetryable('Full view publication requires messages', 'view-publication');
        view = publication as TaskView;
      }
      // A platform lifecycle replacement asks the old workflow to wind down via
      // its cancellation cleanup so turns, children, leases, and worlds settle
      // cleanly. Its final `cancelled` view is an implementation frame, not a
      // logical task state: publishing it briefly hid conversation controls and,
      // more seriously, fired terminal side effects (auto-archive, output pruning,
      // dependency/collaboration settlement) before the successor run started.
      //
      // Keep this compatibility guard in the activity boundary: activity code may
      // change without replaying immutable workflow histories, so already-running
      // v1.22 executions receive the repair too.
      if (view.status === 'cancelled') {
        let runId: string | undefined;
        try { runId = activityContext.current().info.workflowExecution?.runId; }
        catch { /* direct activity invocation in tests */ }
        const key = lifecycleReplacementKey(taskId);
        if (lifecycleReplacementMatches((await store.kvGet(key)), runId)) return;
      }
      // A replacement paused for human input first publishes its bootstrap
      // frame, before setting waitingFor. That is not a real resumption: the
      // humanPauseOrigin marker remains until the hold actually wakes. Publishing
      // it deletes the live escalation and recreates it at normal urgency on the
      // next frame (Task 201). It can also overwrite the platform's audience
      // before task.escalated is routed. Suppress only this transient frame at
      // the activity boundary so existing workflow histories receive the fix.
      // Persist conversation snapshots above even for suppressed frames: the
      // next publication may reference the same immutable snapshot.
      if (view.state?.humanPauseOrigin && view.status === 'active' && !view.waitingFor) return;
      if ((await timingEnabled(store))) {
        let workflowRunId: string | undefined;
        try { workflowRunId = activityContext.current().info.workflowExecution?.runId; } catch { /* direct call */ }
        const previousView = (await store.taskMetadata(taskId))?.lastView;
        const accountBefore = previousView?.waitingFor?.kind === 'account';
        const accountAfter = view.waitingFor?.kind === 'account';
        if (accountBefore !== accountAfter) {
          const trace = (await installationTiming(store, { taskId, workflowRunId, role: view.agentTurn?.role }, async row => (await record(taskId, 'timing', { ...row }))));
          (await trace.mark(accountAfter ? 'account.wait.observed.start' : 'account.wait.observed.end'));
        }
        const before = previousView?.agentTurn;
        const after = view.agentTurn;
        if (before?.turnId !== after?.turnId || before?.state !== after?.state) {
          const trace = (await installationTiming(store, { taskId, workflowRunId, turnId: after?.turnId ?? before?.turnId,
            role: after?.role ?? before?.role }, async row => (await record(taskId, 'timing', { ...row }))));
          (await trace.mark(`queue.observed.${after?.state ?? 'released'}`));
        }
      }
      // A failure that stops the task for someone is an error tavya could not
      // recover from: reported once, when the task first stops on it.
      const failedNow = view.status === 'blocked' && typeof view.error === 'string' && view.error
        ? (await store.taskMetadata(taskId)) : undefined;
      // The publication below is this write's lifecycle event (and its fence).
      if (!(await store.saveView(taskId, view, conversationReference, order, retain, { lifecycleEvent: false }))) return;
      if (failedNow) reportEscalation(failedNow, view);
      await notifyChildSettlement(store, deps.client, view);
      if (view.status === 'done' || view.status === 'cancelled' || view.status === 'failed') {
        let runId: string | undefined;
        try { runId = activityContext.current().info.workflowExecution?.runId; } catch { /* direct call */ }
        await store.clearTurnCheckpoints(taskId, runId);
      }
      // First Merge admission freezes whether sibling proposals remain eligible.
      // Branch integration still uses the ordinary merge queue and validation.
      if (view.stage === 'merge') {
        const claim = (await store.claimAttempt(taskId));
        for (const siblingId of claim.cancel) {
          const sibling = (await store.getTask(siblingId));
          if (sibling?.params.draft) {
            (await store.markDraftSuperseded(siblingId, taskId));
            continue;
          }
          await deps.client?.workflow.getHandle(siblingId).signal('cancel').catch(() => undefined);
        }
        if (!claim.accepted) throw ApplicationFailure.nonRetryable('Another attempt cancelled this proposal at Merge admission', 'attempt-superseded');
      }
      const publicationSeq = (await record(taskId, 'view.updated', lifecycleEventPayload(view)));
      let fence = `${publicationSeq}:${newId('publication')}`;
      // Legacy publishView performs maintenance inline. Its retry must retain
      // the FIRST publication's message boundary, including replies accepted
      // before the worker restarted. Claim atomically for overlapping attempts.
      let publicationKey: string | undefined;
      try {
        const { workflowExecution, activityId } = activityContext.current().info;
        if (workflowExecution) publicationKey = `view-publication-fence:${taskId}:${workflowExecution.runId}:${activityId}`;
      } catch { /* direct invocation has no retry identity */ }
      if (publicationKey) {
        await store.kvClaim(publicationKey, fence);
        fence = (await store.kvGet(publicationKey))!;
      }
      (await store.kvSet(`view-lifecycle:${taskId}`, fence));
      if (options?.separateLifecycle) return fence;
      await maintainWaitingWorld(taskId, view, fence, false);

    },

    async parkWaitingWorld(taskId: string, view: LifecyclePublication, fence: string, swept?: SweptPark): Promise<void> {
      let ctx: ReturnType<typeof activityContext.current> | undefined;
      try { ctx = activityContext.current(); } catch { /* direct tests */ }
      ctx?.heartbeat({ phase: 'waiting-world' });
      // Alive while it makes progress, however long its save takes (PARK_STALL_MS).
      let progressAt = Date.now();
      const timer = ctx ? setInterval(() => {
        if (Date.now() - progressAt < PARK_STALL_MS) ctx!.heartbeat({ phase: 'waiting-world' });
      }, 5_000) : undefined;
      try { await maintainWaitingWorld(taskId, view, fence, true, swept, () => { progressAt = Date.now(); }); }
      finally { if (timer) clearInterval(timer); }
    },

    async recordEvent(taskId: string, type: string, payload: Record<string, unknown>): Promise<void> {
      (await record(taskId, type, payload));
    },

    async prepareChildTask(args: PrepareChildArgs): Promise<TaskInput> {
      let context: ReturnType<typeof activityContext.current> | undefined;
      try { context = activityContext.current(); } catch { /* direct tests */ }
      // Saving the parent's data takes minutes for gigabytes: heartbeats say it is
      // alive and how far it got, so only a dead worker times it out.
      let progress: ResourceSaveProgress | undefined;
      let reported = 0;
      const beat = () => {
        try { context?.heartbeat({ taskId: args.parentTaskId, operation: 'preparing-sub-task', ...(progress ? { progress } : {}) }); }
        catch { /* activity completion/cancellation */ }
      };
      beat();
      const pulse = setInterval(beat, 5_000);
      try { return await prepareChild(args, {
        checkContinue: async () => { context?.cancellationSignal.throwIfAborted(); },
        onProgress: (next) => {
          progress = next;
          beat();
          if (Date.now() - reported < STAGING_PROGRESS_EVERY_MS) return;
          reported = Date.now();
          void record(args.parentTaskId, 'staging.progress', { ...next }).catch(() => undefined);
        },
      }); }
      catch (error) {
        // Saving again at once would meet the same writer: the agent is told
        // what to stop (pramana#22), and tries again itself.
        if (error instanceof ResourceKeptChangingError)
          throw ApplicationFailure.create({ message: error.message, type: 'resource-kept-changing', nonRetryable: true });
        throw providerUnavailable(error);
      } finally { clearInterval(pulse); }
    },

    async autoResolve(args: {
      taskId: string;
      stage: string;
      error: string;
      limit?: LimitClassification;
    }): Promise<{ resolved: boolean; note?: string; action?: string }> {
      // Workflow-declared resolve rules (SPEC §5.2) take precedence over the defaults.
      const wf = (await store.getTask(args.taskId))?.workflow;
      const rules = wf ? manifest(wf)?.resolveRules : undefined;
      // A typed provider failure has already been classified at the adapter boundary;
      // do not discard that ground truth and re-interpret provider prose here.
      const r = args.limit?.limited
        ? { resolved: true, action: 'retry' as const, note: 'provider account unavailable — retrying without a Resolve agent' }
        : runAutoResolve(args.stage, args.error, rules);
      (await record(args.taskId, 'resolve.auto', {
        stage: args.stage,
        resolved: r.resolved,
        action: r.action,
        source: args.limit?.limited ? 'provider-metadata' : 'message-rule',
        ...(args.limit?.kind ? { failureKind: args.limit.kind } : {}),
        ...(args.limit?.provider ? { provider: args.limit.provider } : {}),
        ...(args.limit?.window ? { window: args.limit.window } : {}),
        ...(args.limit?.resetHint ? { resetHint: args.limit.resetHint } : {}),
        ...(args.limit?.diagnostic ? { diagnostic: args.limit.diagnostic } : {}),
      }));
      return r;
    },

    /** Used by the gateway-side too; generates ids deterministically off the worker. */
    async newTaskId(): Promise<string> {
      return newId('task');
    },
  };
  // Concurrent agents' own checkouts open the world as the task's turns do.
  Object.assign(activities, makeAgentCheckoutActivities({ openWorld: (handle, taskId) => openWorld(handle, taskId) }));
  const agentTurn = activities.runAgentTurn;
  activities.runAgentTurn = async (args) => {
    const holds: Array<(failure?: unknown) => void> = [];
    let failure: unknown;
    try { return await turnHolds.run(holds, () => agentTurn(args)); }
    catch (error) { failure = error ?? new Error('agent turn failed'); throw error; }
    finally { for (const release of holds) release(failure); }
  };
  return activities as typeof activities & import('./agent-checkouts.js').AgentCheckoutActivities;
}

/** The host's own Claude or Codex sign-in or key: what a self-hosted
 * installation's personal organization runs on before any model gateway. */
function ambientCredential(provider: string): boolean {
  if (provider === 'claude') {
    if (process.env.ANTHROPIC_API_KEY) return true;
    const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    return fs.existsSync(path.join(home, '.credentials.json')) || fs.existsSync(path.join(path.dirname(home), '.credentials.json'));
  }
  if (provider === 'codex')
    return !!process.env.OPENAI_API_KEY || fs.existsSync(path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'auth.json'));
  return false;
}

export type coreActivities = ReturnType<typeof makeCoreActivities>;

/** A form's https media, fetched once through the guarded fetch (public hosts only, no redirects, at most 25 MiB). */
const fetchFormMedia: MediaFetch = async (url) => {
  const answer = await publicMediaFetch(url);
  return { status: answer.status, bytes: Buffer.from(await answer.arrayBuffer()), ...(answer.headers.get('content-type') ? { contentType: answer.headers.get('content-type')! } : {}) };
};
